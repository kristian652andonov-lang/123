/**
 * AutoMod: removes rule-breaking messages of members and, depending on the rule, warns or mutes them.
 *
 * Rules (config.automod; read for every message, so /refresh applies changes), checked in this order.
 * The first rule that matches decides, and a message is never acted on twice:
 *   blockedWords  a listed word or phrase, as a whole word, in any letter case
 *   antiInvite    an invite to another server. Links to this server are fine: the invite made by /setup,
 *                 the vanity URL, config.links.discord, or any invite Discord says leads here.
 *   massMention   more than maxMentions different members and roles mentioned in one message
 *   antiSpam      more than maxMessages messages within perSeconds seconds. The whole burst is removed,
 *                 and so is whatever the member sends during the next perSeconds seconds (messages that
 *                 were already on their way before the mute).
 * Edited messages are checked again for blocked words and invites.
 * Never checked: staff (ctx.isStaff), bots, webhooks, Discord's system messages, DMs, and the channels
 * listed in automod.exemptChannels (layout keys, threads included).
 *
 * Actions: 'delete' removes the message; 'warn' also gives a warning (config.moderation.warnThresholds
 * apply); 'mute' also times the member out for the rule's duration (10 minutes if not set). Each time a
 * notice mentioning the member appears in the channel for a few seconds (in the channel's language), and
 * an entry goes to the server log; warnings and mutes are also mod-log cases.
 */
import { EmbedBuilder, Events, RESTJSONErrorCodes } from 'discord.js';
import { formatDuration, parseDuration } from '../core/duration.js';
import { LANGS, tr } from '../core/i18n.js';
import { sendLog } from '../core/logs.js';
import { sendTemporary } from '../core/messages.js';
import { discordCode } from '../core/util.js';
import { timeoutMember, warnMember } from './moderation/actions.js';
import { formatContent, formatUser } from './serverlog.js';

/** How long a notice stays in the channel; also the minimum gap between two notices to one member in one channel. */
const NOTICE_MS = 6000;
/** Mute length when a 'mute' rule has no duration. */
const DEFAULT_MUTE_MS = 10 * 60 * 1000;
/** How often old in-memory state is dropped. */
const CLEANUP_MS = 60 * 1000;
/** How long a message that was acted on is remembered (so that it is never acted on twice). */
const HANDLED_MS = 2 * 60 * 1000;
/** How long an invite lookup is cached; lookups that failed for another reason than "unknown invite" sooner. */
const INVITE_CACHE_MS = 10 * 60 * 1000;
const INVITE_RETRY_MS = 60 * 1000;
/** Unknown invites looked up per message at most; a message with even more of them counts as advertising. */
const MAX_INVITE_LOOKUPS = 5;
/** Colour of automod's server-log entries (the same as automod cases). */
const LOG_COLOR = 0x8e24aa;

/**
 * Invite links: discord.gg/<code>, discord.gg/invite/<code>, discord.com/invite/<code>,
 * discordapp.com/invite/<code> and the dsc.gg/<name> shortener (group 1 is set only for dsc.gg).
 */
const INVITE_RE = /(?:discord(?:app)?\.com\/invite|discord\.gg(?:\/invite)?|(dsc\.gg))\/([\w-]{2,255})/gi;

