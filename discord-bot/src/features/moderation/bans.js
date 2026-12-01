/**
 * The server's ban list: lookups, a short-lived cache of the whole list (for the /unban
 * autocomplete) and the scheduler that lifts temporary bans.
 *
 * Temporary bans are stored by actions.js → banUser() as g.tempbans[userId] = { until, caseId }.
 * Every 30 seconds (and once at start-up, for bans that ran out while the bot was offline) expired
 * ones are lifted and an 'unban' case is recorded with the bot as moderator. When a user is unbanned
 * in any other way, the guildBanRemove event forgets their entry.
 */
import { RESTJSONErrorCodes } from 'discord.js';
import { tr } from '../../core/i18n.js';
import { discordCode, truncate } from '../../core/util.js';
import { createCase, getCase } from './cases.js';
import { staffLang } from './shared.js';
import { S } from './strings.js';

/** How long the ban list is reused by the /unban autocomplete (it runs on every keystroke). */
const BAN_LIST_TTL_MS = 30_000;
/** How often expired temporary bans are lifted. */
const TEMPBAN_CHECK_MS = 30_000;
/** Answers to "is this user banned?" that mean no. */
const NOT_BANNED = new Set([RESTJSONErrorCodes.UnknownBan, RESTJSONErrorCodes.UnknownUser]);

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

async function liftExpired(ctx) {
  if (!ctx.client.isReady()) return;
  const now = Date.now();
  for (const guild of ctx.client.guilds.cache.values()) {
    if (!guild.available || !ctx.isManagedGuild(guild)) continue;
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

async function liftTempban(ctx, guild, userId, entry) {
  const g = ctx.store.guild(guild.id);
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
