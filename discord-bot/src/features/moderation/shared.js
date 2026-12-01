/**
 * Helpers shared by the moderation commands: replies, permission checks and formatting.
 *
 * Replies: command results are private (ephemeral) unless config.moderation.publicResponses is on.
 * Refusals and expected problems (missing permission, member not found…) are always private.
 * Nothing sent from here ever pings anyone.
 */
import { MessageFlags, RESTJSONErrorCodes } from 'discord.js';
import { COMMON, tr } from '../../core/i18n.js';
import { discordCode, truncate } from '../../core/util.js';
import { S } from './strings.js';

export const NO_MENTIONS = Object.freeze({ parse: [] });

/** How many entries /warnings and /modlogs list. */
export const LIST_LIMIT = 15;

/** Discord errors meaning "the bot is not allowed to do that": an expected failure, not a bug. */
const PERMISSION_ERRORS = new Set([RESTJSONErrorCodes.MissingPermissions, RESTJSONErrorCodes.MissingAccess]);

export function isPermissionError(err) {
  return PERMISSION_ERRORS.has(discordCode(err));
}

/** Language of staff records: mod-log details and audit-log reasons. */
export function staffLang(ctx) {
  return ctx.config.staffLanguage ?? 'en';
}

function isPublic(ctx, alwaysPrivate) {
  return !alwaysPrivate && Boolean(ctx.config.moderation?.publicResponses);
}

/** Defer the reply (before anything that talks to Discord: we only have 3 seconds to answer). */
export async function defer(ctx, interaction, { alwaysPrivate = false } = {}) {
  await interaction.deferReply(isPublic(ctx, alwaysPrivate) ? {} : { flags: MessageFlags.Ephemeral });
}

/**
 * Send the command's result: a string or { content?, embeds? }. A deferred reply keeps the visibility
 * chosen in defer(); otherwise it is public only with publicResponses (and not `alwaysPrivate`).
 */
export async function respond(ctx, interaction, payload, { alwaysPrivate = false } = {}) {
  const options = { ...(typeof payload === 'string' ? { content: payload } : payload), allowedMentions: NO_MENTIONS };
  if (interaction.deferred || interaction.replied) {
    await interaction.editReply(options);
  } else {
    await interaction.reply(isPublic(ctx, alwaysPrivate) ? options : { ...options, flags: MessageFlags.Ephemeral });
  }
}

/** Answer with a refusal or problem that only the command user sees. */
export async function refuse(interaction, content) {
  const options = { content, allowedMentions: NO_MENTIONS };
  if (!interaction.deferred && !interaction.replied) {
    await interaction.reply({ ...options, flags: MessageFlags.Ephemeral });
  } else if (interaction.ephemeral) {
    await interaction.editReply(options);
  } else {
    // The deferred "thinking…" message is public: replace it with a private answer.
    await interaction.deleteReply().catch(() => {});
    await interaction.followUp({ ...options, flags: MessageFlags.Ephemeral });
  }
}

/**
 * Check the command's permission again at run time: server admins can let other roles use a
 * command (Server Settings → Integrations). Replies and returns false when it is missing.
 */
export async function requirePermission(ctx, interaction, permission) {
  if (interaction.memberPermissions?.has(permission)) return true;
  await refuse(interaction, tr(COMMON, ctx.interactionLang(interaction), 'noPermission'));
  return false;
}

/** True if the bot itself lacks a server-wide permission (unknown → let Discord decide). */
export function botLacks(guild, permission) {
  const me = guild.members.me;
  return Boolean(me) && !me.permissions.has(permission);
}

/**
 * Wrap a command handler: a "missing permissions" error from Discord becomes a friendly reply.
 * Other errors go on to the router (which logs them and answers with a generic private error);
 * a public "thinking…" message is removed first so that it does not hang in the channel.
 */
export function guard(handler) {
  return async (ctx, interaction) => {
    try {
      await handler(ctx, interaction);
    } catch (err) {
      if (isPermissionError(err)) {
        ctx.log.warn(`[moderation] /${interaction.commandName}: Discord refused (missing permissions): ${err.message}`);
        await refuse(interaction, tr(S, ctx.interactionLang(interaction), 'botNoPermission'));
        return;
      }
      if (interaction.deferred && !interaction.replied && !interaction.ephemeral) {
        await interaction.deleteReply().catch(() => {});
      }
      throw err;
    }
  };
}

// ----------------------------------------------------------------------------- formatting

/** Discord timestamp, shown in each reader's own time zone and language ('f' = date + time). */
export function timestamp(ms, style = 'f') {
  return `<t:${Math.floor(ms / 1000)}:${style}>`;
}

/** '1 December 2026 13:00 (2 years ago)'. */
export function dateWithAge(ms) {
  return `${timestamp(ms, 'f')} (${timestamp(ms, 'R')})`;
}

/** Inline code that user input cannot break out of. */
export function mono(text) {
  return `\`${String(text).replace(/`/g, 'ˋ')}\``;
}

/** '<@id> `tag`' for a User or a { id, tag } stored in a case. */
export function userLabel(user) {
  return `<@${user.id}> ${mono(user.tag ?? user.username ?? user.id)}`;
}

/** Text squeezed onto one line of at most `max` characters. */
export function oneLine(text, max) {
  return truncate(String(text ?? '').replace(/\s+/g, ' ').trim(), max);
}
