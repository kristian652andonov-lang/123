/**
 * Post to one of the staff log channels created by /setup.
 * @param {object} ctx
 * @param {import('discord.js').Guild} guild
 * @param {'modlog'|'serverlog'|'ticketlog'} kind
 * @param {import('discord.js').MessageCreateOptions} payload
 * @returns {Promise<import('discord.js').Message|null>}
 */
export async function sendLog(ctx, guild, kind, payload) {
  const channel = ctx.channel(guild, `staff.${kind}`);
  if (!channel?.isTextBased()) return null;
  try {
    return await channel.send({ allowedMentions: { parse: [] }, ...payload });
  } catch (err) {
    ctx.log.warn(`Could not post to ${kind}: ${err.message}`);
    return null;
  }
}
