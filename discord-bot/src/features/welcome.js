/**
 * Welcome messages.
 *
 * Discord's own "X joined the server" system messages are deleted (welcome.deleteJoinMessages;
 * /setup also turns them off in the server settings), and the bot posts its own cute welcome
 * embed instead: text from content/templates/welcome.<lang>.md, picture from config.assets.welcome.
 *
 * When (config.welcome.trigger):
 *   'language' → when the member picks a language, in that language's welcome channel
 *                (language.js calls postWelcome). Recommended: the member sees the greeting
 *                right away, and the optional ping (welcome.pingUser) reaches them.
 *   'join'     → as soon as the member joins, in every language's welcome channel. The trade-off:
 *                a newcomer sees only the language gate until they pick a language, so they
 *                cannot see these greetings yet (they find the one in their language's channel
 *                later), and members of both languages see a welcome for someone who has not
 *                chosen yet. A mention in a channel the member cannot view never notifies them,
 *                so in this mode the welcome carries no ping, whatever welcome.pingUser says.
 *                (Posting where newcomers can see it is not an option: they must see only the
 *                language channel.)
 * A member is welcomed at most once per language (store: g.welcomed[userId] = ['ru', 'en']), so
 * switching languages back and forth or leaving and re-joining does not spam the channel.
 */
import { EmbedBuilder, Events, MessageType, RESTJSONErrorCodes, escapeMarkdown } from 'discord.js';
import { assetFile } from '../core/assets.js';
import { LANGS, fill, tr } from '../core/i18n.js';
import { toDiscordPayload } from '../core/messages.js';
import { parseEmbedTemplate, readTemplate, render } from '../core/template.js';
import { discordCode, parseColor } from '../core/util.js';

/** escapeMarkdown options for member names: also links, headings and list markers. */
const NAME_ESCAPES = { maskedLink: true, heading: true, bulletedList: true, numberedList: true };

// Only used when content/templates/welcome.<lang>.md is missing or empty.
const S = {
  en: {
    fallback: 'Welcome ˚₊‧\nʕ•ᴥ•ʔ Welcome {user} to **{server}**! Have a look at {channel:rules} and have fun ~',
  },
  ru: {
    fallback:
      'Добро пожаловать ˚₊‧\n' +
      'ʕ•ᴥ•ʔ Привет, {user}! Рады видеть тебя на **{server}**. Загляни в {channel:rules} — и вперёд ~',
  },
};

/**
 * Message payload (core/messages.js format) of the welcome for `member` in `lang`.
 * `ping`: false → no mention above the embed, even with welcome.pingUser.
 */
function welcomePayload(ctx, member, lang, { ping = true } = {}) {
  const { guild } = member;
  const cfg = ctx.config.welcome ?? {};
  const pingUser = Boolean(cfg.pingUser) && ping;

  let template = readTemplate('welcome', lang);
  if (!template?.trim()) {
    ctx.log.warn(`[welcome] content/templates/welcome.${lang}.md is missing or empty: using a short built-in text.`);
    template = tr(S, lang, 'fallback');
  }
  // {user} and {username} are filled in after render(), so a display name such as "{invite}" or
  // "{role:admin}" stays plain text instead of being expanded as a placeholder. The name is
  // fully escaped: "[Free Nitro](https://…)" must not become a disguised link in the embed.
  const text = fill(render(ctx, guild, template, { lang }), {
    user: `<@${member.id}>`,
    username: escapeMarkdown(member.displayName, NAME_ESCAPES),
  });
  const { title, description } = parseEmbedTemplate(text);

  const embed = new EmbedBuilder()
    .setColor(parseColor(cfg.color) ?? ctx.brandColor())
    .setAuthor({ name: guild.name, iconURL: guild.iconURL() ?? undefined })
    .setTimestamp();
  if (title) embed.setTitle(title);
  if (description) embed.setDescription(description);

  const files = [];
  // Top-right picture: the member's avatar (welcome.showAvatar), else config.assets.welcomeThumbnail
  // (the Plaque Rust backpack mascot by default).
  if (cfg.showAvatar) {
    embed.setThumbnail(member.displayAvatarURL({ size: 256 }));
  } else {
    const thumb = assetFile(ctx.config.assets?.welcomeThumbnail, lang, 'welcome-thumb');
    if (thumb) {
      embed.setThumbnail(`attachment://${thumb.name}`);
      files.push(thumb);
    }
  }

  // assets/welcome.<lang>.* wins over assets/welcome.*; a stable name for attachment://.
  const file = assetFile(ctx.config.assets?.welcome, lang, 'welcome');
  if (file) {
    embed.setImage(`attachment://${file.name}`);
    files.push(file);
  }

  // Mentions inside an embed never notify, so the optional ping goes in the message content.
  return {
    content: pingUser ? `<@${member.id}>` : undefined,
    embeds: [embed],
    files,
    allowedMentions: pingUser ? { users: [member.id] } : { parse: [] },
  };
}

