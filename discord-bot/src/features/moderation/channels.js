/**
 * Channel commands: /purge, /slowmode, /lock, /unlock and /say.
 *
 * /lock denies @everyone the right to write (messages and threads). A role whose overwrite in that
 * channel explicitly ALLOWS sending would still be able to write (a role allow beats the @everyone
 * deny), so such roles are switched to deny and remembered in g.meta.locks[channelId] = { roles };
 * the Moderator role gets an allow so that staff can still talk. /unlock undoes all of it: in channels
 * created by /setup, @everyone gets back what config/layout.js says (read-only channels stay
 * read-only); in other channels those rights go back to neutral.
 */
import {
  ChannelType,
  EmbedBuilder,
  OverwriteType,
  PermissionFlagsBits,
  PermissionOverwrites,
  RESTJSONErrorCodes,
} from 'discord.js';
import { COMMON, LANGS, tr } from '../../core/i18n.js';
import { formatDuration } from '../../core/duration.js';
import { discordCode, truncate } from '../../core/util.js';
import { auditReason } from './actions.js';
import { createCase } from './cases.js';
import { LOCKABLE_TYPES } from './commands.js';
import {
  NO_MENTIONS,
  defer,
  isPermissionError,
  mono,
  refuse,
  requirePermission,
  respond,
  staffLang,
} from './shared.js';
import { S } from './strings.js';

/** With a user/text filter, /purge looks through up to this many pages of 100 messages. */
const PURGE_SCAN_PAGES = 5;
/** Discord only bulk-deletes messages younger than 14 days (one minute of margin for slow requests). */
const BULK_DELETE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000 - 60_000;
/** Channels that have a slowmode setting. */
const SLOWMODE_TYPES = new Set([
  ChannelType.GuildText,
  ChannelType.GuildVoice,
  ChannelType.GuildStageVoice,
  ChannelType.GuildForum,
  ChannelType.GuildMedia,
  ChannelType.PublicThread,
  ChannelType.PrivateThread,
  ChannelType.AnnouncementThread,
]);
const LOCKABLE = new Set(LOCKABLE_TYPES);
/** What /lock takes away from @everyone. */
const LOCK_PERMISSIONS = ['SendMessages', 'SendMessagesInThreads', 'CreatePublicThreads', 'CreatePrivateThreads'];

const channelMention = (channel) => `<#${channel.id}>`;

/** True if `member` has `permission` in `channel` (staff may be limited per channel). */
function memberCan(channel, member, permission) {
  return channel.permissionsFor(member)?.has(permission) ?? false;
}

/** True if the bot has all `permissions` in `channel` (unknown → let Discord decide). */
function botCan(channel, permissions) {
  const me = channel.guild.members.me;
  return !me || (channel.permissionsFor(me)?.has(permissions) ?? false);
}

/** The `channel` option, else the channel the command was used in (null if not cached). */
function targetChannel(interaction) {
  return interaction.options.getChannel('channel') ?? interaction.channel;
}

// ----------------------------------------------------------------------------- purge

