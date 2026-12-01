/**
 * Fake REST — the REAL discord.js on an in-memory Discord.
 * =========================================================
 *
 * The bot runs on a real discord.js 14.28 Client. The server (guild, roles, members, channels) is built
 * from the raw payload Discord sends in GUILD_CREATE, interactions are real ChatInputCommandInteraction /
 * AutocompleteInteraction objects built from raw INTERACTION_CREATE payloads, and gateway events go
 * through discord.js's own dispatch handlers (node_modules/discord.js/src/client/websocket/handlers).
 * Only `client.rest.request` is replaced: every REST call the bot makes — through discord.js's own
 * managers and structures — is answered by an in-memory Discord that keeps bans, the audit log, members,
 * channels, messages and DMs. Like Discord, it applies the change and sends the matching gateway event
 * (GUILD_BAN_ADD, GUILD_MEMBER_UPDATE, CHANNEL_UPDATE …) right away, before the request returns. So
 * discord.js's own logic is what runs: option resolution, Message#deletable, bulkDelete's 14-day filter,
 * GuildChannel#permissionsFor, overwrite merging, reply state …
 *
 * test/helpers/fake-discord.js is the larger hand-written world most module tests use; this one is for
 * flows where discord.js's own behaviour matters (first written for the moderation commands).
 *
 *   const w = await createRestWorld({ t, modules: [moderation] });
 *   const r = await w.run(w.command('ban', { user: 'target', reason: 'spam' }, { as: 'mod' }));
 *   r.text, r.ephemeral, r.calls, r.error   // the visible answer, every REST call of the run, a thrown error
 *   w.discord.bans.has(w.id('target'))      // Discord's side
 *
 * People (keys → users; each world has its own ids): bot (Administrator via its managed role), owner,
 * admin (Admin role), mod / mod2 (Moderator + en), modRu (Moderator + ru), manager (a role with Manage
 * Server), target (ru + VIP), plain (en), ruPlain (ru), outsider (not on the server).
 * Roles: everyone, botRole, admin, moderator, manager, vip, ru, en — admin/moderator/ru/en stored in the
 * bot's store like /setup does. Channels: the layout channels in `channels` (default LAYOUT_CHANNELS) with
 * the plan's overwrites and their ids stored, plus an unmanaged #general without overwrites;
 * add more with w.addChannel().
 *
 * Fidelity: answers have Discord's shapes, failures are real DiscordAPIError instances with Discord's
 * codes (10007 Unknown Member, 10008 Unknown Message, 10013 Unknown User, 10026 Unknown Ban, 50007 DMs
 * closed, 50034 bulk delete of messages older than 14 days, 50035 bulk delete size / timeout over 28
 * days). `w.discord.failNext({ method, route, code })` makes the next matching request fail.
 * Mock timers: create the world first, then enable them (the world enables mock setInterval briefly
 * while modules run init(), so that their background timers never fire on their own in tests).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { inspect } from 'node:util';
import {
  ApplicationCommandOptionType,
  AuditLogEvent,
  AutocompleteInteraction,
  ChannelType,
  ChatInputCommandInteraction,
  Client,
  ClientUser,
  DiscordAPIError,
  GatewayIntentBits,
  InteractionResponseType,
  InteractionType,
  MessageFlags,
  OverwriteType,
  Partials,
  PermissionFlagsBits,
  PermissionsBitField,
  SnowflakeUtil,
  Status,
} from 'discord.js';
import { createContext } from '../../src/core/context.js';
import { COMMON, tr } from '../../src/core/i18n.js';
import { MODERATOR_PERMISSIONS } from '../../src/core/layout.js';
import { loadSettings } from '../../src/core/loader.js';
import { createStore } from '../../src/core/store.js';

const require = createRequire(import.meta.url);
/** discord.js's gateway dispatch handlers: GUILD_BAN_ADD → client.actions.GuildBanAdd.handle(d) … */
const GATEWAY = require(path.join(path.dirname(require.resolve('discord.js')), 'client/websocket/handlers/index.js'));
/** Captured before any test can mock timers. */
const realSetImmediate = setImmediate;

const DAY = 24 * 60 * 60 * 1000;
const BULK_DELETE_MAX_AGE_MS = 14 * DAY;
const MAX_TIMEOUT_MS = 28 * DAY;

/** Layout channels a world has unless told otherwise. */
export const LAYOUT_CHANNELS = [
  'gate.language',
  'ru.chat',
  'en.chat',
  'ru.rules',
  'ru.wipe',
  'staff.chat',
  'staff.announcements',
  'staff.modlog',
  'staff.serverlog',
  'staff.ticketlog',
];

/** What Discord gives @everyone in a new server (without Mention @everyone, which /setup removes). */
const EVERYONE_PERMISSIONS = [
  'ViewChannel',
  'CreateInstantInvite',
  'ChangeNickname',
  'SendMessages',
  'SendMessagesInThreads',
  'CreatePublicThreads',
  'CreatePrivateThreads',
  'EmbedLinks',
  'AttachFiles',
  'AddReactions',
  'UseExternalEmojis',
  'ReadMessageHistory',
  'UseApplicationCommands',
  'Connect',
  'Speak',
];