/**
 * Post the welcome message for `member` in the welcome channel of `lang` ('<lang>.welcome'),
 * at most once per member and language. Throws if Discord refuses the message.
 * @param {object} ctx
 * @param {import('discord.js').GuildMember} member
 * @param {'ru'|'en'} lang
 * @param {{ ping?: boolean }} [opts] ping: false → never mention the member above the embed (used
 *   on join: the newcomer cannot see the welcome channels yet, so a ping could not notify them)
 * @returns {Promise<import('discord.js').Message|null>} the message, or null when skipped
 *   (no welcome channel, e.g. before /setup, or this member was already welcomed in `lang`)
 */
export async function postWelcome(ctx, member, lang, { ping = true } = {}) {
  const { guild } = member;
  const channel = ctx.channel(guild, `${lang}.welcome`);
  if (!channel?.isTextBased()) return null;

  const g = ctx.store.guild(guild.id);
  const done = g.welcomed[member.id] ?? [];
  if (done.includes(lang)) return null;

  const payload = welcomePayload(ctx, member, lang, { ping });
  // Recorded before sending, so a second trigger arriving while this message is on its way
  // (e.g. a quick double click) finds the record and does not post a duplicate.
  g.welcomed[member.id] = [...done, lang];
  ctx.store.save();
  try {
    return await channel.send(toDiscordPayload(payload));
  } catch (err) {
    // Nothing was posted: forget the record so that a later trigger can try again.
    const rest = (g.welcomed[member.id] ?? []).filter((l) => l !== lang);
    if (rest.length) g.welcomed[member.id] = rest;
    else delete g.welcomed[member.id];
    ctx.store.save();
    throw err;
  }
}

export default {
  name: 'welcome',

  init(ctx) {
    // Delete Discord's "X joined the server" system messages.
    ctx.client.on(Events.MessageCreate, async (message) => {
      try {
        if (message.type !== MessageType.UserJoin || !message.inGuild()) return;
        if (!ctx.isManagedGuild(message.guild) || !ctx.config.welcome?.deleteJoinMessages) return;
        await message.delete();
      } catch (err) {
        if (discordCode(err) === RESTJSONErrorCodes.UnknownMessage) return; // already deleted
        ctx.log.warn(`[welcome] Could not delete a "joined the server" message: ${err.message}`);
      }
    });

    // trigger 'join': welcome new members in every language's welcome channel right away — without
    // a ping: until they pick a language they cannot see those channels, so it would not notify them.
    ctx.client.on(Events.GuildMemberAdd, async (member) => {
      try {
        const cfg = ctx.config.welcome;
        if (!ctx.isManagedGuild(member.guild) || !cfg?.enabled || cfg.trigger !== 'join' || member.user.bot) return;
        for (const lang of LANGS) {
          try {
            await postWelcome(ctx, member, lang, { ping: false });
          } catch (err) {
            ctx.log.error(`[welcome] Could not welcome ${member.user.tag} in ${lang}.welcome:`, err);
          }
        }
      } catch (err) {
        ctx.log.error('[welcome] guildMemberAdd handler failed:', err);
      }
    });
  },
};