/** Compare two snowflakes (ids grow with time). */
function compareIds(a, b) {
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * Up to `amount` messages to delete, newest first, from before the command was used (so a public
 * "thinking…" reply is never among them). Pinned messages are kept and counted.
 * Without a filter only the last `amount` messages are looked at; with one, up to PURGE_SCAN_PAGES pages.
 */
async function pickMessages(channel, before, { amount, userId, contains }) {
  const filtered = Boolean(userId || contains);
  const needle = contains?.toLowerCase();
  const limit = filtered ? 100 : amount;
  const picked = [];
  let pinned = 0;
  let cursor = before;
  for (let page = 0; page < (filtered ? PURGE_SCAN_PAGES : 1) && picked.length < amount; page++) {
    const batch = await channel.messages.fetch({ limit, before: cursor });
    const messages = [...batch.values()].sort((a, b) => compareIds(b.id, a.id));
    for (const message of messages) {
      if (picked.length >= amount) break;
      if (userId && message.author?.id !== userId) continue;
      if (needle && !message.content?.toLowerCase().includes(needle)) continue;
      if (message.pinned) pinned++;
      else if (message.deletable) picked.push(message); // some system messages can't be deleted at all
    }
    if (batch.size < limit) break; // reached the start of the channel
    const oldest = messages[messages.length - 1];
    if (Date.now() - oldest.createdTimestamp > BULK_DELETE_MAX_AGE_MS) break; // everything further back is too old
    cursor = oldest.id;
  }
  return { picked, pinned };
}

/** /purge amount user? contains? — bulk-delete recent messages in this channel. */
export async function purge(ctx, interaction) {
  if (!(await requirePermission(ctx, interaction, PermissionFlagsBits.ManageMessages))) return;
  const lang = ctx.interactionLang(interaction);
  const { guild, channel } = interaction;
  const amount = interaction.options.getInteger('amount', true);
  const user = interaction.options.getUser('user');
  const contains = interaction.options.getString('contains');
  if (typeof channel?.bulkDelete !== 'function') return refuse(interaction, tr(S, lang, 'purgeBadChannel'));
  const needed = [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.ReadMessageHistory,
    PermissionFlagsBits.ManageMessages,
  ];
  if (!botCan(channel, needed)) {
    return refuse(interaction, tr(S, lang, 'botNoChannelPermission', { channel: channelMention(channel) }));
  }

  await defer(ctx, interaction);
  const { picked, pinned } = await pickMessages(channel, interaction.id, { amount, userId: user?.id, contains });
  const cutoff = Date.now() - BULK_DELETE_MAX_AGE_MS;
  const fresh = picked.filter((m) => m.createdTimestamp > cutoff);
  const tooOld = picked.length - fresh.length;
  let deleted = 0;
  if (fresh.length) {
    try {
      deleted = (await channel.bulkDelete(fresh, true)).size;
    } catch (err) {
      // A single message is deleted on its own; it may have been deleted meanwhile (e.g. by automod).
      if (discordCode(err) !== RESTJSONErrorCodes.UnknownMessage) throw err;
    }
  }

  const lines = [];
  if (deleted) {
    const sl = staffLang(ctx);
    const details = [tr(S, sl, 'purgeDetails', { count: deleted })];
    if (user) details.push(tr(S, sl, 'purgeFromUser', { user: user.tag }));
    if (contains) details.push(tr(S, sl, 'purgeContaining', { text: mono(contains) }));
    const c = await createCase(ctx, guild, {
      type: 'purge',
      target: user,
      moderator: interaction.user,
      channelId: channel.id,
      details: details.join(', '),
    });
    lines.push(tr(S, lang, 'purged', { count: deleted, case: c.id }));
  } else {
    lines.push(tr(S, lang, 'purgeNothing'));
  }
  if (tooOld) lines.push(tr(S, lang, 'purgeTooOld', { count: tooOld }));
  if (pinned) lines.push(tr(S, lang, 'purgePinned', { count: pinned }));
  await respond(ctx, interaction, lines.join('\n'));
}

// ----------------------------------------------------------------------------- slowmode

function slowmodeLabel(seconds, lang) {
  return seconds ? formatDuration(seconds * 1000, lang) : tr(S, lang, 'off');
}

/** /slowmode seconds channel? */
export async function slowmode(ctx, interaction) {
  if (!(await requirePermission(ctx, interaction, PermissionFlagsBits.ManageChannels))) return;
  const lang = ctx.interactionLang(interaction);
  const seconds = interaction.options.getInteger('seconds', true);
  const channel = targetChannel(interaction);
  if (!channel || !SLOWMODE_TYPES.has(channel.type)) return refuse(interaction, tr(S, lang, 'slowmodeBadChannel'));
  if (!memberCan(channel, interaction.member, PermissionFlagsBits.ManageChannels)) {
    return refuse(interaction, tr(COMMON, lang, 'noPermission'));
  }
  const previous = channel.rateLimitPerUser ?? 0;
  if (previous === seconds) {
    return refuse(interaction, tr(S, lang, 'slowmodeSame', { channel: channelMention(channel) }));
  }

  await defer(ctx, interaction);
  await channel.setRateLimitPerUser(seconds, auditReason(interaction.user, null));
  const sl = staffLang(ctx);
  const c = await createCase(ctx, interaction.guild, {
    type: 'slowmode',
    moderator: interaction.user,
    channelId: channel.id,
    details: tr(S, sl, 'slowmodeDetails', { from: slowmodeLabel(previous, sl), to: slowmodeLabel(seconds, sl) }),
  });
  const vars = { channel: channelMention(channel), case: c.id };
  const text = seconds
    ? tr(S, lang, 'slowmodeSet', { ...vars, duration: slowmodeLabel(seconds, lang) })
    : tr(S, lang, 'slowmodeOff', vars);
  await respond(ctx, interaction, text);
}

// ----------------------------------------------------------------------------- lock / unlock

/** The layout plan entry of a channel created by /setup, or null. */
function planChannel(ctx, channel) {
  const key = ctx.channelKeyOf(channel.guild, channel.id);
  return key ? (ctx.plan.channels.find((c) => c.key === key) ?? null) : null;
}

/** What the layout says about `names` for one overwrite target: { name: true | false | null }. */
function planState(plan, target, names) {
  const overwrite = plan?.overwrites.find((o) => o.target === target);
  return Object.fromEntries(
    names.map((name) => [name, overwrite?.allow.includes(name) ? true : overwrite?.deny.includes(name) ? false : null]),
  );
}

function everyoneDeniesSending(channel) {
  return channel.permissionOverwrites.cache.get(channel.guild.id)?.deny.has(PermissionFlagsBits.SendMessages) ?? false;
}

/**
 * Set some permissions of a role's overwrite (true = allow, false = deny, null = neutral). No request
 * when nothing changes; an overwrite left with nothing in it is deleted instead of kept empty.
 */
async function setRoleOverwrite(channel, roleId, values, reason) {
  const existing = channel.permissionOverwrites.cache.get(roleId);
  const { allow, deny } = PermissionOverwrites.resolveOverwriteOptions(values, existing ?? {});
  const empty = !allow.bitfield && !deny.bitfield;
  if (existing ? existing.allow.equals(allow) && existing.deny.equals(deny) : empty) return;
  if (empty) await channel.permissionOverwrites.delete(roleId, reason);
  else await channel.permissionOverwrites.edit(roleId, values, { reason, type: OverwriteType.Role });
}

/** Short notice in the channel itself: in its language (ru.* / en.* channels), else in both. */
async function postNotice(ctx, channel, key, reason) {
  if (!channel.isTextBased()) return; // forums have no messages of their own
  const prefix = ctx.channelKeyOf(channel.guild, channel.id)?.split('.')[0];
  const langs = LANGS.includes(prefix) ? [prefix] : LANGS;
  const text = langs
    .map((lang) => (reason ? `${tr(S, lang, key)}\n${tr(S, lang, 'noticeReason', { reason })}` : tr(S, lang, key)))
    .join('\n\n');
  try {
    await channel.send({
      embeds: [new EmbedBuilder().setColor(ctx.brandColor()).setDescription(truncate(text, 4096))],
      allowedMentions: NO_MENTIONS,
    });
  } catch (err) {
    ctx.log.warn(`[moderation] Could not post the notice in #${channel.name}: ${err.message}`);
  }
}

/** Shared checks of /lock and /unlock. Returns the channel, or null after replying. */
async function lockableChannel(ctx, interaction, lang) {
  const channel = targetChannel(interaction);
  if (!channel || !LOCKABLE.has(channel.type)) {
    await refuse(interaction, tr(S, lang, 'lockBadChannel'));
    return null;
  }
  if (!memberCan(channel, interaction.member, PermissionFlagsBits.ManageChannels)) {
    await refuse(interaction, tr(COMMON, lang, 'noPermission'));
    return null;
  }
  return channel;
}

/** /lock channel? reason? */
export async function lock(ctx, interaction) {
  if (!(await requirePermission(ctx, interaction, PermissionFlagsBits.ManageChannels))) return;
  const lang = ctx.interactionLang(interaction);
  const channel = await lockableChannel(ctx, interaction, lang);
  if (!channel) return;
  const { guild } = interaction;
  const reason = interaction.options.getString('reason');
  const locks = (ctx.store.guild(guild.id).meta.locks ??= {});
  // A record without the deny means the lock was undone by hand or only half applied: lock again.
  if (locks[channel.id] && everyoneDeniesSending(channel)) {
    return refuse(interaction, tr(S, lang, 'alreadyLocked', { channel: channelMention(channel) }));
  }

  await defer(ctx, interaction);
  const audit = auditReason(interaction.user, reason);
  // Saved before anything changes and updated role by role, so that /unlock can undo even a lock
  // that failed half-way (e.g. a missing permission).
  const record = (locks[channel.id] ??= { roles: [] });
  ctx.store.save();
  // Staff keep their rights, and so does the bot's own role (it must still post the notice).
  const keepRoles = new Set([
    ctx.role(guild, 'admin')?.id,
    ctx.role(guild, 'moderator')?.id,
    guild.members.me?.roles.botRole?.id,
  ]);
  const overwriteOptions = { reason: audit, type: OverwriteType.Role };
  for (const overwrite of [...channel.permissionOverwrites.cache.values()]) {
    if (overwrite.type !== OverwriteType.Role || overwrite.id === guild.id || keepRoles.has(overwrite.id)) continue;
    if (!overwrite.allow.has(PermissionFlagsBits.SendMessages)) continue;
    await channel.permissionOverwrites.edit(overwrite.id, { SendMessages: false }, overwriteOptions);
    if (!record.roles.includes(overwrite.id)) record.roles.push(overwrite.id);
    ctx.store.save();
  }
  await setRoleOverwrite(channel, guild.id, Object.fromEntries(LOCK_PERMISSIONS.map((p) => [p, false])), audit);
  const moderator = ctx.role(guild, 'moderator');
  if (moderator) await setRoleOverwrite(channel, moderator.id, { SendMessages: true }, audit);

  await postNotice(ctx, channel, 'noticeLocked', reason);
  const c = await createCase(ctx, guild, { type: 'lock', moderator: interaction.user, reason, channelId: channel.id });
  await respond(ctx, interaction, tr(S, lang, 'locked', { channel: channelMention(channel), case: c.id }));
}

/** /unlock channel? reason? */
export async function unlock(ctx, interaction) {
  if (!(await requirePermission(ctx, interaction, PermissionFlagsBits.ManageChannels))) return;
  const lang = ctx.interactionLang(interaction);
  const channel = await lockableChannel(ctx, interaction, lang);
  if (!channel) return;
  const { guild } = interaction;
  const reason = interaction.options.getString('reason');
  const locks = ctx.store.guild(guild.id).meta.locks ?? {};
  const record = locks[channel.id];
  const plan = planChannel(ctx, channel);
  if (!record) {
    // No lock of ours: a channel members can write in, or one that is read-only by design.
    const vars = { channel: channelMention(channel) };
    if (!everyoneDeniesSending(channel)) return refuse(interaction, tr(S, lang, 'notLocked', vars));
    if (plan?.readonly) return refuse(interaction, tr(S, lang, 'readonlyChannel', vars));
  }

  await defer(ctx, interaction);
  const audit = auditReason(interaction.user, reason);
  const overwriteOptions = { reason: audit, type: OverwriteType.Role };
  await setRoleOverwrite(channel, guild.id, planState(plan, 'everyone', LOCK_PERMISSIONS), audit);
  for (const roleId of record?.roles ?? []) {
    // Skip roles (or their overwrites) that were deleted in the meantime.
    if (!guild.roles.cache.has(roleId) || !channel.permissionOverwrites.cache.has(roleId)) continue;
    await channel.permissionOverwrites.edit(roleId, { SendMessages: true }, overwriteOptions);
  }
  const moderator = ctx.role(guild, 'moderator');
  if (moderator) await setRoleOverwrite(channel, moderator.id, planState(plan, 'moderator', ['SendMessages']), audit);
  delete locks[channel.id];
  ctx.store.save();

  await postNotice(ctx, channel, 'noticeUnlocked', reason);
  const c = await createCase(ctx, guild, {
    type: 'unlock',
    moderator: interaction.user,
    reason,
    channelId: channel.id,
  });
  await respond(ctx, interaction, tr(S, lang, 'unlocked', { channel: channelMention(channel), case: c.id }));
}

/** channelDelete: forget the lock record of a deleted channel. */
export function forgetLock(ctx, channel) {
  try {
    if (!ctx.isManagedGuild(channel.guild)) return;
    const locks = ctx.store.guild(channel.guild.id).meta.locks;
    if (locks?.[channel.id]) {
      delete locks[channel.id];
      ctx.store.save();
    }
  } catch (err) {
    ctx.log.error('[moderation] channelDelete handler failed:', err);
  }
}

// ----------------------------------------------------------------------------- say

/** /say message channel? — post as the bot. A literal \n becomes a new line; nobody is pinged. */
export async function say(ctx, interaction) {
  if (!(await requirePermission(ctx, interaction, PermissionFlagsBits.ManageGuild))) return;
  const lang = ctx.interactionLang(interaction);
  const content = interaction.options.getString('message', true).replace(/\\n/g, '\n');
  const channel = targetChannel(interaction);
  if (!channel?.isSendable()) return refuse(interaction, tr(S, lang, 'sayBadChannel'));
  if (!memberCan(channel, interaction.member, PermissionFlagsBits.ViewChannel)) {
    return refuse(interaction, tr(S, lang, 'sayNoAccess'));
  }
  if (!content.trim()) return refuse(interaction, tr(S, lang, 'sayEmpty'));

  await defer(ctx, interaction, { alwaysPrivate: true });
  let message;
  try {
    message = await channel.send({ content, allowedMentions: NO_MENTIONS });
  } catch (err) {
    if (!isPermissionError(err)) throw err;
    return refuse(interaction, tr(S, lang, 'sayBadChannel'));
  }
  ctx.log.info(`[moderation] /say by ${interaction.user.tag} in #${channel.name}`);
  await respond(ctx, interaction, tr(S, lang, 'saySent', { channel: channelMention(channel), url: message.url }));
}
