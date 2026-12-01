/**
 * Pure server-layout planner. Turns config/layout.js + config/config.js into a flat,
 * fully-resolved plan: roles, categories, channels and their permission overwrites.
 *
 * Permission overwrites use abstract targets that the setup module maps to real ids:
 *   'everyone'  → the @everyone role
 *   'ru' | 'en' → the language roles
 *   'moderator' → the Moderator role
 * (The Admin role has Administrator and the bot should too; both bypass overwrites.)
 * Permission names are keys of discord.js `PermissionFlagsBits`.
 */
import { LANGS, pickLang } from './i18n.js';

export const CHANNEL_TYPES = ['text', 'announcement', 'forum', 'voice', 'stage'];
export const TEXT_LIKE = new Set(['text', 'announcement', 'forum']);
export const VOICE_LIKE = new Set(['voice', 'stage']);

/** What each type falls back to when the server is not a Community server. */
export const TYPE_FALLBACK = { announcement: 'text', forum: 'text', stage: 'voice' };

/** Channel keys the bot itself uses (per language unless prefixed). */
export const BOT_CHANNEL_KEYS = {
  required: ['gate.language'],
  perLanguage: ['welcome', 'rules', 'info', 'tickets', 'voicehub', 'wipe'],
  staff: ['staff.chat', 'staff.modlog', 'staff.serverlog', 'staff.ticketlog'],
};

/**
 * Staff categories from config/layout.js. `staff` is a list of categories; the older
 * single-category form `{ name, channels }` is still accepted (as category 'staff').
 */
export function staffCategories(layout) {
  const staff = layout?.staff;
  if (!staff) return [];
  return Array.isArray(staff) ? staff : [{ key: 'staff', ...staff }];
}

const SEND_PERMS = ['SendMessages', 'SendMessagesInThreads', 'CreatePublicThreads', 'CreatePrivateThreads'];

export const MODERATOR_PERMISSIONS = [
  'KickMembers',
  'BanMembers',
  'ModerateMembers',
  'ManageMessages',
  'ManageNicknames',
  'ManageThreads',
  'MuteMembers',
  'DeafenMembers',
  'MoveMembers',
  'ViewAuditLog',
];

/** Discord normalises text-channel names: lowercase, whitespace → '-'. */
export function normalizeChannelName(name, type = 'text') {
  const s = String(name ?? '').trim();
  return TEXT_LIKE.has(type) ? s.toLowerCase().replace(/\s+/g, '-') : s;
}

function ow(target, allow = [], deny = []) {
  return { target, allow: [...new Set(allow)], deny: [...new Set(deny)] };
}

/** Who can see a category/channel. */
function visibility({ everyone, lang, staffOnly, adminOnly }, moderatorsSeeBoth) {
  if (everyone) return [ow('everyone', ['ViewChannel', 'ReadMessageHistory'])];
  // Admins bypass overwrites (Administrator), so hiding from everyone = admins only.
  if (adminOnly) return [ow('everyone', [], ['ViewChannel'])];
  if (staffOnly) return [ow('everyone', [], ['ViewChannel']), ow('moderator', ['ViewChannel', 'ReadMessageHistory'])];
  const list = [ow('everyone', [], ['ViewChannel']), ow(lang, ['ViewChannel', 'ReadMessageHistory'])];
  if (moderatorsSeeBoth) list.push(ow('moderator', ['ViewChannel', 'ReadMessageHistory']));
  return list;
}

function channelOverwrites(def, where, moderatorsSeeBoth) {
  const list = visibility(where, moderatorsSeeBoth).map((o) => ow(o.target, o.allow, o.deny));
  const everyone = list.find((o) => o.target === 'everyone');
  const type = def.type ?? 'text';
  if (def.readonly && TEXT_LIKE.has(type)) {
    everyone.deny.push(...SEND_PERMS);
    if (def.reactions === false) everyone.deny.push('AddReactions');
  }
  if (def.locked && VOICE_LIKE.has(type)) everyone.deny.push('Connect');
  // Read-only staff channels (mod-log, server-log, ticket-log, staff announcements…) are the
  // record of what staff did: moderators may read them but not delete or (un)pin entries there.
  if (where.staffOnly && def.readonly) {
    const moderator = list.find((o) => o.target === 'moderator');
    if (moderator) moderator.deny.push('ManageMessages', 'PinMessages');
  }
  return list.map((o) => ow(o.target, o.allow, o.deny));
}

