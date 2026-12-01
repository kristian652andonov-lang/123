/**
 * Read-only commands: /case and /modlogs (staff), /userinfo and /serverinfo (everyone).
 */
import { ChannelType, EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import { COMMON, LANGS, tr } from '../../core/i18n.js';
import { truncate } from '../../core/util.js';
import { activeWarnings, caseEmbed, caseTypeLabel, getCase, listCases } from './cases.js';
import {
  LIST_LIMIT,
  dateWithAge,
  mono,
  oneLine,
  refuse,
  requirePermission,
  respond,
  timestamp,
  userLabel,
} from './shared.js';
import { S } from './strings.js';

/** How many roles /userinfo lists (highest first). */
const ROLE_LIMIT = 15;
const TEXT_TYPES = [
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.GuildForum,
  ChannelType.GuildMedia,
];
const VOICE_TYPES = [ChannelType.GuildVoice, ChannelType.GuildStageVoice];

/** '🇷🇺 Русский': the language as on the language-selection buttons (config.language.buttons). */
function languageLabel(ctx, lang) {
  const button = ctx.config.language?.buttons?.[lang] ?? {};
  return [button.emoji, button.label || lang.toUpperCase()].filter(Boolean).join(' ');
}

/** /case id */
export async function showCase(ctx, interaction) {
  if (!(await requirePermission(ctx, interaction, PermissionFlagsBits.ModerateMembers))) return;
  const lang = ctx.interactionLang(interaction);
  const id = interaction.options.getInteger('id', true);
  const c = getCase(ctx, interaction.guild.id, id);
  if (!c) return refuse(interaction, tr(S, lang, 'caseNotFound', { id }));
  const embed = caseEmbed(ctx, c, lang);
  if (c.type === 'warn' && !c.active) embed.setFooter({ text: tr(S, lang, 'warnRemovedFooter') });
  await respond(ctx, interaction, { embeds: [embed] });
}

/** /modlogs user — the latest cases about a user, one line each. */
export async function modlogs(ctx, interaction) {
  if (!(await requirePermission(ctx, interaction, PermissionFlagsBits.ModerateMembers))) return;
  const lang = ctx.interactionLang(interaction);
  const user = interaction.options.getUser('user', true);
  const cases = listCases(ctx, interaction.guild.id, { targetId: user.id });
  if (!cases.length) return respond(ctx, interaction, tr(S, lang, 'modlogsNone', { user: userLabel(user) }));

  const shown = cases.slice(0, LIST_LIMIT);
  const lines = shown.map((c) => {
    const line = tr(S, lang, 'modlogsLine', {
      id: c.id,
      type: caseTypeLabel(c.type, lang),
      date: timestamp(c.createdAt, 'd'),
      reason: oneLine(c.reason || c.details || tr(COMMON, lang, 'reason_none'), 120),
    });
    return c.type === 'warn' && !c.active ? `${line} ${tr(S, lang, 'removedMark')}` : line;
  });
  const footer =
    cases.length > shown.length
      ? tr(S, lang, 'modlogsFooterPartial', { shown: shown.length, count: cases.length })
      : tr(S, lang, 'modlogsFooter', { count: cases.length });
  const embed = new EmbedBuilder()
    .setColor(ctx.brandColor())
    .setTitle(truncate(tr(S, lang, 'modlogsTitle', { user: user.tag }), 256))
    .setDescription(lines.join('\n'))
    .setFooter({ text: footer });
  await respond(ctx, interaction, { embeds: [embed] });
}

/** /userinfo user? — for everyone; warnings and cases are only shown to staff. Always private. */
export async function userinfo(ctx, interaction) {
  const lang = ctx.interactionLang(interaction);
  const { guild } = interaction;
  const picked = interaction.options.getUser('user');
  const user = picked ?? interaction.user;
  const member = picked ? interaction.options.getMember('user') : interaction.member;

  const embed = new EmbedBuilder()
    .setColor(member?.displayColor || ctx.brandColor())
    .setAuthor({ name: user.tag, iconURL: user.displayAvatarURL() })
    .setThumbnail(user.displayAvatarURL({ size: 256 }))
    .addFields(
      { name: tr(S, lang, 'uiId'), value: mono(user.id), inline: true },
      { name: tr(S, lang, 'uiCreated'), value: dateWithAge(user.createdTimestamp), inline: true },
    );

  if (member) {
    const roles = [...member.roles.cache.values()]
      .filter((r) => r.id !== guild.id) // @everyone
      .sort((a, b) => b.position - a.position);
    const shownRoles = roles.slice(0, ROLE_LIMIT).map((r) => `<@&${r.id}>`);
    if (roles.length > ROLE_LIMIT) shownRoles.push(tr(S, lang, 'andMore', { count: roles.length - ROLE_LIMIT }));
    const memberLang = ctx.memberLang(member);
    embed.addFields(
      {
        name: tr(S, lang, 'uiJoined'),
        value: member.joinedTimestamp ? dateWithAge(member.joinedTimestamp) : '—',
        inline: true,
      },
      {
        name: tr(S, lang, 'uiLanguage'),
        value: memberLang ? languageLabel(ctx, memberLang) : tr(S, lang, 'uiNoLanguage'),
        inline: true,
      },
      {
        name: tr(S, lang, 'uiMute'),
        value: member.isCommunicationDisabled()
          ? tr(S, lang, 'uiMutedUntil', { until: dateWithAge(member.communicationDisabledUntilTimestamp) })
          : tr(S, lang, 'uiNotMuted'),
        inline: true,
      },
      {
        name: tr(S, lang, 'uiRoles', { count: roles.length }),
        value: shownRoles.length ? shownRoles.join(' ') : tr(S, lang, 'uiNoRoles'),
      },
    );
  } else {
    embed.setDescription(tr(S, lang, 'uiNotMember'));
  }

  if (ctx.isStaff(interaction.member)) {
    const warningCount = activeWarnings(ctx, guild.id, user.id).length;
    const caseCount = listCases(ctx, guild.id, { targetId: user.id }).length;
    embed.addFields(
      { name: tr(S, lang, 'uiWarnings'), value: String(warningCount), inline: true },
      { name: tr(S, lang, 'uiCases'), value: String(caseCount), inline: true },
    );
  }
  await respond(ctx, interaction, { embeds: [embed] }, { alwaysPrivate: true });
}

/** /serverinfo — for everyone. Always private. */
export async function serverinfo(ctx, interaction) {
  const lang = ctx.interactionLang(interaction);
  const { guild } = interaction;
  const channels = guild.channels.cache;
  const count = (types) => channels.filter((c) => types.includes(c.type)).size;

  const embed = new EmbedBuilder()
    .setColor(ctx.brandColor())
    .setTitle(truncate(guild.name, 256))
    .setFooter({ text: tr(S, lang, 'siFooter', { id: guild.id }) });
  const icon = guild.iconURL({ size: 256 });
  if (icon) embed.setThumbnail(icon);
  if (guild.description) embed.setDescription(truncate(guild.description, 4096));

  embed.addFields(
    { name: tr(S, lang, 'siOwner'), value: `<@${guild.ownerId}>`, inline: true },
    { name: tr(S, lang, 'siCreated'), value: dateWithAge(guild.createdTimestamp), inline: true },
    { name: tr(S, lang, 'siMembers'), value: String(guild.memberCount), inline: true },
  );
  // Members per language role (counted from the member cache, which the language module fills).
  const perLanguage = LANGS.map((code) => ({ code, role: ctx.role(guild, code) }))
    .filter((x) => x.role)
    .map((x) => `${languageLabel(ctx, x.code)}: ${x.role.members.size}`);
  if (perLanguage.length) {
    embed.addFields({ name: tr(S, lang, 'siLanguages'), value: perLanguage.join('\n'), inline: true });
  }

  embed.addFields(
    {
      name: tr(S, lang, 'siChannels'),
      value: tr(S, lang, 'siChannelCounts', {
        text: count(TEXT_TYPES),
        voice: count(VOICE_TYPES),
        categories: count([ChannelType.GuildCategory]),
      }),
    },
    { name: tr(S, lang, 'siRoles'), value: String(guild.roles.cache.size - 1), inline: true }, // without @everyone
    { name: tr(S, lang, 'siEmojis'), value: String(guild.emojis.cache.size), inline: true },
    {
      name: tr(S, lang, 'siBoosts'),
      value: tr(S, lang, 'siBoostValue', { tier: guild.premiumTier, count: guild.premiumSubscriptionCount ?? 0 }),
      inline: true,
    },
  );
  const invite = ctx.inviteUrl(guild);
  if (invite) embed.addFields({ name: tr(S, lang, 'siInvite'), value: invite, inline: true });
  await respond(ctx, interaction, { embeds: [embed] }, { alwaysPrivate: true });
}
