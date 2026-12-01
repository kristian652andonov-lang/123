/**
 * Server log: what happens on the server, posted to the staff server-log channel (layout key
 * staff.serverlog) in config.staffLanguage.
 *
 *   config.logging.messageDeletes  deleted messages (a bulk delete / purge is one entry)
 *   config.logging.messageEdits    edited messages: before / after + a link to the message
 *   config.logging.joinsAndLeaves  members joining (account age, ⚠ new accounts) and leaving (roles)
 *   config.logging.memberUpdates   nickname and role changes
 *   config.logging.voice           voice channel joins, leaves and moves
 *   always                         bans and unbans made outside the bot (the bot's own are mod-log cases)
 *
 * The switches are read for every event, so /refresh applies changes right away. Messages of bots,
 * webhooks and Discord itself, and anything in the staff log channels, are never logged.
 * formatUser / formatContent are also used by automod for its own server-log entries.
 */
import { AuditLogEvent, EmbedBuilder, Events, escapeMarkdown } from 'discord.js';
import { tr } from '../core/i18n.js';
import { sendLog } from '../core/logs.js';
import { sleep, truncate } from '../core/util.js';

const COLORS = {
  delete: 0xe53935, // red
  edit: 0xffb300, // amber
  join: 0x43a047, // green
  leave: 0xef6c00, // orange
  member: 0x1e88e5, // blue
  ban: 0x8e0000, // dark red
  unban: 0x43a047, // green
  voice: 0x90a4ae, // grey
};

/** Messages in these channels are never logged (the bot's own logs, and staff tidying them up). */
const LOG_CHANNELS = new Set(['staff.modlog', 'staff.serverlog', 'staff.ticketlog']);
/** Accounts younger than this get a warning in the join log. */
const NEW_ACCOUNT_MS = 7 * 24 * 60 * 60 * 1000;
/** An audit-log entry about the same user at most this old belongs to the ban event being logged. */
const AUDIT_MATCH_MS = 10_000;
/** Discord may write the audit-log entry just after sending the event: look once more after this long. */
const AUDIT_RETRY_MS = 1500;
/** escapeMarkdown options for text written by members: shown as typed, no disguised links or headings. */
const TEXT_ESCAPES = { maskedLink: true, heading: true, bulletedList: true, numberedList: true };

const S = {
  en: {
    deleted: '🗑️ Message deleted',
    deletedBulk: '🗑️ {count} messages deleted',
    edited: '✏️ Message edited',
    joined: '📥 Member joined',
    left: '📤 Member left',
    updated: '👤 Member updated',
    banned: '🔨 Member banned',
    unbanned: '🔓 Member unbanned',
    voiceJoined: '🔊 Joined a voice channel',
    voiceLeft: '🔇 Left a voice channel',
    voiceMoved: '🔀 Switched voice channels',
    author: 'Author',
    authors: 'Authors',
    channel: 'Channel',
    sent: 'Sent',
    content: 'Content',
    attachments: 'Attachments',
    before: 'Before',
    after: 'After',
    jump: 'Jump to message',
    uncached:
      'This message is not in the bot’s memory (for example, it was sent before the bot started), ' +
      'so its author and text are unknown.',
    noText: '*(no text)*',
    accountCreated: 'Account created',
    newAccount: '⚠️ New account: less than 7 days old',
    memberCount: 'Members',
    joinedAt: 'Joined',
    roles: 'Roles',
    nickname: 'Nickname',
    noNickname: '*(none)*',
    rolesAdded: 'Roles added',
    rolesRemoved: 'Roles removed',
    by: 'By',
    reason: 'Reason',
    noReason: 'No reason given',
    unknown: 'Unknown',
    none: 'None',
    from: 'From',
    to: 'To',
    more: '…and {count} more',
  },
  ru: {
    deleted: '🗑️ Сообщение удалено',
    deletedBulk: '🗑️ Удалено сообщений: {count}',
    edited: '✏️ Сообщение изменено',
    joined: '📥 Новый участник',
    left: '📤 Участник покинул сервер',
    updated: '👤 Изменения участника',
    banned: '🔨 Участник забанен',
    unbanned: '🔓 Участник разбанен',
    voiceJoined: '🔊 Вход в голосовой канал',
    voiceLeft: '🔇 Выход из голосового канала',
    voiceMoved: '🔀 Переход в другой голосовой канал',
    author: 'Автор',
    authors: 'Авторы',
    channel: 'Канал',
    sent: 'Отправлено',
    content: 'Текст',
    attachments: 'Вложения',
    before: 'Было',
    after: 'Стало',
    jump: 'Перейти к сообщению',
    uncached:
      'Этого сообщения нет в памяти бота (например, оно было отправлено до его запуска), ' +
      'поэтому автор и текст неизвестны.',
    noText: '*(без текста)*',
    accountCreated: 'Аккаунт создан',
    newAccount: '⚠️ Новый аккаунт: младше 7 дней',
    memberCount: 'Участников',
    joinedAt: 'Дата входа',
    roles: 'Роли',
    nickname: 'Ник',
    noNickname: '*(нет)*',
    rolesAdded: 'Выданы роли',
    rolesRemoved: 'Сняты роли',
    by: 'Кем',
    reason: 'Причина',
    noReason: 'Причина не указана',
    unknown: 'Неизвестно',
    none: 'Нет',
    from: 'Откуда',
    to: 'Куда',
    more: '…и ещё {count}',
  },
};