function channelPlan(def, { scope, lang, categoryKey, where, moderatorsSeeBoth }) {
  const type = def.type ?? 'text';
  const name = normalizeChannelName(pickLang(def.name, lang ?? 'en'), type);
  const topic = def.topic ? pickLang(def.topic, lang ?? 'en') : null;
  return {
    key: `${scope}.${def.key}`,
    baseKey: def.key,
    scope,
    lang: lang ?? null,
    name,
    type,
    topic: TEXT_LIKE.has(type) ? topic : null,
    readonly: !!def.readonly,
    reactions: def.reactions !== false,
    locked: !!def.locked,
    tempVoiceHub: !!def.tempVoiceHub,
    everyone: !!where.everyone,
    adminOnly: !!where.adminOnly,
    userLimit: Number.isInteger(def.userLimit) ? def.userLimit : null,
    categoryKey,
    overwrites: channelOverwrites(def, where, moderatorsSeeBoth),
  };
}

/**
 * Build the full plan.
 * @param {object} layout default export of config/layout.js
 * @param {object} config default export of config/config.js
 */
export function buildPlan(layout, config) {
  const moderatorsSeeBoth = !!config?.staff?.moderatorsSeeBothLanguages;
  const roles = [
    {
      key: 'admin',
      name: config?.staff?.admin?.name ?? 'Admin',
      color: config?.staff?.admin?.color ?? null,
      permissions: ['Administrator'],
      hoist: true,
      mentionable: false,
    },
    {
      key: 'moderator',
      name: config?.staff?.moderator?.name ?? 'Moderator',
      color: config?.staff?.moderator?.color ?? null,
      permissions: [...MODERATOR_PERMISSIONS],
      hoist: true,
      // Not mentionable: members can't spam-ping all moderators. The bot (Administrator) can still
      // ping the role, e.g. for new tickets.
      mentionable: false,
    },
    ...LANGS.map((lang) => ({
      key: lang,
      name: config?.language?.roles?.[lang]?.name ?? lang.toUpperCase(),
      color: config?.language?.roles?.[lang]?.color ?? null,
      permissions: [],
      hoist: false,
      mentionable: false,
    })),
  ];

  const categories = [];

  // ---- Gate category: language selector for everyone + per-language channels.
  const gateChannels = [];
  const gateDefs = layout?.gate?.channels ?? [];
  for (const def of gateDefs.filter((d) => !d.perLanguage)) {
    const everyone = def.everyone !== false; // non-perLanguage gate channels are public by default
    gateChannels.push(
      channelPlan(def, {
        scope: 'gate',
        lang: null,
        categoryKey: 'gate',
        where: everyone ? { everyone: true } : { staffOnly: true },
        moderatorsSeeBoth,
      }),
    );
  }
  for (const def of gateDefs.filter((d) => d.perLanguage)) {
    for (const lang of LANGS) {
      gateChannels.push(
        channelPlan(def, { scope: lang, lang, categoryKey: 'gate', where: { lang }, moderatorsSeeBoth }),
      );
    }
  }
  categories.push({
    key: 'gate',
    name: pickLang(layout?.gate?.name ?? 'IMPORTANT', 'en'),
    scope: 'gate',
    lang: null,
    // Hidden by default: a channel someone creates here by hand (it copies the category's
    // permissions) must not become visible to newcomers. The selector has its own channel-level
    // allow, and Discord shows a category whenever one of its channels is visible.
    overwrites: [ow('everyone', [], ['ViewChannel'])],
    channels: gateChannels,
  });

  // ---- Per-language sections.
  for (const lang of LANGS) {
    for (const section of layout?.sections ?? []) {
      const key = `${lang}.${section.key}`;
      categories.push({
        key,
        name: pickLang(section.name, lang),
        scope: lang,
        lang,
        overwrites: visibility({ lang }, moderatorsSeeBoth),
        channels: (section.channels ?? []).map((def) =>
          channelPlan(def, { scope: lang, lang, categoryKey: key, where: { lang }, moderatorsSeeBoth }),
        ),
      });
    }
  }

  // ---- Staff categories (Admin + Moderator; `adminOnly` channels/categories: Admin only).
  // Every staff channel key is 'staff.<key>', whichever staff category it is in.
  for (const def of staffCategories(layout)) {
    const catWhere = def.adminOnly ? { adminOnly: true } : { staffOnly: true };
    categories.push({
      key: def.key,
      name: pickLang(def.name ?? 'STAFF', 'en'),
      scope: 'staff',
      lang: null,
      overwrites: visibility(catWhere, moderatorsSeeBoth),
      channels: (def.channels ?? []).map((ch) =>
        channelPlan(ch, {
          scope: 'staff',
          lang: null,
          categoryKey: def.key,
          where: ch.adminOnly || def.adminOnly ? { adminOnly: true } : { staffOnly: true },
          moderatorsSeeBoth,
        }),
      ),
    });
  }

  // ---- Tickets (channels are created on demand by the tickets module).
  categories.push({
    key: 'tickets',
    name: pickLang(layout?.tickets?.name ?? 'TICKETS', 'en'),
    scope: 'tickets',
    lang: null,
    overwrites: visibility({ staffOnly: true }, moderatorsSeeBoth),
    channels: [],
  });

  const channels = categories.flatMap((c) => c.channels);
  return {
    roles,
    categories,
    channels,
    /** Keys of join-to-create hub channels. */
    hubs: channels.filter((c) => c.tempVoiceHub).map((c) => c.key),
  };
}

