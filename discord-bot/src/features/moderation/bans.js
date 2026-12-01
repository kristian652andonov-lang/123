/**
 * The server's ban list: lookups, a short-lived cache of the whole list (for the /unban
 * autocomplete) and the scheduler that lifts temporary bans.
 *
 * Temporary bans are stored by actions.js → banUser() as g.tempbans[userId] = { until, caseId }.
 * Every 30 seconds (and once at start-up, for bans that ran out while the bot was offline) expired
 * ones are lifted and an 'unban' case is recorded with the bot as moderator.
 *
 * An entry must never outlive its ban — otherwise its old expiry would lift a later ban that someone
 * else made (e.g. the bot missed an unban while it was offline, then an admin banned the user for good):
 *  - guildBanRemove (an unban by anyone) forgets the entry;
 *  - guildBanAdd made by someone other than the bot (the audit log says who) forgets it too;
 *  - once per start (and when a server comes back after an outage) every entry is checked against
 *    Discord's ban list, and the entries of users who are no longer banned are forgotten;
 *  - before lifting an expired ban, the audit log is checked: when the user's latest ban was made by
 *    someone else, that ban is left alone and only the entry is forgotten.
 * When the audit log cannot be read, a temporary ban is lifted as scheduled.
 */
import { AuditLogEvent, RESTJSONErrorCodes } from 'discord.js';
import { tr } from '../../core/i18n.js';
import { discordCode, sleep, truncate } from '../../core/util.js';
import { createCase, getCase } from './cases.js';
import { staffLang } from './shared.js';
import { S } from './strings.js';

/** How long the ban list is reused by the /unban autocomplete (it runs on every keystroke). */
const BAN_LIST_TTL_MS = 30_000;
/** How often expired temporary bans are lifted. */
const TEMPBAN_CHECK_MS = 30_000;
/** Answers to "is this user banned?" that mean no. */
const NOT_BANNED = new Set([RESTJSONErrorCodes.UnknownBan, RESTJSONErrorCodes.UnknownUser]);
/** An audit-log entry about the same user at most this old belongs to the ban event being handled. */
const AUDIT_MATCH_MS = 10_000;
/** Discord may write the audit-log entry just after sending the event: look once more after this long. */
const AUDIT_RETRY_MS = 1500;
/** How many of the latest "member banned" audit-log entries are searched for a user's latest ban. */
const AUDIT_SCAN_LIMIT = 100;

// ----------------------------------------------------------------------------- ban list

/** guildId → { at, promise } of the cached ban list. */
const banLists = new Map();

/**
 * The banned users of `guild` (Discord returns at most 1000), cached for BAN_LIST_TTL_MS.
 * @returns {Promise<{ id: string, label: string, names: string[], search: string }[]>}
 *   label = 'tag (id)'; names = lowercase tag / username / display name; search = everything, lowercase
 */
export function bannedUsers(guild) {
  const cached = banLists.get(guild.id);
  if (cached && Date.now() - cached.at < BAN_LIST_TTL_MS) return cached.promise;

  const promise = guild.bans.fetch({ limit: 1000, cache: false }).then((bans) =>
    bans.map(({ user }) => {
      const names = [user.tag, user.username, user.globalName].filter(Boolean).map((n) => n.toLowerCase());
      return {
        id: user.id,
        label: truncate(`${user.tag} (${user.id})`, 100),
        names,
        search: `${names.join(' ')} ${user.id}`,
      };
    }),
  );
  banLists.set(guild.id, { at: Date.now(), promise });
  // A failed request is not kept: the next call asks Discord again.
  promise.catch(() => {
    if (banLists.get(guild.id)?.promise === promise) banLists.delete(guild.id);
  });
  return promise;
}

/** Drop the cached ban list (after a ban or an unban). */
export function forgetBanList(guildId) {
  banLists.delete(guildId);
}

/** The ban of `userId`, fresh from Discord, or null when the user is not banned. */
export async function fetchBan(guild, userId) {
  try {
    return await guild.bans.fetch({ user: userId, force: true });
  } catch (err) {
    if (NOT_BANNED.has(discordCode(err))) return null;
    throw err;
  }
}