const PEOPLE = {
  bot: { username: 'plaque-bot', bot: true, roles: ['botRole'] },
  owner: { username: 'owner', roles: [] },
  admin: { username: 'admin_guy', roles: ['admin'] },
  mod: { username: 'mod', roles: ['moderator', 'en'] },
  mod2: { username: 'mod_two', roles: ['moderator', 'en'] },
  modRu: { username: 'modru', roles: ['moderator', 'ru'] },
  manager: { username: 'manager', roles: ['manager', 'en'] },
  target: { username: 'target_user', roles: ['ru', 'vip'] },
  plain: { username: 'plain', roles: ['en'] },
  ruPlain: { username: 'ru_plain', roles: ['ru'] },
  outsider: { username: 'outsider', member: false },
};

const ROLES = [
  // key, name, permissions, position
  ['botRole', 'Plaque Bot', ['Administrator'], 10],
  ['admin', 'Admin', ['Administrator'], 8],
  ['moderator', 'Moderator', MODERATOR_PERMISSIONS, 7],
  ['manager', 'Manager', ['ManageGuild'], 6],
  ['vip', 'VIP', [], 3],
  ['ru', 'Русский', [], 2],
  ['en', 'English', [], 1],
];

const CHANNEL_TYPES = {
  text: ChannelType.GuildText,
  announcement: ChannelType.GuildAnnouncement,
  forum: ChannelType.GuildForum,
  voice: ChannelType.GuildVoice,
  stage: ChannelType.GuildStageVoice,
};

const snowflake = (timestamp = Date.now()) => String(SnowflakeUtil.generate({ timestamp }));
/** A request body as it goes over the wire (@discordjs/rest JSON-encodes it: BitFields become strings). */
const toWire = (body) =>
  body === undefined ? undefined : JSON.parse(JSON.stringify(body, (k, v) => (typeof v === 'bigint' ? v.toString() : v)));
const bitsOf = (names = []) => String(names.reduce((sum, name) => sum | PermissionFlagsBits[name], 0n));
const namesOf = (bits) => new PermissionsBitField(BigInt(bits)).toArray();

/** A real DiscordAPIError, as @discordjs/rest throws it. */
export function apiError(code, message = 'Fake Discord error', method = 'GET', url = '/fake') {
  const status = code === 50013 || code === 50001 || code === 50007 ? 403 : code >= 10000 && code < 20000 ? 404 : 400;
  return new DiscordAPIError({ code, message }, code, status, method, url, {});
}

/** Let pending listeners and promise chains finish (real setImmediate, also with mocked timers). */
export async function settle(rounds = 20) {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => realSetImmediate(resolve));
}

/** Log collector with the shape of src/core/logger.js. */
function collectLogs() {
  const entries = [];
  const log = {};
  for (const level of ['debug', 'info', 'warn', 'error']) {
    log[level] = (...args) => {
      const text = args
        .map((a) => (a instanceof Error ? a.message : typeof a === 'string' ? a : inspect(a, { depth: 2 })))
        .join(' ');
      entries.push({ level, text, args });
      if (process.env.TEST_LOG) console.log(`[${level}] ${text}`);
    };
  }
  return {
    log,
    entries,
    of: (level) => entries.filter((e) => e.level === level).map((e) => e.text),
    has: (pattern, level) =>
      entries.some((e) => (!level || e.level === level) && (pattern instanceof RegExp ? pattern.test(e.text) : e.text.includes(pattern))),
  };
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
function deepMerge(base, patch) {
  if (patch === undefined) return base;
  if (!isPlainObject(patch) || !isPlainObject(base)) return patch;
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) out[key] = isPlainObject(value) && isPlainObject(out[key]) ? deepMerge(out[key], value) : value;
  return out;
}

/**
 * A world: real discord.js client + guild, the real bot context (src/core/context.js) on a temporary
 * store with the shipped config/layout (deep-merged with `config`), and `modules` (init() is run unless
 * `init: false`).
 * @param {{ t: import('node:test').TestContext, modules?: object[], config?: object, channels?: string[], init?: boolean }} options
 */