const S = {
  en: {
    rule_blockedWords: 'blocked word',
    rule_antiInvite: 'invite to another server',
    rule_massMention: 'mass mention',
    rule_antiSpam: 'spam',
    // Reason of the warning / mute: mod-log case, audit log, DM to the member (member's language).
    reason: 'AutoMod: {rule}',
    // Notice in the channel (deleted after a few seconds).
    notice_blockedWords: '⛔ {user}, your message was removed because it contains a blocked word.',
    notice_antiInvite: '⛔ {user}, your message was removed: invites to other servers are not allowed here.',
    notice_massMention: '⛔ {user}, your message was removed: too many mentions in one message.',
    notice_antiSpam: '⛔ {user}, please slow down: your messages were removed as spam.',
    noticeWarn: 'You have received a warning.',
    noticeMute: 'You have been muted for {duration}.',
    // Server log (config.staffLanguage).
    logTitle: '🤖 AutoMod: {rule}',
    member: 'Member',
    channel: 'Channel',
    action: 'Action',
    details: 'Details',
    deleted: 'Message deleted',
    deletedMany: '{count} messages deleted',
    warned: 'Warning given (case #{id})',
    muted: 'Muted for {duration} (case #{id})',
    mentions: '{count} mentions',
    messages: '{count} messages in {seconds} s',
  },
  ru: {
    rule_blockedWords: 'запрещённое слово',
    rule_antiInvite: 'приглашение на другой сервер',
    rule_massMention: 'массовое упоминание',
    rule_antiSpam: 'спам',
    reason: 'Автомодерация: {rule}',
    notice_blockedWords: '⛔ {user}, ваше сообщение удалено: в нём есть запрещённое слово.',
    notice_antiInvite: '⛔ {user}, ваше сообщение удалено: приглашения на другие серверы здесь запрещены.',
    notice_massMention: '⛔ {user}, ваше сообщение удалено: в нём слишком много упоминаний.',
    notice_antiSpam: '⛔ {user}, пожалуйста, не спамьте: ваши сообщения удалены.',
    noticeWarn: 'Вам выдано предупреждение.',
    noticeMute: 'Вам выдан мут на {duration}.',
    logTitle: '🤖 Автомодерация: {rule}',
    member: 'Участник',
    channel: 'Канал',
    action: 'Действие',
    details: 'Подробности',
    deleted: 'Сообщение удалено',
    deletedMany: 'Удалено сообщений: {count}',
    warned: 'Выдано предупреждение (случай #{id})',
    muted: 'Мут на {duration} (случай #{id})',
    mentions: 'Упоминаний: {count}',
    messages: 'Сообщений: {count} за {seconds} сек.',
  },
};

// ----------------------------------------------------------------------------- in-memory state

/** Message id → when it was acted on. */
const handled = new Map();
/** 'guildId:userId' → { messages: [{ id, channelId, at }], quietUntil } (antiSpam). */
const spamState = new Map();
/** Invite code → { guildId: Promise<string|null>, expires }. */
const inviteCache = new Map();
/** 'channelId:userId' → when the last notice was posted. */
const lastNotice = new Map();
/** The blocked-words pattern and the word list it was built from. */
let wordsCache = { key: null, re: null };
let cleanupTimer = null;

const staffLang = (ctx) => ctx.config.staffLanguage ?? 'en';

/** The channel of `message` and, for a thread, its parent channel (layout keys belong to those). */
function channelIds(message) {
  const { channel } = message;
  return channel?.isThread() && channel.parentId ? [message.channelId, channel.parentId] : [message.channelId];
}

// ----------------------------------------------------------------------------- rules

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Pattern matching any of `words` (rebuilt only when the list changes), or null for an empty list. */
function blockedWordsPattern(words) {
  const list = (Array.isArray(words) ? words : [])
    .map((word) => String(word ?? '').normalize('NFKC').trim())
    .filter(Boolean);
  const key = JSON.stringify(list);
  if (wordsCache.key !== key) {
    // Whole words only: no letter, digit or "_" may touch the match ("ass" must not hit "class").
    // A space inside a phrase matches any run of whitespace.
    const body = list.map((word) => escapeRegExp(word).replace(/\s+/g, '\\s+')).join('|');
    const re = list.length ? new RegExp(`(?<![\\p{L}\\p{N}_])(?:${body})(?![\\p{L}\\p{N}_])`, 'iu') : null;
    wordsCache = { key, re };
  }
  return wordsCache.re;
}

/** Invite links in `text`, without repeats: [{ key: 'discord/<code>' | 'dsc.gg/<name>', code, text }]. */
function inviteLinks(text) {
  const links = new Map();
  for (const m of String(text).matchAll(INVITE_RE)) {
    const key = `${m[1] ? 'dsc.gg' : 'discord'}/${m[2]}`;
    links.set(key, { key, code: m[2], text: m[0] });
  }
  return [...links.values()];
}

/** Keys (lowercase) of the links known to lead to this server without asking Discord. */
function ownInviteKeys(ctx, guild) {
  const keys = new Set();
  const { invite } = ctx.store.guild(guild.id);
  if (invite) keys.add(`discord/${invite}`.toLowerCase());
  if (guild.vanityURLCode) keys.add(`discord/${guild.vanityURLCode}`.toLowerCase());
  for (const link of inviteLinks(ctx.config.links?.discord ?? '')) keys.add(link.key.toLowerCase());
  return keys;
}

/**
 * Id of the server an invite code leads to, or null (unknown or expired invite, group DM, failed
 * lookup). Cached; simultaneous lookups of one code share a single request.
 * @returns {Promise<string|null>}
 */
