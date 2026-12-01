/**
 * /wipe — admin-only wipe announcement.
 *
 *   /wipe promocode:<code> [server_ip] [note]
 *     → private preview (in the admin's language) with "Post" / "Cancel" buttons, because the
 *       real post pings everyone and cannot be taken back
 *     → "Post" publishes a localized announcement in every language's wipe channel
 *       ('ru.wipe', 'en.wipe'): server wiped + promocode + server IP + store link + Discord link,
 *       text from content/templates/wipe.<lang>.md, optional banner, ping per config.wipe.ping;
 *       announcement channels are crossposted to following servers; logged to server-log.
 *
 * Settings: config.wipe (serverIp, ping, image), config.links.store, config.links.discord.
 */
import crypto from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';
import { COMMON, LANGS, tr } from '../core/i18n.js';
import { fillVars, parseEmbedTemplate, readTemplate, render } from '../core/template.js';
import { assetFile } from '../core/assets.js';
import { toDiscordPayload } from '../core/messages.js';
import { sendLog } from '../core/logs.js';
import { truncate } from '../core/util.js';

/** How long a preview's buttons stay valid. */
const PENDING_TTL_MS = 10 * 60 * 1000;
/** Previews waiting for "Post" / "Cancel": id → { guildId, userId, promocode, serverIp, note, createdAt }. */
const pending = new Map();

const S = {
  en: {
    previewIntro:
      '👀 **Preview** — this is how the announcement will look.\nIt will be posted in {channels}{ping}.\nPress **Post** to publish it, or **Cancel**.',
    pingEveryone: ' and will ping **@everyone** who can see those channels',
    pingHere: ' and will ping **@here** (members who are online)',
    post: 'Post',
    cancel: 'Cancel',
    posting: '⏳ Posting the wipe announcement…',
    done: '✅ Wipe announcement posted:\n{results}',
    partial: '⚠️ The wipe announcement was posted only in some channels:\n{results}',
    nothingPosted: '❌ The wipe announcement was NOT posted:\n{results}',
    cancelled: '✖ Cancelled — nothing was posted.',
    expired: '⌛ This preview has expired. Run `/wipe` again.',
    notYours: '❌ Only the admin who ran `/wipe` can use these buttons.',
    noChannels: '⚠️ There is no wipe channel yet. Run `/setup` first.',
    noIp:
      '⚠️ No server IP is set. Add it in `config/config.js` (`wipe.serverIp`, or the address of your server in `servers`) and run `/refresh` — or type it in the `server_ip` option of `/wipe`.',
    badCode: '❌ The promocode can only be one line without backticks.',
    noStore: '\n⚠️ `links.store` is empty in the config, so the post has no store link.',
    failed: 'failed',
    logTitle: '☢️ Wipe announcement posted',
    logBy: 'Posted by',
    logCode: 'Promocode',
    logIp: 'Server IP',
    logWhere: 'Channels',
  },
  ru: {
    previewIntro:
      '👀 **Предпросмотр** — так будет выглядеть объявление.\nОно будет опубликовано в {channels}{ping}.\nНажмите **Опубликовать** или **Отмена**.',
    pingEveryone: ' с упоминанием **@everyone** (все, кто видит эти каналы)',
    pingHere: ' с упоминанием **@here** (участники в сети)',
    post: 'Опубликовать',
    cancel: 'Отмена',
    posting: '⏳ Публикую объявление о вайпе…',
    done: '✅ Объявление о вайпе опубликовано:\n{results}',
    partial: '⚠️ Объявление о вайпе опубликовано только в части каналов:\n{results}',
    nothingPosted: '❌ Объявление о вайпе НЕ опубликовано:\n{results}',
    cancelled: '✖ Отменено — ничего не опубликовано.',
    expired: '⌛ Время предпросмотра истекло. Выполните `/wipe` ещё раз.',
    notYours: '❌ Эти кнопки может нажать только администратор, который выполнил `/wipe`.',
    noChannels: '⚠️ Канала для вайпов ещё нет. Сначала выполните `/setup`.',
    noIp:
      '⚠️ IP сервера не указан. Добавьте его в `config/config.js` (`wipe.serverIp` или адрес сервера в `servers`) и выполните `/refresh` — или укажите его в параметре `server_ip` команды `/wipe`.',
    badCode: '❌ Промокод должен быть одной строкой без обратных кавычек.',
    noStore: '\n⚠️ В настройках пустой `links.store`, поэтому в объявлении нет ссылки на магазин.',
    failed: 'ошибка',
    logTitle: '☢️ Опубликовано объявление о вайпе',
    logBy: 'Опубликовал',
    logCode: 'Промокод',
    logIp: 'IP сервера',
    logWhere: 'Каналы',
  },
};

