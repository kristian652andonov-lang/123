/**
 * Commands that act on one user: /ban /unban /kick /softban /mute /unmute /warn /warnings
 * /delwarn /clearwarns /nick. The punishments themselves (DM → Discord action → case) are in
 * actions.js; this file checks permissions, role hierarchy and input, then reports the result.
 */
import { EmbedBuilder, PermissionFlagsBits, RESTJSONErrorCodes, escapeMarkdown } from 'discord.js';
import { COMMON, tr } from '../../core/i18n.js';
import { MAX_TIMEOUT_MS, formatDuration, parseDuration } from '../../core/duration.js';
import { hierarchyError } from '../../core/perms.js';
import { discordCode, truncate } from '../../core/util.js';
import { auditReason, banUser, kickMember, timeoutMember, warnMember } from './actions.js';
import { bannedUsers, fetchBan, forgetBanList } from './bans.js';
import { activeWarnings, caseTypeLabel, createCase, deactivateCase, getCase, notifyUser } from './cases.js';
import { SOFTBAN_DEFAULT_SECONDS } from './commands.js';
import {
  LIST_LIMIT,
  botLacks,
  defer,
  mono,
  oneLine,
  refuse,
  requirePermission,
  respond,
  staffLang,
  timestamp,
  userLabel,
} from './shared.js';
import { S } from './strings.js';

/** Longest temporary ban; anything longer should simply be permanent. */
const MAX_TEMPBAN_MS = 365 * 24 * 60 * 60 * 1000;
/** Colour of the /warnings list (the colour of warning cases). */
const WARN_COLOR = 0xffb300;

/** The `user` option: the User, and their GuildMember (null when they are not on the server). */
function targetOf(interaction) {
  return { user: interaction.options.getUser('user', true), member: interaction.options.getMember('user') };
}

/** Answers of Discord that mean "not on this server". */
const NOT_MEMBER = new Set([RESTJSONErrorCodes.UnknownMember, RESTJSONErrorCodes.UnknownUser]);

/** The member with this id, or null when they are not on the server (asks Discord if not cached). */
async function memberById(guild, userId) {
  const cached = guild.members.cache.get(userId);
  if (cached) return cached;
  try {
    return await guild.members.fetch(userId);
  } catch (err) {
    if (NOT_MEMBER.has(discordCode(err))) return null;
    throw err;
  }
}

/** Role-hierarchy check (core/perms.js). Replies and returns false when the action is not allowed. */
async function allowedOn(ctx, interaction, user, member, action) {
  const problem = hierarchyError(ctx, interaction.guild, interaction.member, user, member, action);
  if (!problem) return true;
  await refuse(interaction, tr(COMMON, ctx.interactionLang(interaction), `hierarchy_${problem}`));
  return false;
}

function invalidDuration(lang, input) {
  return tr(S, lang, 'invalidDuration', { input: mono(input) });
}

/** 'from the last 24 hours' for a delete_messages value (seconds, never 0). */
function periodPhrase(seconds, lang) {
  return tr(S, lang, `period_${seconds}`);
}

// ----------------------------------------------------------------------------- bans

/** /ban user reason? duration? delete_messages? — a duration makes it a temporary ban. */
export async function ban(ctx, interaction) {
  if (!(await requirePermission(ctx, interaction, PermissionFlagsBits.BanMembers))) return;
  const lang = ctx.interactionLang(interaction);
  const { guild } = interaction;
  const { user, member } = targetOf(interaction);
  const reason = interaction.options.getString('reason');
  const durationText = interaction.options.getString('duration');
  const deleteMessageSeconds = interaction.options.getInteger('delete_messages') ?? 0;

  if (!(await allowedOn(ctx, interaction, user, member, 'ban'))) return;
  // Checked before banUser(), which DMs the user before acting: no "you were banned" DM for a ban that fails.
  if (botLacks(guild, PermissionFlagsBits.BanMembers)) return refuse(interaction, tr(S, lang, 'botNoPermission'));
  let durationMs = null;
  if (durationText) {
    durationMs = parseDuration(durationText);
    if (!durationMs) return refuse(interaction, invalidDuration(lang, durationText));
    if (durationMs > MAX_TEMPBAN_MS) return refuse(interaction, tr(S, lang, 'tempbanTooLong'));
  }

  await defer(ctx, interaction);
  if (await fetchBan(guild, user.id)) {
    const tempban = ctx.store.guild(guild.id).tempbans[user.id];
    return refuse(
      interaction,
      tempban
        ? tr(S, lang, 'alreadyTempbanned', { user: userLabel(user), until: timestamp(tempban.until, 'R') })
        : tr(S, lang, 'alreadyBanned', { user: userLabel(user) }),
    );
  }
  const c = await banUser(ctx, guild, user, interaction.user, reason, { durationMs, deleteMessageSeconds });
  forgetBanList(guild.id);

  const vars = { user: userLabel(user), case: c.id };
  const lines = [
    durationMs
      ? tr(S, lang, 'tempbanned', {
          ...vars,
          duration: formatDuration(durationMs, lang),
          until: timestamp(c.expiresAt),
        })
      : tr(S, lang, 'banned', vars),
  ];
  if (deleteMessageSeconds) {
    lines.push(tr(S, lang, 'bannedMessages', { period: periodPhrase(deleteMessageSeconds, lang) }));
  }
  await respond(ctx, interaction, lines.join('\n'));
}