// ----------------------------------------------------------------------------- temporary bans

let timer = null;
/** The check that is running right now (checks never overlap). */
let running = null;
/** '<guildId>:<userId>' of tempbans that could not be lifted and were already reported. */
const reported = new Set();
/** Servers whose temporary bans were checked against Discord's ban list since the bot started. */
const verified = new Set();

/** Start the 30-second check (once). It does not keep the process alive. */
export function startTempbanTimer(ctx) {
  if (timer) return;
  timer = setInterval(() => runTempbanCheck(ctx), TEMPBAN_CHECK_MS);
  timer.unref();
}

/** Lift every expired temporary ban now. Never rejects; joins the running check if there is one. */
export function runTempbanCheck(ctx) {
  running ??= liftExpired(ctx)
    .catch((err) => ctx.log.error('[moderation] Temporary-ban check failed:', err))
    .finally(() => {
      running = null;
    });
  return running;
}

/**
 * Check the temporary bans of `guild` against Discord again on the next check (the bot was offline, or
 * the server was unavailable: unbans may have been missed), and run that check now.
 */
export function recheckTempbans(ctx, guild) {
  if (guild) verified.delete(guild.id);
  return runTempbanCheck(ctx);
}

async function liftExpired(ctx) {
  if (!ctx.client.isReady()) return;
  const now = Date.now();
  for (const guild of ctx.client.guilds.cache.values()) {
    if (!guild.available || !ctx.isManagedGuild(guild)) continue;
    if (!verified.has(guild.id)) {
      try {
        await forgetUnbanned(ctx, guild, now);
        verified.add(guild.id);
      } catch (err) {
        ctx.log.warn(`[moderation] Could not check the temporary bans of "${guild.name}" (will retry): ${err.message}`);
      }
    }
    for (const [userId, entry] of Object.entries(ctx.store.guild(guild.id).tempbans)) {
      if (!(entry?.until <= now)) continue;
      const key = `${guild.id}:${userId}`;
      try {
        await liftTempban(ctx, guild, userId, entry);
        reported.delete(key);
      } catch (err) {
        // Kept and retried on the next check; reported once so that the console is not flooded.
        if (!reported.has(key)) {
          reported.add(key);
          ctx.log.warn(
            `[moderation] Could not lift the temporary ban of ${userId} in "${guild.name}" ` +
              `(will retry): ${err.message}`,
          );
        }
      }
    }
  }
}

/** Forget the temporary bans (not yet expired) of users who are no longer banned. */
async function forgetUnbanned(ctx, guild, now) {
  const g = ctx.store.guild(guild.id);
  for (const [userId, entry] of Object.entries(g.tempbans)) {
    if (entry?.until <= now) continue; // expired: liftTempban() handles it
    if (await fetchBan(guild, userId)) continue;
    if (g.tempbans[userId] !== entry) continue; // changed meanwhile (a new ban by the bot)
    delete g.tempbans[userId];
    ctx.store.save();
    ctx.log.info(
      `[moderation] ${userId} is no longer banned in "${guild.name}": forgot their temporary ban ` +
        `(case #${entry?.caseId ?? '?'}).`,
    );
  }
}

/**
 * The newest "member banned" audit-log entry about `userId` (Discord lists the newest first), or null:
 * not among the latest entries, or the audit log cannot be read.
 */
async function latestBanEntry(ctx, guild, userId) {
  try {
    const logs = await guild.fetchAuditLogs({ type: AuditLogEvent.MemberBanAdd, limit: AUDIT_SCAN_LIMIT });
    return logs.entries.find((e) => e.targetId === userId) ?? null;
  } catch (err) {
    ctx.log.debug(`[moderation] Could not read the audit log of "${guild.name}": ${err.message}`);
    return null;
  }
}

