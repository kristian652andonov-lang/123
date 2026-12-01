/**
 * Reusable moderation actions (used by slash commands, automod and warn thresholds).
 * Every action: DMs the member first (if enabled), performs the Discord action,
 * records a case (posted to mod-log) and returns it. Errors from Discord are thrown.
 *
 * `moderator` is a discord.js User (interaction.user, or ctx.client.user for automatic actions).
 */
import { tr } from '../../core/i18n.js';
import { MAX_TIMEOUT_MS, parseDuration } from '../../core/duration.js';
import { truncate } from '../../core/util.js';
import { activeWarnings, createCase, notifyUser } from './cases.js';

const S = {
  en: { autoReason: 'Automatic punishment: {count} active warnings' },
  ru: { autoReason: 'Автоматическое наказание: активных предупреждений — {count}' },
};

/** Text for Discord's audit log: "moderator: reason" (max 512 chars). */
export function auditReason(moderator, reason) {
  return truncate(`${moderator?.tag ?? moderator?.username ?? 'bot'}: ${reason || '-'}`, 512);
}

/**
 * Time a member out (mute) for `ms` (capped at 28 days). Unlike kick/ban, the DM is sent AFTER the
 * timeout succeeded: the member stays on the server (so the DM still arrives), and a timeout that
 * Discord refuses must not produce a "you have been muted" message.
 */
export async function timeoutMember(ctx, guild, member, ms, moderator, reason, { notify = true } = {}) {
  const durationMs = Math.min(ms, MAX_TIMEOUT_MS);
  await member.timeout(durationMs, auditReason(moderator, reason));
  if (notify) await notifyUser(ctx, guild, member.user, { type: 'mute', reason, durationMs, moderator });
  return createCase(ctx, guild, {
    type: 'mute',
    target: member.user,
    moderator,
    reason,
    durationMs,
    expiresAt: Date.now() + durationMs,
  });
}

/** Kick a member. */
export async function kickMember(ctx, guild, member, moderator, reason, { notify = true } = {}) {
  if (notify) await notifyUser(ctx, guild, member.user, { type: 'kick', reason, moderator });
  await member.kick(auditReason(moderator, reason));
  return createCase(ctx, guild, { type: 'kick', target: member.user, moderator, reason });
}

/**
 * Ban a user (member or not). With durationMs → temporary ban, lifted automatically by the
 * moderation module's scheduler (store: guild.tempbans[userId] = { until, caseId }).
 */
export async function banUser(ctx, guild, user, moderator, reason, { durationMs = null, deleteMessageSeconds = 0, notify = true } = {}) {
  const type = durationMs ? 'tempban' : 'ban';
  if (notify) await notifyUser(ctx, guild, user, { type, reason, durationMs, moderator });
  await guild.members.ban(user.id, { reason: auditReason(moderator, reason), deleteMessageSeconds });
  const expiresAt = durationMs ? Date.now() + durationMs : null;
  const c = await createCase(ctx, guild, { type, target: user, moderator, reason, durationMs, expiresAt });
  const g = ctx.store.guild(guild.id);
  if (durationMs) g.tempbans[user.id] = { until: expiresAt, caseId: c.id };
  else delete g.tempbans[user.id];
  ctx.store.save();
  return c;
}

/**
 * Warn a member, then apply config.moderation.warnThresholds.
 * @returns {Promise<{ case: object, count: number, auto: null | { action: string, case: object } }>}
 */
export async function warnMember(ctx, guild, member, moderator, reason) {
  const c = await createCase(ctx, guild, { type: 'warn', target: member.user, moderator, reason });
  const count = activeWarnings(ctx, guild.id, member.id).length;
  await notifyUser(ctx, guild, member.user, { type: 'warn', reason, moderator, warnCount: count });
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
  const lang = ctx.memberLang(member) ?? ctx.config.staffLanguage ?? 'en';
  const reason = tr(S, lang, 'autoReason', { count });
  try {
    if (rule.action === 'mute') {
      const ms = parseDuration(rule.duration);
      if (ms && member.moderatable) return { action: 'mute', case: await timeoutMember(ctx, guild, member, ms, bot, reason) };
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