function inviteGuildId(ctx, code) {
  const cached = inviteCache.get(code);
  if (cached && cached.expires > Date.now()) return cached.guildId;
  const entry = { expires: Date.now() + INVITE_CACHE_MS, guildId: null };
  entry.guildId = ctx.client.fetchInvite(code).then(
    (invite) => invite.guild?.id ?? null,
    (err) => {
      // An unknown invite is a final answer; anything else (network, rate limit) is asked again sooner.
      if (discordCode(err) !== RESTJSONErrorCodes.UnknownInvite) {
        entry.expires = Date.now() + INVITE_RETRY_MS;
        ctx.log.debug(`[automod] Could not look up invite ${code}: ${err.message}`);
      }
      return null;
    },
  );
  inviteCache.set(code, entry);
  return entry.guildId;
}

/** The first link in `content` that leads to another server (e.g. 'discord.gg/abc'), or null. */
async function findForeignInvite(ctx, guild, content) {
  const links = inviteLinks(content);
  if (!links.length) return null;
  const own = ownInviteKeys(ctx, guild);
  let lookups = 0;
  for (const link of links) {
    if (own.has(link.key.toLowerCase())) continue;
    // dsc.gg names are not Discord invite codes, so they cannot be looked up.
    if (link.key.startsWith('dsc.gg/') || ++lookups > MAX_INVITE_LOOKUPS) return link.text;
    if ((await inviteGuildId(ctx, link.code)) !== guild.id) return link.text;
  }
  return null;
}

/** Different members and roles mentioned in the text of `message`. */
function mentionCount(message) {
  const users = new Set(message.mentions.users.keys());
  // A reply that pings its author lists that user too: only count it when it is also written in the text.
  const replied = message.mentions.repliedUser;
  if (replied && !new RegExp(`<@!?${replied.id}>`).test(message.content)) users.delete(replied.id);
  return users.size + message.mentions.roles.size;
}

/**
 * Add `message` to its author's recent messages. Returns the burst to remove (array of { id, channelId })
 * when it makes more than maxMessages within perSeconds, 'quiet' when it was sent within perSeconds after
 * a burst was punished (removed without a new action), else null.
 */
function trackSpam(cfg, message) {
  const key = `${message.guildId}:${message.author.id}`;
  const at = message.createdTimestamp;
  const windowMs = cfg.perSeconds * 1000;
  let state = spamState.get(key);
  if (!state) {
    state = { messages: [], quietUntil: 0 };
    spamState.set(key, state);
  }
  if (at < state.quietUntil) return 'quiet';
  state.messages = state.messages.filter((m) => at - m.at < windowMs);
  state.messages.push({ id: message.id, channelId: message.channelId, at });
  if (state.messages.length <= cfg.maxMessages) return null;
  const burst = state.messages;
  state.messages = [];
  state.quietUntil = at + windowMs;
  return burst;
}

/**
 * The first rule `message` breaks, or null. Result: { rule, word } | { rule, link } | { rule, count } |
 * { rule, burst, seconds } | { rule, quiet: true }. Edits are only checked for blocked words and invites.
 */
async function findViolation(ctx, message, edited) {
  const am = ctx.config.automod;
  const content = message.content ?? '';

  if (am.blockedWords?.enabled) {
    const word = blockedWordsPattern(am.blockedWords.words)?.exec(content.normalize('NFKC'))?.[0];
    if (word) return { rule: 'blockedWords', word };
  }
  if (am.antiInvite?.enabled) {
    const link = await findForeignInvite(ctx, message.guild, content);
    if (link) return { rule: 'antiInvite', link };
  }
  if (edited) return null;
  if (am.massMention?.enabled) {
    const count = mentionCount(message);
    if (count > (am.massMention.maxMentions ?? 5)) return { rule: 'massMention', count };
  }
  if (am.antiSpam?.enabled) {
    const burst = trackSpam(am.antiSpam, message);
    if (burst === 'quiet') return { rule: 'antiSpam', quiet: true };
    if (burst) return { rule: 'antiSpam', burst, seconds: am.antiSpam.perSeconds };
  }
  return null;
}

// ----------------------------------------------------------------------------- actions

/** Remember the messages of `hit` as handled. False if `message` was already acted on. */
function claim(message, hit) {
  if (handled.has(message.id)) return false;
  const now = Date.now();
  for (const id of hit.burst?.map((m) => m.id) ?? [message.id]) handled.set(id, now);
  return true;
}