/**
 * The user id meant by the /unban input: an autocomplete pick (the id itself), a pasted id or
 * mention, or else an exact name from the ban list. Null when nothing matches unambiguously.
 */
async function bannedUserId(guild, input) {
  const id = input.match(/\d{17,20}/)?.[0];
  if (id) return id;
  const name = input.replace(/^@/, '').toLowerCase();
  const matches = (await bannedUsers(guild)).filter((b) => b.names.includes(name));
  return matches.length === 1 ? matches[0].id : null;
}

/** /unban user reason? */
export async function unban(ctx, interaction) {
  if (!(await requirePermission(ctx, interaction, PermissionFlagsBits.BanMembers))) return;
  const lang = ctx.interactionLang(interaction);
  const { guild } = interaction;
  const input = interaction.options.getString('user', true).trim();
  const reason = interaction.options.getString('reason');
  if (botLacks(guild, PermissionFlagsBits.BanMembers)) return refuse(interaction, tr(S, lang, 'botNoPermission'));

  await defer(ctx, interaction);
  const userId = await bannedUserId(guild, input);
  if (!userId) return refuse(interaction, tr(S, lang, 'unbanNoMatch', { input: mono(input) }));
  const existing = await fetchBan(guild, userId);
  if (!existing) return refuse(interaction, tr(S, lang, 'notBanned'));

  try {
    await guild.bans.remove(userId, auditReason(interaction.user, reason));
  } catch (err) {
    // Someone else lifted the ban a moment ago.
    if (discordCode(err) === RESTJSONErrorCodes.UnknownBan) return refuse(interaction, tr(S, lang, 'notBanned'));
    throw err;
  }
  forgetBanList(guild.id);
  const g = ctx.store.guild(guild.id);
  if (g.tempbans[userId]) {
    delete g.tempbans[userId];
    ctx.store.save();
  }
  const c = await createCase(ctx, guild, { type: 'unban', target: existing.user, moderator: interaction.user, reason });
  await respond(ctx, interaction, tr(S, lang, 'unbanned', { user: userLabel(existing.user), case: c.id }));
}

/** Autocomplete of /unban user: banned users as 'tag (id)' → id. */
export async function unbanAutocomplete(ctx, interaction) {
  // Only those who may unban get to see the ban list.
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.BanMembers)) {
    await interaction.respond([]);
    return;
  }
  const query = interaction.options.getFocused().trim().toLowerCase();
  let bans = [];
  try {
    bans = await bannedUsers(interaction.guild);
  } catch (err) {
    // Runs on every keystroke, so only for debugging; /unban itself reports missing permissions.
    ctx.log.debug(`[moderation] Could not load the ban list for /unban: ${err.message}`);
  }
  const choices = bans.filter((b) => b.search.includes(query)).slice(0, 25);
  await interaction.respond(choices.map((b) => ({ name: b.label, value: b.id })));
}

// ----------------------------------------------------------------------------- kick, softban

/** /kick user reason? */
export async function kick(ctx, interaction) {
  if (!(await requirePermission(ctx, interaction, PermissionFlagsBits.KickMembers))) return;
  const lang = ctx.interactionLang(interaction);
  const { user, member } = targetOf(interaction);
  const reason = interaction.options.getString('reason');
  if (!member) return refuse(interaction, tr(S, lang, 'notMember', { user: userLabel(user) }));
  if (!(await allowedOn(ctx, interaction, user, member, 'kick'))) return;

  await defer(ctx, interaction);
  const c = await kickMember(ctx, interaction.guild, member, interaction.user, reason);
  await respond(ctx, interaction, tr(S, lang, 'kicked', { user: userLabel(user), case: c.id }));
}