const staffLang = (ctx) => ctx.config.staffLanguage ?? 'en';

/** Discord timestamp markup, shown in each reader's own time zone and language ("3 days ago"). */
const relativeTime = (ms) => `<t:${Math.floor(ms / 1000)}:R>`;

/** "<@id> `name`": the mention (clickable, never pings inside an embed) plus the plain account name. */
export function formatUser(user) {
  const name = user.tag ?? user.username;
  return name ? `<@${user.id}> \`${name.replaceAll('`', "'")}\`` : `<@${user.id}>`;
}

/**
 * Text written by a member, ready for an embed: markdown is shown as typed (no disguised links),
 * cut to `max` characters; empty text becomes "(no text)".
 */
export function formatContent(text, lang, max = 1024) {
  const s = String(text ?? '').trim();
  if (!s) return tr(S, lang, 'noText');
  // Cut before escaping (so no escape is split), then again in case the escapes made it longer.
  return truncate(escapeMarkdown(truncate(s, max), TEXT_ESCAPES), max);
}

/** Join `items` with `sep` in at most `max` characters; what does not fit becomes "…and N more". */
function joinLimited(items, sep, max, lang) {
  const all = items.join(sep);
  if (all.length <= max) return all;
  const shown = [];
  let size = 0;
  for (const item of items) {
    if (size + item.length + sep.length > max - 40) break; // room for the "…and N more" note
    shown.push(item);
    size += item.length + sep.length;
  }
  return [...shown, tr(S, lang, 'more', { count: items.length - shown.length })].join(sep);
}

/** A log entry: colour, title, time and, when known, the user as author with their ID in the footer. */
function logEmbed(color, title, user = null) {
  const embed = new EmbedBuilder().setColor(color).setTitle(title).setTimestamp();
  if (user) {
    embed.setFooter({ text: `ID: ${user.id}` });
    if (user.tag) embed.setAuthor({ name: user.tag, iconURL: user.displayAvatarURL() });
  }
  return embed;
}

/** True when entries for `guild` can be posted and `channelId` (if given) is not a staff log channel. */
function canLog(ctx, guild, channelId = null) {
  if (!ctx.isManagedGuild(guild) || !ctx.channel(guild, 'staff.serverlog')) return false;
  return !channelId || !LOG_CHANNELS.has(ctx.channelKeyOf(guild, channelId));
}

/** Messages of bots, webhooks and Discord itself ("pinned a message", "joined the server"…). */
const isAutomated = (message) => message.author.bot || !!message.webhookId || message.system;

/** Role mentions, highest role first, without @everyone. */
function roleMentions(roles, guild) {
  return [...roles.values()]
    .filter((role) => role.id !== guild.id)
    .sort((a, b) => b.position - a.position)
    .map((role) => `<@&${role.id}>`);
}