/** Used when content/templates/wipe.<lang>.md is missing. */
const FALLBACK = {
  en: '# ☢️ WIPE! ☢️\n**{server}** has just wiped — grab a rock and start fresh!\n{note}\n\n🎁 **Promocode:** `{promocode}`\n🎮 **Server IP:** `connect {serverIp}`\n🛒 **Store:** {store}\n💬 **Discord:** {discord}',
  ru: '# ☢️ ВАЙП! ☢️\nНа **{server}** только что прошёл вайп — бери камень и начинай заново!\n{note}\n\n🎁 **Промокод:** `{promocode}`\n🎮 **IP сервера:** `connect {serverIp}`\n🛒 **Магазин:** {store}\n💬 **Discord:** {discord}',
};

const command = new SlashCommandBuilder()
  .setName('wipe')
  .setDescription('Announce a wipe with a promocode in every wipe channel (shows a preview first)')
  .setDescriptionLocalizations({ ru: 'Объявить вайп с промокодом во всех каналах вайпа (сначала предпросмотр)' })
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
  .setContexts(InteractionContextType.Guild)
  .addStringOption((o) =>
    o
      .setName('promocode')
      .setDescription('Promocode for the website')
      .setDescriptionLocalizations({ ru: 'Промокод для сайта' })
      .setRequired(true)
      .setMaxLength(100),
  )
  .addStringOption((o) =>
    o
      .setName('server_ip')
      .setDescription('Server IP for this post (default: from the settings)')
      .setDescriptionLocalizations({ ru: 'IP сервера для этого объявления (по умолчанию из настроек)' })
      .setMaxLength(100),
  )
  .addStringOption((o) =>
    o
      .setName('note')
      .setDescription('Optional extra line, e.g. "New map: 4500"')
      .setDescriptionLocalizations({ ru: 'Дополнительная строка, например «Новая карта: 4500»' })
      .setMaxLength(300),
  );

/** One line, no backticks (they would break the `code` formatting), trimmed. */
function oneLine(value) {
  return String(value ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim();
}

/** Server IP for a post: the command option, else config.wipe.serverIp, else the first server address. */
export function wipeServerIp(ctx, override) {
  const fromServers = (ctx.config.servers ?? []).find((s) => s?.address)?.address;
  return oneLine(override || ctx.config.wipe?.serverIp || fromServers || '').replace(/`/g, '');
}

/**
 * Build the localized wipe announcement (payload format of core/messages.js).
 * @param {object} ctx
 * @param {import('discord.js').Guild} guild
 * @param {'ru'|'en'} lang
 * @param {{ promocode: string, serverIp: string, note?: string }} data
 * @param {{ ping?: boolean }} [opts] ping=false for previews
 */
export function buildWipePayload(ctx, guild, lang, data, { ping = true } = {}) {
  const raw = readTemplate('wipe', lang) ?? FALLBACK[lang] ?? FALLBACK.en;
  const text = fillVars(render(ctx, guild, raw, { lang }), {
    promocode: data.promocode,
    serverIp: data.serverIp,
    note: data.note ?? '',
    store: ctx.config.links?.store ?? '',
    discord: ctx.inviteUrl(guild) ?? '',
  });
  const { title, description } = parseEmbedTemplate(text);
  const embed = new EmbedBuilder().setColor(ctx.brandColor()).setTimestamp();
  const icon = guild.iconURL();
  embed.setAuthor(icon ? { name: guild.name, iconURL: icon } : { name: guild.name });
  if (title) embed.setTitle(title);
  if (description) embed.setDescription(description);

  const imageName = ctx.config.wipe?.image;
  const file = imageName ? assetFile(ctx.config.assets?.[imageName] ?? imageName, lang, 'wipe') : null;
  if (file) embed.setImage(`attachment://${file.name}`);

  const mode = ping ? (ctx.config.wipe?.ping ?? 'everyone') : 'none';
  const content = mode === 'everyone' ? '@everyone' : mode === 'here' ? '@here' : undefined;
  return {
    content,
    embeds: [embed],
    files: file ? [file] : [],
    // 'everyone' in parse covers both @everyone and @here.
    allowedMentions: content ? { parse: ['everyone'] } : { parse: [] },
  };
}

/** Wipe channels that exist: [lang, channel][] */
function wipeChannels(ctx, guild) {
  return LANGS.map((lang) => [lang, ctx.channel(guild, `${lang}.wipe`)]).filter(([, ch]) => ch?.isTextBased());
}

function prunePending() {
  const now = Date.now();
  for (const [id, p] of pending) if (now - p.createdAt > PENDING_TTL_MS) pending.delete(id);
}

async function onWipe(ctx, interaction) {
  const lang = ctx.interactionLang(interaction);
  const { guild } = interaction;
  const ephemeral = (content) => interaction.reply({ content, flags: MessageFlags.Ephemeral });

  if (!ctx.isAdmin(interaction.member)) return ephemeral(tr(COMMON, lang, 'noPermission'));
  if (!ctx.isSetUp(guild)) return ephemeral(tr(COMMON, lang, 'notSetUp'));
  const channels = wipeChannels(ctx, guild);
  if (!channels.length) return ephemeral(tr(S, lang, 'noChannels'));

  const rawCode = interaction.options.getString('promocode', true);
  const promocode = oneLine(rawCode);
  if (!promocode || promocode.includes('`') || /[\r\n]/.test(rawCode)) return ephemeral(tr(S, lang, 'badCode'));
  const serverIp = wipeServerIp(ctx, interaction.options.getString('server_ip'));
  if (!serverIp) return ephemeral(tr(S, lang, 'noIp'));
  const note = oneLine(interaction.options.getString('note'));

  // Uploading the banner can take a moment → acknowledge first.
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  prunePending();
  const id = crypto.randomBytes(8).toString('hex');
  const data = { guildId: guild.id, userId: interaction.user.id, promocode, serverIp, note, createdAt: Date.now() };
  pending.set(id, data);

  const mode = ctx.config.wipe?.ping ?? 'everyone';
  const intro = tr(S, lang, 'previewIntro', {
    channels: channels.map(([, ch]) => `<#${ch.id}>`).join(', '),
    ping: mode === 'everyone' ? tr(S, lang, 'pingEveryone') : mode === 'here' ? tr(S, lang, 'pingHere') : '',
  });
  const preview = buildWipePayload(ctx, guild, lang, data, { ping: false });
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`wipe:post:${id}`).setStyle(ButtonStyle.Success).setLabel(tr(S, lang, 'post')).setEmoji('📣'),
    new ButtonBuilder().setCustomId(`wipe:cancel:${id}`).setStyle(ButtonStyle.Secondary).setLabel(tr(S, lang, 'cancel')),
  );
  const { files, embeds } = toDiscordPayload(preview);
  await interaction.editReply({
    content: intro + (ctx.config.links?.store ? '' : tr(S, lang, 'noStore')),
    embeds,
    files,
    components: [row],
    allowedMentions: { parse: [] },
  });
}

