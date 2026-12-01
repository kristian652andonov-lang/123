/**
 * Language gate.
 *
 * A new member sees only the server-selection channel (layout key gate.language). The bot keeps
 * a panel there with one button per language. Pressing a button gives that language's role and
 * takes away every other language role in one single request, so a member never holds two
 * languages: each language role unlocks its own copy of the server, and only admins
 * (Administrator permission, server owner) see both copies. Members may switch at any time.
 *
 * The same rule is enforced when roles change in any other way (by hand, by another bot):
 * on guildMemberUpdate, and for every existing member once after start-up / the first /setup.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  Events,
  MessageFlags,
  RESTJSONErrorCodes,
} from 'discord.js';
import { assetFile } from '../core/assets.js';
import { COMMON, LANGS, tr } from '../core/i18n.js';
import { syncMessages } from '../core/messages.js';
import { parseEmbedTemplate, readTemplate, render } from '../core/template.js';
import { discordCode, truncate } from '../core/util.js';
import { postWelcome } from './welcome.js';

/** customId prefix of the panel buttons: 'lang:set:<lang>'. */
const PREFIX = 'lang';
/** Store record (g.messages) of the panel message. */
const RECORD = 'panel:language';
/** Minimum time between two language changes of the same member. */
const COOLDOWN_MS = 3000;
/** Nothing this module sends ever pings anyone. */
const NO_MENTIONS = { parse: [] };

const S = {
  en: {
    // Panel text used only when content/templates/language-panel.md is missing or empty.
    panelTitle: 'Language selection',
    panelText: '🇬🇧 Choose your language below to unlock the server channels.',
    done:
      '✅ Done! Your language: {language}\n' +
      'The server channels are open now. Take a look around:\n' +
      '📕 {channel:rules} · 📣 {channel:info} · 💬 {channel:chat}',
    already: '✅ You already have {language}. To switch, just press the other button.',
    cooldown: '⏳ Not so fast! Wait a couple of seconds and try again.',
    botTooLow: "⚠️ I can't change your language right now. Please let the server staff know.",
    botTooLowAdmin:
      "⚠️ I can't give out the language roles: I need the **Manage Roles** permission, and my role must be " +
      'above {roles}. Drag my role higher in Server Settings → Roles.',
    // Audit-log reasons (config.staffLanguage).
    reasonPicked: 'Picked a language: {language}',
    reasonOneLanguage: 'A member can only have one language role',
  },
  ru: {
    panelTitle: 'Выбор языка',
    panelText: '🇷🇺 Выбери язык ниже, чтобы открыть каналы сервера.',
    done:
      '✅ Готово! Твой язык: {language}\n' +
      'Каналы сервера теперь открыты, загляни сюда:\n' +
      '📕 {channel:rules} · 📣 {channel:info} · 💬 {channel:chat}',
    already: '✅ У тебя уже выбран {language}. Чтобы сменить язык, просто нажми другую кнопку.',
    cooldown: '⏳ Не так быстро! Подожди пару секунд и попробуй ещё раз.',
    botTooLow: '⚠️ Сейчас не получается сменить язык. Пожалуйста, сообщи об этом администрации сервера.',
    botTooLowAdmin:
      '⚠️ Не могу выдавать языковые роли: мне нужно право **Управлять ролями**, а моя роль должна стоять ' +
      'выше, чем {roles}. Перетащите мою роль выше в Настройках сервера → Роли.',
    reasonPicked: 'Выбор языка: {language}',
    reasonOneLanguage: 'У участника может быть только одна языковая роль',
  },
};

const staffLang = (ctx) => ctx.config.staffLanguage ?? 'en';
const ephemeral = (content) => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });

/** Member id → time of their last language change (only entries younger than COOLDOWN_MS are kept). */
const lastChange = new Map();
/** Guilds whose existing members were already checked since the bot started. */
const checkedGuilds = new Set();

/** The language roles that exist in `guild`, in LANGS order. */
function languageRoles(ctx, guild) {
  return LANGS.map((lang) => ({ lang, role: ctx.role(guild, lang) })).filter((x) => x.role);
}

/** Label and emoji of a language's button (config.language.buttons). */
function buttonConfig(ctx, lang) {
  const cfg = ctx.config.language?.buttons?.[lang] ?? {};
  return { label: truncate(cfg.label || lang.toUpperCase(), 80), emoji: cfg.emoji || null };
}

/** '🇬🇧 **English**', as shown in the replies. */
function languageName(ctx, lang) {
  const { label, emoji } = buttonConfig(ctx, lang);
  return `${emoji ? `${emoji} ` : ''}**${label}**`;
}

/**
 * The roles among `roles` that the bot may not give or take (it lacks Manage Roles, or the role is
 * not below the bot's highest role).
 */
function unmanageable(guild, roles) {
  // Role#editable reads the bot's own member; if that is not cached, let Discord decide.
  if (!guild.members.me) return [];
  return roles.filter((role) => !role.editable);
}