// ----------------------------------------------------------------------------- messages

async function onMessageDelete(ctx, message) {
  if (!ctx.config.logging?.messageDeletes || !message.inGuild()) return;
  const { guild } = message;
  if (!canLog(ctx, guild, message.channelId)) return;
  const lang = staffLang(ctx);

  // Not cached (sent before the bot started, or pushed out of its memory): only the place and time are known.
  if (message.partial) {
    const embed = logEmbed(COLORS.delete, tr(S, lang, 'deleted'))
      .setDescription(tr(S, lang, 'uncached'))
      .addFields(
        { name: tr(S, lang, 'channel'), value: `<#${message.channelId}>`, inline: true },
        { name: tr(S, lang, 'sent'), value: relativeTime(message.createdTimestamp), inline: true },
      );
    await sendLog(ctx, guild, 'serverlog', { embeds: [embed] });
    return;
  }
  if (isAutomated(message)) return;

  const { author } = message;
  const embed = logEmbed(COLORS.delete, tr(S, lang, 'deleted'), author).addFields(
    { name: tr(S, lang, 'author'), value: formatUser(author), inline: true },
    { name: tr(S, lang, 'channel'), value: `<#${message.channelId}>`, inline: true },
    { name: tr(S, lang, 'sent'), value: relativeTime(message.createdTimestamp), inline: true },
    { name: tr(S, lang, 'content'), value: formatContent(message.content, lang) },
  );
  if (message.attachments.size) {
    // Masked links: the file name stays readable even when the (long) CDN address is cut.
    const files = message.attachments.map((a) => `[${escapeMarkdown(a.name).replace(/[[\]]/g, '')}](${a.url})`);
    embed.addFields({ name: tr(S, lang, 'attachments'), value: joinLimited(files, '\n', 1024, lang) });
  }
  await sendLog(ctx, guild, 'serverlog', { embeds: [embed] });
}

async function onMessageBulkDelete(ctx, messages, channel) {
  if (!ctx.config.logging?.messageDeletes) return;
  const { guild } = channel;
  if (!canLog(ctx, guild, channel.id)) return;
  const lang = staffLang(ctx);

  // Whose messages they were, as far as the bot remembers them.
  const perAuthor = new Map();
  for (const message of messages.values()) {
    if (!message.partial) perAuthor.set(message.author.id, (perAuthor.get(message.author.id) ?? 0) + 1);
  }
  const embed = logEmbed(COLORS.delete, tr(S, lang, 'deletedBulk', { count: messages.size })).addFields({
    name: tr(S, lang, 'channel'),
    value: `<#${channel.id}>`,
    inline: true,
  });
  if (perAuthor.size) {
    const authors = [...perAuthor].sort((a, b) => b[1] - a[1]).map(([id, count]) => `<@${id}> × ${count}`);
    embed.addFields({ name: tr(S, lang, 'authors'), value: joinLimited(authors, '\n', 1024, lang), inline: true });
  }
  await sendLog(ctx, guild, 'serverlog', { embeds: [embed] });
}

async function onMessageUpdate(ctx, oldMessage, newMessage) {
  if (!ctx.config.logging?.messageEdits || !newMessage.inGuild()) return;
  // Only text changes that can be shown in full (Discord also sends updates when link previews load).
  if (oldMessage.partial || newMessage.partial || oldMessage.content === newMessage.content) return;
  if (isAutomated(newMessage)) return;
  const { guild, author } = newMessage;
  if (!canLog(ctx, guild, newMessage.channelId)) return;
  const lang = staffLang(ctx);

  const embed = logEmbed(COLORS.edit, tr(S, lang, 'edited'), author)
    .setDescription(`[${tr(S, lang, 'jump')}](${newMessage.url})`)
    .addFields(
      { name: tr(S, lang, 'author'), value: formatUser(author), inline: true },
      { name: tr(S, lang, 'channel'), value: `<#${newMessage.channelId}>`, inline: true },
      { name: tr(S, lang, 'before'), value: formatContent(oldMessage.content, lang) },
      { name: tr(S, lang, 'after'), value: formatContent(newMessage.content, lang) },
    );
  await sendLog(ctx, guild, 'serverlog', { embeds: [embed] });
}

