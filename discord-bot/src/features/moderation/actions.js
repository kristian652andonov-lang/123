/**
 * Reusable moderation actions (used by slash commands, automod and warn thresholds).
 * Every action performs the Discord action, DMs the member (before kick/ban, after a timeout),
 * records a case (posted to mod-log) and returns it. Errors from Discord are thrown.
 *
 * `moderator` is a discord.js User (interaction.user, or ctx.client.user for automatic actions).
 *
 * `reason` is either a plain string (the same text everywhere) or a localized pair
 * `{ staff: '…', member: '…' }`: the case, the mod-log and Discord's audit log use `staff`
 * (config.staffLanguage), the member's DM uses `member` (the member's language). Build pairs with
 * localizedReason().
 */
import { tr } from '../../core/i18n.js';
import { MAX_TIMEOUT_MS, parseDuration } from '../../core/duration.js';
import { truncate } from '../../core/util.js';
import { activeWarnings, createCase, notifyUser } from './cases.js';

const S = {
  en: { autoReason: 'Automatic punishment: {count} active warnings' },
  ru: { autoReason: 'Автоматическое наказание: активных предупреждений — {count}' },
};

/** The text of `reason` for 'staff' (case, logs, audit log) or 'member' (DM). */
export function reasonFor(reason, audience) {
  if (reason && typeof reason === 'object') return reason[audience] ?? reason.staff ?? reason.member ?? null;
  return reason ?? null;
}

/**
 * A localized reason pair from a module dictionary: staff text in config.staffLanguage, member text
 * in the member's language (falls back to the staff language).
 */
export function localizedReason(ctx, member, dict, key, vars = {}) {
  const staffLang = ctx.config.staffLanguage ?? 'en';
  const memberLang = (member && ctx.memberLang(member)) || staffLang;
  return { staff: tr(dict, staffLang, key, vars), member: tr(dict, memberLang, key, vars) };
}

/** Text for Discord's audit log: "moderator: reason" (max 512 chars). */
export function auditReason(moderator, reason) {
  return truncate(`${moderator?.tag ?? moderator?.username ?? 'bot'}: ${reasonFor(reason, 'staff') || '-'}`, 512);
}

/**
 * Time a member out (mute) for `ms` (capped at 28 days). Unlike kick/ban, the DM is sent AFTER the
 * timeout succeeded: the member stays on the server (so the DM still arrives), and a timeout that
 * Discord refuses must not produce a "you have been muted" message.
 *
 * With `extendOnly` (automatic punishments) a member who is already muted for at least as long is
 * left alone — an automatic 1-hour mute must never shorten a 7-day mute given by staff. Returns null
 * in that case (no case is recorded).
 */
export async function timeoutMember(ctx, guild, member, ms, moderator, reason, { notify = true, extendOnly = false } = {}) {
  const durationMs = Math.min(ms, MAX_TIMEOUT_MS);
  if (extendOnly) {
    const until = member.communicationDisabledUntilTimestamp;
    if (until && until >= Date.now() + durationMs) return null;
  }
  await member.timeout(durationMs, auditReason(moderator, reason));
  if (notify) await notifyUser(ctx, guild, member.user, { type: 'mute', reason: reasonFor(reason, 'member'), durationMs, moderator });
  return createCase(ctx, guild, {
    type: 'mute',
    target: member.user,
    moderator,
    reason: reasonFor(reason, 'staff'),
    durationMs,
    expiresAt: Date.now() + durationMs,
  });
}

/** Kick a member. */
export async function kickMember(ctx, guild, member, moderator, reason, { notify = true } = {}) {
  if (notify) await notifyUser(ctx, guild, member.user, { type: 'kick', reason: reasonFor(reason, 'member'), moderator });
  await member.kick(auditReason(moderator, reason));
  return createCase(ctx, guild, { type: 'kick', target: member.user, moderator, reason: reasonFor(reason, 'staff') });
}

/**
 * Ban a user (member or not). With durationMs → temporary ban, lifted automatically by the
 * moderation module's scheduler (store: guild.tempbans[userId] = { until, caseId }).
 */
export async function banUser(ctx, guild, user, moderator, reason, { durationMs = null, deleteMessageSeconds = 0, notify = true } = {}) {
  const type = durationMs ? 'tempban' : 'ban';
  if (notify) await notifyUser(ctx, guild, user, { type, reason: reasonFor(reason, 'member'), durationMs, moderator });
  await guild.members.ban(user.id, { reason: auditReason(moderator, reason), deleteMessageSeconds });
  const expiresAt = durationMs ? Date.now() + durationMs : null;
  const c = await createCase(ctx, guild, { type, target: user, moderator, reason: reasonFor(reason, 'staff'), durationMs, expiresAt });
  const g = ctx.store.guild(guild.id);
  if (durationMs) g.tempbans[user.id] = { until: expiresAt, caseId: c.id };
  else delete g.tempbans[user.id];
  ctx.store.save();
  return c;
}

// Warnings for the same member are processed one after another: each one then sees the count
// right after its own case, so a threshold is never skipped or applied twice when two warnings
// arrive at once (e.g. automod on two quick messages, or two moderators).
const warnQueues = new Map();

/**
 * Warn a member, then apply config.moderation.warnThresholds.
 * @returns {Promise<{ case: object, count: number, auto: null | { action: string, case: object } }>}
 */
export function warnMember(ctx, guild, member, moderator, reason) {
  const key = `${guild.id}:${member.id}`;
  const run = (warnQueues.get(key) ?? Promise.resolve()).then(() => warnNow(ctx, guild, member, moderator, reason));
  const tail = run.catch(() => {});
  warnQueues.set(key, tail);
  tail.then(() => {
    if (warnQueues.get(key) === tail) warnQueues.delete(key);
  });
  return run;
}

async function warnNow(ctx, guild, member, moderator, reason) {
  const c = await createCase(ctx, guild, { type: 'warn', target: member.user, moderator, reason: reasonFor(reason, 'staff') });
  const count = activeWarnings(ctx, guild.id, member.id).length;
  await notifyUser(ctx, guild, member.user, { type: 'warn', reason: reasonFor(reason, 'member'), moderator, warnCount: count });
  const auto = await applyWarnThresholds(ctx, guild, member, count);
  return { case: c, count, auto };
}

/**
 * If a threshold matches `count` exactly, punish automatically (moderator = the bot).
 * Never throws; returns null when nothing happened.
 */
export async function applyWarnThresholds(ctx, guild, member, count) {
  const rules = (ctx.config.moderation?.warnThresholds ?? []).filter((t) => t.warns === count);
  if (!rules.length) return null;
  const rule = rules[rules.length - 1];
  const bot = ctx.client.user;
  const reason = localizedReason(ctx, member, S, 'autoReason', { count });
  try {
    if (rule.action === 'mute') {
      const ms = parseDuration(rule.duration);
      if (ms && member.moderatable) {
        const c = await timeoutMember(ctx, guild, member, ms, bot, reason, { extendOnly: true });
        return c ? { action: 'mute', case: c } : null;
      }
    } else if (rule.action === 'kick' && member.kickable) {
      return { action: 'kick', case: await kickMember(ctx, guild, member, bot, reason) };
    } else if (rule.action === 'ban' && member.bannable) {
      return { action: 'ban', case: await banUser(ctx, guild, member.user, bot, reason) };
    }
  } catch (err) {
    ctx.log.warn(`Automatic ${rule.action} for ${member.user.tag} failed: ${err.message}`);
  }
  return null;
}