/** True if `userId` changed language less than COOLDOWN_MS ago. Also forgets older entries. */
function onCooldown(userId, now) {
  for (const [id, at] of lastChange) {
    if (now - at >= COOLDOWN_MS) lastChange.delete(id);
  }
  return lastChange.has(userId);
}

// ----------------------------------------------------------------------------- panel

function fallbackPanelText() {
  const [ru, en] = [tr(S, 'ru', 'panelTitle'), tr(S, 'en', 'panelTitle')];
  return `# 🌍 ${ru} • ${en}\n${tr(S, 'ru', 'panelText')}\n${tr(S, 'en', 'panelText')}`;
}

function languageButton(ctx, lang) {
  const { label, emoji } = buttonConfig(ctx, lang);
  const button = new ButtonBuilder()
    .setCustomId(`${PREFIX}:set:${lang}`)
    .setLabel(label)
    .setStyle(ButtonStyle.Secondary);
  if (emoji) button.setEmoji(emoji);
  return button;
}

/** Post or update the language-selection panel in gate.language. */
async function syncPanel(ctx, guild) {
  const channel = ctx.channel(guild, 'gate.language');
  if (!channel?.isTextBased()) {
    throw new Error('the server-selection channel (gate.language) is missing: run /setup again');
  }
  const brand = ctx.brandColor();
  const embeds = [];

  const file = assetFile(ctx.config.language?.panelImage, undefined, 'banner');
  if (file) embeds.push(new EmbedBuilder().setColor(brand).setImage(`attachment://${file.name}`));

  // The panel speaks both languages, so the template is one bilingual file.
  let text = parseEmbedTemplate(render(ctx, guild, readTemplate('language-panel') ?? '', { lang: 'en' }));
  if (!text.title && !text.description) {
    ctx.log.warn('[language] content/templates/language-panel.md is missing or empty: using a short built-in text.');
    text = parseEmbedTemplate(fallbackPanelText());
  }
  const embed = new EmbedBuilder().setColor(brand);
  if (text.title) embed.setTitle(text.title);
  if (text.description) embed.setDescription(text.description);
  embeds.push(embed);

  const row = new ActionRowBuilder().addComponents(LANGS.map((lang) => languageButton(ctx, lang)));
  await syncMessages(ctx, guild, RECORD, channel, [
    { embeds, components: [row], files: file ? [file] : [], allowedMentions: NO_MENTIONS },
  ]);
}

// ----------------------------------------------------------------------------- one language per member

/**
 * Leave a member with at most one language role. Admins (who see everything anyway) and bots
 * (e.g. a music bot an admin let into both sections) are left alone.
 * Keeps the language that was just added compared with `oldMember`. When that cannot be told
 * (no or partial `oldMember`, several added at once, none added), keeps the first in LANGS order.
 * @param {object} ctx
 * @param {import('discord.js').GuildMember} member
 * @param {import('discord.js').GuildMember | import('discord.js').PartialGuildMember | null} [oldMember]
 * @returns {Promise<string|null>} the language kept when other language roles were removed, else null
 */
export async function enforceOneLanguage(ctx, member, oldMember = null) {
  const held = languageRoles(ctx, member.guild).filter(({ role }) => member.roles.cache.has(role.id));
  if (held.length < 2 || member.user.bot || ctx.isAdmin(member)) return null;

  const added =
    oldMember && !oldMember.partial ? held.filter(({ role }) => !oldMember.roles.cache.has(role.id)) : [];
  const keep = (added.length ? added : held)[0];
  const reason = tr(S, staffLang(ctx), 'reasonOneLanguage');
  for (const { role } of held) {
    // One role per request (DELETE …/roles/:id): unlike a full role list, it cannot undo other
    // role changes made at the same moment. The update it causes leaves ≤ 1 language: no loop.
    if (role.id !== keep.role.id) await member.roles.remove(role.id, reason);
  }
  return keep.lang;
}

/** Load every member and fix those holding several language roles. */
async function checkAllMembers(ctx, guild) {
  const roles = languageRoles(ctx, guild).map(({ role }) => role);
  if (roles.length < 2) return;
  const blocked = unmanageable(guild, roles);
  if (blocked.length) {
    throw new Error(
      `the bot cannot manage ${blocked.map((r) => `"${r.name}"`).join(', ')}: give it Manage Roles and move ` +
        'its role above the language roles (Server Settings → Roles)',
    );
  }
  const members = await guild.members.fetch(); // can take a while on big servers
  let fixed = 0;
  for (const member of members.values()) {
    try {
      if (await enforceOneLanguage(ctx, member)) fixed++;
    } catch (err) {
      ctx.log.warn(`[language] Could not fix the language roles of ${member.user.tag}: ${err.message}`);
    }
  }
  if (fixed) ctx.log.info(`[language] "${guild.name}": ${fixed} member(s) had several language roles; kept one each.`);
}

/**
 * Once per start (or right after the first /setup): check every existing member, e.g. members
 * who got both roles while the bot was offline. Runs in the background so that loading a big
 * member list does not hold up the other modules; on failure it is retried on the next sync
 * (/refresh).
 */