// ----------------------------------------------------------------------------- members

async function onMemberAdd(ctx, member) {
  if (!ctx.config.logging?.joinsAndLeaves || !canLog(ctx, member.guild)) return;
  const lang = staffLang(ctx);
  const { user } = member;
  const created = user.createdTimestamp;
  const isNew = Date.now() - created < NEW_ACCOUNT_MS;

  const embed = logEmbed(COLORS.join, tr(S, lang, 'joined'), user)
    .setThumbnail(user.displayAvatarURL())
    .setDescription(`${formatUser(user)}${user.bot ? ' 🤖' : ''}`)
    .addFields(
      {
        name: tr(S, lang, 'accountCreated'),
        value: isNew ? `${relativeTime(created)}\n${tr(S, lang, 'newAccount')}` : relativeTime(created),
        inline: true,
      },
      { name: tr(S, lang, 'memberCount'), value: String(member.guild.memberCount), inline: true },
    );
  await sendLog(ctx, member.guild, 'serverlog', { embeds: [embed] });
}

async function onMemberRemove(ctx, member) {
  const { guild, user } = member;
  if (!ctx.config.logging?.joinsAndLeaves || !canLog(ctx, guild)) return;
  const lang = staffLang(ctx);

  // A member the bot had not cached comes without join date and roles.
  let roles = tr(S, lang, 'unknown');
  if (!member.partial) roles = joinLimited(roleMentions(member.roles.cache, guild), ' ', 1024, lang) || tr(S, lang, 'none');

  const embed = logEmbed(COLORS.leave, tr(S, lang, 'left'), user)
    .setThumbnail(user.displayAvatarURL())
    .setDescription(`${formatUser(user)}${user.bot ? ' 🤖' : ''}`)
    .addFields(
      {
        name: tr(S, lang, 'joinedAt'),
        value: member.joinedTimestamp ? relativeTime(member.joinedTimestamp) : tr(S, lang, 'unknown'),
        inline: true,
      },
      { name: tr(S, lang, 'memberCount'), value: String(guild.memberCount), inline: true },
      { name: tr(S, lang, 'roles'), value: roles },
    );
  await sendLog(ctx, guild, 'serverlog', { embeds: [embed] });
}

async function onMemberUpdate(ctx, oldMember, newMember) {
  // Without the previous state (member was not cached) there is nothing to compare with.
  if (!ctx.config.logging?.memberUpdates || oldMember.partial || !canLog(ctx, newMember.guild)) return;
  const { guild } = newMember;
  const lang = staffLang(ctx);
  const fields = [];

  if (oldMember.nickname !== newMember.nickname) {
    const nick = (name) => (name ? formatContent(name, lang, 100) : tr(S, lang, 'noNickname'));
    fields.push({ name: tr(S, lang, 'nickname'), value: `${nick(oldMember.nickname)} → ${nick(newMember.nickname)}` });
  }
  const added = newMember.roles.cache.filter((role) => !oldMember.roles.cache.has(role.id));
  const removed = oldMember.roles.cache.filter((role) => !newMember.roles.cache.has(role.id));
  if (added.size) {
    fields.push({ name: tr(S, lang, 'rolesAdded'), value: joinLimited(roleMentions(added, guild), ' ', 1024, lang) });
  }
  if (removed.size) {
    fields.push({ name: tr(S, lang, 'rolesRemoved'), value: joinLimited(roleMentions(removed, guild), ' ', 1024, lang) });
  }
  if (!fields.length) return; // something else changed (avatar, timeout, boost…)

  const embed = logEmbed(COLORS.member, tr(S, lang, 'updated'), newMember.user)
    .setDescription(formatUser(newMember.user))
    .addFields(fields);
  await sendLog(ctx, guild, 'serverlog', { embeds: [embed] });
}

// ----------------------------------------------------------------------------- bans

