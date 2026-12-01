import { PermissionFlagsBits } from 'discord.js';
import { LANGS, localeToLang } from './i18n.js';
import { buildPlan } from './layout.js';
import { parseColor } from './util.js';

/**
 * The context object passed to every feature module.
 *
 * @param {{ client: import('discord.js').Client, store: ReturnType<import('./store.js').createStore>,
 *           log: typeof import('./logger.js').log,
 *           state: { config: object, layout: object, reload: () => Promise<void> } }} deps
 */
export function createContext({ client, store, log, state }) {
  let planCache = null;

  const ctx = {
    client,
    store,
    log,

    /** Current config/config.js (replaced on /refresh). */
    get config() {
      return state.config;
    },
    /** Current config/layout.js. */
    get layout() {
      return state.layout;
    },
    /** Resolved layout plan (see core/layout.js). */
    get plan() {
      if (!planCache) planCache = buildPlan(state.layout, state.config);
      return planCache;
    },
    /** Re-read config + layout from disk. Resolves with the warnings; throws (keeping the old settings) on errors. */
    async reload() {
      const warnings = await state.reload();
      planCache = null;
      return warnings ?? [];
    },

    /** If GUILD_ID is set in .env, the bot only works in that server. */
    guildId: process.env.GUILD_ID?.trim() || null,

    /** Feature modules (filled in by index.js). */
    modules: [],

    /**
     * The server this bot runs. GUILD_ID (if set) wins; otherwise the first server that completed
     * /setup is pinned as the home server, so a copy of the bot added to any other server does nothing
     * (nobody can clone the Plaque Rust server with the official bot or post /wipe there).
     */
    isManagedGuild(guild) {
      if (!guild) return false;
      if (ctx.guildId) return guild.id === ctx.guildId;
      const home = store.data.meta?.homeGuildId;
      return !home || guild.id === home;
    },

    /** Pin `guild` as the home server (no-op when GUILD_ID is set or a home server exists). */
    pinHomeGuild(guild) {
      if (ctx.guildId || !guild) return;
      store.data.meta ??= {};
      if (store.data.meta.homeGuildId) return;
      store.data.meta.homeGuildId = guild.id;
      store.save();
      log.info(`"${guild.name}" (${guild.id}) is now the bot's home server; the bot ignores any other server.`);
    },

    /** True once /setup has completed in this guild. */
    isSetUp(guild) {
      return !!store.guild(guild.id).setup?.done;
    },

    /** Channel created by /setup, by layout key ('gate.language', 'ru.rules', 'staff.modlog', …). */
    channel(guild, key) {
      const id = store.guild(guild.id).channels[key];
      return id ? (guild.channels.cache.get(id) ?? null) : null;
    },

    /** Category created by /setup ('gate', 'ru.information', 'staff', 'tickets', …). */
    category(guild, key) {
      const id = store.guild(guild.id).categories[key];
      return id ? (guild.channels.cache.get(id) ?? null) : null;
    },

    /** Role created by /setup ('admin' | 'moderator' | 'ru' | 'en'). */
    role(guild, key) {
      const id = store.guild(guild.id).roles[key];
      return id ? (guild.roles.cache.get(id) ?? null) : null;
    },

    /** Layout key of a channel id (reverse lookup), or null. */
    channelKeyOf(guild, channelId) {
      const map = store.guild(guild.id).channels;
      for (const [key, id] of Object.entries(map)) if (id === channelId) return key;
      return null;
    },

    /** The language a member picked ('ru' | 'en'), or null. */
    memberLang(member) {
      if (!member?.roles?.cache) return null;
      const roles = store.guild(member.guild.id).roles;
      for (const lang of LANGS) if (roles[lang] && member.roles.cache.has(roles[lang])) return lang;
      return null;
    },

    /** Language for replying to an interaction: picked language, else Discord client language. */
    interactionLang(interaction) {
      const fromRole = interaction.inCachedGuild?.() ? ctx.memberLang(interaction.member) : null;
      return fromRole ?? localeToLang(interaction.locale);
    },

    /** Server owner or Administrator permission. */
    isAdmin(member) {
      if (!member) return false;
      return member.id === member.guild.ownerId || member.permissions.has(PermissionFlagsBits.Administrator);
    },

    /** Admin, Moderator role, or anyone allowed to time members out. */
    isStaff(member) {
      if (!member) return false;
      if (ctx.isAdmin(member)) return true;
      const roles = store.guild(member.guild.id).roles;
      if ([roles.admin, roles.moderator].some((id) => id && member.roles.cache.has(id))) return true;
      return member.permissions.has(PermissionFlagsBits.ModerateMembers);
    },

    /** Embed colour as a number. */
    brandColor() {
      return parseColor(state.config.brandColor) ?? 0x7cb342;
    },

    /** Public invite link: config.links.discord, else the invite created by /setup. */
    inviteUrl(guild) {
      const link = state.config.links?.discord;
      if (link) return link;
      const code = store.guild(guild.id).invite;
      return code ? `https://discord.gg/${code}` : null;
    },

    /**
     * Re-post / update every module's persistent messages (panels, info posts).
     * Returns a list of error strings (empty on success). Set by index.js.
     * @type {(guild: import('discord.js').Guild) => Promise<string[]>}
     */
    syncAll: async () => [],
  };

  return ctx;
}

export { LANGS };
