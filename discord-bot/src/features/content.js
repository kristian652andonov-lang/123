/**
 * Channel content: every file content/channels/<scope>/<key>.md is posted in the channel with the
 * layout key '<scope>.<key>' (ru/info.md → 'ru.info') and kept up to date. Also: /refresh.
 *
 * A file is rendered (placeholders, see core/template.js), split into messages (`---` lines,
 * 2000 characters, {attach:NAME} pictures) and synced with core/messages.js: unchanged posts are
 * left alone, changed ones are edited in place and missing ones are posted again. When a file is
 * deleted, its post is deleted too.
 */
import path from 'node:path';
import {
  ChannelType,
  EmbedBuilder,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  codeBlock,
  escapeCodeBlock,
} from 'discord.js';
import { COMMON, tr } from '../core/i18n.js';
import { syncMessages } from '../core/messages.js';
import { PATHS } from '../core/paths.js';
import { listChannelContent, readTextFile, render, toPayloads } from '../core/template.js';
import { truncate } from '../core/util.js';

const NAME = 'content';
/** Store record key prefix: g.messages['content:ru.info']. */
const RECORD_PREFIX = 'content:';
/** Channel types a post can be synced into. */
const POSTABLE = new Set([ChannelType.GuildText, ChannelType.GuildAnnouncement]);
/** Posts never ping anyone, whatever mentions the text contains. */
const NO_MENTIONS = { parse: [] };

const COLOR_ERROR = 0xe53935;
const COLOR_WARN = 0xffb300;

const S = {
  en: {
    reloadFailed:
      '❌ Could not reload the settings, so nothing was changed: the bot keeps using the previous ones. ' +
      'Fix the problem below and run `/refresh` again.',
    syntaxHint:
      '💡 A syntax error usually means a missing comma, quote or bracket. To see the exact line, run ' +
      '`node --check config/config.js` (and `node --check config/layout.js`) in the bot folder.',
    reloaded: '✅ Settings reloaded.',
    title: '🔄 Refresh complete',
    titleErrors: '⚠️ Refresh finished with errors',
    description: 'Settings were reloaded, and every bot post and panel was checked and updated where needed.',
    postsField: '📄 Channel posts (content/channels)',
    counts:
      '🆕 New: **{posted}** · ✏️ Updated: **{edited}** · ✅ Unchanged: **{unchanged}** · ' +
      '🗑️ Removed: **{removed}** · ⏭️ Skipped: **{skipped}**',
    changesField: 'Changes',
    skippedField: 'Skipped',
    skip_missing: 'no such channel: add it to config/layout.js and run /setup',
    skip_type: 'not a text or announcement channel',
    errorsField: 'Errors (details in the bot console)',
    footer: 'Changes to channels and roles (config/layout.js) are applied with /setup.',
  },
  ru: {
    reloadFailed:
      '❌ Не удалось перечитать настройки, поэтому ничего не изменилось: бот продолжает работать со старыми. ' +
      'Исправьте ошибку ниже и снова выполните `/refresh`.',
    syntaxHint:
      '💡 Синтаксическая ошибка обычно означает пропущенную запятую, кавычку или скобку. Чтобы увидеть точную ' +
      'строку, выполните в папке бота `node --check config/config.js` (и `node --check config/layout.js`).',
    reloaded: '✅ Настройки перечитаны.',
    title: '🔄 Обновление завершено',
    titleErrors: '⚠️ Обновление завершено с ошибками',
    description: 'Настройки перечитаны, все посты и панели бота проверены и при необходимости обновлены.',
    postsField: '📄 Посты в каналах (content/channels)',
    counts:
      '🆕 Новых: **{posted}** · ✏️ Изменено: **{edited}** · ✅ Без изменений: **{unchanged}** · ' +
      '🗑️ Удалено: **{removed}** · ⏭️ Пропущено: **{skipped}**',
    changesField: 'Изменения',
    skippedField: 'Пропущено',
    skip_missing: 'такого канала нет: добавьте его в config/layout.js и выполните /setup',
    skip_type: 'это не текстовый канал и не канал объявлений',
    errorsField: 'Ошибки (подробности в консоли бота)',
    footer: 'Изменения каналов и ролей (config/layout.js) применяются командой /setup.',
  },
};

/**
 * @typedef {object} SyncSummary
 * @property {string[]} posted     channel keys whose post was (re)posted
 * @property {string[]} edited     … edited in place
 * @property {string[]} unchanged  … already up to date
 * @property {string[]} removed    … deleted (file removed or emptied)
 * @property {{ key: string, reason: 'missing'|'type' }[]} skipped  files without a usable channel
 * @property {{ key: string, message: string }[]} errors            files that failed
 */

/** Guild id → summary of its last sync (shown by /refresh). */
const lastSync = new Map();
/** 'guildId:channelKey' already reported as skipped, so the console isn't spammed on every sync. */
const warnedSkips = new Set();
/** Guild id → sync in progress. Runs are queued: two overlapping runs could both post a missing message. */
const running = new Map();

