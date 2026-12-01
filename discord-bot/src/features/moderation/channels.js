/**
 * Channel commands: /purge, /slowmode, /lock, /unlock and /say.
 *
 * /purge never deletes pinned messages, the bot's own persistent posts (language and ticket panels, info
 * posts: the g.messages records of core/messages.js) or anything in the log channels (mod-log,
 * server-log, ticket-log: the record of what happens on the server).
 *
 * /lock denies @everyone the right to write (messages and threads). A role or a member whose overwrite in
 * that channel explicitly ALLOWS writing would still be able to write (an allow beats the @everyone deny),
 * so those allows are switched to deny as well — except for staff and the bot. The Moderator role gets an
 * allow so that staff can still talk, but only where moderators could write before the lock. What /lock
 * changes is written to g.meta.locks[channelId] BEFORE it is changed (so that /unlock can undo even a
 * lock that failed half-way):
 *   everyone:        { SendMessages: true | false | null, … }  @everyone's state before the lock
 *   moderator:       { SendMessages: … }                       the Moderator role's state before the lock
 *   moderatorWrites: boolean                                   moderators could write → allowed during the lock
 *   roles / members: { id: ['SendMessages', …] }               allows that were switched to deny
 * /unlock puts it all back: in channels created by /setup, @everyone and the Moderator role get what
 * config/layout.js says; in any other channel exactly what they had before the lock. Channels that are
 * read-only by design (layout `readonly`: rules, wipe, the language selector, staff logs…) are never
 * locked, and /unlock only undoes locks made with /lock.
 * (Records of older versions, { roles: [roleId…] }, are still understood.)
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
/** The log channels: /purge never deletes there. */
const LOG_CHANNEL_KEYS = new Set(['staff.modlog', 'staff.serverlog', 'staff.ticketlog']);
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
/** What /lock takes away: writing messages and writing in / creating threads. */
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

/** True for the mod-log, server-log and ticket-log channels (and threads in them). */
function isLogChannel(ctx, channel) {
  const ids = [channel.id, channel.isThread() ? channel.parentId : null].filter(Boolean);
  return ids.some((id) => LOG_CHANNEL_KEYS.has(ctx.channelKeyOf(channel.guild, id)));
}

/** Ids of the bot's persistent posts (panels, info posts): the message records of core/messages.js. */
function trackedMessageIds(ctx, guild) {
  const ids = new Set();
  for (const record of Object.values(ctx.store.guild(guild.id).messages ?? {})) {
    for (const id of record?.messageIds ?? []) ids.add(id);
  }
  return ids;
}

/**
 * Up to `amount` messages to delete, newest first, from before the command was used (so a public
 * "thinking…" reply is never among them). Pinned messages and the bot's persistent posts (`keep`) are
 * kept and counted. Without a filter only the last `amount` messages are looked at; with one, up to
 * PURGE_SCAN_PAGES pages.
 */
async function pickMessages(channel, before, { amount, userId, contains, keep }) {
  const filtered = Boolean(userId || contains);
  const needle = contains?.toLowerCase();
  const limit = filtered ? 100 : amount;
  const picked = [];
  let pinned = 0;
  let kept = 0;
  let cursor = before;
  for (let page = 0; page < (filtered ? PURGE_SCAN_PAGES : 1) && picked.length < amount; page++) {
    const batch = await channel.messages.fetch({ limit, before: cursor });
    const messages = [...batch.values()].sort((a, b) => compareIds(b.id, a.id));
    for (const message of messages) {
      if (picked.length >= amount) break;
      if (userId && message.author?.id !== userId) continue;
      if (needle && !message.content?.toLowerCase().includes(needle)) continue;
      if (message.pinned) pinned++;
      else if (keep.has(message.id)) kept++;
      else if (message.deletable) picked.push(message); // some system messages can't be deleted at all
    }
    if (batch.size < limit) break; // reached the start of the channel
    const oldest = messages[messages.length - 1];
    if (Date.now() - oldest.createdTimestamp > BULK_DELETE_MAX_AGE_MS) break; // everything further back is too old
    cursor = oldest.id;
  }
  return { picked, pinned, kept };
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
  // Not even for admins: the logs are the record of what staff did (an admin can still delete one entry by hand).
  if (isLogChannel(ctx, channel)) return refuse(interaction, tr(S, lang, 'purgeLogChannel'));
  const needed = [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.ReadMessageHistory,
    PermissionFlagsBits.ManageMessages,
  ];
  if (!botCan(channel, needed)) {
    return refuse(interaction, tr(S, lang, 'botNoChannelPermission', { channel: channelMention(channel) }));
  }

  await defer(ctx, interaction);
  const { picked, pinned, kept } = await pickMessages(channel, interaction.id, {
    amount,
    userId: user?.id,
    contains,
    keep: trackedMessageIds(ctx, guild),
  });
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
  if (kept) lines.push(tr(S, lang, 'purgeKept', { count: kept }));
  await respond(ctx, interaction, lines.join('\n'));
}