/**
 * /softban user reason? delete_messages? — ban (deleting recent messages) and unban right away:
 * a kick that also cleans up. Works on users who already left, too (then only their messages go).
 */
export async function softban(ctx, interaction) {
  if (!(await requirePermission(ctx, interaction, PermissionFlagsBits.BanMembers))) return;
  const lang = ctx.interactionLang(interaction);
  const { guild } = interaction;
  const { user, member } = targetOf(interaction);
  const reason = interaction.options.getString('reason');
  const seconds = interaction.options.getInteger('delete_messages') ?? SOFTBAN_DEFAULT_SECONDS;
  if (!(await allowedOn(ctx, interaction, user, member, 'ban'))) return;
  if (botLacks(guild, PermissionFlagsBits.BanMembers)) return refuse(interaction, tr(S, lang, 'botNoPermission'));

  await defer(ctx, interaction);
  // Softbanning a banned user would unban them.
  if (await fetchBan(guild, user.id)) {
    return refuse(interaction, tr(S, lang, 'alreadyBanned', { user: userLabel(user) }));
  }

  const audit = auditReason(interaction.user, reason);
  // DM first: after the ban there is no shared server left and the DM would usually fail.
  if (member) await notifyUser(ctx, guild, user, { type: 'softban', reason, moderator: interaction.user });
  await guild.members.ban(user.id, { reason: audit, deleteMessageSeconds: seconds });
  try {
    await guild.bans.remove(user.id, audit);
  } catch (err) {
    ctx.log.error(`[moderation] Softban of ${user.tag}: the ban could not be lifted again:`, err);
    forgetBanList(guild.id);
    const c = await createCase(ctx, guild, { type: 'ban', target: user, moderator: interaction.user, reason });
    return refuse(interaction, tr(S, lang, 'softbanStuck', { user: userLabel(user), case: c.id }));
  }

  const sl = staffLang(ctx);
  const c = await createCase(ctx, guild, {
    type: 'softban',
    target: user,
    moderator: interaction.user,
    reason,
    details: seconds ? tr(S, sl, 'softbanDetails', { period: periodPhrase(seconds, sl) }) : null,
  });
  const vars = { user: userLabel(user), case: c.id };
  const text = seconds
    ? tr(S, lang, 'softbanned', { ...vars, period: periodPhrase(seconds, lang) })
    : tr(S, lang, 'softbannedNoDelete', vars);
  await respond(ctx, interaction, text);
}

// ----------------------------------------------------------------------------- mute

/** /mute user duration? reason? — a Discord timeout (default length: moderation.defaultMuteDuration). */
export async function mute(ctx, interaction) {
  if (!(await requirePermission(ctx, interaction, PermissionFlagsBits.ModerateMembers))) return;
  const lang = ctx.interactionLang(interaction);
  const { user, member } = targetOf(interaction);
  const reason = interaction.options.getString('reason');
  if (!member) return refuse(interaction, tr(S, lang, 'notMember', { user: userLabel(user) }));
  if (!(await allowedOn(ctx, interaction, user, member, 'timeout'))) return;
  const durationText = interaction.options.getString('duration') ?? ctx.config.moderation?.defaultMuteDuration ?? '1h';
  const ms = parseDuration(durationText);
  if (!ms) return refuse(interaction, invalidDuration(lang, durationText));
  if (ms > MAX_TIMEOUT_MS) return refuse(interaction, tr(S, lang, 'muteTooLong'));

  await defer(ctx, interaction);
  let c;
  try {
    c = await timeoutMember(ctx, interaction.guild, member, ms, interaction.user, reason);
  } catch (err) {
    // Discord measures the 28 days with its own clock; this computer's clock may be a little ahead.
    if (discordCode(err) === RESTJSONErrorCodes.InvalidFormBodyOrContentType) {
      return refuse(interaction, tr(S, lang, 'muteRefused'));
    }
    throw err;
  }
  await respond(
    ctx,
    interaction,
    tr(S, lang, 'muted', {
      user: userLabel(user),
      duration: formatDuration(c.durationMs, lang),
      until: timestamp(c.expiresAt),
      case: c.id,
    }),
  );
}