const relative = (file) => path.relative(PATHS.root, file);

/**
 * Post or update every content file in its channel and delete the posts of removed files.
 * A failing file does not stop the others: failures are logged and listed in `errors`.
 * Calls for the same guild run one after another.
 * @param {object} ctx
 * @param {import('discord.js').Guild} guild
 * @returns {Promise<SyncSummary>}
 */
export function syncChannelContent(ctx, guild) {
  const run = (running.get(guild.id) ?? Promise.resolve())
    .catch(() => {}) // a failed earlier run must not block this one
    .then(() => runSync(ctx, guild));
  running.set(guild.id, run);
  const cleanUp = () => {
    if (running.get(guild.id) === run) running.delete(guild.id);
  };
  run.then(cleanUp, cleanUp);
  return run;
}

async function runSync(ctx, guild) {
  const g = ctx.store.guild(guild.id);
  /** @type {SyncSummary} */
  const summary = { posted: [], edited: [], unchanged: [], removed: [], skipped: [], errors: [] };
  const entries = listChannelContent();

  for (const { channelKey, lang, file } of entries) {
    const recordKey = RECORD_PREFIX + channelKey;
    const skipId = `${guild.id}:${channelKey}`;
    try {
      const channel = ctx.channel(guild, channelKey);
      if (!channel || !POSTABLE.has(channel.type)) {
        const reason = channel ? 'type' : 'missing';
        summary.skipped.push({ key: channelKey, reason });
        if (!warnedSkips.has(skipId)) {
          warnedSkips.add(skipId);
          const why =
            reason === 'missing'
              ? `there is no channel "${channelKey}" (add it to config/layout.js and run /setup)`
              : `channel "${channelKey}" is not a text or announcement channel`;
          ctx.log.warn(`[content] ${relative(file)} is not posted in "${guild.name}": ${why}.`);
        }
        continue;
      }
      warnedSkips.delete(skipId); // warn again if the channel disappears later

      const text = readTextFile(file);
      if (text === null) throw new Error(`could not read ${relative(file)}`);
      const payloads = toPayloads(ctx, render(ctx, guild, text, { lang }), lang).map((p) => ({
        ...p,
        allowedMentions: NO_MENTIONS,
      }));
      // An empty file (e.g. only a comment) means "no post": nothing to do if none was posted before.
      if (!payloads.length && !g.messages[recordKey]) {
        summary.unchanged.push(channelKey);
        continue;
      }
      const { status } = await syncMessages(ctx, guild, recordKey, channel, payloads);
      summary[status].push(channelKey);
    } catch (err) {
      summary.errors.push({ key: channelKey, message: err.message });
      ctx.log.error(`[content] Could not sync ${channelKey} in "${guild.name}":`, err);
    }
  }

  await removeOrphans(ctx, guild, new Set(entries.map((e) => RECORD_PREFIX + e.channelKey)), summary);

  lastSync.set(guild.id, summary);
  if (summary.posted.length || summary.edited.length || summary.removed.length) {
    ctx.log.info(
      `[content] "${guild.name}": ${summary.posted.length} posted, ${summary.edited.length} edited, ` +
        `${summary.removed.length} removed, ${summary.unchanged.length} unchanged.`,
    );
  }
  return summary;
}

/** Delete the posts of content files that no longer exist (records not in `wanted`). */
async function removeOrphans(ctx, guild, wanted, summary) {
  const g = ctx.store.guild(guild.id);
  for (const [recordKey, rec] of Object.entries(g.messages)) {
    if (!recordKey.startsWith(RECORD_PREFIX) || wanted.has(recordKey)) continue;
    const channelKey = recordKey.slice(RECORD_PREFIX.length);
    try {
      const channel = guild.channels.cache.get(rec?.channelId);
      if (channel?.isTextBased()) {
        await syncMessages(ctx, guild, recordKey, channel, []);
      } else {
        // The channel is gone and its messages with it: only the record is left.
        delete g.messages[recordKey];
        ctx.store.save();
      }
      summary.removed.push(channelKey);
    } catch (err) {
      summary.errors.push({ key: channelKey, message: err.message });
      ctx.log.error(`[content] Could not delete the old post ${channelKey} in "${guild.name}":`, err);
    }
  }
}

// ----------------------------------------------------------------------------- /refresh

/**
 * Message of a settings error. When config/*.js throws while running (e.g. an unquoted word),
 * Node keeps the file and line only in the stack, as a file URL with loader.js's cache-busting
 * query: "at file:///C:/bot/config/layout.js?v=3-0:12:9" → appended as "config/layout.js:12:9".
 * (For syntax errors Node gives no location at all, hence the `node --check` hint.)
 */
function settingsErrorText(err) {
  const message = err?.message || String(err);
  const where = String(err?.stack ?? '').match(/\/(config\/[^/?:\s]+\.js)(?:\?[^:\s]*)?:(\d+):(\d+)/);
  return where ? `${message}\n    at ${where[1]}:${where[2]}:${where[3]}` : message;
}

