/**
 * Moderation cases: numbered records of every moderation action, posted to the mod-log
 * channel and stored in data/db.json. Shared by moderation commands and automod.
 *
 * Case shape:
 * {
 *   id: number, type: CaseType, targetId: string, targetTag: string,
 *   moderatorId: string, moderatorTag: string, reason: string|null,
 *   createdAt: number (epoch ms), durationMs: number|null, expiresAt: number|null,
 *   active: boolean,          // warnings: false once removed / cleared
 *   channelId: string|null,   // for channel actions (purge, lock, slowmode…)
 *   details: string|null      // free text, e.g. "Deleted 42 messages"
 * }
 */
import { EmbedBuilder } from 'discord.js';
import { tr } from '../../core/i18n.js';
import { formatDuration } from '../../core/duration.js';
import { sendLog } from '../../core/logs.js';
import { safeDM } from '../../core/messages.js';
import { truncate } from '../../core/util.js';

export const CASE_TYPES = [
  'ban',
  'tempban',
  'unban',
  'kick',
  'softban',
  'mute',
  'unmute',
  'warn',
  'unwarn',
  'clearwarns',
  'purge',
  'lock',
  'unlock',
  'slowmode',
  'nick',
  'automod',
];

const COLORS = {
  ban: 0xe53935,
  tempban: 0xe53935,
  softban: 0xef6c00,
  kick: 0xef6c00,
  mute: 0xfdd835,
  warn: 0xffb300,
  automod: 0x8e24aa,
  unban: 0x43a047,
  unmute: 0x43a047,
  unwarn: 0x43a047,
  clearwarns: 0x43a047,
  purge: 0x546e7a,
  lock: 0x546e7a,
  unlock: 0x546e7a,
  slowmode: 0x546e7a,
  nick: 0x546e7a,
};

const S = {
  en: {
    type_ban: 'Ban',
    type_tempban: 'Temporary ban',
    type_unban: 'Unban',
    type_kick: 'Kick',
    type_softban: 'Softban',
    type_mute: 'Mute',
    type_unmute: 'Unmute',
    type_warn: 'Warning',
    type_unwarn: 'Warning removed',
    type_clearwarns: 'Warnings cleared',
    type_purge: 'Messages purged',
    type_lock: 'Channel locked',
    type_unlock: 'Channel unlocked',
    type_slowmode: 'Slowmode changed',
    type_nick: 'Nickname changed',
    type_automod: 'AutoMod',
    caseTitle: '{type} | Case #{id}',
    member: 'Member',
    moderator: 'Moderator',
    reason: 'Reason',
    duration: 'Duration',
    expires: 'Expires',
    channel: 'Channel',
    details: 'Details',
    none: 'No reason given',
    dm_ban: 'You have been **banned** from **{server}**.',
    dm_tempban: 'You have been **banned** from **{server}** for **{duration}**.',
    dm_kick: 'You have been **kicked** from **{server}**.',
    dm_softban: 'You have been **kicked** from **{server}** and your recent messages were removed.',
    dm_mute: 'You have been **muted** in **{server}** for **{duration}**.',
    dm_unmute: 'You are **no longer muted** in **{server}**.',
    dm_warn: 'You have received a **warning** in **{server}**.',
    dm_automod: 'AutoMod action in **{server}**.',
    dm_reason: '**Reason:** {reason}',
    dm_moderator: '**Moderator:** {moderator}',
    dm_warnCount: '**Active warnings:** {count}',
  },
  ru: {
    type_ban: 'Бан',
    type_tempban: 'Временный бан',
    type_unban: 'Разбан',
    type_kick: 'Кик',
    type_softban: 'Софтбан',
    type_mute: 'Мут',
    type_unmute: 'Размут',
    type_warn: 'Предупреждение',
    type_unwarn: 'Предупреждение снято',
    type_clearwarns: 'Предупреждения очищены',
    type_purge: 'Сообщения удалены',
    type_lock: 'Канал закрыт',
    type_unlock: 'Канал открыт',
    type_slowmode: 'Медленный режим',
    type_nick: 'Ник изменён',
    type_automod: 'Автомодерация',
    caseTitle: '{type} | Случай #{id}',
    member: 'Участник',
    moderator: 'Модератор',
    reason: 'Причина',
    duration: 'Длительность',
    expires: 'Истекает',
    channel: 'Канал',
    details: 'Подробности',
    none: 'Причина не указана',
    dm_ban: 'Вы были **забанены** на сервере **{server}**.',
    dm_tempban: 'Вы были **забанены** на сервере **{server}** на **{duration}**.',
    dm_kick: 'Вы были **кикнуты** с сервера **{server}**.',
    dm_softban: 'Вы были **кикнуты** с сервера **{server}**, ваши последние сообщения удалены.',
    dm_mute: 'Вам выдан **мут** на сервере **{server}** на **{duration}**.',
    dm_unmute: 'С вас **снят мут** на сервере **{server}**.',
    dm_warn: 'Вы получили **предупреждение** на сервере **{server}**.',
    dm_automod: 'Действие автомодерации на сервере **{server}**.',
    dm_reason: '**Причина:** {reason}',
    dm_moderator: '**Модератор:** {moderator}',
    dm_warnCount: '**Активных предупреждений:** {count}',
  },
};

/** Translated label for a case type. */
export function caseTypeLabel(type, lang = 'en') {
  return tr(S, lang, `type_${type}`);
}