/** /unmute user reason? */
export async function unmute(ctx, interaction) {
  if (!(await requirePermission(ctx, interaction, PermissionFlagsBits.ModerateMembers))) return;
  const lang = ctx.interactionLang(interaction);
  const { guild } = interaction;
  const { user, member } = targetOf(interaction);
  const reason = interaction.options.getString('reason');
  if (!member) return refuse(interaction, tr(S, lang, 'notMember', { user: userLabel(user) }));
  if (!(await allowedOn(ctx, interaction, user, member, 'timeout'))) return;
  if (!member.isCommunicationDisabled()) return refuse(interaction, tr(S, lang, 'notMuted', { user: userLabel(user) }));

  await defer(ctx, interaction);
  await member.timeout(null, auditReason(interaction.user, reason));
  await notifyUser(ctx, guild, user, { type: 'unmute', reason, moderator: interaction.user });
  const c = await createCase(ctx, guild, { type: 'unmute', target: user, moderator: interaction.user, reason });
  await respond(ctx, interaction, tr(S, lang, 'unmuted', { user: userLabel(user), case: c.id }));
}

// ----------------------------------------------------------------------------- warnings

/** /warn user reason — may trigger an automatic punishment (moderation.warnThresholds). */
export async function warn(ctx, interaction) {
  if (!(await requirePermission(ctx, interaction, PermissionFlagsBits.ModerateMembers))) return;
  const lang = ctx.interactionLang(interaction);
  const { user, member } = targetOf(interaction);
  const reason = interaction.options.getString('reason', true);
  if (!member) return refuse(interaction, tr(S, lang, 'notMember', { user: userLabel(user) }));
  if (!(await allowedOn(ctx, interaction, user, member, 'warn'))) return;

  await defer(ctx, interaction);
  const result = await warnMember(ctx, interaction.guild, member, interaction.user, reason);
  const lines = [tr(S, lang, 'warned', { user: userLabel(user), case: result.case.id, count: result.count })];
  if (result.auto) {
    const auto = result.auto.case;
    const label = caseTypeLabel(auto.type, lang);
    const action = auto.durationMs ? `${label} (${formatDuration(auto.durationMs, lang)})` : label;
    lines.push(tr(S, lang, 'warnAuto', { action, case: auto.id }));
  }
  await respond(ctx, interaction, lines.join('\n'));
}

/** /warnings user — the active warnings, newest first. */
export async function warnings(ctx, interaction) {
  if (!(await requirePermission(ctx, interaction, PermissionFlagsBits.ModerateMembers))) return;
  const lang = ctx.interactionLang(interaction);
  const user = interaction.options.getUser('user', true);
  const list = activeWarnings(ctx, interaction.guild.id, user.id);
  if (!list.length) return respond(ctx, interaction, tr(S, lang, 'noWarnings', { user: userLabel(user) }));

  const lines = list.slice(0, LIST_LIMIT).map((c) =>
    tr(S, lang, 'warningLine', {
      id: c.id,
      date: timestamp(c.createdAt, 'd'),
      reason: oneLine(c.reason || tr(COMMON, lang, 'reason_none'), 150),
      moderator: `<@${c.moderatorId}>`,
    }),
  );
  if (list.length > LIST_LIMIT) lines.push(tr(S, lang, 'andMore', { count: list.length - LIST_LIMIT }));
  const embed = new EmbedBuilder()
    .setColor(WARN_COLOR)
    .setTitle(truncate(tr(S, lang, 'warningsTitle', { user: user.tag, count: list.length }), 256))
    .setDescription(lines.join('\n'))
    .setFooter({ text: tr(S, lang, 'warningsFooter') });
  await respond(ctx, interaction, { embeds: [embed] });
}