export async function createRestWorld({ t, modules = [], config, channels = LAYOUT_CHANNELS, init = true } = {}) {
  const settings = await loadSettings();
  if (settings.errors.length) throw new Error(`fake-rest: the shipped settings are invalid:\n  - ${settings.errors.join('\n  - ')}`);
  const state = {
    config: deepMerge(structuredClone(settings.config), config),
    layout: structuredClone(settings.layout),
    async reload() {
      return [];
    },
  };

  // ---------------------------------------------------------------- ids
  const guildId = snowflake();
  const userIds = Object.fromEntries(Object.keys(PEOPLE).map((key) => [key, snowflake()]));
  const roleIds = { everyone: guildId, ...Object.fromEntries(ROLES.map(([key]) => [key, snowflake()])) };
  const channelIds = {};
  const rawUser = (key) => ({
    id: userIds[key],
    username: PEOPLE[key].username,
    discriminator: '0',
    global_name: PEOPLE[key].username.toUpperCase(),
    avatar: null,
    bot: Boolean(PEOPLE[key].bot),
  });
  const users = new Map(Object.keys(PEOPLE).map((key) => [userIds[key], rawUser(key)]));

  // ---------------------------------------------------------------- client + context
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildModeration,
      GatewayIntentBits.GuildMessages,
    ],
    partials: [Partials.Message, Partials.Channel, Partials.GuildMember, Partials.User],
    allowedMentions: { parse: ['users'], repliedUser: false },
  });
  const shard = { id: 0, status: Status.Ready };
  /** Deliver a gateway event the way discord.js does (listener errors are kept, never thrown at the caller). */
  const eventErrors = [];
  const dispatch = (type, d) => {
    try {
      GATEWAY[type](client, { t: type, d }, shard);
    } catch (err) {
      eventErrors.push(err);
    }
  };

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbot-rest-'));
  const store = createStore(path.join(dir, 'db.json'));
  const logs = collectLogs();
  const ctx = createContext({ client, store, log: logs.log, state });
  ctx.guildId = null; // every guild is managed, whatever GUILD_ID says
  ctx.modules = modules;
  t?.after(async () => {
    store.flush();
    store.save = () => {}; // late saves from background work are dropped
    fs.rmSync(dir, { recursive: true, force: true });
    client.removeAllListeners();
    await client.destroy().catch(() => {});
  });

  // ---------------------------------------------------------------- Discord's state
  const members = new Map(); // userId → raw member (with user)
  const joined = new Date(Date.now() - 30 * DAY).toISOString();
  for (const [key, person] of Object.entries(PEOPLE)) {
    if (person.member === false) continue;
    members.set(userIds[key], {
      user: rawUser(key),
      roles: (person.roles ?? []).map((r) => roleIds[r]),
      joined_at: joined,
      deaf: false,
      mute: false,
      flags: 0,
      nick: null,
      avatar: null,
      pending: false,
      premium_since: null,
      communication_disabled_until: null,
    });
  }
  const rawRoles = [
    { key: 'everyone', name: '@everyone', permissions: EVERYONE_PERMISSIONS, position: 0 },
    ...ROLES.map(([key, name, permissions, position]) => ({ key, name, permissions, position })),
  ].map(({ key, name, permissions, position }) => ({
    id: roleIds[key],
    name,
    permissions: bitsOf(permissions),
    position,
    color: 0,
    colors: { primary_color: 0, secondary_color: null, tertiary_color: null },
    hoist: false,
    managed: key === 'botRole',
    mentionable: false,
    flags: 0,
    icon: null,
    unicode_emoji: null,
    ...(key === 'botRole' ? { tags: { bot_id: userIds.bot } } : {}),
  }));

  /** { id: role/user key or id, member?: true, allow: [names], deny: [names] } → raw overwrite. */
  const rawOverwrite = ({ id, member = false, allow = [], deny = [] }) => ({
    id: member ? (userIds[id] ?? id) : (roleIds[id] ?? id),
    type: member ? OverwriteType.Member : OverwriteType.Role,
    allow: bitsOf(allow),
    deny: bitsOf(deny),
  });
  const rawChannels = new Map(); // channelId → raw channel
  const rawChannel = ({ id = snowflake(), name, type = ChannelType.GuildText, overwrites = [], parentId = null, extra = {} }) => ({
    id,
    type,
    guild_id: guildId,
    name,
    position: rawChannels.size,
    parent_id: parentId,
    topic: null,
    nsfw: false,
    rate_limit_per_user: 0,
    last_message_id: null,
    permission_overwrites: overwrites.map(rawOverwrite),
    ...extra,
  });
  // Layout channels with the plan's overwrites (targets everyone / ru / en / moderator), like /setup.
  for (const key of channels) {
    const plan = ctx.plan.channels.find((c) => c.key === key);
    if (!plan) throw new Error(`fake-rest: there is no channel "${key}" in the layout plan`);
    const raw = rawChannel({
      name: plan.name,
      type: CHANNEL_TYPES[plan.type] ?? ChannelType.GuildText,
      overwrites: plan.overwrites.map((o) => ({ id: o.target, allow: o.allow, deny: o.deny })),
    });
    rawChannels.set(raw.id, raw);
    channelIds[key] = raw.id;
  }
  const general = rawChannel({ name: 'general' });
  rawChannels.set(general.id, general);
  channelIds.general = general.id;

  const discord = {
    /** Every request: { method, route, body, reason, query }. */
    calls: [],
    /** userId → { reason } */
    bans: new Map(),
    /** Newest first: { id, user_id, target_id, action_type, reason } */
    auditLog: [],
    /** channelId → raw messages */
    messages: new Map(),
    /** userId → raw DM messages the bot sent */
    dms: new Map(),
    /** userIds whose DMs are closed (50007) */
    closedDMs: new Set(),
    members,
    channels: rawChannels,
    /** Errors thrown by event listeners during dispatch (none expected). */
    eventErrors,
    failures: [],
    /** The next request matching { method, route: RegExp } fails with Discord error `code`. */
    failNext(rule) {
      this.failures.push(rule);
    },
  };

  const auditEntry = (action, executorId, targetId, reason = null) => {
    discord.auditLog.unshift({
      id: snowflake(),
      user_id: executorId,
      target_id: targetId,
      action_type: action,
      reason,
      changes: [],
      options: null,
    });
  };
  const updateMember = (userId) => dispatch('GUILD_MEMBER_UPDATE', { guild_id: guildId, ...structuredClone(members.get(userId)) });
  const removeMember = (userId) => {
    const raw = members.get(userId);
    if (!raw) return;
    members.delete(userId);
    dispatch('GUILD_MEMBER_REMOVE', { guild_id: guildId, user: structuredClone(raw.user) });
  };
  const userRaw = (userId) => users.get(userId) ?? { id: userId, username: `user${userId.slice(-4)}`, discriminator: '0', global_name: null, avatar: null };
  const addBan = (userId, executorId, reason, { audit = true, event = true } = {}) => {
    discord.bans.set(userId, { reason: reason ?? null });
    if (audit) auditEntry(AuditLogEvent.MemberBanAdd, executorId, userId, reason ?? null);
    removeMember(userId); // Discord removes a banned member from the server
    if (event) dispatch('GUILD_BAN_ADD', { guild_id: guildId, user: structuredClone(userRaw(userId)) });
  };
  const removeBan = (userId, executorId, reason, { audit = true, event = true } = {}) => {
    discord.bans.delete(userId);
    if (audit) auditEntry(AuditLogEvent.MemberBanRemove, executorId, userId, reason ?? null);
    if (event) dispatch('GUILD_BAN_REMOVE', { guild_id: guildId, user: structuredClone(userRaw(userId)) });
  };
  const rawMessage = (o) => ({
    id: o.id ?? snowflake(),
    channel_id: o.channel_id,
    guild_id: o.guild_id === undefined ? guildId : o.guild_id,
    author: o.author ?? userRaw(userIds.bot),
    content: o.content ?? '',
    timestamp: new Date(o.timestamp ?? Date.now()).toISOString(),
    edited_timestamp: null,
    tts: false,
    mention_everyone: false,
    mentions: [],
    mention_roles: [],
    attachments: [],
    embeds: o.embeds ?? [],
    pinned: Boolean(o.pinned),
    type: o.type ?? 0,
    flags: o.flags ?? 0,
    components: [],
    ...(o.webhook_id ? { webhook_id: o.webhook_id } : {}),
    allowed_mentions: o.allowed_mentions, // test aid: what the bot asked for
  });
  const dmChannels = new Map(); // dmChannelId → userId

  // ---------------------------------------------------------------- the REST API
  function handle({ method, fullRoute: route, body: rawBody, reason, query }) {
    const body = toWire(rawBody);
    discord.calls.push({ method, route, body, reason, query: query ? String(query) : '' });
    const failure = discord.failures.findIndex((f) => f.method === method && f.route.test(route));
    if (failure >= 0) {
      const [rule] = discord.failures.splice(failure, 1);
      throw apiError(rule.code, rule.message ?? 'Forced failure', method, route);
    }
    const q = new URLSearchParams(query ? String(query) : '');
    let m;

    // ---- interactions
    if (/^\/interactions\/\d+\/[^/]+\/callback$/.test(route)) return undefined;
    if ((m = route.match(/^\/webhooks\/\d+\/([^/]+)\/messages\/(?:@|%40)original$/))) {
      if (method === 'DELETE') return undefined;
      return rawMessage({ channel_id: body?.channel_id ?? '0', content: body?.content, embeds: body?.embeds, flags: body?.flags, guild_id: null });
    }
    if (/^\/webhooks\/\d+\/[^/]+$/.test(route) && method === 'POST') {
      return rawMessage({ channel_id: '0', content: body?.content, embeds: body?.embeds, flags: body?.flags, guild_id: null, webhook_id: userIds.bot });
    }

    // ---- DMs
    if (route === '/users/@me/channels' && method === 'POST') {
      const id = `${body.recipient_id.slice(0, -3)}${'999'}`;
      dmChannels.set(id, body.recipient_id);
      return { id, type: ChannelType.DM, recipients: [userRaw(body.recipient_id)], last_message_id: null };
    }
    if ((m = route.match(/^\/users\/(\d+)$/)) && method === 'GET') {
      if (!users.has(m[1])) throw apiError(10013, 'Unknown User', method, route);
      return users.get(m[1]);
    }

    // ---- bans
    if ((m = route.match(/^\/guilds\/\d+\/bans\/(\d+)$/))) {
      const userId = m[1];
      if (method === 'GET') {
        if (!discord.bans.has(userId)) throw apiError(10026, 'Unknown Ban', method, route);
        return { user: userRaw(userId), reason: discord.bans.get(userId).reason };
      }
      if (method === 'PUT') {
        addBan(userId, userIds.bot, reason);
        return undefined;
      }
      if (method === 'DELETE') {
        if (!discord.bans.has(userId)) throw apiError(10026, 'Unknown Ban', method, route);
        removeBan(userId, userIds.bot, reason);
        return undefined;
      }
    }
    if (/^\/guilds\/\d+\/bans$/.test(route) && method === 'GET') {
      const limit = Number(q.get('limit') ?? 1000);
      return [...discord.bans].slice(0, limit).map(([userId, ban]) => ({ user: userRaw(userId), reason: ban.reason }));
    }

    // ---- audit log
    if (/^\/guilds\/\d+\/audit-logs$/.test(route) && method === 'GET') {
      const type = q.has('action_type') ? Number(q.get('action_type')) : null;
      const executor = q.get('user_id');
      const limit = Number(q.get('limit') ?? 50);
      const entries = discord.auditLog
        .filter((e) => (type === null || e.action_type === type) && (!executor || e.user_id === executor))
        .slice(0, limit);
      return {
        audit_log_entries: entries,
        users: [...new Set(entries.map((e) => e.user_id))].filter((id) => users.has(id)).map((id) => users.get(id)),
        integrations: [],
        webhooks: [],
        guild_scheduled_events: [],
        threads: [],
        application_commands: [],
        auto_moderation_rules: [],
      };
    }

    // ---- members
    if ((m = route.match(/^\/guilds\/\d+\/members\/(\d+)$/))) {
      const userId = m[1];
      const raw = members.get(userId);
      if (!raw) throw apiError(10007, 'Unknown Member', method, route);
      if (method === 'GET') return { ...raw };
      if (method === 'PATCH') {
        if ('communication_disabled_until' in body) {
          const until = body.communication_disabled_until;
          if (until && Date.parse(until) - Date.now() > MAX_TIMEOUT_MS) {
            throw apiError(50035, 'Invalid Form Body', method, route);
          }
          raw.communication_disabled_until = until ?? null;
        }
        if ('nick' in body) raw.nick = body.nick ?? null;
        updateMember(userId);
        return { ...raw };
      }
      if (method === 'DELETE') {
        auditEntry(AuditLogEvent.MemberKick, userIds.bot, userId, reason ?? null);
        removeMember(userId);
        return undefined;
      }
    }

    // ---- channels and messages
    if ((m = route.match(/^\/channels\/(\d+)\/messages\/bulk-delete$/)) && method === 'POST') {
      const ids = body.messages;
      if (!Array.isArray(ids) || ids.length < 2 || ids.length > 100) throw apiError(50035, 'Invalid Form Body', method, route);
      const list = discord.messages.get(m[1]) ?? [];
      for (const id of ids) {
        if (Date.now() - SnowflakeUtil.timestampFrom(id) > BULK_DELETE_MAX_AGE_MS) {
          throw apiError(50034, 'You can only bulk delete messages that are under 14 days old.', method, route);
        }
      }
      discord.messages.set(m[1], list.filter((x) => !ids.includes(x.id)));
      return undefined;
    }
    if ((m = route.match(/^\/channels\/(\d+)\/messages\/(\d+)$/)) && method === 'DELETE') {
      const list = discord.messages.get(m[1]) ?? [];
      if (!list.some((x) => x.id === m[2])) throw apiError(10008, 'Unknown Message', method, route);
      discord.messages.set(m[1], list.filter((x) => x.id !== m[2]));
      return undefined;
    }
    if ((m = route.match(/^\/channels\/(\d+)\/messages$/))) {
      const channelId = m[1];
      if (method === 'POST') {
        if (dmChannels.has(channelId)) {
          const userId = dmChannels.get(channelId);
          if (discord.closedDMs.has(userId)) throw apiError(50007, 'Cannot send messages to this user', method, route);
          const msg = rawMessage({ channel_id: channelId, guild_id: null, content: body.content, embeds: body.embeds });
          (discord.dms.get(userId) ?? discord.dms.set(userId, []).get(userId)).push(msg);
          return msg;
        }
        if (!rawChannels.has(channelId)) throw apiError(10003, 'Unknown Channel', method, route);
        const msg = rawMessage({ channel_id: channelId, content: body.content, embeds: body.embeds, allowed_mentions: body.allowed_mentions });
        (discord.messages.get(channelId) ?? discord.messages.set(channelId, []).get(channelId)).push(msg);
        return msg;
      }
      if (method === 'GET') {
        const limit = Math.min(Number(q.get('limit') ?? 50), 100);
        const before = q.get('before');
        return (discord.messages.get(channelId) ?? [])
          .filter((x) => !before || BigInt(x.id) < BigInt(before))
          .sort((a, b) => (BigInt(b.id) > BigInt(a.id) ? 1 : -1))
          .slice(0, limit);
      }
    }
    if ((m = route.match(/^\/channels\/(\d+)\/permissions\/(\d+)$/))) {
      const raw = rawChannels.get(m[1]);
      if (!raw) throw apiError(10003, 'Unknown Channel', method, route);
      raw.permission_overwrites = raw.permission_overwrites.filter((o) => o.id !== m[2]);
      if (method === 'PUT') raw.permission_overwrites.push({ id: m[2], type: body.type, allow: String(body.allow), deny: String(body.deny) });
      dispatch('CHANNEL_UPDATE', structuredClone(raw));
      return undefined;
    }
    if ((m = route.match(/^\/channels\/(\d+)$/)) && method === 'PATCH') {
      const raw = rawChannels.get(m[1]);
      if (!raw) throw apiError(10003, 'Unknown Channel', method, route);
      for (const [k, v] of Object.entries(body)) if (v !== undefined) raw[k] = v;
      dispatch('CHANNEL_UPDATE', structuredClone(raw));
      return structuredClone(raw);
    }
    throw new Error(`fake-rest: unhandled ${method} ${route}`);
  }
  client.rest.request = async (options) => handle(options);

  // ---------------------------------------------------------------- the server
  const clientUser = new ClientUser(client, rawUser('bot'));
  client.user = clientUser;
  client.users.cache.set(clientUser.id, clientUser);
  client.ws.status = Status.Ready;
  const guild = client.guilds._add({
    id: guildId,
    name: 'Test Server',
    icon: null,
    owner_id: userIds.owner,
    features: [],
    member_count: members.size,
    premium_tier: 1,
    premium_subscription_count: 3,
    description: null,
    verification_level: 1,
    emojis: [],
    stickers: [],
    afk_timeout: 300,
    system_channel_flags: 0,
    mfa_level: 0,
    nsfw_level: 0,
    preferred_locale: 'en-US',
    default_message_notifications: 0,
    explicit_content_filter: 0,
    roles: rawRoles,
    channels: [...rawChannels.values()].map((c) => structuredClone(c)),
    members: [...members.values()].map((mm) => structuredClone(mm)),
  });

  const g = store.guild(guildId);
  Object.assign(g.roles, { admin: roleIds.admin, moderator: roleIds.moderator, ru: roleIds.ru, en: roleIds.en });
  for (const key of channels) g.channels[key] = channelIds[key];
  g.setup.done = true;
  store.save();

  if (init) {
    // Background timers of the modules (e.g. the temporary-ban check) never fire on their own in tests.
    t.mock.timers.enable({ apis: ['setInterval'] });
    try {
      for (const module of modules) module.init?.(ctx);
    } finally {
      t.mock.timers.reset();
    }
  }

  // ---------------------------------------------------------------- helpers
  const id = (keyOrId) => userIds[keyOrId] ?? roleIds[keyOrId] ?? channelIds[keyOrId] ?? keyOrId;
  const channelOf = (keyOrId) => {
    const channel = guild.channels.cache.get(channelIds[keyOrId] ?? keyOrId) ?? client.channels.cache.get(keyOrId);
    if (!channel) throw new Error(`fake-rest: no channel "${keyOrId}"`);
    return channel;
  };
  /** Permissions of a user in a channel, computed by discord.js (what Discord puts in interactions). */
  const permissionsIn = (userId, channel) => {
    const member = guild.members.cache.get(userId);
    return member ? channel.permissionsFor(member) : new PermissionsBitField(0n);
  };
  const rawMemberOf = (userId) => {
    const { user, ...rest } = members.get(userId);
    return { rest, user };
  };
  const commandData = (name) => {
    for (const module of modules) {
      for (const builder of module.commands ?? []) {
        const data = typeof builder.toJSON === 'function' ? builder.toJSON() : builder;
        if (data.name === name) return data;
      }
    }
    throw new Error(`fake-rest: no module has the command /${name}`);
  };
  /** Where a person uses commands unless told otherwise: the first of these channels they can see. */
  const defaultChannel = (asKey) => {
    const member = guild.members.cache.get(id(asKey));
    for (const key of ['staff.chat', 'en.chat', 'ru.chat', 'general']) {
      const channel = channelIds[key] && guild.channels.cache.get(channelIds[key]);
      if (channel && member && channel.permissionsFor(member)?.has(PermissionFlagsBits.ViewChannel)) return key;
    }
    return 'general';
  };
  const interactionBase = (asKey, channel, locale) => {
    const userId = id(asKey);
    if (!members.has(userId)) throw new Error(`fake-rest: ${asKey} is not on the server`);
    const { rest, user } = rawMemberOf(userId);
    return {
      id: snowflake(),
      application_id: userIds.bot,
      token: `token-${snowflake()}`,
      version: 1,
      guild_id: guildId,
      channel: { id: channel.id, type: channel.type, name: channel.name, guild_id: guildId },
      channel_id: channel.id,
      member: { ...structuredClone(rest), user: structuredClone(user), permissions: String(permissionsIn(userId, channel).bitfield) },
      app_permissions: String(permissionsIn(userIds.bot, channel).bitfield),
      locale,
      guild_locale: 'en-US',
      entitlements: [],
      authorizing_integration_owners: {},
      context: 0,
    };
  };

  const world = {
    client,
    guild,
    ctx,
    store,
    g,
    logs,
    discord,
    dir,
    ids: { users: userIds, roles: roleIds, channels: channelIds },
    /** Id of a person / role / channel key (or the id itself). */
    id,
    /** The discord.js channel of a key or id. */
    channel: channelOf,
    /** The discord.js member of a person key (null when not on the server). */
    member: (key) => guild.members.cache.get(id(key)) ?? null,
    /** Discord's raw member of a person key (null when not on the server). */
    rawMember: (key) => members.get(id(key)) ?? null,
    lastError: null,
    dispatch,

    /**
     * A real ChatInputCommandInteraction for /name with `options` ({ name: value }; people and channels by
     * key or id), used by `as` in `channel` (default: the first of staff.chat, en.chat, ru.chat, #general
     * that they can see).
     */
    command(name, options = {}, { as = 'mod', channel, locale = 'en-US' } = {}) {
      const data = commandData(name);
      const where = channelOf(channel ?? defaultChannel(as));
      const resolved = { users: {}, members: {}, channels: {} };
      const list = [];
      for (const [optionName, value] of Object.entries(options)) {
        if (value === undefined || value === null) continue;
        const spec = data.options?.find((o) => o.name === optionName);
        if (!spec) throw new Error(`fake-rest: /${name} has no option "${optionName}"`);
        let v = value;
        if (spec.type === ApplicationCommandOptionType.User) {
          v = id(value);
          resolved.users[v] = structuredClone(userRaw(v));
          if (members.has(v)) {
            const { rest } = rawMemberOf(v);
            resolved.members[v] = { ...structuredClone(rest), permissions: String(permissionsIn(v, where).bitfield) };
          }
        } else if (spec.type === ApplicationCommandOptionType.Channel) {
          const target = channelOf(value);
          v = target.id;
          resolved.channels[v] = {
            id: v,
            name: target.name,
            type: target.type,
            permissions: String(permissionsIn(id(as), target).bitfield),
          };
        }
        list.push({ name: optionName, type: spec.type, value: v });
      }
      return new ChatInputCommandInteraction(client, {
        ...interactionBase(as, where, locale),
        type: InteractionType.ApplicationCommand,
        data: { id: snowflake(), name, type: 1, options: list, resolved },
      });
    },

    /** A real AutocompleteInteraction for /name with `focused` typed into option `option`. */
    autocomplete(name, focused, { as = 'mod', option = 'user', channel, locale = 'en-US' } = {}) {
      const data = commandData(name);
      const spec = data.options?.find((o) => o.name === option);
      return new AutocompleteInteraction(client, {
        ...interactionBase(as, channelOf(channel ?? defaultChannel(as)), locale),
        type: InteractionType.ApplicationCommandAutocomplete,
        data: { id: snowflake(), name, type: 1, options: [{ name: option, type: spec.type, value: focused, focused: true }] },
      });
    },

    /**
     * Route an interaction like src/bot.js does (a throwing handler is logged and answered with the
     * generic error), wait for background work, and describe what the user saw. Several runs may go on at
     * once: answers are matched to their interaction (`calls` then also holds the other runs' requests).
     */
    async run(interaction) {
      const before = discord.calls.length;
      const failure = { error: null };
      await route(world, interaction, failure);
      await settle();
      world.lastError = failure.error;
      return describeRun(discord.calls.slice(before), failure.error, interaction);
    },

    /**
     * A message in a channel (by hand: no request). `author` is a person key; `ageMs` how old it is.
     * Returns the raw message.
     */
    addMessage(channel, { author = 'plain', content = '', pinned = false, ageMs = 60_000 } = {}) {
      const channelId = channelOf(channel).id;
      const ts = Date.now() - ageMs;
      const msg = rawMessage({ id: snowflake(ts), channel_id: channelId, author: userRaw(id(author)), content, pinned, timestamp: ts });
      (discord.messages.get(channelId) ?? discord.messages.set(channelId, []).get(channelId)).push(msg);
      return msg;
    },
    /** Raw messages of a channel, oldest first. */
    messagesIn: (channel) => [...(discord.messages.get(channelOf(channel).id) ?? [])],

    /**
     * A channel created by hand (CHANNEL_CREATE is delivered). overwrites: [{ id: role/person key or id,
     * member?: true, allow: [names], deny: [names] }]. With `key`, its id is stored like /setup does.
     */
    addChannel(name, { type = ChannelType.GuildText, overwrites = [], key = null, parent = null, extra = {} } = {}) {
      const raw = rawChannel({ name, type, overwrites, parentId: parent ? channelOf(parent).id : null, extra });
      rawChannels.set(raw.id, raw);
      if (key) {
        channelIds[key] = raw.id;
        g.channels[key] = raw.id;
      }
      dispatch(type === ChannelType.PublicThread ? 'THREAD_CREATE' : 'CHANNEL_CREATE', structuredClone(raw));
      return channelOf(raw.id);
    },
    /** Change a channel's overwrites by hand (an admin in the channel settings): CHANNEL_UPDATE is delivered. */
    setOverwrites(channel, overwrites) {
      const raw = rawChannels.get(channelOf(channel).id);
      raw.permission_overwrites = overwrites.map(rawOverwrite);
      dispatch('CHANNEL_UPDATE', structuredClone(raw));
    },
    /** The overwrites of a channel as discord.js caches them: 'id:type:allow/deny' sorted, one string. */
    overwrites(channel) {
      return [...channelOf(channel).permissionOverwrites.cache.values()]
        .map((o) => `${o.id}:${o.type}:${o.allow.bitfield}/${o.deny.bitfield}`)
        .sort()
        .join(' ');
    },
    /** One overwrite as { allow: [names], deny: [names] } (null when there is none). */
    overwrite(channel, target) {
      const o = channelOf(channel).permissionOverwrites.cache.get(id(target));
      return o ? { allow: namesOf(o.allow.bitfield), deny: namesOf(o.deny.bitfield) } : null;
    },
    /** Whether a person has `permission` in a channel (discord.js's permissionsFor). */
    can(person, channel, permission) {
      const member = guild.members.cache.get(id(person));
      return Boolean(member && channelOf(channel).permissionsFor(member)?.has(PermissionFlagsBits[permission]));
    },

    /** A moderator bans someone in Discord itself (not through the bot). */
    banByHand(person, { by = 'admin', reason = null, audit = true, event = true } = {}) {
      addBan(id(person), id(by), reason, { audit, event });
    },
    /** A moderator lifts a ban in Discord itself. */
    unbanByHand(person, { by = 'admin', audit = true, event = true } = {}) {
      removeBan(id(person), id(by), null, { audit, event });
    },
    /**
     * Someone was banned before the test: Discord's ban list only (no audit-log entry, no ban event);
     * a member leaves the server (GUILD_MEMBER_REMOVE is delivered).
     */
    seedBan(person, reason = null) {
      discord.bans.set(id(person), { reason });
      removeMember(id(person));
    },
    /** The member leaves the server (GUILD_MEMBER_REMOVE is delivered). */
    leave(person) {
      removeMember(id(person));
    },
    /** Give a member a timeout by hand (GUILD_MEMBER_UPDATE is delivered). */
    setTimeoutUntil(person, until) {
      const raw = members.get(id(person));
      raw.communication_disabled_until = until ? new Date(until).toISOString() : null;
      updateMember(id(person));
    },
  };
  return world;
}