function checkAllMembersOnce(ctx, guild) {
  if (checkedGuilds.has(guild.id) || !ctx.isSetUp(guild)) return;
  checkedGuilds.add(guild.id);
  checkAllMembers(ctx, guild).catch((err) => {
    checkedGuilds.delete(guild.id);
    ctx.log.warn(`[language] Could not check the language roles of all members in "${guild.name}": ${err.message}`);
  });
}

// ----------------------------------------------------------------------------- button

/** Tell the member (and the console) that the bot's role is too low to change language roles. */
async function replyRolesTooHigh(ctx, interaction, lang, roles) {
  ctx.log.warn(
    `[language] Cannot give or take ${roles.map((r) => `"${r.name}"`).join(', ')} in "${interaction.guild.name}": ` +
      "the bot needs Manage Roles and its role must be above the language roles (Server Settings → Roles).",
  );
  const content = ctx.isAdmin(interaction.member)
    ? tr(S, lang, 'botTooLowAdmin', { roles: roles.map((r) => `<@&${r.id}>`).join(', ') })
    : tr(S, lang, 'botTooLow');
  if (interaction.deferred) await interaction.editReply({ content, allowedMentions: NO_MENTIONS });
  else await interaction.reply(ephemeral(content));
}

/** 'lang:set:<lang>': give the member that language (and only that one). */
async function onLanguageButton(ctx, interaction) {
  const [, action, lang] = interaction.customId.split(':');
  if (!interaction.isButton() || action !== 'set' || !LANGS.includes(lang)) {
    await interaction.reply(ephemeral(tr(COMMON, ctx.interactionLang(interaction), 'error')));
    return;
  }
  const { guild, member } = interaction;
  const roles = languageRoles(ctx, guild);
  const target = roles.find((r) => r.lang === lang)?.role;
  if (!target) {
    await interaction.reply(ephemeral(tr(COMMON, ctx.interactionLang(interaction), 'notSetUp')));
    return;
  }

  // From here on, the member gets answers in the language they just picked.
  const language = languageName(ctx, lang);
  const held = roles.filter(({ role }) => member.roles.cache.has(role.id)).map(({ role }) => role);
  if (held.length === 1 && held[0].id === target.id) {
    await interaction.reply(ephemeral(tr(S, lang, 'already', { language })));
    return;
  }
  const now = Date.now();
  if (onCooldown(member.id, now)) {
    await interaction.reply(ephemeral(tr(S, lang, 'cooldown')));
    return;
  }
  // The roles this click gives or takes away.
  const changing = [target, ...held.filter((role) => role.id !== target.id)];
  const blocked = unmanageable(guild, changing);
  if (blocked.length) {
    await replyRolesTooHigh(ctx, interaction, lang, blocked);
    return;
  }

  lastChange.set(member.id, now);
  await interaction.deferReply({ flags: MessageFlags.Ephemeral }); // role updates can be queued by rate limits

  // The whole role list in one request: every role except @everyone and the language roles,
  // plus the chosen language. The member never holds two languages, not even for a moment.
  const languageIds = new Set(roles.map(({ role }) => role.id));
  const keep = member.roles.cache
    .filter((role) => role.id !== guild.id && !languageIds.has(role.id))
    .map((role) => role.id);
  try {
    const reason = tr(S, staffLang(ctx), 'reasonPicked', { language: buttonConfig(ctx, lang).label });
    await member.roles.set([...keep, target.id], reason);
  } catch (err) {
    if (discordCode(err) !== RESTJSONErrorCodes.MissingPermissions) throw err;
    await replyRolesTooHigh(ctx, interaction, lang, changing);
    return;
  }
  await interaction.editReply({
    content: render(ctx, guild, tr(S, lang, 'done', { language }), { lang }),
    allowedMentions: NO_MENTIONS,
  });

  const welcome = ctx.config.welcome;
  if (welcome?.enabled && (welcome.trigger ?? 'language') === 'language') {
    try {
      await postWelcome(ctx, member, lang);
    } catch (err) {
      ctx.log.error(`[language] Could not post the welcome message for ${member.user.tag}:`, err);
    }
  }
}

// ----------------------------------------------------------------------------- module

export default {
  name: 'language',
  components: { [PREFIX]: onLanguageButton },

  init(ctx) {
    ctx.client.on(Events.GuildMemberUpdate, async (oldMember, newMember) => {
      try {
        const { guild } = newMember;
        if (!ctx.isManagedGuild(guild) || !ctx.isSetUp(guild)) return;
        const kept = await enforceOneLanguage(ctx, newMember, oldMember);
        if (kept) {
          ctx.log.info(`[language] ${newMember.user.tag} had several language roles in "${guild.name}"; kept ${kept}.`);
        }
      } catch (err) {
        ctx.log.error(`[language] Could not enforce a single language role for ${newMember.user?.tag}:`, err);
      }
    });
  },

  onReady(ctx, guild) {
    checkAllMembersOnce(ctx, guild);
  },

  async sync(ctx, guild) {
    // Also here: after the very first /setup, onReady had nothing to check yet.
    checkAllMembersOnce(ctx, guild);
    await syncPanel(ctx, guild);
  },
};