/**
 * Validate a layout + config pair. Returns { errors: string[], warnings: string[] }.
 * Errors make the layout unusable; warnings mean some feature will be inactive.
 */
export function validateLayout(layout, config) {
  const errors = [];
  const warnings = [];
  let plan;
  try {
    plan = buildPlan(layout, config);
  } catch (err) {
    return { errors: [`Layout could not be read: ${err.message}`], warnings };
  }
  const seenCat = new Set();
  for (const cat of plan.categories) {
    if (!cat.key || !/^[a-z0-9_.-]+$/i.test(cat.key)) errors.push(`Every category needs a key of letters/digits (got "${cat.key}").`);
    if (seenCat.has(cat.key)) errors.push(`Duplicate category key "${cat.key}".`);
    seenCat.add(cat.key);
    if (!cat.name || cat.name.length > 100) errors.push(`Category "${cat.key}" needs a name of 1-100 characters.`);
    if (cat.channels.length > 50) errors.push(`Category "${cat.key}" has more than 50 channels (Discord limit).`);
  }
  const seen = new Set();
  for (const ch of plan.channels) {
    if (!/^[a-z0-9_-]+$/i.test(ch.baseKey ?? '')) errors.push(`Channel key "${ch.baseKey}" must only use letters, digits, _ or -.`);
    if (seen.has(ch.key)) errors.push(`Duplicate channel key "${ch.key}".`);
    seen.add(ch.key);
    if (!CHANNEL_TYPES.includes(ch.type)) errors.push(`Channel "${ch.key}" has unknown type "${ch.type}".`);
    if (!ch.name || ch.name.length > 100) errors.push(`Channel "${ch.key}" needs a name of 1-100 characters.`);
    if (ch.topic && ch.topic.length > 1024) errors.push(`Topic of "${ch.key}" is longer than 1024 characters.`);
    if (ch.tempVoiceHub && ch.type !== 'voice') errors.push(`"${ch.key}" is a tempVoiceHub but not a voice channel.`);
  }
  for (const key of BOT_CHANNEL_KEYS.required) {
    if (!seen.has(key)) errors.push(`The layout must contain the channel "${key}" (used by the bot).`);
  }
  // The language gate: the selector must be public, and nothing else may be.
  const everyoneAllowsView = (ch) =>
    ch.overwrites.some((o) => o.target === 'everyone' && o.allow.includes('ViewChannel'));
  const selector = plan.channels.find((c) => c.key === 'gate.language');
  if (selector && !everyoneAllowsView(selector)) {
    errors.push('The language selector (gate.language) must be visible to everyone — remove `everyone: false` from it.');
  }
  for (const ch of plan.channels) {
    if (ch.key !== 'gate.language' && everyoneAllowsView(ch)) {
      warnings.push(
        `New members will see "${ch.key}" before choosing a language. If it belongs to one language, add perLanguage: true.`,
      );
    }
  }
  for (const base of BOT_CHANNEL_KEYS.perLanguage) {
    for (const lang of LANGS) {
      if (!seen.has(`${lang}.${base}`)) warnings.push(`No "${base}" channel for ${lang} — that feature will be inactive.`);
    }
  }
  for (const key of BOT_CHANNEL_KEYS.staff) {
    if (!seen.has(key)) warnings.push(`No "${key}" channel — those logs will not be posted.`);
  }
  if (plan.categories.length > 50) errors.push('More than 50 categories.');
  if (plan.channels.length + plan.categories.length > 450) warnings.push('Very close to Discord\'s 500 channel limit.');
  return { errors, warnings };
}