/** /delwarn case_id — deactivate one warning and record an 'unwarn' case. */
export async function delwarn(ctx, interaction) {
  if (!(await requirePermission(ctx, interaction, PermissionFlagsBits.ModerateMembers))) return;
  const lang = ctx.interactionLang(interaction);
  const { guild } = interaction;
  const id = interaction.options.getInteger('case_id', true);
  const warning = getCase(ctx, guild.id, id);
  if (warning?.type !== 'warn') return refuse(interaction, tr(S, lang, 'warnNotFound', { id }));
  if (!warning.active) return refuse(interaction, tr(S, lang, 'warnInactive', { id }));
  // Same rule as /warn: not your own warnings, nor those of someone with the same or a higher role.
  // Members are normally cached; asking Discord about one who is not (e.g. who left) can take a moment.
  if (!guild.members.cache.has(warning.targetId)) await defer(ctx, interaction);
  const targetMember = await memberById(guild, warning.targetId);
  if (!(await allowedOn(ctx, interaction, { id: warning.targetId }, targetMember, 'warn'))) return;

  if (!interaction.deferred) await defer(ctx, interaction);
  deactivateCase(ctx, guild.id, warning.id);
  const target = { id: warning.targetId, tag: warning.targetTag };
  const sl = staffLang(ctx);
  const c = await createCase(ctx, guild, {
    type: 'unwarn',
    target,
    moderator: interaction.user,
    details: tr(S, sl, 'unwarnDetails', { id: warning.id, reason: warning.reason || tr(COMMON, sl, 'reason_none') }),
  });
  const count = activeWarnings(ctx, guild.id, warning.targetId).length;
  await respond(
    ctx,
    interaction,
    tr(S, lang, 'warnRemoved', { id: warning.id, user: userLabel(target), count, case: c.id }),
  );
}

/** /clearwarns user — deactivate all active warnings and record one 'clearwarns' case. */
export async function clearwarns(ctx, interaction) {
  if (!(await requirePermission(ctx, interaction, PermissionFlagsBits.ModerateMembers))) return;
  const lang = ctx.interactionLang(interaction);
  const { guild } = interaction;
  const { user, member } = targetOf(interaction);
  // Same rule as /warn: not your own warnings, nor those of someone with the same or a higher role.
  if (!(await allowedOn(ctx, interaction, user, member, 'warn'))) return;
  const list = activeWarnings(ctx, guild.id, user.id);
  if (!list.length) return refuse(interaction, tr(S, lang, 'noWarnings', { user: userLabel(user) }));

  await defer(ctx, interaction);
  for (const w of list) deactivateCase(ctx, guild.id, w.id);
  const ids = list.map((w) => `#${w.id}`).join(', ');
  const c = await createCase(ctx, guild, {
    type: 'clearwarns',
    target: user,
    moderator: interaction.user,
    details: truncate(tr(S, staffLang(ctx), 'clearwarnsDetails', { count: list.length, ids }), 1000),
  });
  await respond(
    ctx,
    interaction,
    tr(S, lang, 'warnsCleared', { user: userLabel(user), count: list.length, case: c.id }),
  );
}

// ----------------------------------------------------------------------------- nickname

/** /nick user nickname? — empty nickname = reset to the account name. */
export async function nick(ctx, interaction) {
  if (!(await requirePermission(ctx, interaction, PermissionFlagsBits.ManageNicknames))) return;
  const lang = ctx.interactionLang(interaction);
  const { guild } = interaction;
  const { user, member } = targetOf(interaction);
  const nickname = interaction.options.getString('nickname')?.trim() || null;
  if (!member) return refuse(interaction, tr(S, lang, 'notMember', { user: userLabel(user) }));
  if (!(await allowedOn(ctx, interaction, user, member, 'nick'))) return;
  // Member#manageable only compares role positions; the permission is checked here.
  if (botLacks(guild, PermissionFlagsBits.ManageNicknames)) return refuse(interaction, tr(S, lang, 'botNoPermission'));
  if (nickname === member.nickname) return refuse(interaction, tr(S, lang, 'nickSame', { user: userLabel(user) }));

  await defer(ctx, interaction);
  const before = member.nickname;
  try {
    await member.setNickname(nickname, auditReason(interaction.user, null));
  } catch (err) {
    if (discordCode(err) === RESTJSONErrorCodes.InvalidFormBodyOrContentType) {
      return refuse(interaction, tr(S, lang, 'nickRejected'));
    }
    throw err;
  }
  const none = tr(S, staffLang(ctx), 'noNickname');
  const c = await createCase(ctx, guild, {
    type: 'nick',
    target: user,
    moderator: interaction.user,
    details: `${before ? mono(before) : none} → ${nickname ? mono(nickname) : none}`,
  });
  const vars = { user: userLabel(user), case: c.id };
  await respond(
    ctx,
    interaction,
    nickname ? tr(S, lang, 'nickSet', { ...vars, nick: escapeMarkdown(nickname) }) : tr(S, lang, 'nickReset', vars),
  );
}