async function liftTempban(ctx, guild, userId, entry) {
  const g = ctx.store.guild(guild.id);
  // The user's latest ban was made by someone else, after this temporary ban: the bot missed the unban
  // in between (e.g. while offline). That newer ban is not the bot's to lift.
  const latest = await latestBanEntry(ctx, guild, userId);
  if (latest?.executorId && latest.executorId !== ctx.client.user.id) {
    if (g.tempbans[userId] === entry) {
      delete g.tempbans[userId];
      ctx.store.save();
    }
    ctx.log.info(
      `[moderation] Temporary ban of ${userId} (case #${entry.caseId ?? '?'}) ran out, but their latest ban was ` +
        `made by ${latest.executor?.tag ?? latest.executorId}, not by the bot: the bot does not lift it.`,
    );
    return;
  }
  const reason = tr(S, staffLang(ctx), 'tempbanExpired', { case: entry.caseId ?? '?' });
  let user = null;
  let wasBanned = true;
  try {
    user = await guild.bans.remove(userId, reason);
  } catch (err) {
    if (discordCode(err) !== RESTJSONErrorCodes.UnknownBan) throw err;
    wasBanned = false; // already unbanned (by hand, or while the bot was offline): nothing to record
  }
  delete g.tempbans[userId];
  ctx.store.save();
  if (!wasBanned) return;

  forgetBanList(guild.id);
  // remove() returns null when the user is not cached: take the name from the original ban case.
  const banCase = getCase(ctx, guild.id, entry.caseId);
  await createCase(ctx, guild, {
    type: 'unban',
    target: user ?? { id: userId, tag: banCase?.targetTag ?? userId },
    moderator: ctx.client.user,
    reason,
  });
}

/**
 * The "member banned" audit-log entry about `userId` from the last few seconds, or null (not found, or
 * the bot may not read the audit log).
 */
async function findRecentBan(ctx, guild, userId) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await sleep(AUDIT_RETRY_MS);
    let logs;
    try {
      logs = await guild.fetchAuditLogs({ type: AuditLogEvent.MemberBanAdd, limit: 5 });
    } catch (err) {
      ctx.log.warn(`[moderation] Could not read the audit log of "${guild.name}" (needs View Audit Log): ${err.message}`);
      return null;
    }
    const entry = logs.entries.find((e) => e.targetId === userId && Date.now() - e.createdTimestamp < AUDIT_MATCH_MS);
    if (entry) return entry;
  }
  return null;
}

/**
 * guildBanAdd: a user who still has a temporary-ban entry was banned again — the bot missed the unban
 * in between (e.g. while offline). If someone other than the bot made this ban (the audit log says who),
 * it is theirs: the entry is forgotten so that its old expiry does not lift it. The bot's own bans are
 * recorded by banUser(); when the audit log does not say who banned, the entry is kept (and checked
 * again before it is lifted).
 */
export async function onBanAdded(ctx, ban) {
  try {
    if (!ctx.isManagedGuild(ban.guild)) return;
    forgetBanList(ban.guild.id);
    const g = ctx.store.guild(ban.guild.id);
    const entry = g.tempbans[ban.user.id];
    if (!entry) return;
    const audit = await findRecentBan(ctx, ban.guild, ban.user.id);
    if (!audit?.executorId || audit.executorId === ctx.client.user.id) return;
    if (g.tempbans[ban.user.id] !== entry) return; // replaced meanwhile
    delete g.tempbans[ban.user.id];
    ctx.store.save();
    ctx.log.info(
      `[moderation] ${ban.user.tag ?? ban.user.id} was banned again by ${audit.executor?.tag ?? audit.executorId}: ` +
        `their old temporary ban (case #${entry.caseId ?? '?'}) will not lift this ban.`,
    );
  } catch (err) {
    ctx.log.error('[moderation] guildBanAdd handler failed:', err);
  }
}

/** guildBanRemove: the user was unbanned (by anyone), so their temporary ban is over. */
export function onBanRemoved(ctx, ban) {
  try {
    if (!ctx.isManagedGuild(ban.guild)) return;
    forgetBanList(ban.guild.id);
    reported.delete(`${ban.guild.id}:${ban.user.id}`);
    const g = ctx.store.guild(ban.guild.id);
    if (g.tempbans[ban.user.id]) {
      delete g.tempbans[ban.user.id];
      ctx.store.save();
    }
  } catch (err) {
    ctx.log.error('[moderation] guildBanRemove handler failed:', err);
  }
}
