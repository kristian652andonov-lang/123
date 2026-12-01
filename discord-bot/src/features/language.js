/**
 * Language gate.
 *
 * A new member sees only the server-selection channel (layout key gate.language). The bot keeps
 * a panel there with one button per language. Pressing a button gives that language's role and
 * takes away every other language role in one single request, so a member never holds two
 * languages: each language role unlocks its own copy of the server, and only admins
 * (Administrator permission, server owner) see both copies. The first pick is immediate; after
 * that, a member can switch again 30 seconds after their last change, so nobody can flood the
 * server (audit log, logs, rate limits) with role changes by toggling.
 *
 * The same rule is enforced when roles change in any other way (by hand, by another bot):
 * on guildMemberUpdate, and for every existing member once after start-up / the first /setup.
 * All language-role changes of one member (these checks and the buttons) run one after another,
 * each starting from the member as Discord has them right now (fetched again), so two updates
 * arriving close together can never take away both languages. Which language stays: the one the
 * update added; when the update cannot tell (a member the bot had not loaded yet, right after a
 * restart), the one the audit log shows was added last; else the first in LANGS order.
 */
import {
  ActionRowBuilder,
  AuditLogEvent,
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
import { discordCode, sleep, truncate } from '../core/util.js';
import { postWelcome } from './welcome.js';

/** customId prefix of the panel buttons: 'lang:set:<lang>'. */
const PREFIX = 'lang';
/** Store record (g.messages) of the panel message. */
const RECORD = 'panel:language';
/** After a successful language change, a member must wait this long before switching again. */
export const COOLDOWN_MS = 30_000;
/** A MemberRoleUpdate audit-log entry at most this old can tell which language was added last. */
const AUDIT_MATCH_MS = 10_000;
/** Discord may write the audit-log entry just after sending the member update: look once more after this long. */
export const AUDIT_RETRY_MS = 1500;
/** How many of the newest MemberRoleUpdate entries are searched (other members' changes are mixed in). */
const AUDIT_LIMIT = 50;
/** Channels of the chosen language linked in the "done" reply (layout key → emoji), when they exist. */
const DONE_LINKS = [
  ['rules', '📕'],
  ['info', '📣'],
  ['chat', '💬'],
];
/** Nothing this module sends ever pings anyone. */
const NO_MENTIONS = { parse: [] };

const S = {
  en: {
    // Panel text used only when content/templates/language-panel.md is missing or empty.
    panelTitle: 'Language selection',
    panelText: '🇬🇧 Choose your language below to unlock the server channels.',
    done: '✅ Done! Your language: {language}\nThe server channels are open now.',
    doneLinks: '✅ Done! Your language: {language}\nThe server channels are open now. Take a look around:\n{links}',
    already: '✅ You already have {language}. To switch, just press the other button.',
    cooldown: '⏳ Not so fast! You can switch your language again in {seconds} s.',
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
    done: '✅ Готово! Твой язык: {language}\nКаналы сервера теперь открыты.',
    doneLinks: '✅ Готово! Твой язык: {language}\nКаналы сервера теперь открыты, загляни сюда:\n{links}',
    already: '✅ У тебя уже выбран {language}. Чтобы сменить язык, просто нажми другую кнопку.',
    cooldown: '⏳ Не так быстро! Сменить язык снова можно через {seconds} сек.',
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

/**
 * 'guildId:memberId' → when their last language change was made (or started: a click still on its
 * way). Only entries younger than COOLDOWN_MS are kept.
 */
const lastChange = new Map();
/** 'guildId:memberId' → the end of that member's queue of language-role changes. */
const memberQueues = new Map();
/** Guilds whose existing members were already checked since the bot started. */
const checkedGuilds = new Set();

/** The language roles that exist in `guild`, in LANGS order. */
function languageRoles(ctx, guild) {
  return LANGS.map((lang) => ({ lang, role: ctx.role(guild, lang) })).filter((x) => x.role);
}

/** The language roles `member` holds, in LANGS order. */
function heldLanguages(ctx, member) {
  return languageRoles(ctx, member.guild).filter(({ role }) => member.roles.cache.has(role.id));
}

/** Bots (e.g. a music bot an admin let into both sections) and admins (who see everything anyway). */
function mayHoldSeveral(ctx, member) {
  return member.user.bot || ctx.isAdmin(member);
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

/** How many ms the member (`key`) still has to wait before changing language again; 0 = now. Forgets expired entries. */
function cooldownLeft(key, now) {
  for (const [k, at] of lastChange) {
    if (now - at >= COOLDOWN_MS) lastChange.delete(k);
  }
  const at = lastChange.get(key);
  return at === undefined ? 0 : COOLDOWN_MS - (now - at);
}

/**
 * Run `task` once every earlier language-role change of the same member has finished (the checks
 * below and button presses alike), so that each starts from what the previous one left and none
 * can undo another. Resolves or rejects with the task's own result.
 */
function inMemberQueue(guildId, memberId, task) {
  const key = `${guildId}:${memberId}`;
  const run = (memberQueues.get(key) ?? Promise.resolve()).then(task);
  const tail = run.then(
    () => {},
    () => {},
  );
  memberQueues.set(key, tail);
  tail.then(() => {
    if (memberQueues.get(key) === tail) memberQueues.delete(key);
  });
  return run;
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

  // language.panelImage: a name from config.assets (e.g. 'bannerWide') or a file name in assets/ —
  // the same rule as wipe.image, {attach:NAME} and `npm run check`.
  const imageName = ctx.config.language?.panelImage;
  const file = imageName ? assetFile(ctx.config.assets?.[imageName] ?? imageName, undefined, 'banner') : null;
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
 * The held language whose role was added to the member most recently according to the newest
 * MemberRoleUpdate audit-log entries (at most AUDIT_MATCH_MS old), or null when they do not tell:
 * no such entry, one entry that added both, or the audit log cannot be read.
 * @param {{ retry?: boolean }} [opts] retry: look once more after AUDIT_RETRY_MS if nothing was found
 */
async function lastAddedLanguage(ctx, guild, memberId, held, { retry = false } = {}) {
  for (let attempt = 0; attempt < (retry ? 2 : 1); attempt++) {
    if (attempt) await sleep(AUDIT_RETRY_MS);
    let logs;
    try {
      logs = await guild.fetchAuditLogs({ type: AuditLogEvent.MemberRoleUpdate, limit: AUDIT_LIMIT });
    } catch (err) {
      ctx.log.warn(`[language] Could not read the audit log of "${guild.name}" (needs View Audit Log): ${err.message}`);
      return null;
    }
    const now = Date.now();
    const entries = [...logs.entries.values()]
      .filter((e) => e.targetId === memberId && now - e.createdTimestamp <= AUDIT_MATCH_MS)
      .sort((a, b) => Number(BigInt(b.id) - BigInt(a.id))); // newest first
    for (const entry of entries) {
      // A '$add' change lists the roles added: [{ id, name }].
      const added = new Set(
        (entry.changes ?? []).filter((c) => c.key === '$add').flatMap((c) => c.new ?? []).map((r) => r.id),
      );
      const langs = held.filter(({ role }) => added.has(role.id));
      if (langs.length === 1) return langs[0];
      if (langs.length > 1) return null; // both in one go: nothing tells them apart
    }
  }
  return null;
}

/**
 * Which of the held languages stays: the one this update added (compared with `oldMember`; several
 * at once → the first in LANGS order). When the update cannot tell (no or partial `oldMember`, or
 * nothing was added), the one the audit log shows was added last; else the first in LANGS order.
 */
async function languageToKeep(ctx, guild, memberId, held, oldMember) {
  if (oldMember && !oldMember.partial) {
    const added = held.filter(({ role }) => !oldMember.roles.cache.has(role.id));
    if (added.length) return added[0];
  }
  // A partial old member comes with an update for a member the bot had not loaded yet (right after a
  // restart): that update usually IS the role change, and its audit-log entry may lag a moment.
  const fromAudit = await lastAddedLanguage(ctx, guild, memberId, held, { retry: Boolean(oldMember?.partial) });
  return fromAudit ?? held[0];
}

/**
 * Leave a member with at most one language role. Admins (who see everything anyway) and bots
 * (e.g. a music bot an admin let into both sections) are left alone.
 * Runs in the member's queue (one change of a member at a time) on the member as Discord has them
 * now; keeps the language that was just added (see languageToKeep).
 * @param {object} ctx
 * @param {import('discord.js').GuildMember} member
 * @param {import('discord.js').GuildMember | import('discord.js').PartialGuildMember | null} [oldMember]
 * @returns {Promise<string|null>} the language kept when other language roles were removed, else null
 */
export async function enforceOneLanguage(ctx, member, oldMember = null) {
  // Most updates are about something else: tell that without a single request.
  if (heldLanguages(ctx, member).length < 2 || mayHoldSeveral(ctx, member)) return null;
  const { guild } = member;
  return inMemberQueue(guild.id, member.id, async () => {
    // The cached member lags behind changes still on their way (ours included), and an earlier change
    // in the queue may have settled it already: ask Discord. cache: false leaves the cache to the
    // gateway, so the update our own removal causes still reaches the other listeners (server log).
    let current;
    try {
      current = await guild.members.fetch({ user: member.id, force: true, cache: false });
    } catch (err) {
      if (discordCode(err) === RESTJSONErrorCodes.UnknownMember) return null; // left the server meanwhile
      throw err;
    }
    const held = heldLanguages(ctx, current);
    if (held.length < 2 || mayHoldSeveral(ctx, current)) return null;

    const keep = await languageToKeep(ctx, guild, current.id, held, oldMember);
    const reason = tr(S, staffLang(ctx), 'reasonOneLanguage');
    for (const { role } of held) {
      // One role per request (DELETE …/roles/:id): unlike a full role list, it cannot undo other
      // role changes made at the same moment. The update it causes leaves ≤ 1 language: no loop.
      if (role.id !== keep.role.id) await current.roles.remove(role.id, reason);
    }
    return keep.lang;
  });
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

/** The "done" reply, linking the chosen language's rules / info / chat channels that exist. */
function doneText(ctx, guild, lang, language) {
  // A channel taken out of the layout (or deleted) is left out instead of showing as dead "#key" text.
  const links = DONE_LINKS.map(([key, emoji]) => [ctx.channel(guild, `${lang}.${key}`), emoji])
    .filter(([channel]) => channel)
    .map(([channel, emoji]) => `${emoji} <#${channel.id}>`)
    .join(' · ');
  return tr(S, lang, links ? 'doneLinks' : 'done', { language, links });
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
  const key = `${guild.id}:${member.id}`;
  const now = Date.now();
  const wait = cooldownLeft(key, now);
  if (wait > 0) {
    await interaction.reply(ephemeral(tr(S, lang, 'cooldown', { seconds: Math.ceil(wait / 1000) })));
    return;
  }
  // The roles this click gives or takes away.
  const changing = [target, ...held.filter((role) => role.id !== target.id)];
  const blocked = unmanageable(guild, changing);
  if (blocked.length) {
    await replyRolesTooHigh(ctx, interaction, lang, blocked);
    return;
  }

  // Taken now, so that a second click while this change is on its way is turned away.
  lastChange.set(key, now);
  const languageIds = new Set(roles.map(({ role }) => role.id));
  try {
    // Waiting for the member's queue or for rate limits can take a while.
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const reason = tr(S, staffLang(ctx), 'reasonPicked', { language: buttonConfig(ctx, lang).label });
    // In the member's queue: a check of this member still running (e.g. an admin just gave them the
    // other language by hand) finishes first and cannot undo this choice afterwards.
    await inMemberQueue(guild.id, member.id, () => {
      // The whole role list in one request: every role except @everyone and the language roles,
      // plus the chosen language. The member never holds two languages, not even for a moment.
      const keep = member.roles.cache
        .filter((role) => role.id !== guild.id && !languageIds.has(role.id))
        .map((role) => role.id);
      return member.roles.set([...keep, target.id], reason);
    });
  } catch (err) {
    lastChange.delete(key); // nothing changed: nothing to wait for
    if (discordCode(err) !== RESTJSONErrorCodes.MissingPermissions) throw err;
    await replyRolesTooHigh(ctx, interaction, lang, changing);
    return;
  }
  // The waiting time counts from the change itself.
  lastChange.set(key, Date.now());
  await interaction.editReply({ content: doneText(ctx, guild, lang, language), allowedMentions: NO_MENTIONS });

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