/**
 * The audit-log entry of `type` about `targetId` from the last few seconds, or null (not found, or the
 * bot may not read the audit log).
 */
async function findAuditEntry(ctx, guild, type, targetId) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await sleep(AUDIT_RETRY_MS);
    try {
      const logs = await guild.fetchAuditLogs({ type, limit: 5 });
      const entry = logs.entries.find(
        (e) => e.targetId === targetId && Date.now() - e.createdTimestamp < AUDIT_MATCH_MS,
      );
      if (entry) return entry;
    } catch (err) {
      ctx.log.warn(`[serverlog] Could not read the audit log of "${guild.name}" (needs View Audit Log): ${err.message}`);
      return null;
    }
  }
  return null;
}

async function onBan(ctx, ban, banned) {
  const { guild, user } = ban;
  if (!canLog(ctx, guild)) return;
  const type = banned ? AuditLogEvent.MemberBanAdd : AuditLogEvent.MemberBanRemove;
  const entry = await findAuditEntry(ctx, guild, type, user.id);
  // Made by the bot (a command, a tempban running out, warn thresholds): already a case in the mod-log.
  if (entry?.executorId === ctx.client.user.id) return;

  const lang = staffLang(ctx);
  const by = entry?.executorId ? formatUser(entry.executor ?? { id: entry.executorId }) : tr(S, lang, 'unknown');
  const reason = entry?.reason ?? ban.reason;
  const embed = logEmbed(banned ? COLORS.ban : COLORS.unban, tr(S, lang, banned ? 'banned' : 'unbanned'), user)
    .setDescription(formatUser(user))
    .addFields(
      { name: tr(S, lang, 'by'), value: by, inline: true },
      { name: tr(S, lang, 'reason'), value: reason ? formatContent(reason, lang) : tr(S, lang, 'noReason') },
    );
  await sendLog(ctx, guild, 'serverlog', { embeds: [embed] });
}

// ----------------------------------------------------------------------------- voice

async function onVoiceStateUpdate(ctx, oldState, newState) {
  const [from, to] = [oldState.channelId, newState.channelId];
  if (!ctx.config.logging?.voice || from === to) return; // mute, deafen, stream… are not logged
  const { guild } = newState;
  if (!canLog(ctx, guild)) return;
  const lang = staffLang(ctx);
  const user = (newState.member ?? oldState.member)?.user ?? { id: newState.id };

  const title = tr(S, lang, !from ? 'voiceJoined' : !to ? 'voiceLeft' : 'voiceMoved');
  const embed = logEmbed(COLORS.voice, title, user).setDescription(formatUser(user));
  if (from && to) {
    embed.addFields(
      { name: tr(S, lang, 'from'), value: `<#${from}>`, inline: true },
      { name: tr(S, lang, 'to'), value: `<#${to}>`, inline: true },
    );
  } else {
    embed.addFields({ name: tr(S, lang, 'channel'), value: `<#${from ?? to}>`, inline: true });
  }
  await sendLog(ctx, guild, 'serverlog', { embeds: [embed] });
}

// ----------------------------------------------------------------------------- module

export default {
  name: 'serverlog',

  init(ctx) {
    /** Listen to `event`; errors are logged, never thrown. */
    const on = (event, handler) => {
      ctx.client.on(event, async (...args) => {
        try {
          await handler(ctx, ...args);
        } catch (err) {
          ctx.log.error(`[serverlog] Could not log ${event}:`, err);
        }
      });
    };
    on(Events.MessageDelete, onMessageDelete);
    on(Events.MessageBulkDelete, onMessageBulkDelete);
    on(Events.MessageUpdate, onMessageUpdate);
    on(Events.GuildMemberAdd, onMemberAdd);
    on(Events.GuildMemberRemove, onMemberRemove);
    on(Events.GuildMemberUpdate, onMemberUpdate);
    on(Events.GuildBanAdd, (c, ban) => onBan(c, ban, true));
    on(Events.GuildBanRemove, (c, ban) => onBan(c, ban, false));
    on(Events.VoiceStateUpdate, onVoiceStateUpdate);
  },
};