function deleteFailed(ctx, err) {
  if (discordCode(err) === RESTJSONErrorCodes.UnknownMessage) return; // already gone
  ctx.log.warn(`[automod] Could not delete a message: ${err.message}`);
}

/** Delete the message, or every message of a spam burst (100 per request, per channel). */
async function removeMessages(ctx, message, burst) {
  if (!burst) {
    await message.delete().catch((err) => deleteFailed(ctx, err));
    return;
  }
  const perChannel = new Map();
  for (const m of burst) perChannel.set(m.channelId, [...(perChannel.get(m.channelId) ?? []), m.id]);
  for (const [channelId, ids] of perChannel) {
    const channel = message.guild.channels.cache.get(channelId);
    if (!channel?.isTextBased()) continue;
    for (let i = 0; i < ids.length; i += 100) {
      await channel.bulkDelete(ids.slice(i, i + 100), true).catch((err) => deleteFailed(ctx, err));
    }
  }
}

/**
 * The rule's action besides deleting. Returns what was done:
 * { action: 'delete' } | { action: 'warn', caseId } | { action: 'mute', caseId, durationMs }.
 */
async function punish(ctx, guild, member, rule) {
  const cfg = ctx.config.automod[rule] ?? {};
  const action = cfg.action ?? 'delete';
  if (!member || (action !== 'warn' && action !== 'mute')) return { action: 'delete' };

  const lang = ctx.memberLang(member) ?? staffLang(ctx);
  const reason = tr(S, lang, 'reason', { rule: tr(S, lang, `rule_${rule}`) });
  const bot = ctx.client.user;
  try {
    if (action === 'warn') {
      const result = await warnMember(ctx, guild, member, bot, reason);
      return { action: 'warn', caseId: result.case.id };
    }
    if (!member.moderatable) {
      ctx.log.warn(
        `[automod] Cannot mute ${member.user.tag}: I need the Timeout Members permission and a role above theirs.`,
      );
      return { action: 'delete' };
    }
    const c = await timeoutMember(ctx, guild, member, parseDuration(cfg.duration) ?? DEFAULT_MUTE_MS, bot, reason);
    return { action: 'mute', caseId: c.id, durationMs: c.durationMs };
  } catch (err) {
    ctx.log.warn(`[automod] Could not ${action} ${member.user.tag}: ${err.message}`);
    return { action: 'delete' };
  }
}

/** Language of a notice: the channel's language section (ru.* / en.*), else the member's language. */
function noticeLang(ctx, message, member) {
  for (const id of channelIds(message)) {
    const scope = ctx.channelKeyOf(message.guild, id)?.split('.')[0];
    if (LANGS.includes(scope)) return scope;
  }
  return ctx.memberLang(member) ?? 'en';
}

/** Self-deleting notice in the channel that mentions the member (at most one at a time per member and channel). */
async function postNotice(ctx, message, member, rule, outcome) {
  const key = `${message.channelId}:${message.author.id}`;
  const now = Date.now();
  if (!message.channel || now - (lastNotice.get(key) ?? 0) < NOTICE_MS) return;
  lastNotice.set(key, now);

  const lang = noticeLang(ctx, message, member);
  const parts = [tr(S, lang, `notice_${rule}`, { user: `<@${message.author.id}>` })];
  if (outcome.action === 'warn') parts.push(tr(S, lang, 'noticeWarn'));
  if (outcome.action === 'mute') {
    parts.push(tr(S, lang, 'noticeMute', { duration: formatDuration(outcome.durationMs, lang) }));
  }
  await sendTemporary(
    message.channel,
    { content: parts.join(' '), allowedMentions: { users: [message.author.id] } },
    NOTICE_MS,
  );
}

/** What triggered the rule, for the server log. */
function describe(hit, lang) {
  if (hit.word) return formatContent(hit.word, lang, 200);
  if (hit.link) return `\`${hit.link}\``;
  if (hit.burst) return tr(S, lang, 'messages', { count: hit.burst.length, seconds: hit.seconds });
  return tr(S, lang, 'mentions', { count: hit.count });
}