async function onButton(ctx, interaction) {
  const lang = ctx.interactionLang(interaction);
  const [, action, id] = interaction.customId.split(':');
  const data = id ? pending.get(id) : null;
  const cleared = { embeds: [], components: [], attachments: [] };

  if (!data || data.guildId !== interaction.guildId || Date.now() - data.createdAt > PENDING_TTL_MS) {
    if (id) pending.delete(id);
    return interaction.update({ content: tr(S, lang, 'expired'), ...cleared });
  }
  if (data.userId !== interaction.user.id) {
    return interaction.reply({ content: tr(S, lang, 'notYours'), flags: MessageFlags.Ephemeral });
  }
  if (!ctx.isAdmin(interaction.member)) {
    return interaction.reply({ content: tr(COMMON, lang, 'noPermission'), flags: MessageFlags.Ephemeral });
  }

  // Remove before doing anything else so a double click can never post twice.
  pending.delete(id);
  if (action !== 'post') return interaction.update({ content: tr(S, lang, 'cancelled'), ...cleared });

  await interaction.update({ content: tr(S, lang, 'posting'), ...cleared });
  const { guild } = interaction;
  const targets = wipeChannels(ctx, guild);
  if (!targets.length) {
    // The wipe channels were deleted while the preview was open.
    return interaction.editReply({ content: tr(S, lang, 'noChannels'), allowedMentions: { parse: [] } });
  }
  const results = [];
  const posted = [];
  for (const [chLang, channel] of targets) {
    try {
      const message = await channel.send(toDiscordPayload(buildWipePayload(ctx, guild, chLang, data)));
      if (channel.type === ChannelType.GuildAnnouncement && message.crosspostable) {
        await message.crosspost().catch((err) => ctx.log.debug(`Wipe crosspost skipped: ${err.message}`));
      }
      results.push(`• <#${channel.id}> — ${message.url}`);
      posted.push(`<#${channel.id}>`);
    } catch (err) {
      ctx.log.warn(`Wipe announcement in #${channel.name} failed: ${err.message}`);
      results.push(`• <#${channel.id}> — ❌ ${tr(S, lang, 'failed')}: ${truncate(err.message, 150)}`);
    }
  }
  const outcome = !posted.length ? 'nothingPosted' : posted.length < targets.length ? 'partial' : 'done';
  await interaction.editReply({ content: tr(S, lang, outcome, { results: results.join('\n') }), allowedMentions: { parse: [] } });

  if (posted.length) {
    const staffLang = ctx.config.staffLanguage ?? 'en';
    await sendLog(ctx, guild, 'serverlog', {
      embeds: [
        new EmbedBuilder()
          .setColor(ctx.brandColor())
          .setTitle(tr(S, staffLang, 'logTitle'))
          .addFields(
            { name: tr(S, staffLang, 'logBy'), value: `<@${interaction.user.id}> \`${interaction.user.tag}\``, inline: true },
            { name: tr(S, staffLang, 'logCode'), value: `\`${data.promocode}\``, inline: true },
            { name: tr(S, staffLang, 'logIp'), value: `\`${data.serverIp}\``, inline: true },
            { name: tr(S, staffLang, 'logWhere'), value: posted.join(' ') },
          )
          .setTimestamp(),
      ],
    });
  }
}

export default {
  name: 'wipe',
  commands: [command],
  handlers: { wipe: onWipe },
  components: { wipe: onButton },
};
