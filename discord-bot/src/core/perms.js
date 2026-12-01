/**
 * Role-hierarchy checks for moderation actions.
 *
 * @param {object} ctx
 * @param {import('discord.js').Guild} guild
 * @param {import('discord.js').GuildMember} moderator member running the command
 * @param {import('discord.js').User} targetUser
 * @param {import('discord.js').GuildMember|null} targetMember null if the user is not in the server
 * @param {'ban'|'kick'|'timeout'|'nick'|'warn'} action
 * @returns {null | 'self' | 'owner' | 'bot' | 'higher' | 'botLower' | 'notManageable'}
 *   null = allowed. Otherwise a key — translate with tr(COMMON, lang, 'hierarchy_' + key).
 */
export function hierarchyError(ctx, guild, moderator, targetUser, targetMember, action) {
  if (targetUser.id === moderator.id) return 'self';
  if (targetUser.id === guild.ownerId) return 'owner';
  if (targetUser.id === ctx.client.user.id) return 'bot';
  if (!targetMember) return null; // not in the server: only bans apply, nothing to compare

  const isOwner = moderator.id === guild.ownerId;
  if (!isOwner && targetMember.roles.highest.comparePositionTo(moderator.roles.highest) >= 0) return 'higher';

  const me = guild.members.me;
  const botCan =
    action === 'ban'
      ? targetMember.bannable
      : action === 'kick'
        ? targetMember.kickable
        : action === 'timeout'
          ? targetMember.moderatable
          : action === 'nick'
            ? targetMember.manageable
            : true;
  if (!botCan) {
    if (me && targetMember.roles.highest.comparePositionTo(me.roles.highest) >= 0) return 'botLower';
    return 'notManageable';
  }
  return null;
}