/** What src/bot.js's InteractionCreate router does (keep in sync with it). The caught error goes to `failure`. */
async function route(world, interaction, failure) {
  const { ctx } = world;
  const modules = ctx.modules;
  const find = (key, name) => modules.find((m) => m[key]?.[name])?.[key][name];
  const replyError = async (text) => {
    const payload = { content: text, flags: MessageFlags.Ephemeral };
    try {
      if (interaction.deferred || interaction.replied) await interaction.followUp(payload);
      else await interaction.reply(payload);
    } catch {
      /* expired */
    }
  };
  if (!interaction.inCachedGuild() || !ctx.isManagedGuild(interaction.guild)) {
    if (interaction.isRepliable()) await replyError(tr(COMMON, ctx.interactionLang(interaction), 'wrongGuild'));
    return;
  }
  try {
    if (interaction.isChatInputCommand()) {
      await find('handlers', interaction.commandName)?.(ctx, interaction);
    } else if (interaction.isAutocomplete()) {
      const handler = find('autocomplete', interaction.commandName);
      if (handler) await handler(ctx, interaction);
      else await interaction.respond([]);
    }
  } catch (err) {
    failure.error = err;
    ctx.log.error(`Interaction failed (/${interaction.commandName}):`, err);
    if (interaction.isAutocomplete()) {
      if (!interaction.responded) await interaction.respond([]).catch(() => {});
    } else if (interaction.isRepliable()) {
      await replyError(tr(COMMON, ctx.interactionLang(interaction), 'error'));
    }
  }
}