/** Mod-log embed for a case. */
export function caseEmbed(ctx, c, lang = ctx.config.staffLanguage ?? 'en') {
  const embed = new EmbedBuilder()
    .setColor(COLORS[c.type] ?? ctx.brandColor())
    .setTitle(tr(S, lang, 'caseTitle', { type: caseTypeLabel(c.type, lang), id: c.id }))
    .setTimestamp(c.createdAt);
  if (c.targetId) {
    embed.addFields({ name: tr(S, lang, 'member'), value: `<@${c.targetId}> \`${c.targetTag}\`\n\`${c.targetId}\``, inline: true });
  }
  embed.addFields({ name: tr(S, lang, 'moderator'), value: `<@${c.moderatorId}> \`${c.moderatorTag}\``, inline: true });
  if (c.channelId) embed.addFields({ name: tr(S, lang, 'channel'), value: `<#${c.channelId}>`, inline: true });
  if (c.durationMs) embed.addFields({ name: tr(S, lang, 'duration'), value: formatDuration(c.durationMs, lang), inline: true });
  if (c.expiresAt) {
    embed.addFields({ name: tr(S, lang, 'expires'), value: `<t:${Math.floor(c.expiresAt / 1000)}:R>`, inline: true });
  }
  embed.addFields({ name: tr(S, lang, 'reason'), value: truncate(c.reason || tr(S, lang, 'none'), 1024) });
  if (c.details) embed.addFields({ name: tr(S, lang, 'details'), value: truncate(c.details, 1024) });
  return embed;
}

/**
 * Record a case and post it to the mod-log.
 * @param {object} ctx
 * @param {import('discord.js').Guild} guild
 * @param {{ type: string, target?: { id: string, tag?: string, username?: string } | null,
 *           moderator: { id: string, tag?: string, username?: string },
 *           reason?: string|null, durationMs?: number|null, expiresAt?: number|null,
 *           channelId?: string|null, details?: string|null }} data
 * @returns {Promise<object>} the stored case
 */
export async function createCase(ctx, guild, data) {
  const g = ctx.store.guild(guild.id);
  const c = {
    id: g.nextCase++,
    type: data.type,
    targetId: data.target?.id ?? null,
    targetTag: data.target ? (data.target.tag ?? data.target.username ?? data.target.id) : null,
    moderatorId: data.moderator.id,
    moderatorTag: data.moderator.tag ?? data.moderator.username ?? data.moderator.id,
    reason: data.reason ? truncate(data.reason, 1000) : null,
    createdAt: Date.now(),
    durationMs: data.durationMs ?? null,
    expiresAt: data.expiresAt ?? null,
    active: true,
    channelId: data.channelId ?? null,
    details: data.details ?? null,
  };
  g.cases.push(c);
  ctx.store.save();
  await sendLog(ctx, guild, 'modlog', { embeds: [caseEmbed(ctx, c)] });
  return c;
}

/** Find a case by number. */
export function getCase(ctx, guildId, id) {
  return ctx.store.guild(guildId).cases.find((c) => c.id === Number(id)) ?? null;
}

/** Cases, newest first, optionally filtered. */
export function listCases(ctx, guildId, { targetId, type, activeOnly = false } = {}) {
  return ctx.store
    .guild(guildId)
    .cases.filter(
      (c) => (!targetId || c.targetId === targetId) && (!type || c.type === type) && (!activeOnly || c.active),
    )
    .sort((a, b) => b.id - a.id);
}

/** Active warnings of a user, newest first. */
export function activeWarnings(ctx, guildId, userId) {
  return listCases(ctx, guildId, { targetId: userId, type: 'warn', activeOnly: true });
}

/** Mark a case inactive (e.g. remove a warning). Returns the case or null. */
export function deactivateCase(ctx, guildId, id) {
  const c = getCase(ctx, guildId, id);
  if (!c) return null;
  c.active = false;
  ctx.store.save();
  return c;
}

/**
 * DM a member about an action, in their language. Call BEFORE kicking/banning
 * (afterwards there is no shared server and the DM usually fails).
 * @param {object} ctx
 * @param {import('discord.js').Guild} guild
 * @param {import('discord.js').User} user
 * @param {{ type: string, reason?: string|null, durationMs?: number|null,
 *           moderator?: { tag?: string, username?: string } | null, warnCount?: number }} info
 * @returns {Promise<boolean>} delivered?
 */
export async function notifyUser(ctx, guild, user, info) {
  if (!ctx.config.moderation?.dmUsers) return false;
  if (user.bot) return false;
  const member = guild.members.cache.get(user.id) ?? null;
  const lang = (member && ctx.memberLang(member)) || 'en';
  const key = `dm_${info.type}`;
  if (!S.en[key]) return false;
  const lines = [
    tr(S, lang, key, {
      server: guild.name,
      duration: info.durationMs ? formatDuration(info.durationMs, lang) : '',
    }),
    tr(S, lang, 'dm_reason', { reason: info.reason || tr(S, lang, 'none') }),
  ];
  if (ctx.config.moderation?.showModerator && info.moderator) {
    lines.push(tr(S, lang, 'dm_moderator', { moderator: info.moderator.tag ?? info.moderator.username ?? '?' }));
  }
  if (typeof info.warnCount === 'number') lines.push(tr(S, lang, 'dm_warnCount', { count: info.warnCount }));
  const embed = new EmbedBuilder()
    .setColor(COLORS[info.type] ?? ctx.brandColor())
    .setDescription(lines.join('\n'))
    .setTimestamp();
  const icon = guild.iconURL();
  embed.setAuthor(icon ? { name: guild.name, iconURL: icon } : { name: guild.name });
  return safeDM(user, { embeds: [embed] });
}