function reloadErrorReply(err, lang) {
  const detail = truncate(escapeCodeBlock(settingsErrorText(err)), 1400);
  const lines = [tr(S, lang, 'reloadFailed'), codeBlock(detail)];
  if (err instanceof SyntaxError) lines.push(tr(S, lang, 'syntaxHint'));
  return { content: lines.join('\n'), allowedMentions: NO_MENTIONS };
}

/** Clickable mention of a channel by layout key, or the key itself when the channel is gone. */
function channelLabel(ctx, guild, key) {
  const channel = ctx.channel(guild, key);
  return channel ? `<#${channel.id}>` : `\`${key}\``;
}

const fieldValue = (lines) => truncate(lines.join('\n'), 1024);

/**
 * @param {SyncSummary|undefined} summary this module's part of the sync
 * @param {string[]} errors everything ctx.syncAll() returned
 */
function summaryEmbed(ctx, guild, lang, summary, errors) {
  const fileErrors = (summary?.errors ?? []).map((e) => `\`${e.key}\`: ${e.message}`);
  // When files failed, sync() also threw them into ctx.syncAll()'s list as one joined line
  // ('content: …', see bot.js). Show them once, one line per file.
  const otherErrors = fileErrors.length ? errors.filter((e) => !e.startsWith(`${NAME}: `)) : errors;
  const allErrors = [...fileErrors, ...otherErrors];

  const embed = new EmbedBuilder()
    .setColor(allErrors.length ? COLOR_ERROR : summary?.skipped.length ? COLOR_WARN : ctx.brandColor())
    .setTitle(tr(S, lang, allErrors.length ? 'titleErrors' : 'title'))
    .setDescription(tr(S, lang, 'description'))
    .setFooter({ text: tr(S, lang, 'footer') })
    .setTimestamp();

  if (summary) {
    const counts = {
      posted: summary.posted.length,
      edited: summary.edited.length,
      unchanged: summary.unchanged.length,
      removed: summary.removed.length,
      skipped: summary.skipped.length,
    };
    embed.addFields({ name: tr(S, lang, 'postsField'), value: tr(S, lang, 'counts', counts) });
    const changes = [
      ...summary.posted.map((key) => `🆕 ${channelLabel(ctx, guild, key)}`),
      ...summary.edited.map((key) => `✏️ ${channelLabel(ctx, guild, key)}`),
      ...summary.removed.map((key) => `🗑️ \`${key}\``),
    ];
    if (changes.length) embed.addFields({ name: tr(S, lang, 'changesField'), value: fieldValue(changes) });
    if (summary.skipped.length) {
      const skipped = summary.skipped.map((s) => `\`${s.key}\`: ${tr(S, lang, `skip_${s.reason}`)}`);
      embed.addFields({ name: tr(S, lang, 'skippedField'), value: fieldValue(skipped) });
    }
  }
  if (allErrors.length) {
    const lines = allErrors.map((e) => `• ${truncate(e, 300)}`);
    embed.addFields({ name: tr(S, lang, 'errorsField'), value: fieldValue(lines) });
  }
  return embed;
}

/** /refresh: reload config + layout from disk, then re-sync every module's posts and panels. */
async function refresh(ctx, interaction) {
  const lang = ctx.interactionLang(interaction);
  // Server admins can override the default command permission, so check again here.
  if (!ctx.isAdmin(interaction.member)) {
    await interaction.reply({ content: tr(COMMON, lang, 'noPermission'), flags: MessageFlags.Ephemeral });
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    await ctx.reload();
  } catch (err) {
    ctx.log.warn(`[content] /refresh: settings were not reloaded: ${err.message}`);
    await interaction.editReply(reloadErrorReply(err, lang));
    return;
  }

  const { guild } = interaction;
  if (!ctx.isSetUp(guild)) {
    await interaction.editReply({ content: `${tr(S, lang, 'reloaded')}\n${tr(COMMON, lang, 'notSetUp')}` });
    return;
  }

  const errors = await ctx.syncAll(guild);
  await interaction.editReply({ embeds: [summaryEmbed(ctx, guild, lang, lastSync.get(guild.id), errors)] });
}

export default {
  name: NAME,
  commands: [
    new SlashCommandBuilder()
      .setName('refresh')
      .setDescription("Reload the settings and update all of the bot's posts and panels")
      .setDescriptionLocalizations({ ru: 'Перечитать настройки и обновить все посты и панели бота' })
      .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
      .setContexts(InteractionContextType.Guild),
  ],
  handlers: { refresh },

  async sync(ctx, guild) {
    const { errors } = await syncChannelContent(ctx, guild);
    // Thrown only after every file was tried, so that ctx.syncAll() reports the failures too
    // (startup log, /setup report). /refresh lists them per file from the summary instead.
    if (errors.length) throw new Error(errors.map((e) => `${e.key}: ${e.message}`).join('; '));
  },
};