// ----------------------------------------------------------------------------- slowmode

function slowmodeLabel(seconds, lang) {
  return seconds ? formatDuration(seconds * 1000, lang) : tr(S, lang, 'off');
}

/** /slowmode seconds channel? */
export async function slowmode(ctx, interaction) {
  if (!(await requirePermission(ctx, interaction, PermissionFlagsBits.ModerateMembers))) return;
  const lang = ctx.interactionLang(interaction);
  const seconds = interaction.options.getInteger('seconds', true);
  const channel = targetChannel(interaction);
  if (!channel || !SLOWMODE_TYPES.has(channel.type)) return refuse(interaction, tr(S, lang, 'slowmodeBadChannel'));
  if (!memberCan(channel, interaction.member, PermissionFlagsBits.ViewChannel)) {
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

/** The current state of `names` in an overwrite (or none): { name: true | false | null }. */
function overwriteState(overwrite, names) {
  return Object.fromEntries(
    names.map((name) => {
      const bit = PermissionFlagsBits[name];
      return [name, overwrite?.allow.has(bit, false) ? true : overwrite?.deny.has(bit, false) ? false : null];
    }),
  );
}

/** The LOCK_PERMISSIONS that `bits` (a permission bitfield) contains. */
function lockPermissionsIn(bits) {
  return LOCK_PERMISSIONS.filter((name) => bits?.has(PermissionFlagsBits[name], false));
}

function everyoneDeniesSending(channel) {
  return channel.permissionOverwrites.cache.get(channel.guild.id)?.deny.has(PermissionFlagsBits.SendMessages) ?? false;
}

/** Who /lock leaves alone: admins (and roles with Administrator), moderators and the bot. */
function lockExemptions(ctx, guild) {
  const roleIds = new Set(
    [ctx.role(guild, 'admin')?.id, ctx.role(guild, 'moderator')?.id, guild.members.me?.roles.botRole?.id].filter(
      Boolean,
    ),
  );
  return {
    roleId: (id) => {
      if (roleIds.has(id)) return true;
      return guild.roles.cache.get(id)?.permissions.has(PermissionFlagsBits.Administrator) ?? false;
    },
    memberId: (id) => {
      if (id === ctx.client.user.id) return true;
      const member = guild.members.cache.get(id);
      return Boolean(member && ctx.isStaff(member));
    },
  };
}

/**
 * False only when nobody but staff can write in `channel` (messages or threads): no role (with @everyone)
 * and no member overwrite lets anyone see it, or none lets anyone write. A member's rights add up from
 * their roles, so whatever a member can do, one of their roles (or their own overwrite) grants; it may
 * say true where no single member has both, which only means locking a channel nobody could write in.
 */
function othersCanWrite(channel, exempt) {
  let canView = false;
  let canWrite = false;
  const add = (permissions) => {
    canView ||= permissions.has(PermissionFlagsBits.ViewChannel, false);
    canWrite ||= lockPermissionsIn(permissions).length > 0;
  };
  for (const role of channel.guild.roles.cache.values()) {
    if (!exempt.roleId(role.id)) add(channel.permissionsFor(role, false));
  }
  for (const overwrite of channel.permissionOverwrites.cache.values()) {
    if (overwrite.type === OverwriteType.Member && !exempt.memberId(overwrite.id)) add(overwrite.allow);
  }
  return canView && canWrite;
}

/**
 * Set some permissions of one overwrite (true = allow, false = deny, null = neutral). No request when
 * nothing changes; an overwrite left with nothing in it is deleted instead of kept empty.
 */
async function setOverwrite(channel, id, type, values, reason) {
  const existing = channel.permissionOverwrites.cache.get(id);
  const { allow, deny } = PermissionOverwrites.resolveOverwriteOptions(values, existing ?? {});
  const empty = !allow.bitfield && !deny.bitfield;
  if (existing ? existing.allow.equals(allow) && existing.deny.equals(deny) : empty) return;
  if (empty) await channel.permissionOverwrites.delete(id, reason);
  else await channel.permissionOverwrites.edit(id, values, { reason, type });
}

/** { name: value } for every name. */
const allTo = (names, value) => Object.fromEntries(names.map((name) => [name, value]));

/** [id, permissions] pairs of a record's roles / members (older records: a list of role ids, SendMessages). */
function switchedEntries(list) {
  if (Array.isArray(list)) return list.map((id) => [id, ['SendMessages']]);
  return Object.entries(list ?? {});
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
  if (!memberCan(channel, interaction.member, PermissionFlagsBits.ViewChannel)) {
    await refuse(interaction, tr(COMMON, lang, 'noPermission'));
    return null;
  }
  return channel;
}

/** /lock channel? reason? */
export async function lock(ctx, interaction) {
  if (!(await requirePermission(ctx, interaction, PermissionFlagsBits.ModerateMembers))) return;
  const lang = ctx.interactionLang(interaction);
  const channel = await lockableChannel(ctx, interaction, lang);
  if (!channel) return;
  const { guild } = interaction;
  const vars = { channel: channelMention(channel) };
  // Only the bot and admins post in read-only channels (rules, wipe, the language selector, staff logs):
  // there is nothing to lock, and the Moderator allow below would let moderators write there.
  if (planChannel(ctx, channel)?.readonly) return refuse(interaction, tr(S, lang, 'lockReadonly', vars));
  const reason = interaction.options.getString('reason');
  const locks = (ctx.store.guild(guild.id).meta.locks ??= {});
  const existing = locks[channel.id];
  // A record without the deny means the lock was undone by hand or only half applied: lock again.
  if (existing && everyoneDeniesSending(channel)) return refuse(interaction, tr(S, lang, 'alreadyLocked', vars));
  const exempt = lockExemptions(ctx, guild);
  if (!existing && !othersCanWrite(channel, exempt)) return refuse(interaction, tr(S, lang, 'lockNothing', vars));

  await defer(ctx, interaction);
  const audit = auditReason(interaction.user, reason);
  const moderator = ctx.role(guild, 'moderator');
  // Saved before anything changes, so that /unlock can undo even a lock that failed half-way. A second
  // attempt keeps what the first one saw before it changed anything.
  const record = (locks[channel.id] ??= {
    everyone: overwriteState(channel.permissionOverwrites.cache.get(guild.id), LOCK_PERMISSIONS),
    moderator: moderator ? overwriteState(channel.permissionOverwrites.cache.get(moderator.id), ['SendMessages']) : null,
    moderatorWrites: Boolean(moderator && channel.permissionsFor(moderator)?.has(PermissionFlagsBits.SendMessages)),
    roles: {},
    members: {},
  });
  if (Array.isArray(record.roles)) record.roles = Object.fromEntries(switchedEntries(record.roles));
  record.members ??= {};
  record.moderatorWrites ??= Boolean(
    moderator && channel.permissionsFor(moderator)?.has(PermissionFlagsBits.SendMessages),
  );
  ctx.store.save();

  // Roles and members (ticket authors, users added to a ticket…) whose own allow would beat the deny.
  for (const overwrite of [...channel.permissionOverwrites.cache.values()]) {
    if (overwrite.id === guild.id) continue;
    const isRole = overwrite.type === OverwriteType.Role;
    if (isRole ? exempt.roleId(overwrite.id) : exempt.memberId(overwrite.id)) continue;
    const allowed = lockPermissionsIn(overwrite.allow);
    if (!allowed.length) continue;
    const bucket = isRole ? record.roles : record.members;
    bucket[overwrite.id] = [...new Set([...(bucket[overwrite.id] ?? []), ...allowed])];
    ctx.store.save();
    await channel.permissionOverwrites.edit(overwrite.id, allTo(allowed, false), { reason: audit, type: overwrite.type });
  }
  await setOverwrite(channel, guild.id, OverwriteType.Role, allTo(LOCK_PERMISSIONS, false), audit);
  if (moderator && record.moderatorWrites) {
    await setOverwrite(channel, moderator.id, OverwriteType.Role, { SendMessages: true }, audit);
  }

  await postNotice(ctx, channel, 'noticeLocked', reason);
  const c = await createCase(ctx, guild, { type: 'lock', moderator: interaction.user, reason, channelId: channel.id });
  await respond(ctx, interaction, tr(S, lang, 'locked', { ...vars, case: c.id }));
}

/** /unlock channel? reason? */
export async function unlock(ctx, interaction) {
  if (!(await requirePermission(ctx, interaction, PermissionFlagsBits.ModerateMembers))) return;
  const lang = ctx.interactionLang(interaction);
  const channel = await lockableChannel(ctx, interaction, lang);
  if (!channel) return;
  const { guild } = interaction;
  const reason = interaction.options.getString('reason');
  const locks = ctx.store.guild(guild.id).meta.locks ?? {};
  const record = locks[channel.id];
  const plan = planChannel(ctx, channel);
  const vars = { channel: channelMention(channel) };
  if (!record) {
    // Not locked with /lock: a channel members can write in, one that is read-only by design, or one
    // closed by hand in its settings (which /unlock leaves alone).
    if (plan?.readonly) return refuse(interaction, tr(S, lang, 'readonlyChannel', vars));
    if (!everyoneDeniesSending(channel)) return refuse(interaction, tr(S, lang, 'notLocked', vars));
    return refuse(interaction, tr(S, lang, 'notLockedByBot', vars));
  }

  await defer(ctx, interaction);
  const audit = auditReason(interaction.user, reason);
  // @everyone: what the layout says in channels created by /setup, else what it had before the lock
  // (records of older versions have no snapshot: neutral).
  const everyone = plan ? planState(plan, 'everyone', LOCK_PERMISSIONS) : (record.everyone ?? allTo(LOCK_PERMISSIONS, null));
  await setOverwrite(channel, guild.id, OverwriteType.Role, everyone, audit);
  for (const [roleId, names] of switchedEntries(record.roles)) {
    // Skip roles (or their overwrites) that were deleted in the meantime.
    if (!guild.roles.cache.has(roleId) || !channel.permissionOverwrites.cache.has(roleId)) continue;
    await setOverwrite(channel, roleId, OverwriteType.Role, allTo(names, true), audit);
  }
  for (const [userId, names] of switchedEntries(record.members)) {
    if (!channel.permissionOverwrites.cache.has(userId)) continue; // e.g. removed from the ticket meanwhile
    await setOverwrite(channel, userId, OverwriteType.Member, allTo(names, true), audit);
  }
  const moderator = ctx.role(guild, 'moderator');
  // Older records have no moderatorWrites: their /lock always gave the Moderator role an allow.
  if (moderator && (plan || record.moderatorWrites !== false)) {
    const state = plan ? planState(plan, 'moderator', ['SendMessages']) : (record.moderator ?? { SendMessages: null });
    await setOverwrite(channel, moderator.id, OverwriteType.Role, state, audit);
  }
  delete locks[channel.id];
  ctx.store.save();

  await postNotice(ctx, channel, 'noticeUnlocked', reason);
  const c = await createCase(ctx, guild, {
    type: 'unlock',
    moderator: interaction.user,
    reason,
    channelId: channel.id,
  });
  await respond(ctx, interaction, tr(S, lang, 'unlocked', { ...vars, case: c.id }));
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

/**
 * /say message channel? — post as the bot. Admins only (like /wipe): the bot can post anywhere, read-only
 * channels included. A literal \n becomes a new line; nobody is pinged.
 */
export async function say(ctx, interaction) {
  const lang = ctx.interactionLang(interaction);
  if (!ctx.isAdmin(interaction.member)) return refuse(interaction, tr(COMMON, lang, 'noPermission'));
  const content = interaction.options.getString('message', true).replace(/\\n/g, '\n');
  const channel = targetChannel(interaction);
  if (!channel?.isSendable()) return refuse(interaction, tr(S, lang, 'sayBadChannel'));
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