/**
 * The interaction answers among `calls`, and the message the user ends up seeing:
 *   { calls, answers, text, embeds, ephemeral, allowedMentions, choices, error, has(re), find(method, re) }
 * answers: [{ kind: 'reply' | 'defer' | 'edit' | 'delete' | 'followUp' | 'autocomplete', ephemeral, body }]
 */
function describeRun(calls, error, interaction) {
  const answers = [];
  const own = (call) =>
    call.route.startsWith(`/interactions/${interaction.id}/`) ||
    call.route.startsWith(`/webhooks/${interaction.applicationId}/${interaction.token}`);
  for (const call of calls.filter(own)) {
    if (/^\/interactions\/\d+\/[^/]+\/callback$/.test(call.route)) {
      const { type, data = {} } = call.body ?? {};
      const kind =
        type === InteractionResponseType.DeferredChannelMessageWithSource
          ? 'defer'
          : type === InteractionResponseType.ApplicationCommandAutocompleteResult
            ? 'autocomplete'
            : 'reply';
      answers.push({ kind, ephemeral: Boolean((data.flags ?? 0) & MessageFlags.Ephemeral), body: data });
    } else if (/^\/webhooks\/\d+\/[^/]+\/messages\/(?:@|%40)original$/.test(call.route)) {
      answers.push({ kind: call.method === 'DELETE' ? 'delete' : 'edit', body: call.body ?? {} });
    } else if (/^\/webhooks\/\d+\/[^/]+$/.test(call.route) && call.method === 'POST') {
      answers.push({ kind: 'followUp', ephemeral: Boolean((call.body?.flags ?? 0) & MessageFlags.Ephemeral), body: call.body ?? {} });
    }
  }
  // Messages the user can see, the most recently changed last.
  const visible = [];
  let original = null;
  let choices;
  for (const a of answers) {
    if (a.kind === 'autocomplete') choices = a.body.choices;
    else if (a.kind === 'reply' || a.kind === 'defer') {
      original = { ephemeral: a.ephemeral, content: a.body.content ?? '', embeds: a.body.embeds ?? [], allowedMentions: a.body.allowed_mentions };
      visible.push(original);
    } else if (a.kind === 'edit' && original) {
      if (a.body.content !== undefined) original.content = a.body.content ?? '';
      if (a.body.embeds !== undefined) original.embeds = a.body.embeds ?? [];
      if (a.body.allowed_mentions !== undefined) original.allowedMentions = a.body.allowed_mentions;
      visible.splice(visible.indexOf(original), 1);
      visible.push(original);
    } else if (a.kind === 'delete' && original) {
      visible.splice(visible.indexOf(original), 1);
    } else if (a.kind === 'followUp') {
      visible.push({ ephemeral: a.ephemeral, content: a.body.content ?? '', embeds: a.body.embeds ?? [], allowedMentions: a.body.allowed_mentions });
    }
  }
  const last = visible.at(-1) ?? { ephemeral: false, content: '', embeds: [] };
  const result = {
    calls,
    answers,
    text: last.content ?? '',
    embeds: last.embeds ?? [],
    ephemeral: last.ephemeral,
    allowedMentions: last.allowedMentions,
    choices,
    error,
    /** Whether the visible answer (text or embeds) matches `re`. */
    has: (re) => re.test(result.text) || result.embeds.some((e) => re.test(JSON.stringify(e))),
    /** The first request of this run with `method` whose route matches `re`. */
    find: (method, re) => calls.find((c) => c.method === method && re.test(c.route)),
    /** Every request of this run with `method` whose route matches `re`. */
    findAll: (method, re) => calls.filter((c) => c.method === method && re.test(c.route)),
  };
  return result;
}