/** Compact server-log entry: rule, member, channel, what was done, and the message text. */
async function logViolation(ctx, message, hit, outcome) {
  const lang = staffLang(ctx);
  const { author } = message;
  const done = [hit.burst ? tr(S, lang, 'deletedMany', { count: hit.burst.length }) : tr(S, lang, 'deleted')];
  if (outcome.action === 'warn') done.push(tr(S, lang, 'warned', { id: outcome.caseId }));
  if (outcome.action === 'mute') {
    done.push(tr(S, lang, 'muted', { id: outcome.caseId, duration: formatDuration(outcome.durationMs, lang) }));
  }
  const embed = new EmbedBuilder()
    .setColor(LOG_COLOR)
    .setTitle(tr(S, lang, 'logTitle', { rule: tr(S, lang, `rule_${hit.rule}`) }))
    .setAuthor({ name: author.tag, iconURL: author.displayAvatarURL() })
    .setDescription(formatContent(message.content, lang))
    .addFields(
      { name: tr(S, lang, 'member'), value: formatUser(author), inline: true },
      { name: tr(S, lang, 'channel'), value: `<#${message.channelId}>`, inline: true },
      { name: tr(S, lang, 'action'), value: done.join('\n'), inline: true },
      { name: tr(S, lang, 'details'), value: describe(hit, lang), inline: true },
    )
    .setFooter({ text: `ID: ${author.id}` })
    .setTimestamp();
  await sendLog(ctx, message.guild, 'serverlog', { embeds: [embed] });
}

// ----------------------------------------------------------------------------- checking a message

/** The author as a member (fetched when not cached), or null when they already left the server. */
async function authorMember(message) {
  if (message.member) return message.member;
  try {
    return await message.guild.members.fetch(message.author.id);
  } catch (err) {
    const code = discordCode(err);
    if (code === RESTJSONErrorCodes.UnknownMember || code === RESTJSONErrorCodes.UnknownUser) return null;
    throw err; // could not tell whether the author is staff: leave the message alone
  }
}

/** Check a new (edited = false) or edited message and act on it. */
async function moderate(ctx, message, edited) {
  const am = ctx.config.automod;
  if (!am?.enabled || !message.inGuild() || !ctx.isManagedGuild(message.guild)) return;
  if (message.author.bot || message.webhookId || message.system) return;
  const exempt = Array.isArray(am.exemptChannels) ? am.exemptChannels : [];
  if (exempt.length && channelIds(message).some((id) => exempt.includes(ctx.channelKeyOf(message.guild, id)))) return;
  const member = await authorMember(message);
  if (member && ctx.isStaff(member)) return;

  const hit = await findViolation(ctx, message, edited);
  if (!hit || !claim(message, hit)) return;
  await removeMessages(ctx, message, hit.burst);
  if (hit.quiet) return; // the burst it belongs to was already punished and reported

  const outcome = await punish(ctx, message.guild, member, hit.rule);
  await postNotice(ctx, message, member, hit.rule, outcome);
  await logViolation(ctx, message, hit, outcome);
}

/** Drop state that is no longer needed: old spam windows, handled ids, notice times, expired lookups. */
function cleanup(ctx) {
  const now = Date.now();
  const spamWindowMs = Math.max((ctx.config.automod?.antiSpam?.perSeconds ?? 0) * 1000, CLEANUP_MS);
  for (const [key, state] of spamState) {
    if (now >= state.quietUntil && state.messages.every((m) => now - m.at > spamWindowMs)) spamState.delete(key);
  }
  for (const [id, at] of handled) if (now - at > HANDLED_MS) handled.delete(id);
  for (const [key, at] of lastNotice) if (now - at > NOTICE_MS) lastNotice.delete(key);
  for (const [code, entry] of inviteCache) if (entry.expires <= now) inviteCache.delete(code);
}

// ----------------------------------------------------------------------------- module

export default {
  name: 'automod',

  init(ctx) {
    ctx.client.on(Events.MessageCreate, async (message) => {
      try {
        await moderate(ctx, message, false);
      } catch (err) {
        ctx.log.error('[automod] Could not check a message:', err);
      }
    });

    ctx.client.on(Events.MessageUpdate, async (oldMessage, newMessage) => {
      try {
        if (!ctx.config.automod?.enabled || !newMessage.inGuild()) return;
        // Only text changes matter (Discord also sends updates when link previews load).
        if (!oldMessage.partial && oldMessage.content === newMessage.content) return;
        await moderate(ctx, newMessage.partial ? await newMessage.fetch() : newMessage, true);
      } catch (err) {
        if (discordCode(err) === RESTJSONErrorCodes.UnknownMessage) return; // deleted in the meantime
        ctx.log.error('[automod] Could not check an edited message:', err);
      }
    });

    if (!cleanupTimer) {
      cleanupTimer = setInterval(() => cleanup(ctx), CLEANUP_MS);
      cleanupTimer.unref();
    }
  },
};
