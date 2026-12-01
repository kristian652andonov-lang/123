/**
 * Fake Discord — drive the feature modules offline, with Discord's rules enforced.
 * =================================================================================
 *
 * A stand-in for the parts of discord.js 14.28 the bot uses (guilds, roles, members, channels,
 * permission overwrites, messages, invites, emojis, bans, voice states, interactions), plus
 * `makeTestContext()`, which builds the REAL bot context (src/core/context.js) on top of a
 * temporary JSON store (os.tmpdir()) and the real config/config.js + config/layout.js
 * (src/core/loader.js → loadSettings).
 *
 * Typical use:
 *
 *   import { makeTestContext, createFakeGuild, createMember, createChatInput } from './helpers/fake-discord.js';
 *   import setup from '../src/features/setup.js';
 *
 *   test('…', async (t) => {
 *     const env = await makeTestContext({ t });                       // ctx, client, store, logs
 *     const guild = createFakeGuild({ client: env.client });           // owner, bot, #general, General …
 *     const i = createChatInput({ guild, member: guild.fake.owner, channel: guild.fake.general,
 *                                 command: setup.commands[0], options: { clean: true } });
 *     const mark = env.client.calls.mark();
 *     await setup.handlers.setup(env.ctx, i);
 *     env.client.calls.mutations(mark);   // every structural REST request of that run
 *     i.response.embeds[0].title;         // the (edited) ephemeral reply, as a message
 *   });
 *
 * Fidelity rules — keep them when you extend this file:
 *  1. Same names, arguments and return shapes as discord.js (node_modules/discord.js/typings/index.d.ts).
 *     A method a structure does not have in discord.js does not exist here either (no `send()` on a
 *     category, no `setType()` on a voice channel, no `showModal()` on a modal submit …), so calling it
 *     throws a TypeError exactly like the real library.
 *  2. discord.js's client-side logic is copied, not approximated: Role#position / comparePositionTo /
 *     editable, GuildMember#permissions / manageable / moderatable, GuildChannel#permissionsFor (Discord's
 *     overwrite algorithm), MessagePayload resolution (content/flags/allowedMentions/files), interaction
 *     reply state (InteractionAlreadyReplied / InteractionNotReplied), and the real
 *     CommandInteractionOptionResolver / ModalSubmitFields / Embed / ActionRow classes are used.
 *  3. Discord's server-side rules the bot depends on are enforced and throw a real `DiscordAPIError`
 *     with the same numeric `code`: 50013 Missing Permissions (permissions + role hierarchy), 50001
 *     Missing Access, 50035 Invalid Form Body (lengths, embed/component limits, Community-only channel
 *     types, enabling Community without its requirements …), 50074 (deleting a Community channel),
 *     50006 empty message, 50007 closed DMs, 50034 old bulk delete, 10003/10007/10008/10011/10026
 *     Unknown …, 30005/30008/30013 limits. Client-side discord.js errors keep their string codes.
 *  4. Every request that would reach Discord is recorded in `client.calls` (one entry per REST call,
 *     named after the discord.js method that sends it, e.g. 'channels.create', 'role.edit',
 *     'guild.edit', 'channel.send', 'interaction.editReply'), with a `kind`:
 *       structure · message · member · user · interaction · read
 *     `client.calls.mutations(mark)` = structural changes since `mark` (idempotency assertions);
 *     `client.calls.failOn(op, { code, when })` / `client.calls.on(op, fn)` inject failures / latency.
 *  5. State changes are applied immediately (as if the gateway update arrived at once). Gateway events
 *     are only emitted when the client is created with `{ events: true }` (asynchronously, like the
 *     gateway; `await flushAsync()` to let listeners finish). Trigger module listeners yourself with
 *     `await client.emitAsync(Events.X, …)`, which awaits every listener and rejects if one throws.
 *
 * Test-only state lives under `guild.fake` (owner, bot, default channels, limits, audit log …) and in
 * clearly marked "test aid" properties (`message.payload`, `message.pings`, `user.dms`, `interaction.responses`).
 *
 * Exports at a glance
 *   World         createFakeClient({ events }) · createFakeGuild({ client, botPermissions, communityMode, nameQuirk, limits … })
 *   By hand       createMember(guild, { roles, admin, bot … }) · addRole · addChannel · addEmoji · createThread ·
 *   (no request)  createMessage(channel, { author, content … }) · setVoiceChannel(member, channel) · removeChannel · removeRole ·
 *                 moveRole(role, rawPosition) · setMemberRoles(member, roles) → { oldMember, newMember } ·
 *                 partialMember(member) (an uncached old member, partial: true) · removeMessage(message) ·
 *                 partialMessage(message) (an uncached message, partial: true; fetch() still finds it) ·
 *                 editMessage(message, { content, embeds }) → { oldMessage, newMessage } · setMemberNickname(member, nick)
 *                 → { oldMember, newMember } · removeMember(member) (left the server) · addInvite(guild, { channel, code }) ·
 *                 addBan / removeBan(guild, user, { executor, reason, audit }) (a moderator in Discord: audit-log entry +
 *                 the partial GuildBan of the gateway event)
 *   Audit log     guild.fetchAuditLogs() reads guild.fake.auditLog: the bot's bans, unbans and kicks are written there
 *                 automatically (executor = the bot, reason = the audit reason); addAuditLogEntry(guild, { action, target,
 *                 executor, reason, createdTimestamp }) for anything else. Ban events carry FakeGuildBan (no reason).
 *   Interactions  createChatInput({ guild, member, channel, command, subcommand, options }) · createAutocomplete ·
 *                 createButton · createStringSelect · createModalSubmit — answers recorded in `interaction.responses`,
 *                 the original response as a message in `interaction.response`, follow-ups in `followUps`
 *   Bot context   makeTestContext({ t, config, layout, modules, syncAll, init, guildId }) → { ctx, client, store, logs, state, syncAllCalls, cleanup }
 *                 routeInteraction(ctx, interaction) (= src/bot.js router) ·
 *                 seedLayout(ctx, guild, { channels: ['ru.chat', …], setUp, community }) (a set-up server from the real
 *                 plan, by hand: roles, categories, channels, overwrites and store ids, without running /setup)
 *   Assertions    client.calls (CallLog: mark/since/mutations/find/count/describe/on/failOn) · visibleChannels(guild, who) ·
 *                 textOf(message | payload | interaction) · computePings · flushAsync()
 *   Errors        apiError(code, message) · invalidForm(field, detail) (real DiscordAPIError instances)
 *   Mock timers   only mock setTimeout/Date (t.mock.timers.enable({ apis: ['setTimeout'] })): flushAsync and event
 *                 dispatch use the real setImmediate captured at import.
 */
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import {
  ActionRow,
  ApplicationCommandOptionType,
  ApplicationCommandType,
  AuditLogEvent,
  ButtonStyle,
  ChannelType,
  Collection,
  CommandInteractionOptionResolver,
  ComponentType,
  DiscordAPIError,
  DiscordjsError,
  DiscordjsErrorCodes,
  DiscordjsRangeError,
  DiscordjsTypeError,
  Embed,
  Events,
  GuildDefaultMessageNotifications,
  GuildAuditLogsEntry,
  GuildExplicitContentFilter,
  GuildFeature,
  GuildVerificationLevel,
  InteractionType,
  MessageFlags,
  MessageFlagsBitField,
  MessageType,
  ModalSubmitFields,
  OverwriteType,
  PermissionFlagsBits,
  PermissionsBitField,
  SystemChannelFlagsBitField,
  resolveColor,
} from 'discord.js';
import { createContext } from '../../src/core/context.js';
import { loadSettings } from '../../src/core/loader.js';
import { createStore } from '../../src/core/store.js';

const P = PermissionFlagsBits;
const E = DiscordjsErrorCodes;
/** Captured at import time, so `flushAsync()` and event dispatch keep working under mock timers. */
const realSetImmediate = globalThis.setImmediate;

// ============================================================================ constants

const DISCORD_EPOCH = 1_420_070_400_000;
const MAX_BULK_DELETE_AGE = 1_209_600_000; // 14 days (discord.js MaxBulkDeletableMessageAge)
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_TIMEOUT_MS = 28 * 24 * 60 * 60 * 1000;

/** @everyone permissions of a freshly created server (MentionEveryone included: /setup removes it). */
export const DEFAULT_EVERYONE_PERMISSIONS = [
  'ViewChannel', 'CreateInstantInvite', 'ChangeNickname', 'SendMessages', 'SendMessagesInThreads',
  'CreatePublicThreads', 'CreatePrivateThreads', 'EmbedLinks', 'AttachFiles', 'AddReactions',
  'UseExternalEmojis', 'UseExternalStickers', 'MentionEveryone', 'ReadMessageHistory',
  'UseApplicationCommands', 'SendVoiceMessages', 'SendPolls', 'Connect', 'Speak', 'Stream', 'UseVAD',
  'UseEmbeddedActivities', 'UseSoundboard', 'UseExternalSounds', 'RequestToSpeak',
].reduce((bits, name) => bits | P[name], 0n);

const TEXT_SORT_GROUP = new Set([ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum, ChannelType.GuildMedia]);
const VOICE_SORT_GROUP = new Set([ChannelType.GuildVoice, ChannelType.GuildStageVoice]);
const THREAD_TYPES = new Set([ChannelType.PublicThread, ChannelType.PrivateThread, ChannelType.AnnouncementThread]);
/** Creating these needs the COMMUNITY feature (announcement: NEWS, which Community servers have). */
const COMMUNITY_ONLY_TYPES = new Set([ChannelType.GuildAnnouncement, ChannelType.GuildForum, ChannelType.GuildStageVoice, ChannelType.GuildMedia]);
const CREATABLE_TYPES = new Set([
  ChannelType.GuildText, ChannelType.GuildVoice, ChannelType.GuildCategory, ChannelType.GuildAnnouncement,
  ChannelType.GuildStageVoice, ChannelType.GuildForum, ChannelType.GuildMedia,
]);
/** Discord only converts text ↔ announcement in place. */
const CONVERTIBLE_TYPES = new Set([ChannelType.GuildText, ChannelType.GuildAnnouncement]);
const NON_SYSTEM_MESSAGE_TYPES = new Set([MessageType.Default, MessageType.Reply, MessageType.ChatInputCommand, MessageType.ContextMenuCommand]);
const SEND_FLAGS = MessageFlags.SuppressEmbeds | MessageFlags.SuppressNotifications | MessageFlags.IsVoiceMessage | MessageFlags.IsComponentsV2;

const DEFAULT_LIMITS = { roles: 250, channels: 500, categoryChannels: 50 };
const EMOJI_SLOTS = [50, 100, 150, 250]; // per premium tier (static and animated each)

/** Kinds of recorded requests (CallEntry.kind). */
export const KINDS = ['structure', 'message', 'member', 'user', 'interaction', 'read'];

// ============================================================================ snowflakes

let lastSnowflakeTime = 0;
let snowflakeIncrement = 0n;

function encodeSnowflake(timestamp) {
  const id = ((BigInt(Math.floor(timestamp)) - BigInt(DISCORD_EPOCH)) << 22n) | (snowflakeIncrement & 0x3fffffn);
  snowflakeIncrement++;
  return String(id);
}

/** A new, strictly increasing snowflake (even when Date is mocked or goes backwards). */
export function snowflake(timestamp = Date.now()) {
  const ts = Math.max(Math.floor(timestamp), lastSnowflakeTime, DISCORD_EPOCH + 1);
  lastSnowflakeTime = ts;
  return encodeSnowflake(ts);
}

/** A snowflake for a given moment (e.g. a message from 20 days ago). Not monotonic. */
export function snowflakeAt(timestamp) {
  return encodeSnowflake(Math.max(Math.floor(timestamp), DISCORD_EPOCH + 1));
}

/** Creation time encoded in a snowflake (= DiscordSnowflake.timestampFrom). */
export function timestampOf(id) {
  return Number((BigInt(id) >> 22n) + BigInt(DISCORD_EPOCH));
}

// ============================================================================ errors

const API_ERRORS = {
  0: [500, 'Internal Server Error'],
  10003: [404, 'Unknown Channel'],
  10004: [404, 'Unknown Guild'],
  10006: [404, 'Unknown Invite'],
  10007: [404, 'Unknown Member'],
  10008: [404, 'Unknown Message'],
  10011: [404, 'Unknown Role'],
  10013: [404, 'Unknown User'],
  10014: [404, 'Unknown Emoji'],
  10026: [404, 'Unknown Ban'],
  10062: [404, 'Unknown interaction'],
  30005: [400, 'Maximum number of guild roles reached (250)'],
  30008: [400, 'Maximum number of emojis reached'],
  30013: [400, 'Maximum number of guild channels reached (500)'],
  40005: [413, 'Request entity too large'],
  40032: [400, 'Target user is not connected to voice'],
  40033: [400, 'This message has already been crossposted'],
  50001: [403, 'Missing Access'],
  50005: [403, 'Cannot edit a message authored by another user'],
  50006: [400, 'Cannot send an empty message'],
  50007: [403, 'Cannot send messages to this user'],
  50013: [403, 'Missing Permissions'],
  50024: [400, 'Cannot execute action on this channel type'],
  50034: [400, 'You can only bulk delete messages that are under 14 days old'],
  50035: [400, 'Invalid Form Body'],
  50074: [400, 'Cannot delete a channel required for Community Servers'],
  50138: [400, 'Failed to resize asset below the maximum size: 262144'],
};

/**
 * A real discord.js `DiscordAPIError` (`.code` = numeric Discord error code, `.status`, `.method`, `.url`).
 * @param {number} code e.g. 50013 (RESTJSONErrorCodes.MissingPermissions)
 * @param {string} [message] default: Discord's message for that code
 */
export function apiError(code, message, { status, method = 'POST', url = '/fake-discord' } = {}) {
  const [defaultStatus, defaultMessage] = API_ERRORS[code] ?? [400, 'Discord API error'];
  return new DiscordAPIError({ code, message: message ?? defaultMessage }, code, status ?? defaultStatus, method, url, {});
}

/** 50035 Invalid Form Body with a field error, the way Discord reports validation failures. */
export function invalidForm(field, detail) {
  return new DiscordAPIError(
    { code: 50035, message: 'Invalid Form Body', errors: { [field]: { _errors: [{ code: 'FAKE_VALIDATION', message: detail }] } } },
    50035,
    400,
    'POST',
    '/fake-discord',
    {},
  );
}

// ============================================================================ call log

/**
 * @typedef {object} CallEntry
 * @property {number} seq
 * @property {string} op        discord.js method that sent the request, e.g. 'channels.create', 'role.edit'
 * @property {'structure'|'message'|'member'|'user'|'interaction'|'read'} kind
 * @property {string|null} guildId
 * @property {string|null} targetId
 * @property {string|null} target  human-readable target (channel/role name, user tag …)
 * @property {string[]} keys      option keys sent (without `reason`), sorted
 * @property {any[]} args         the arguments as passed by the module
 * @property {string|undefined} reason audit-log reason
 * @property {Error|undefined} error set when the request failed
 * @property {any} result what the request returned (e.g. the created channel)
 */

function opMatches(pattern, op) {
  if (pattern === '*') return true;
  if (pattern instanceof RegExp) return pattern.test(op);
  if (typeof pattern === 'function') return pattern(op);
  if (Array.isArray(pattern)) return pattern.some((p) => opMatches(p, op));
  return pattern === op;
}

/** Every request the fake received, in order. Shared by everything created from one client. */
export class CallLog {
  constructor() {
    /** @type {CallEntry[]} */
    this.entries = [];
    this.hooks = [];
    this.seq = 0;
  }

  /** Position to pass to since() / mutations() later. */
  mark() {
    return this.entries.length;
  }

  since(mark = 0) {
    return this.entries.slice(mark);
  }

  ofKind(kinds, mark = 0) {
    const wanted = new Set([kinds].flat());
    return this.since(mark).filter((e) => wanted.has(e.kind));
  }

  /** Requests that changed the server structure (roles, channels, overwrites, guild, invites, emojis). */
  mutations(mark = 0, kinds = ['structure']) {
    return this.ofKind(kinds, mark);
  }

  /** Entries whose op matches `op` (string, RegExp, array, predicate or '*'). */
  find(op, mark = 0) {
    return this.since(mark).filter((e) => opMatches(op, e.op));
  }

  count(op, mark = 0) {
    return this.find(op, mark).length;
  }

  /** One readable line per entry ('channel.edit 💬・chat {parent}'), for assertion messages. */
  describe(entries = this.entries) {
    return entries.map(
      (e) =>
        `${e.op}${e.target ? ` ${e.target}` : ''}${e.keys?.length ? ` {${e.keys.join(',')}}` : ''}` +
        `${e.error ? ` ✗ ${e.error.code ?? e.error.message}` : ''}`,
    );
  }

  /**
   * Run `fn(entry)` before matching requests are handled: throw to make the request fail, await to add
   * latency (e.g. tick mock timers). Returns a function that removes the hook.
   * @param {string|RegExp|string[]|((op: string) => boolean)} op
   * @param {(entry: CallEntry) => any} fn
   * @param {{ when?: (entry: CallEntry) => boolean, times?: number }} [opts]
   */
  on(op, fn, { when, times = Infinity } = {}) {
    const hook = { op, fn, when, times };
    this.hooks.push(hook);
    return () => {
      const i = this.hooks.indexOf(hook);
      if (i >= 0) this.hooks.splice(i, 1);
    };
  }

  /**
   * Make matching requests fail with a DiscordAPIError (default: 50013 Missing Permissions, once).
   * `when(entry)` filters, e.g. `{ when: (e) => e.target === 'КОММУНИКАЦИЯ' }`; `times: Infinity` = always.
   */
  failOn(op, { code = 50013, message, error, when, times = 1 } = {}) {
    return this.on(
      op,
      () => {
        throw error ?? apiError(code, message);
      },
      { when, times },
    );
  }

  clear() {
    this.entries.length = 0;
  }

  /** @internal Record a request, run the hooks, then perform it. */
  async request(op, kind, meta, perform) {
    const entry = { seq: ++this.seq, op, kind, guildId: null, targetId: null, target: null, keys: [], args: [], ...meta };
    this.entries.push(entry);
    try {
      for (const hook of [...this.hooks]) {
        if (hook.times <= 0 || !opMatches(hook.op, op) || (hook.when && !hook.when(entry))) continue;
        hook.times--;
        await hook.fn(entry);
      }
      const result = await perform(entry);
      entry.result = result;
      return result;
    } catch (err) {
      entry.error = err;
      throw err;
    }
  }
}

function keysOf(options) {
  if (!options || typeof options !== 'object') return [];
  return Object.keys(options)
    .filter((k) => k !== 'reason' && options[k] !== undefined)
    .sort();
}

function meta(guild, target, options, extra = {}) {
  return {
    guildId: guild?.id ?? null,
    targetId: extra.targetId ?? null,
    target: target ?? null,
    keys: keysOf(options),
    args: [options],
    reason: options?.reason,
    ...extra,
  };
}

// ============================================================================ small helpers

const sha1 = (data) => crypto.createHash('sha1').update(data).digest('hex');
const isGif = (buf) => buf.length >= 3 && buf.subarray(0, 3).toString('latin1') === 'GIF';
const toJSON = (x) => (x && typeof x.toJSON === 'function' ? x.toJSON() : x);
const custom = inspect.custom;

/** A shallow copy that keeps the prototype and non-enumerable own properties (`client`, `channel`). */
function cloneObject(obj, extra = {}) {
  return Object.assign(Object.create(Object.getPrototypeOf(obj), Object.getOwnPropertyDescriptors(obj)), extra);
}

/** What discord.js's resolveImage/resolveFile does with a file argument (reads it: ENOENT if missing). */
function readFileLike(input) {
  if (Buffer.isBuffer(input)) return { data: input, name: 'file.jpg' };
  if (typeof input === 'string') {
    if (input.startsWith('data:')) {
      const data = Buffer.from(input.split(',')[1] ?? '', 'base64');
      return { data, name: 'file.jpg', gif: input.startsWith('data:image/gif') };
    }
    if (/^https?:\/\//.test(input)) return { data: Buffer.from(input), name: path.basename(new URL(input).pathname), url: true };
    const file = path.resolve(input);
    const stat = fs.statSync(file); // throws ENOENT exactly like discord.js would
    if (!stat.isFile()) throw new DiscordjsError(E.FileNotFound, file);
    return { data: fs.readFileSync(file), name: path.basename(file) };
  }
  throw new DiscordjsTypeError(E.ReqResourceType);
}

function imageInfo(input) {
  const { data, gif } = readFileLike(input);
  return { size: data.length, hash: sha1(data).slice(0, 32), animated: gif ?? isGif(data) };
}

/** Let pending promise chains and async listeners finish (uses the real setImmediate). */
export async function flushAsync(rounds = 10) {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => realSetImmediate(resolve));
}

/** The bot's permissions in the guild (or in `channel`): Discord's checks for its requests. */
function requirePermission(guild, flag, channel = null) {
  const me = guild.members.me;
  if (!me || guild.ownerId === me.id) return;
  const perms = channel ? channel.permissionsFor(me) : me.permissions;
  if (channel && !perms?.has(P.ViewChannel)) throw apiError(50001);
  if (!perms?.has(flag)) throw apiError(50013);
}

/** A bot can only grant (or deny, in overwrites) permissions it has itself. */
function requireGrantable(guild, bits) {
  const me = guild.members.me;
  if (!me || guild.ownerId === me.id || !bits) return;
  if (!me.permissions.has(bits)) throw apiError(50013);
}

/** Role hierarchy: the bot's highest role must be above the role / the member's highest role. */
function botOutranks(guild, roleOrMember) {
  const me = guild.members.me;
  if (!me) return true;
  if (guild.ownerId === me.id) return true;
  if (roleOrMember instanceof FakeGuildMember) {
    if (roleOrMember.id === guild.ownerId) return false;
    roleOrMember = roleOrMember.roles.highest;
  }
  return guild.roles.comparePositions(me.roles.highest, roleOrMember) > 0;
}

function sortGroup(type) {
  if (type === ChannelType.GuildCategory) return 'category';
  if (TEXT_SORT_GROUP.has(type)) return 'text';
  if (VOICE_SORT_GROUP.has(type)) return 'voice';
  return `other:${type}`;
}

/** The name Discord stores: text-like channels are lowercased with spaces → '-'; then `guild.fake.nameQuirk`. */
function discordChannelName(guild, name, type) {
  let n = String(name).trim();
  if (TEXT_SORT_GROUP.has(type)) n = n.toLowerCase().replace(/\s+/g, '-');
  return guild.fake.nameQuirk ? guild.fake.nameQuirk(n, type) : n;
}

// ============================================================================ users and the client

export class FakeUser {
  constructor(client, data = {}) {
    Object.defineProperty(this, 'client', { value: client });
    this.id = data.id ?? (data.createdTimestamp !== undefined ? snowflakeAt(data.createdTimestamp) : snowflake());
    this.username = data.username ?? `user${this.id.slice(-5)}`;
    this.globalName = data.globalName ?? null;
    this.discriminator = data.discriminator ?? '0';
    this.bot = Boolean(data.bot);
    this.system = Boolean(data.system);
    this.avatar = data.avatar ?? null;
    /** Test aid: false → DMs fail with 50007 (the member has DMs closed). */
    this.dmsOpen = data.dmsOpen ?? true;
    /** Test aid: messages the bot sent to this user by DM. */
    this.dms = [];
  }

  get partial() {
    return false;
  }

  get tag() {
    return this.discriminator === '0' ? this.username : `${this.username}#${this.discriminator}`;
  }

  get displayName() {
    return this.globalName ?? this.username;
  }

  get createdTimestamp() {
    return timestampOf(this.id);
  }

  get createdAt() {
    return new Date(this.createdTimestamp);
  }

  get defaultAvatarURL() {
    return `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(this.id) >> 22n) % 6n)}.png`;
  }

  avatarURL() {
    return this.avatar ? `https://cdn.discordapp.com/avatars/${this.id}/${this.avatar}.png` : null;
  }

  displayAvatarURL() {
    return this.avatarURL() ?? this.defaultAvatarURL;
  }

  toString() {
    return `<@${this.id}>`;
  }

  async fetch() {
    return this;
  }

  async send(options) {
    const body = resolveMessagePayload(this.client, options);
    return this.client.calls.request('user.send', 'user', { targetId: this.id, target: this.tag, args: [options] }, () => {
      if (!this.dmsOpen || this.bot) throw apiError(50007);
      validateMessageBody(body, {});
      const message = {
        id: snowflake(),
        author: this.client.user,
        recipient: this,
        content: body.content ?? '',
        embeds: (body.embeds ?? []).map((e) => new Embed(e)),
        components: (body.components ?? []).map(componentFromJSON),
        payload: options,
        createdTimestamp: Date.now(),
        inGuild: () => false,
      };
      assertNotEmpty(message.content, message.embeds, body.files ?? [], message.components);
      this.dms.push(message);
      return message;
    });
  }

  [custom]() {
    return `FakeUser(${this.tag} ${this.id})`;
  }
}

export class FakeClientUser extends FakeUser {
  /** PATCH /users/@me — discord.js reads the image file first (ENOENT if it is missing). */
  async edit(options = {}) {
    const image = options.avatar ? imageInfo(options.avatar) : null;
    return this.client.calls.request('client.user.edit', 'user', meta(null, this.tag, options, { targetId: this.id }), () => {
      if (options.username !== undefined) {
        if (options.username.length < 2 || options.username.length > 32) throw invalidForm('username', 'Must be between 2 and 32 in length.');
        this.username = options.username;
      }
      if (options.avatar !== undefined) this.avatar = options.avatar === null ? null : image.hash;
      return this;
    });
  }

  setAvatar(avatar) {
    return this.edit({ avatar });
  }

  setUsername(username) {
    return this.edit({ username });
  }

  setPresence(data) {
    this.presence = data;
    return data;
  }

  setActivity(name, options = {}) {
    return this.setPresence({ activities: [{ name, ...options }] });
  }

  setStatus(status) {
    return this.setPresence({ status });
  }
}

class FakeUserManager {
  constructor(client) {
    Object.defineProperty(this, 'client', { value: client });
    this.cache = new Collection();
  }

  resolve(user) {
    if (user instanceof FakeUser) return user;
    if (user instanceof FakeGuildMember) return user.user;
    if (user instanceof FakeMessage) return user.author;
    if (typeof user === 'string') return this.cache.get(user) ?? null;
    return null;
  }

  resolveId(user) {
    if (user instanceof FakeUser) return user.id;
    if (user instanceof FakeGuildMember) return user.user.id;
    if (user instanceof FakeMessage) return user.author?.id ?? null;
    if (typeof user === 'string') return user;
    return null;
  }

  async fetch(user, { force = false } = {}) {
    const id = this.resolveId(user);
    if (!force && this.cache.has(id)) return this.cache.get(id);
    return this.client.calls.request('users.fetch', 'read', { targetId: id, args: [user] }, () => {
      const found = this.cache.get(id);
      if (!found) throw apiError(10013);
      return found;
    });
  }
}

class FakeGuildManager {
  constructor(client) {
    Object.defineProperty(this, 'client', { value: client });
    this.cache = new Collection();
  }

  resolve(guild) {
    if (guild instanceof FakeGuild) return guild;
    return typeof guild === 'string' ? (this.cache.get(guild) ?? null) : null;
  }

  resolveId(guild) {
    if (guild instanceof FakeGuild) return guild.id;
    return typeof guild === 'string' ? guild : null;
  }

  async fetch(id) {
    const guild = this.cache.get(this.resolveId(id));
    if (!guild) throw apiError(10004);
    return guild;
  }
}

/** client.channels: every channel (and thread) of every fake guild. */
class FakeChannelManager {
  constructor(client) {
    Object.defineProperty(this, 'client', { value: client });
  }

  get cache() {
    const all = new Collection();
    for (const guild of this.client.guilds.cache.values()) for (const [id, ch] of guild.channels.cache) all.set(id, ch);
    return all;
  }

  resolve(channel) {
    if (channel instanceof FakeGuildChannel) return channel;
    if (typeof channel === 'string') return this.cache.get(channel) ?? null;
    return null;
  }

  resolveId(channel) {
    if (channel instanceof FakeGuildChannel) return channel.id;
    if (typeof channel === 'string') return channel;
    return null;
  }

  async fetch(id, { force = false } = {}) {
    if (!force && this.cache.has(id)) return this.cache.get(id);
    return this.client.calls.request('channels.fetch', 'read', { targetId: id, args: [id] }, () => {
      const ch = this.cache.get(id);
      if (!ch) throw apiError(10003);
      return ch;
    });
  }
}

/**
 * The discord.js Client stand-in: an EventEmitter (so module `init(ctx)` listeners can be triggered),
 * `user` (the bot), `users`, `guilds`, `channels`, `calls` (the request log) and `fetchInvite()`.
 */
export class FakeClient extends EventEmitter {
  constructor({ id, username = 'Plaque Bot', events = false, allowedMentions = { parse: ['users'], repliedUser: false } } = {}) {
    super();
    this.setMaxListeners(0);
    /** Every request sent to the fake Discord. */
    this.calls = new CallLog();
    /** Same defaults as src/bot.js. */
    this.options = { allowedMentions, partials: [0, 1, 2, 3], intents: 0 };
    this.users = new FakeUserManager(this);
    this.guilds = new FakeGuildManager(this);
    this.channels = new FakeChannelManager(this);
    this.user = new FakeClientUser(this, { id, username, bot: true });
    this.users.cache.set(this.user.id, this.user);
    this.application = {
      id: this.user.id,
      commands: { cache: new Collection(), set: async (commands) => new Collection(commands.map((c, i) => [String(i), toJSON(c)])) },
    };
    this.ws = { ping: 42, status: 0 };
    this.readyTimestamp = Date.now();
    /** true → the fake emits gateway events for its own changes (asynchronously). */
    this.events = Boolean(events);
    /** Test aid: invites of OTHER servers for fetchInvite(): code → guild id | null (group DM) | Error. */
    this.knownInvites = new Map();
  }

  get readyAt() {
    return new Date(this.readyTimestamp);
  }

  isReady() {
    return true;
  }

  /** @internal Emit a gateway event (only with `events: true`), after the current request. */
  dispatch(event, ...args) {
    if (this.events) realSetImmediate(() => this.emit(event, ...args));
  }

  /** Call every listener of `event` and wait for all of them. Rejects if a listener throws/rejects. */
  async emitAsync(event, ...args) {
    await Promise.all(this.rawListeners(event).map((listener) => listener.apply(this, args)));
  }

  async fetchInvite(invite) {
    const code = String(invite).replace(/^(https?:\/\/)?(www\.)?(discord\.gg|discord(app)?\.com\/invite)\//i, '');
    return this.calls.request('client.fetchInvite', 'read', { target: code, args: [invite] }, () => {
      for (const guild of this.guilds.cache.values()) {
        const found = guild.invites.cache.get(code);
        if (found) return found;
      }
      if (this.knownInvites.has(code)) {
        const value = this.knownInvites.get(code);
        if (value instanceof Error) throw value;
        return { code, guild: value ? { id: value, name: `Guild ${value}` } : null, channel: null, url: `https://discord.gg/${code}` };
      }
      throw apiError(10006);
    });
  }

  async destroy() {}

  [custom]() {
    return `FakeClient(${this.user.tag})`;
  }
}

/** A client: `createFakeClient({ events: true })` to have the fake emit gateway events. */
export function createFakeClient(options = {}) {
  return new FakeClient(options);
}

// ============================================================================ roles

export class FakeRole {
  constructor(guild, data) {
    Object.defineProperty(this, 'client', { value: guild.client });
    this.guild = guild;
    this.id = data.id ?? snowflake();
    this.name = data.name ?? 'new role';
    this.colors = { primaryColor: data.colors?.primaryColor ?? 0, secondaryColor: data.colors?.secondaryColor ?? null, tertiaryColor: data.colors?.tertiaryColor ?? null };
    this.hoist = Boolean(data.hoist);
    this.mentionable = Boolean(data.mentionable);
    this.managed = Boolean(data.managed);
    this.rawPosition = data.rawPosition ?? 0;
    this.permissions = new PermissionsBitField(data.permissions ?? 0n).freeze();
    this.tags = data.tags ?? null;
    this.icon = null;
    this.unicodeEmoji = data.unicodeEmoji ?? null;
    this.flags = 0;
  }

  /** @deprecated in discord.js 14.21+ — use colors.primaryColor. */
  get color() {
    return this.colors.primaryColor;
  }

  get hexColor() {
    return `#${this.colors.primaryColor.toString(16).padStart(6, '0')}`;
  }

  get createdTimestamp() {
    return timestampOf(this.id);
  }

  /** discord.js: rank among all roles by rawPosition, ties broken by id. */
  get position() {
    return this.guild.roles.cache.reduce(
      (acc, role) => acc + (this.rawPosition === role.rawPosition ? BigInt(this.id) < BigInt(role.id) : this.rawPosition > role.rawPosition),
      0,
    );
  }

  /** discord.js: not managed, the bot has Manage Roles, and its highest role is above this one. */
  get editable() {
    if (this.managed) return false;
    const me = this.guild.members.resolve(this.client.user);
    if (!me?.permissions.has(P.ManageRoles)) return false;
    return me.roles.highest.comparePositionTo(this) > 0;
  }

  get members() {
    if (this.id === this.guild.id) return this.guild.members.cache.clone();
    return this.guild.members.cache.filter((m) => m._roles.includes(this.id));
  }

  comparePositionTo(role) {
    return this.guild.roles.comparePositions(this, role);
  }

  permissionsIn(channel, checkAdmin = true) {
    return channel.permissionsFor(this, checkAdmin);
  }

  edit(options) {
    return this.guild.roles.edit(this, options);
  }

  setName(name, reason) {
    return this.edit({ name, reason });
  }

  setPermissions(permissions, reason) {
    return this.edit({ permissions, reason });
  }

  setHoist(hoist = true, reason) {
    return this.edit({ hoist, reason });
  }

  setMentionable(mentionable = true, reason) {
    return this.edit({ mentionable, reason });
  }

  setColors(colors, reason) {
    return this.edit({ colors, reason });
  }

  setPosition(position, options = {}) {
    return this.guild.roles.setPosition(this, position, options);
  }

  async delete(reason) {
    await this.guild.roles.delete(this.id, reason);
    return this;
  }

  toString() {
    return this.id === this.guild.id ? '@everyone' : `<@&${this.id}>`;
  }

  _clone() {
    return cloneObject(this, { colors: { ...this.colors } });
  }

  [custom]() {
    return `FakeRole(${this.name} ${this.id} pos=${this.rawPosition})`;
  }
}

class FakeRoleManager {
  constructor(guild) {
    Object.defineProperty(this, 'client', { value: guild.client });
    this.guild = guild;
    this.cache = new Collection();
  }

  get everyone() {
    return this.cache.get(this.guild.id) ?? null;
  }

  get highest() {
    return this.cache.reduce((prev, role) => (role.comparePositionTo(prev) > 0 ? role : prev), this.cache.first());
  }

  botRoleFor(user) {
    const id = this.client.users.resolveId(user);
    return id ? (this.cache.find((r) => r.tags?.botId === id) ?? null) : null;
  }

  resolve(role) {
    if (role instanceof FakeRole) return role;
    if (typeof role === 'string') return this.cache.get(role) ?? null;
    return null;
  }

  resolveId(role) {
    if (role instanceof FakeRole) return role.id;
    if (typeof role === 'string') return role;
    return null;
  }

  /** discord.js RoleManager#comparePositions. */
  comparePositions(role1, role2) {
    const a = this.resolve(role1);
    const b = this.resolve(role2);
    if (!a || !b) throw new DiscordjsTypeError(E.InvalidType, 'role', 'Role nor a Snowflake');
    const pa = a.position;
    const pb = b.position;
    if (pa === pb) return Number(BigInt(b.id) - BigInt(a.id));
    return pa - pb;
  }

  async fetch(id, { force = false } = {}) {
    if (id && !force && this.cache.has(id)) return this.cache.get(id);
    return this.client.calls.request('roles.fetch', 'read', { guildId: this.guild.id, targetId: id ?? null, args: [id] }, () => {
      if (!id) return this.cache.clone();
      return this.cache.get(id) ?? null; // discord.js 14 returns null for Unknown Role
    });
  }

  async create(options = {}) {
    // discord.js (client side): resolve permissions / colours before the request.
    const permissions = options.permissions !== undefined ? new PermissionsBitField(options.permissions).bitfield : undefined;
    const colors = resolveRoleColors(options);
    const role = await this.client.calls.request('roles.create', 'structure', meta(this.guild, options.name ?? 'new role', options), () => {
      requirePermission(this.guild, P.ManageRoles);
      if (this.cache.size >= this.guild.fake.limits.roles) throw apiError(30005);
      if (options.name !== undefined && (!String(options.name).length || String(options.name).length > 100)) {
        throw invalidForm('name', 'Must be between 1 and 100 in length.');
      }
      const bits = permissions ?? this.everyone.permissions.bitfield; // Discord: default = @everyone's permissions
      requireGrantable(this.guild, bits);
      const created = this._insert({
        name: options.name ?? 'new role',
        permissions: bits,
        colors: colors ?? undefined,
        hoist: options.hoist,
        mentionable: options.mentionable,
        unicodeEmoji: options.unicodeEmoji,
      });
      this.client.dispatch(Events.GuildRoleCreate, created);
      return created;
    });
    if (options.position) return this.setPosition(role, options.position, { reason: options.reason });
    return role;
  }

  async edit(role, options = {}) {
    const target = this.resolve(role);
    if (!target) throw new DiscordjsTypeError(E.InvalidType, 'role', 'RoleResolvable');
    if (typeof options.position === 'number') await this.setPosition(target, options.position, { reason: options.reason });
    const permissions = options.permissions === undefined ? undefined : new PermissionsBitField(options.permissions).bitfield;
    const colors = resolveRoleColors(options);
    const editKeys = { ...options };
    delete editKeys.position;
    return this.client.calls.request('role.edit', 'structure', meta(this.guild, target.name, editKeys, { targetId: target.id }), () => {
      if (!this.cache.has(target.id)) throw apiError(10011);
      requirePermission(this.guild, P.ManageRoles);
      if (!botOutranks(this.guild, target)) throw apiError(50013);
      if (permissions !== undefined) requireGrantable(this.guild, permissions & ~target.permissions.bitfield);
      if (options.name !== undefined && (!String(options.name).length || String(options.name).length > 100)) {
        throw invalidForm('name', 'Must be between 1 and 100 in length.');
      }
      const old = target._clone();
      if (options.name !== undefined) target.name = options.name;
      if (colors) target.colors = { primaryColor: colors.primaryColor, secondaryColor: colors.secondaryColor ?? null, tertiaryColor: colors.tertiaryColor ?? null };
      if (permissions !== undefined) target.permissions = new PermissionsBitField(permissions).freeze();
      if (options.hoist !== undefined) target.hoist = Boolean(options.hoist);
      if (options.mentionable !== undefined) target.mentionable = Boolean(options.mentionable);
      if (options.unicodeEmoji !== undefined) target.unicodeEmoji = options.unicodeEmoji;
      this.client.dispatch(Events.GuildRoleUpdate, old, target);
      return target;
    });
  }

  async delete(role, reason) {
    const id = this.resolveId(role);
    const target = this.cache.get(id);
    return this.client.calls.request('role.delete', 'structure', { guildId: this.guild.id, targetId: id, target: target?.name ?? id, args: [role, reason], reason }, () => {
      const found = this.cache.get(id);
      if (!found) throw apiError(10011);
      requirePermission(this.guild, P.ManageRoles);
      if (found.managed || id === this.guild.id || !botOutranks(this.guild, found)) throw apiError(50013);
      this.cache.delete(id);
      for (const member of this.guild.members.cache.values()) member._roles = member._roles.filter((r) => r !== id);
      for (const ch of this.guild.channels.cache.values()) ch.permissionOverwrites?.cache.delete(id);
      this.client.dispatch(Events.GuildRoleDelete, found);
    });
  }

  async setPosition(role, position, { relative = false, reason } = {}) {
    const target = this.resolve(role);
    if (!target) throw new DiscordjsTypeError(E.InvalidType, 'role', 'RoleResolvable');
    const order = [...this.cache.values()].filter((r) => r.id !== this.guild.id).sort((a, b) => a.position - b.position);
    const from = order.indexOf(target);
    const to = Math.max(0, Math.min(order.length - 1, (relative ? target.position + position : position) - 1));
    order.splice(from, 1);
    order.splice(to, 0, target);
    await this.setPositions(order.map((r, i) => ({ role: r.id, position: i + 1 })), reason);
    return target;
  }

  /** PATCH /guilds/:id/roles — only roles below the bot's highest role may move, and only below it. */
  async setPositions(rolePositions) {
    const list = rolePositions.map((p) => ({ id: this.resolveId(p.role), position: p.position }));
    return this.client.calls.request('roles.setPositions', 'structure', { guildId: this.guild.id, target: `${list.length} role(s)`, args: [rolePositions] }, () => {
      requirePermission(this.guild, P.ManageRoles);
      const me = this.guild.members.me;
      const top = me && this.guild.ownerId !== me.id ? me.roles.highest : null;
      for (const { id, position } of list) {
        const role = this.cache.get(id);
        if (!role) throw apiError(10011);
        if (id === this.guild.id) throw invalidForm('id', 'Cannot move @everyone.');
        if (!Number.isInteger(position) || position < 0) throw invalidForm('position', 'Invalid position.');
        if (top && (this.comparePositions(top, role) <= 0 || position >= top.position)) throw apiError(50013);
      }
      for (const { id, position } of list) this.cache.get(id).rawPosition = position;
      this._normalize();
      return this.guild;
    });
  }

  /** @internal Dense positions, @everyone at 0, like Discord keeps them. */
  _normalize() {
    const ordered = [...this.cache.values()]
      .filter((r) => r.id !== this.guild.id)
      .sort((a, b) => a.rawPosition - b.rawPosition || (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    ordered.forEach((r, i) => {
      r.rawPosition = i + 1;
    });
    if (this.everyone) this.everyone.rawPosition = 0;
  }

  /** @internal Add a role at `rawPosition` (default 1 = just above @everyone, where Discord puts new roles). */
  _insert(data, rawPosition = 1) {
    for (const r of this.cache.values()) if (r.id !== this.guild.id && r.rawPosition >= rawPosition) r.rawPosition++;
    const role = new FakeRole(this.guild, { ...data, rawPosition });
    this.cache.set(role.id, role);
    this._normalize();
    return role;
  }
}

function resolveRoleColors(options) {
  if (options.color !== undefined) return { primaryColor: resolveColor(options.color), secondaryColor: null, tertiaryColor: null };
  if (!options.colors) return null;
  return {
    primaryColor: resolveColor(options.colors.primaryColor),
    secondaryColor: options.colors.secondaryColor ? resolveColor(options.colors.secondaryColor) : null,
    tertiaryColor: options.colors.tertiaryColor ? resolveColor(options.colors.tertiaryColor) : null,
  };
}

// ============================================================================ members

class FakeGuildMemberRoleManager {
  constructor(member) {
    Object.defineProperty(this, 'client', { value: member.client });
    this.member = member;
    this.guild = member.guild;
  }

  /** discord.js: @everyone + the member's roles that exist. */
  get cache() {
    const cache = new Collection();
    const everyone = this.guild.roles.everyone;
    if (everyone) cache.set(everyone.id, everyone);
    for (const id of this.member._roles) {
      const role = this.guild.roles.cache.get(id);
      if (role) cache.set(id, role);
    }
    return cache;
  }

  get highest() {
    return this.cache.reduce((prev, role) => (role.comparePositionTo(prev) > 0 ? role : prev), this.cache.first());
  }

  get hoist() {
    const hoisted = this.cache.filter((r) => r.hoist);
    return hoisted.size ? hoisted.reduce((prev, r) => (r.comparePositionTo(prev) > 0 ? r : prev)) : null;
  }

  get color() {
    const colored = this.cache.filter((r) => r.colors.primaryColor);
    return colored.size ? colored.reduce((prev, r) => (r.comparePositionTo(prev) > 0 ? r : prev)) : null;
  }

  get botRole() {
    if (!this.member.user.bot) return null;
    return this.cache.find((role) => role.tags?.botId === this.member.user.id) ?? null;
  }

  async add(roleOrRoles, reason) {
    if (roleOrRoles instanceof Collection || Array.isArray(roleOrRoles)) {
      const ids = [...roleOrRoles.values()].map((r) => {
        const id = this.guild.roles.resolveId(r);
        if (!id) throw new DiscordjsTypeError(E.InvalidElement, 'Array or Collection', 'roles', r);
        return id;
      });
      return this.set([...new Set([...ids, ...this.cache.keys()])], reason);
    }
    const id = this.guild.roles.resolveId(roleOrRoles);
    if (id === null) throw new DiscordjsTypeError(E.InvalidType, 'roles', 'Role, Snowflake or Array or Collection of Roles or Snowflakes');
    const role = this.guild.roles.cache.get(id);
    return this.client.calls.request('member.roles.add', 'member', { guildId: this.guild.id, targetId: this.member.id, target: `${this.member.user.tag} +${role?.name ?? id}`, args: [roleOrRoles, reason], reason }, () => {
      this.guild.members._changeRoles(this.member, [...this.member._roles, id]);
      return this.member;
    });
  }

  async remove(roleOrRoles, reason) {
    if (roleOrRoles instanceof Collection || Array.isArray(roleOrRoles)) {
      const ids = [...roleOrRoles.values()].map((r) => {
        const id = this.guild.roles.resolveId(r);
        if (!id) throw new DiscordjsTypeError(E.InvalidElement, 'Array or Collection', 'roles', r);
        return id;
      });
      return this.set(this.cache.filter((role) => !ids.includes(role.id)), reason);
    }
    const id = this.guild.roles.resolveId(roleOrRoles);
    if (id === null) throw new DiscordjsTypeError(E.InvalidType, 'roles', 'Role, Snowflake or Array or Collection of Roles or Snowflakes');
    const role = this.guild.roles.cache.get(id);
    return this.client.calls.request('member.roles.remove', 'member', { guildId: this.guild.id, targetId: this.member.id, target: `${this.member.user.tag} -${role?.name ?? id}`, args: [roleOrRoles, reason], reason }, () => {
      this.guild.members._changeRoles(this.member, this.member._roles.filter((r) => r !== id));
      return this.member;
    });
  }

  /** The whole role list in one request (discord.js: member.edit({ roles })). */
  set(roles, reason) {
    return this.member.edit({ roles, reason });
  }
}

export class FakeVoiceState {
  constructor(guild, data) {
    Object.defineProperty(this, 'client', { value: guild.client });
    this.guild = guild;
    this.id = data.id;
    this.channelId = data.channelId ?? null;
    this.sessionId = data.sessionId ?? (this.channelId ? `session-${data.id}` : null);
    this.serverDeaf = Boolean(data.serverDeaf);
    this.serverMute = Boolean(data.serverMute);
    this.selfDeaf = Boolean(data.selfDeaf);
    this.selfMute = Boolean(data.selfMute);
    this.selfVideo = Boolean(data.selfVideo);
    this.streaming = Boolean(data.streaming);
    this.suppress = false;
  }

  get member() {
    return this.guild.members.cache.get(this.id) ?? null;
  }

  get channel() {
    return this.guild.channels.cache.get(this.channelId) ?? null;
  }

  get deaf() {
    return this.serverDeaf || this.selfDeaf;
  }

  get mute() {
    return this.serverMute || this.selfMute;
  }

  setChannel(channel, reason) {
    return this.guild.members.edit(this.id, { channel, reason });
  }

  disconnect(reason) {
    return this.setChannel(null, reason);
  }

  setMute(mute = true, reason) {
    return this.guild.members.edit(this.id, { mute, reason });
  }

  setDeaf(deaf = true, reason) {
    return this.guild.members.edit(this.id, { deaf, reason });
  }

  _clone() {
    return cloneObject(this);
  }

  [custom]() {
    return `FakeVoiceState(${this.id} in ${this.channelId})`;
  }
}

export class FakeGuildMember {
  constructor(guild, user, data = {}) {
    Object.defineProperty(this, 'client', { value: guild.client });
    this.guild = guild;
    this.user = user;
    this.nickname = data.nickname ?? null;
    this.avatar = null;
    // An explicit null makes a partial member, like discord.js (see partialMember()).
    this.joinedTimestamp = data.joinedTimestamp === undefined ? Date.now() : data.joinedTimestamp;
    this.premiumSinceTimestamp = null;
    this.pending = Boolean(data.pending);
    this.communicationDisabledUntilTimestamp = data.communicationDisabledUntilTimestamp ?? null;
    this.flags = 0;
    this._roles = [...new Set((data.roles ?? []).map((r) => guild.roles.resolveId(r)).filter((id) => id && id !== guild.id))];
    this.roles = new FakeGuildMemberRoleManager(this);
  }

  get id() {
    return this.user.id;
  }

  /** discord.js GuildMember#partial: a member built from an id only has no join date. */
  get partial() {
    return this.joinedTimestamp === null;
  }

  get displayName() {
    return this.nickname ?? this.user.displayName;
  }

  get joinedAt() {
    return this.joinedTimestamp ? new Date(this.joinedTimestamp) : null;
  }

  get communicationDisabledUntil() {
    return this.communicationDisabledUntilTimestamp && new Date(this.communicationDisabledUntilTimestamp);
  }

  /** discord.js: the owner has every permission; else the union of the member's roles (incl. @everyone). */
  get permissions() {
    if (this.user.id === this.guild.ownerId) return new PermissionsBitField(PermissionsBitField.All).freeze();
    return new PermissionsBitField(this.roles.cache.map((role) => role.permissions)).freeze();
  }

  get manageable() {
    if (this.user.id === this.guild.ownerId) return false;
    if (this.user.id === this.client.user.id) return false;
    if (this.client.user.id === this.guild.ownerId) return true;
    if (!this.guild.members.me) throw new DiscordjsError(E.GuildUncachedMe);
    return this.guild.members.me.roles.highest.comparePositionTo(this.roles.highest) > 0;
  }

  get kickable() {
    if (!this.guild.members.me) throw new DiscordjsError(E.GuildUncachedMe);
    return this.manageable && this.guild.members.me.permissions.has(P.KickMembers);
  }

  get bannable() {
    if (!this.guild.members.me) throw new DiscordjsError(E.GuildUncachedMe);
    return this.manageable && this.guild.members.me.permissions.has(P.BanMembers);
  }

  get moderatable() {
    return (
      !this.permissions.has(P.Administrator) &&
      this.manageable &&
      (this.guild.members.me?.permissions.has(P.ModerateMembers) ?? false)
    );
  }

  get voice() {
    let state = this.guild.voiceStates.cache.get(this.id);
    if (!state) {
      state = new FakeVoiceState(this.guild, { id: this.id });
      this.guild.voiceStates.cache.set(this.id, state);
    }
    return state;
  }

  get presence() {
    return null;
  }

  get displayColor() {
    return this.roles.color?.colors.primaryColor ?? 0;
  }

  isCommunicationDisabled() {
    return this.communicationDisabledUntilTimestamp > Date.now();
  }

  permissionsIn(channel) {
    return channel.permissionsFor(this);
  }

  avatarURL() {
    return null;
  }

  displayAvatarURL(options) {
    return this.user.displayAvatarURL(options);
  }

  toString() {
    return `<@${this.id}>`;
  }

  send(options) {
    return this.user.send(options);
  }

  async fetch() {
    return this;
  }

  edit(options) {
    return this.guild.members.edit(this, options);
  }

  setNickname(nick, reason) {
    return this.edit({ nick, reason });
  }

  timeout(timeout, reason) {
    return this.disableCommunicationUntil(timeout && Date.now() + timeout, reason);
  }

  disableCommunicationUntil(communicationDisabledUntil, reason) {
    return this.edit({ communicationDisabledUntil, reason });
  }

  kick(reason) {
    return this.guild.members.kick(this, reason);
  }

  ban(options) {
    return this.guild.bans.create(this, options);
  }

  _clone() {
    const clone = cloneObject(this, { _roles: [...this._roles] });
    clone.roles = new FakeGuildMemberRoleManager(clone);
    return clone;
  }

  [custom]() {
    return `FakeGuildMember(${this.user.tag} ${this.id})`;
  }
}

class FakeGuildMemberManager {
  constructor(guild) {
    Object.defineProperty(this, 'client', { value: guild.client });
    this.guild = guild;
    this.cache = new Collection();
  }

  get me() {
    return this.cache.get(this.client.user.id) ?? null;
  }

  resolve(member) {
    if (member instanceof FakeGuildMember) return member;
    const id = this.client.users.resolveId(member);
    return id ? (this.cache.get(id) ?? null) : null;
  }

  resolveId(member) {
    if (member instanceof FakeGuildMember) return member.id;
    return this.client.users.resolveId(member);
  }

  /** fetch() → all members; fetch(id | user | { user }) → one member (10007 if not in the guild). */
  async fetch(options) {
    if (!options || (typeof options === 'object' && !(options instanceof FakeUser) && !(options instanceof FakeGuildMember) && !options.user)) {
      const query = options?.query?.toLowerCase();
      return this.client.calls.request('members.fetch', 'read', { guildId: this.guild.id, args: [options] }, () => {
        let all = this.cache.clone();
        if (query) all = all.filter((m) => m.user.username.toLowerCase().startsWith(query) || m.nickname?.toLowerCase().startsWith(query));
        if (options?.limit) all = new Collection([...all].slice(0, options.limit));
        return all;
      });
    }
    const user = typeof options === 'object' && options.user !== undefined && !(options instanceof FakeUser) && !(options instanceof FakeGuildMember) ? options.user : options;
    if (Array.isArray(user)) {
      return this.client.calls.request('members.fetch', 'read', { guildId: this.guild.id, args: [options] }, () =>
        new Collection(user.map((u) => this.resolveId(u)).filter((id) => this.cache.has(id)).map((id) => [id, this.cache.get(id)])),
      );
    }
    const id = this.resolveId(user);
    if (!id) throw new DiscordjsTypeError(E.InvalidType, 'user', 'UserResolvable');
    if (!options?.force && this.cache.has(id)) return this.cache.get(id);
    return this.client.calls.request('members.fetch', 'read', { guildId: this.guild.id, targetId: id, args: [options] }, () => {
      const member = this.cache.get(id);
      if (!member) throw apiError(10007);
      return member;
    });
  }

  fetchMe(options) {
    return this.fetch({ ...options, user: this.client.user.id });
  }

  /** PATCH /guilds/:id/members/:id — roles, nick, communicationDisabledUntil, channel (voice move), mute, deaf. */
  async edit(user, options = {}) {
    const id = this.resolveId(user);
    if (!id) throw new DiscordjsTypeError(E.InvalidType, 'user', 'UserResolvable');
    const roleIds =
      options.roles === undefined ? undefined : [...(options.roles instanceof Collection ? options.roles.values() : options.roles)].map((r) => this.guild.roles.resolveId(r));
    const channelId = options.channel === undefined ? undefined : options.channel === null ? null : this.client.channels.resolveId(options.channel);
    let until;
    if (options.communicationDisabledUntil !== undefined) {
      until = options.communicationDisabledUntil === null ? null : new Date(options.communicationDisabledUntil).getTime();
    }
    const target = this.cache.get(id);
    return this.client.calls.request('member.edit', 'member', meta(this.guild, target?.user.tag ?? id, options, { targetId: id }), () => {
      const member = this.cache.get(id);
      if (!member) throw apiError(10007);
      const self = id === this.client.user.id;
      if (roleIds !== undefined) {
        requirePermission(this.guild, P.ManageRoles);
        this._changeRoles(member, roleIds, { validateOnly: true });
      }
      if (options.nick !== undefined) {
        requirePermission(this.guild, self ? P.ChangeNickname : P.ManageNicknames);
        if (!self && !botOutranks(this.guild, member)) throw apiError(50013);
        if (options.nick && options.nick.length > 32) throw invalidForm('nick', 'Must be 32 or fewer in length.');
      }
      if (until !== undefined) {
        requirePermission(this.guild, P.ModerateMembers);
        if (member.permissions.has(P.Administrator) || !botOutranks(this.guild, member)) throw apiError(50013);
        if (until !== null && until - Date.now() > MAX_TIMEOUT_MS) throw invalidForm('communication_disabled_until', 'Must be at most 28 days in the future.');
      }
      if (channelId !== undefined) {
        requirePermission(this.guild, P.MoveMembers);
        if (!member.voice.channelId) throw apiError(40032);
        if (channelId !== null) {
          const ch = this.guild.channels.cache.get(channelId);
          if (!ch || !ch.isVoiceBased()) throw invalidForm('channel_id', 'Not a voice channel.');
        }
      }
      const old = member._clone();
      const oldVoice = member.voice._clone();
      if (roleIds !== undefined) this._changeRoles(member, roleIds, { record: false });
      if (options.nick !== undefined) member.nickname = options.nick || null;
      if (until !== undefined) member.communicationDisabledUntilTimestamp = until;
      if (options.mute !== undefined) member.voice.serverMute = Boolean(options.mute);
      if (options.deaf !== undefined) member.voice.serverDeaf = Boolean(options.deaf);
      if (channelId !== undefined) member.voice.channelId = channelId;
      this.client.dispatch(Events.GuildMemberUpdate, old, member);
      if (channelId !== undefined || options.mute !== undefined || options.deaf !== undefined) {
        this.client.dispatch(Events.VoiceStateUpdate, oldVoice, member.voice._clone());
      }
      return member;
    });
  }

  /**
   * @internal Discord's rules for changing a member's roles: unknown → 10011, managed roles and roles
   * not below the bot's highest role cannot be added or removed (50013). @everyone in the list is ignored.
   */
  _changeRoles(member, roleIds, { validateOnly = false, record = true } = {}) {
    const next = [...new Set(roleIds.filter((id) => id && id !== this.guild.id))];
    for (const id of next) if (!this.guild.roles.cache.has(id)) throw apiError(10011);
    const changed = [...next.filter((id) => !member._roles.includes(id)), ...member._roles.filter((id) => !next.includes(id))];
    if (record) requirePermission(this.guild, P.ManageRoles);
    for (const id of changed) {
      const role = this.guild.roles.cache.get(id);
      if (!role) continue;
      if (role.managed || !botOutranks(this.guild, role)) throw apiError(50013);
    }
    if (validateOnly) return;
    const old = record ? member._clone() : null;
    member._roles = next.filter((id) => this.guild.roles.cache.has(id));
    if (old) this.client.dispatch(Events.GuildMemberUpdate, old, member);
  }

  async kick(user, reason) {
    const id = this.resolveId(user);
    if (!id) throw new DiscordjsTypeError(E.InvalidType, 'user', 'UserResolvable');
    const target = this.cache.get(id);
    return this.client.calls.request('members.kick', 'member', { guildId: this.guild.id, targetId: id, target: target?.user.tag ?? id, args: [user, reason], reason }, () => {
      requirePermission(this.guild, P.KickMembers);
      const member = this.cache.get(id);
      if (!member) throw apiError(10007);
      if (id === this.guild.ownerId || !botOutranks(this.guild, member)) throw apiError(50013);
      this._removeMember(member);
      writeAuditEntry(this.guild, AuditLogEvent.MemberKick, member.user, reason);
      return this.resolve(user) ?? this.client.users.resolve(user) ?? id;
    });
  }

  ban(user, options) {
    return this.guild.bans.create(user, options);
  }

  unban(user, reason) {
    return this.guild.bans.remove(user, reason);
  }

  /** @internal The member left / was removed (no request). */
  _removeMember(member) {
    this.cache.delete(member.id);
    this.guild.voiceStates.cache.delete(member.id);
    this.client.dispatch(Events.GuildMemberRemove, member);
  }
}

class FakeGuildBanManager {
  constructor(guild) {
    Object.defineProperty(this, 'client', { value: guild.client });
    this.guild = guild;
    this.cache = new Collection();
  }

  /** PUT /guilds/:id/bans/:user — the owner and members not below the bot cannot be banned (50013). */
  async create(user, options = {}) {
    const id = this.client.users.resolveId(user);
    if (!id) throw new DiscordjsError(E.BanResolveId, true);
    const target = this.client.users.resolve(user);
    return this.client.calls.request('bans.create', 'member', meta(this.guild, target?.tag ?? id, options, { targetId: id, args: [user, options] }), () => {
      requirePermission(this.guild, P.BanMembers);
      const member = this.guild.members.cache.get(id);
      if (id === this.guild.ownerId) throw apiError(50013);
      if (member && !botOutranks(this.guild, member)) throw apiError(50013);
      if (options.deleteMessageSeconds !== undefined && (options.deleteMessageSeconds < 0 || options.deleteMessageSeconds > 604_800)) {
        throw invalidForm('delete_message_seconds', 'Must be between 0 and 604800.');
      }
      const banned = target ?? { id };
      this.cache.set(id, new FakeGuildBan(this.guild, banned, { reason: options.reason ?? null }));
      if (member) this.guild.members._removeMember(member);
      writeAuditEntry(this.guild, AuditLogEvent.MemberBanAdd, banned, options.reason);
      this.client.dispatch(Events.GuildBanAdd, new FakeGuildBan(this.guild, banned)); // the gateway event has no reason
      return target ?? id;
    });
  }

  async remove(user, reason) {
    const id = this.client.users.resolveId(user);
    if (!id) throw new DiscordjsError(E.BanResolveId);
    return this.client.calls.request('bans.remove', 'member', { guildId: this.guild.id, targetId: id, target: id, args: [user, reason], reason }, () => {
      requirePermission(this.guild, P.BanMembers);
      const ban = this.cache.get(id);
      if (!ban) throw apiError(10026);
      this.cache.delete(id);
      writeAuditEntry(this.guild, AuditLogEvent.MemberBanRemove, ban.user, reason);
      this.client.dispatch(Events.GuildBanRemove, new FakeGuildBan(this.guild, ban.user));
      return this.client.users.resolve(user);
    });
  }

  /** fetch() → all bans; fetch(user | { user }) → one ban (10026 Unknown Ban if not banned). */
  async fetch(options) {
    const single = typeof options === 'string' || options instanceof FakeUser || options instanceof FakeGuildMember || (options && options.user);
    const userArg = options?.user ?? options;
    return this.client.calls.request('bans.fetch', 'read', { guildId: this.guild.id, args: [options] }, () => {
      requirePermission(this.guild, P.BanMembers);
      if (!single) return this.cache.clone();
      const id = this.client.users.resolveId(userArg);
      if (!id) throw new DiscordjsError(E.FetchBanResolveId);
      const ban = this.cache.get(id);
      if (!ban) throw apiError(10026);
      return ban;
    });
  }
}

// ============================================================================ permission overwrites

export class FakePermissionOverwrites {
  constructor(channel, data) {
    Object.defineProperty(this, 'channel', { value: channel });
    this.id = data.id;
    this.type = data.type;
    this.allow = new PermissionsBitField(BigInt(data.allow ?? 0n)).freeze();
    this.deny = new PermissionsBitField(BigInt(data.deny ?? 0n)).freeze();
  }

  edit(options, reason) {
    return this.channel.permissionOverwrites.upsert(this.id, options, { type: this.type, reason }, this);
  }

  async delete(reason) {
    await this.channel.permissionOverwrites.delete(this.id, reason);
    return this;
  }

  toJSON() {
    return { id: this.id, type: this.type, allow: this.allow.bitfield, deny: this.deny.bitfield };
  }

  [custom]() {
    return `Overwrite(${this.id} type=${this.type} allow=${this.allow.bitfield} deny=${this.deny.bitfield})`;
  }
}

/** discord.js PermissionOverwrites.resolve (client side): id + type, names → bits. */
function resolveOverwrite(overwrite, guild) {
  if (overwrite instanceof FakePermissionOverwrites) return overwrite.toJSON();
  if (typeof overwrite.id === 'string' && overwrite.type in OverwriteType) {
    return {
      id: overwrite.id,
      type: overwrite.type,
      allow: PermissionsBitField.resolve(overwrite.allow ?? PermissionsBitField.DefaultBit),
      deny: PermissionsBitField.resolve(overwrite.deny ?? PermissionsBitField.DefaultBit),
    };
  }
  const target = guild.roles.resolve(overwrite.id) ?? guild.client.users.resolve(overwrite.id);
  if (!target) throw new DiscordjsTypeError(E.InvalidType, 'parameter', 'cached User or Role');
  return {
    id: target.id,
    type: target instanceof FakeRole ? OverwriteType.Role : OverwriteType.Member,
    allow: PermissionsBitField.resolve(overwrite.allow ?? PermissionsBitField.DefaultBit),
    deny: PermissionsBitField.resolve(overwrite.deny ?? PermissionsBitField.DefaultBit),
  };
}

/** Discord: overwrites must target existing roles / users, and the bot may only set permissions it has. */
function validateOverwrites(guild, list) {
  for (const o of list ?? []) {
    if (o.type === OverwriteType.Role && !guild.roles.cache.has(o.id)) {
      throw invalidForm('permission_overwrites', `Unknown role ${o.id}.`);
    }
    if (o.type === OverwriteType.Member && !guild.client.users.cache.has(o.id)) {
      throw invalidForm('permission_overwrites', `Unknown user ${o.id}.`);
    }
    requireGrantable(guild, BigInt(o.allow) | BigInt(o.deny));
  }
}

class FakePermissionOverwriteManager {
  constructor(channel, list = []) {
    Object.defineProperty(this, 'channel', { value: channel });
    this.cache = new Collection();
    this._replace(list);
  }

  get client() {
    return this.channel.client;
  }

  /** @internal Replace every overwrite (no request). */
  _replace(list) {
    this.cache = new Collection(list.map((o) => [o.id, new FakePermissionOverwrites(this.channel, o)]));
  }

  async set(overwrites, reason) {
    if (!Array.isArray(overwrites) && !(overwrites instanceof Collection)) {
      throw new DiscordjsTypeError(E.InvalidType, 'overwrites', 'Array or Collection of Permission Overwrites', true);
    }
    return this.channel.edit({ permissionOverwrites: overwrites, reason });
  }

  /** PUT /channels/:id/permissions/:target — `options` like { ViewChannel: true, SendMessages: false, AddReactions: null }. */
  async upsert(userOrRole, options, overwriteOptions = {}, existing) {
    const guild = this.channel.guild;
    const id = guild.roles.resolveId(userOrRole) ?? this.client.users.resolveId(userOrRole);
    let { type } = overwriteOptions;
    if (typeof type !== 'number') {
      const target = guild.roles.resolve(userOrRole) ?? this.client.users.resolve(userOrRole);
      if (!target) throw new DiscordjsTypeError(E.InvalidType, 'parameter', 'User nor a Role');
      type = target instanceof FakeRole ? OverwriteType.Role : OverwriteType.Member;
    }
    const allow = new PermissionsBitField(existing?.allow ?? 0n);
    const deny = new PermissionsBitField(existing?.deny ?? 0n);
    for (const [perm, value] of Object.entries(options)) {
      if (value === true) {
        allow.add(perm);
        deny.remove(perm);
      } else if (value === false) {
        allow.remove(perm);
        deny.add(perm);
      } else if (value === null) {
        allow.remove(perm);
        deny.remove(perm);
      }
    }
    const data = { id, type, allow: allow.bitfield, deny: deny.bitfield };
    return this.client.calls.request(
      'channel.permissionOverwrites.edit',
      'structure',
      { guildId: guild.id, targetId: this.channel.id, target: `${this.channel.name} → ${id}`, keys: Object.keys(options).sort(), args: [userOrRole, options, overwriteOptions], reason: overwriteOptions.reason },
      () => {
        const current = guild.channels.cache.get(this.channel.id);
        if (!current) throw apiError(10003);
        requirePermission(guild, P.ManageRoles, current);
        validateOverwrites(guild, [data]);
        const old = snapshotChannel(current);
        current.permissionOverwrites.cache.set(id, new FakePermissionOverwrites(current, data));
        this.client.dispatch(Events.ChannelUpdate, old, current);
        return current;
      },
    );
  }

  create(userOrRole, options, overwriteOptions) {
    return this.upsert(userOrRole, options, overwriteOptions);
  }

  edit(userOrRole, options, overwriteOptions) {
    const existing = this.cache.get(this.channel.guild.roles.resolveId(userOrRole) ?? this.client.users.resolveId(userOrRole));
    return this.upsert(userOrRole, options, overwriteOptions, existing);
  }

  async delete(userOrRole, reason) {
    const guild = this.channel.guild;
    const id = guild.roles.resolveId(userOrRole) ?? this.client.users.resolveId(userOrRole);
    if (!id) throw new DiscordjsTypeError(E.InvalidType, 'parameter', 'User nor a Role');
    return this.client.calls.request('channel.permissionOverwrites.delete', 'structure', { guildId: guild.id, targetId: this.channel.id, target: `${this.channel.name} → ${id}`, args: [userOrRole, reason], reason }, () => {
      const current = guild.channels.cache.get(this.channel.id);
      if (!current) throw apiError(10003);
      requirePermission(guild, P.ManageRoles, current);
      current.permissionOverwrites.cache.delete(id);
      return current;
    });
  }

  resolve(overwrite) {
    if (overwrite instanceof FakePermissionOverwrites) return overwrite;
    return typeof overwrite === 'string' ? (this.cache.get(overwrite) ?? null) : null;
  }
}

// ============================================================================ channels

function snapshotChannel(ch) {
  const clone = cloneObject(ch);
  clone.permissionOverwrites = new FakePermissionOverwriteManager(clone, [...ch.permissionOverwrites.cache.values()].map((o) => o.toJSON()));
  return clone;
}

export class FakeGuildChannel {
  constructor(guild, data) {
    Object.defineProperty(this, 'client', { value: guild.client });
    this.guild = guild;
    this.guildId = guild.id;
    this.id = data.id ?? snowflake();
    this.type = data.type;
    this.name = data.name;
    this.rawPosition = data.rawPosition ?? 0;
    this.parentId = data.parentId ?? null;
    this.flags = data.flags ?? 0;
    this.permissionOverwrites = new FakePermissionOverwriteManager(this, data.permissionOverwrites ?? []);
  }

  get parent() {
    return this.guild.channels.cache.get(this.parentId) ?? null;
  }

  /** discord.js GuildChannel#position: rank among channels of the same sort group (and parent). */
  get position() {
    const self = this;
    let count = 0;
    for (const channel of this.guild.channels.cache.values()) {
      if (channel.isThread() || sortGroup(channel.type) !== sortGroup(self.type)) continue;
      if (self.type !== ChannelType.GuildCategory && channel.parentId !== self.parentId) continue;
      if (self.rawPosition === channel.rawPosition) {
        if (BigInt(channel.id) < BigInt(self.id)) count++;
      } else if (self.rawPosition > channel.rawPosition) {
        count++;
      }
    }
    return count;
  }

  get createdTimestamp() {
    return timestampOf(this.id);
  }

  get createdAt() {
    return new Date(this.createdTimestamp);
  }

  get url() {
    return `https://discord.com/channels/${this.guildId}/${this.id}`;
  }

  get viewable() {
    if (this.client.user.id === this.guild.ownerId) return true;
    const permissions = this.permissionsFor(this.client.user);
    return Boolean(permissions?.has(P.ViewChannel, false));
  }

  get manageable() {
    if (this.client.user.id === this.guild.ownerId) return true;
    const permissions = this.permissionsFor(this.client.user);
    if (!permissions) return false;
    if (permissions.has(P.Administrator, false)) return true;
    const bits = this.isVoiceBased() ? P.ManageChannels | P.Connect : P.ViewChannel | P.ManageChannels;
    return permissions.has(bits, false);
  }

  get deletable() {
    return this.manageable && this.guild.rulesChannelId !== this.id && this.guild.publicUpdatesChannelId !== this.id;
  }

  get permissionsLocked() {
    if (!this.parent) return null;
    const ids = new Set([...this.permissionOverwrites.cache.keys(), ...this.parent.permissionOverwrites.cache.keys()]);
    return [...ids].every((id) => {
      const own = this.permissionOverwrites.cache.get(id);
      const parent = this.parent.permissionOverwrites.cache.get(id);
      return own?.allow.bitfield === parent?.allow.bitfield && own?.deny.bitfield === parent?.deny.bitfield;
    });
  }

  /** Members who can see this channel (discord.js GuildChannel#members). */
  get members() {
    return this.guild.members.cache.filter((m) => this.permissionsFor(m).has(P.ViewChannel, false));
  }

  isTextBased() {
    return false;
  }

  isVoiceBased() {
    return false;
  }

  isThread() {
    return false;
  }

  isThreadOnly() {
    return false;
  }

  isDMBased() {
    return false;
  }

  isSendable() {
    return false;
  }

  /**
   * discord.js GuildChannel#permissionsFor — Discord's algorithm: owner → all; base = @everyone + roles;
   * Administrator → all; then @everyone overwrite, role overwrites (deny then allow), member overwrite.
   * Like discord.js, the other bits are NOT cleared when ViewChannel is missing (Discord does that
   * implicitly: a channel you cannot see grants nothing) — check ViewChannel first.
   */
  permissionsFor(memberOrRole, checkAdmin = true) {
    const member = this.guild.members.resolve(memberOrRole);
    if (member) return this.memberPermissions(member, checkAdmin);
    const role = this.guild.roles.resolve(memberOrRole);
    return role && this.rolePermissions(role, checkAdmin);
  }

  overwritesFor(member, verified = false, roles = null) {
    if (!verified) member = this.guild.members.resolve(member);
    if (!member) return [];
    roles ??= member.roles.cache;
    const roleOverwrites = [];
    let memberOverwrites;
    let everyoneOverwrites;
    for (const overwrite of this.permissionOverwrites.cache.values()) {
      if (overwrite.id === this.guild.id) everyoneOverwrites = overwrite;
      else if (roles.has(overwrite.id)) roleOverwrites.push(overwrite);
      else if (overwrite.id === member.id) memberOverwrites = overwrite;
    }
    return { everyone: everyoneOverwrites, roles: roleOverwrites, member: memberOverwrites };
  }

  memberPermissions(member, checkAdmin) {
    if (checkAdmin && member.id === this.guild.ownerId) return new PermissionsBitField(PermissionsBitField.All).freeze();
    const roles = member.roles.cache;
    const permissions = new PermissionsBitField(roles.map((role) => role.permissions));
    if (checkAdmin && permissions.has(P.Administrator)) return new PermissionsBitField(PermissionsBitField.All).freeze();
    const overwrites = this.overwritesFor(member, true, roles);
    return permissions
      .remove(overwrites.everyone?.deny ?? PermissionsBitField.DefaultBit)
      .add(overwrites.everyone?.allow ?? PermissionsBitField.DefaultBit)
      .remove(overwrites.roles.length > 0 ? overwrites.roles.map((role) => role.deny) : PermissionsBitField.DefaultBit)
      .add(overwrites.roles.length > 0 ? overwrites.roles.map((role) => role.allow) : PermissionsBitField.DefaultBit)
      .remove(overwrites.member?.deny ?? PermissionsBitField.DefaultBit)
      .add(overwrites.member?.allow ?? PermissionsBitField.DefaultBit)
      .freeze();
  }

  rolePermissions(role, checkAdmin) {
    if (checkAdmin && role.permissions.has(P.Administrator)) return new PermissionsBitField(PermissionsBitField.All).freeze();
    const base = new PermissionsBitField([role.permissions, role.guild.roles.everyone.permissions]);
    const everyoneOverwrites = this.permissionOverwrites.cache.get(this.guild.id);
    const roleOverwrites = this.permissionOverwrites.cache.get(role.id);
    return base
      .remove(everyoneOverwrites?.deny ?? PermissionsBitField.DefaultBit)
      .add(everyoneOverwrites?.allow ?? PermissionsBitField.DefaultBit)
      .remove(roleOverwrites?.deny ?? PermissionsBitField.DefaultBit)
      .add(roleOverwrites?.allow ?? PermissionsBitField.DefaultBit)
      .freeze();
  }

  edit(options) {
    return this.guild.channels.edit(this, options);
  }

  setName(name, reason) {
    return this.edit({ name, reason });
  }

  setParent(channel, { lockPermissions = true, reason } = {}) {
    return this.edit({ parent: channel ?? null, lockPermissions, reason });
  }

  setPosition(position, options = {}) {
    return this.guild.channels.setPosition(this, position, options);
  }

  lockPermissions() {
    if (!this.parent) return Promise.reject(new DiscordjsError(E.GuildChannelOrphan));
    const permissionOverwrites = this.parent.permissionOverwrites.cache.map((o) => o.toJSON());
    return this.edit({ permissionOverwrites });
  }

  async delete(reason) {
    await this.guild.channels.delete(this.id, reason);
    return this;
  }

  toString() {
    return `<#${this.id}>`;
  }

  /** @internal Constructor data reflecting the current state (used when Discord changes the type). */
  _data() {
    const data = { ...this };
    delete data.guild;
    delete data.guildId;
    delete data.messages;
    delete data.threads;
    data.permissionOverwrites = [...this.permissionOverwrites.cache.values()].map((o) => o.toJSON());
    return data;
  }

  [custom]() {
    return `${this.constructor.name}(${this.name} ${this.id})`;
  }
}

/** send / bulkDelete / messages, for channel types that are text-based in discord.js. */
const TextBased = (Base) =>
  class extends Base {
    constructor(guild, data) {
      super(guild, data);
      this.messages = new FakeMessageManager(this);
      if (data.messageCache) for (const [id, m] of data.messageCache) this.messages.cache.set(id, m);
      this.lastMessageId = data.lastMessageId ?? null;
      this.rateLimitPerUser = data.rateLimitPerUser ?? 0;
      this.nsfw = Boolean(data.nsfw);
    }

    get lastMessage() {
      return this.messages.cache.get(this.lastMessageId) ?? null;
    }

    isTextBased() {
      return true;
    }

    isSendable() {
      return true;
    }

    send(options) {
      return sendMessage(this, options);
    }

    /** discord.js TextBasedChannel#bulkDelete: ids, a Collection/array of messages, or a number to fetch. */
    async bulkDelete(messages, filterOld = false) {
      if (Array.isArray(messages) || messages instanceof Collection) {
        let ids = messages instanceof Collection ? [...messages.keys()] : messages.map((m) => m.id ?? m);
        if (filterOld) ids = ids.filter((id) => Date.now() - timestampOf(id) < MAX_BULK_DELETE_AGE);
        if (ids.length === 0) return new Collection();
        if (ids.length === 1) {
          const message = this.messages.cache.get(ids[0]);
          await this.messages.delete(ids[0]);
          return message ? new Collection([[message.id, message]]) : new Collection();
        }
        return this.client.calls.request('channel.bulkDelete', 'message', { guildId: this.guild.id, targetId: this.id, target: this.name, args: [ids] }, () => {
          if (!this.guild.channels.cache.has(this.id)) throw apiError(10003);
          requirePermission(this.guild, P.ManageMessages, this);
          if (ids.length > 100) throw invalidForm('messages', 'Must be 100 or fewer in length.');
          if (ids.some((id) => Date.now() - timestampOf(id) >= MAX_BULK_DELETE_AGE)) throw apiError(50034);
          const deleted = new Collection();
          for (const id of ids) {
            const m = this.messages.cache.get(id);
            if (m) {
              m.deleted = true;
              this.messages.cache.delete(id);
            }
            deleted.set(id, m);
          }
          this.client.dispatch(Events.MessageBulkDelete, deleted, this);
          return deleted;
        });
      }
      if (!Number.isNaN(Number(messages))) {
        const fetched = await this.messages.fetch({ limit: Number(messages) });
        return this.bulkDelete(fetched, filterOld);
      }
      throw new DiscordjsTypeError(E.MessageBulkDeleteType);
    }

    setRateLimitPerUser(rateLimitPerUser, reason) {
      return this.edit({ rateLimitPerUser, reason });
    }

    setNSFW(nsfw = true, reason) {
      return this.edit({ nsfw, reason });
    }

    async sendTyping() {}

    _data() {
      const data = super._data();
      data.messageCache = [...this.messages.cache];
      return data;
    }
  };

export class FakeCategoryChannel extends FakeGuildChannel {
  /** discord.js CategoryChannel#children (CategoryChannelChildManager). */
  get children() {
    const category = this;
    return {
      get cache() {
        return category.guild.channels.cache.filter((c) => c.parentId === category.id && !c.isThread());
      },
      create: (options) => category.guild.channels.create({ ...options, parent: category.id }),
    };
  }
}

class FakeBaseGuildTextChannel extends TextBased(FakeGuildChannel) {
  constructor(guild, data) {
    super(guild, data);
    this.topic = data.topic ?? null;
    this.defaultAutoArchiveDuration = data.defaultAutoArchiveDuration ?? null;
    this.threads = { cache: new Collection() };
  }

  setTopic(topic, reason) {
    return this.edit({ topic, reason });
  }

  /** Text ↔ announcement, in place (Discord keeps the messages). */
  setType(type, reason) {
    return this.edit({ type, reason });
  }

  createInvite(options = {}) {
    return this.guild.invites.create(this.id, options);
  }

  fetchInvites(cache = true) {
    return this.guild.invites.fetch({ channelId: this.id, cache });
  }
}

export class FakeTextChannel extends FakeBaseGuildTextChannel {}

export class FakeNewsChannel extends FakeBaseGuildTextChannel {
  async addFollower() {
    throw new Error('FakeNewsChannel#addFollower is not implemented');
  }
}

class FakeBaseGuildVoiceChannel extends TextBased(FakeGuildChannel) {
  constructor(guild, data) {
    super(guild, data);
    this.bitrate = data.bitrate ?? 64000;
    this.userLimit = data.userLimit ?? 0;
    this.rtcRegion = data.rtcRegion ?? null;
    this.videoQualityMode = data.videoQualityMode ?? null;
  }

  /** Members connected to this voice channel. */
  get members() {
    return this.guild.voiceStates.cache.filter((s) => s.channelId === this.id && s.member).mapValues((s) => s.member);
  }

  get full() {
    return this.userLimit > 0 && this.members.size >= this.userLimit;
  }

  get joinable() {
    return this.viewable && Boolean(this.permissionsFor(this.client.user)?.has(P.Connect, false));
  }

  isVoiceBased() {
    return true;
  }

  setBitrate(bitrate, reason) {
    return this.edit({ bitrate, reason });
  }

  setUserLimit(userLimit, reason) {
    return this.edit({ userLimit, reason });
  }

  setRTCRegion(rtcRegion, reason) {
    return this.edit({ rtcRegion, reason });
  }

  createInvite(options = {}) {
    return this.guild.invites.create(this.id, options);
  }
}

export class FakeVoiceChannel extends FakeBaseGuildVoiceChannel {}

export class FakeStageChannel extends FakeBaseGuildVoiceChannel {
  constructor(guild, data) {
    super(guild, data);
    this.topic = data.topic ?? null;
  }

  setTopic(topic, reason) {
    return this.edit({ topic, reason });
  }
}

export class FakeForumChannel extends FakeGuildChannel {
  constructor(guild, data) {
    super(guild, data);
    this.topic = data.topic ?? null;
    this.nsfw = Boolean(data.nsfw);
    this.availableTags = data.availableTags ?? [];
    this.threads = { cache: new Collection() };
  }

  isThreadOnly() {
    return true;
  }

  setTopic(topic, reason) {
    return this.edit({ topic, reason });
  }
}

export class FakeThreadChannel extends TextBased(FakeGuildChannel) {
  constructor(guild, data) {
    super(guild, data);
    this.ownerId = data.ownerId ?? guild.client.user.id;
    this.archived = Boolean(data.archived);
    this.locked = Boolean(data.locked);
    this.autoArchiveDuration = data.autoArchiveDuration ?? 1440;
  }

  isThread() {
    return true;
  }

  /** Threads use their parent's permissions. */
  permissionsFor(memberOrRole, checkAdmin) {
    return this.parent?.permissionsFor(memberOrRole, checkAdmin) ?? null;
  }

  setArchived(archived = true, reason) {
    return this.edit({ archived, reason });
  }

  setLocked(locked = true, reason) {
    return this.edit({ locked, reason });
  }
}

const CHANNEL_CLASSES = {
  [ChannelType.GuildText]: FakeTextChannel,
  [ChannelType.GuildAnnouncement]: FakeNewsChannel,
  [ChannelType.GuildVoice]: FakeVoiceChannel,
  [ChannelType.GuildStageVoice]: FakeStageChannel,
  [ChannelType.GuildForum]: FakeForumChannel,
  [ChannelType.GuildMedia]: FakeForumChannel,
  [ChannelType.GuildCategory]: FakeCategoryChannel,
  [ChannelType.PublicThread]: FakeThreadChannel,
  [ChannelType.PrivateThread]: FakeThreadChannel,
  [ChannelType.AnnouncementThread]: FakeThreadChannel,
};

function createChannelInstance(guild, data) {
  const Class = CHANNEL_CLASSES[data.type];
  if (!Class) throw new Error(`fake-discord: unsupported channel type ${data.type}`);
  return new Class(guild, data);
}

class FakeGuildChannelManager {
  constructor(guild) {
    Object.defineProperty(this, 'client', { value: guild.client });
    this.guild = guild;
    this.cache = new Collection();
  }

  resolve(channel) {
    if (channel instanceof FakeGuildChannel) return channel;
    if (typeof channel === 'string') return this.cache.get(channel) ?? null;
    return null;
  }

  resolveId(channel) {
    if (channel instanceof FakeGuildChannel) return channel.id;
    if (typeof channel === 'string') return channel;
    return null;
  }

  /** fetch() → every channel except threads (GET /guilds/:id/channels); fetch(id) → one (10003 if unknown). */
  async fetch(id, { force = false } = {}) {
    if (id && !force && this.cache.has(id)) return this.cache.get(id);
    return this.client.calls.request('channels.fetch', 'read', { guildId: this.guild.id, targetId: id ?? null, args: [id] }, () => {
      if (id) {
        const ch = this.cache.get(id);
        if (!ch) throw apiError(10003);
        return ch;
      }
      return this.cache.filter((c) => !c.isThread());
    });
  }

  /** POST /guilds/:id/channels. */
  async create(options = {}) {
    const { name, type = ChannelType.GuildText, topic, userLimit, position } = options;
    const parentId = options.parent ? this.client.channels.resolveId(options.parent) : undefined;
    const overwrites = options.permissionOverwrites?.map((o) => resolveOverwrite(o, this.guild));
    return this.client.calls.request('channels.create', 'structure', meta(this.guild, name, options), () => {
      const guild = this.guild;
      requirePermission(guild, P.ManageChannels);
      if (overwrites?.length) requirePermission(guild, P.ManageRoles);
      if (typeof name !== 'string' || !name.trim().length || name.length > 100) throw invalidForm('name', 'Must be between 1 and 100 in length.');
      if (!CREATABLE_TYPES.has(type)) throw invalidForm('type', `Value "${type}" is not a valid channel type.`);
      if (COMMUNITY_ONLY_TYPES.has(type) && !guild.features.includes(GuildFeature.Community)) {
        throw invalidForm('type', 'This channel type needs the COMMUNITY feature.');
      }
      let parent = null;
      if (parentId) {
        parent = this.cache.get(parentId);
        if (!parent || parent.type !== ChannelType.GuildCategory) throw invalidForm('parent_id', 'Not a category of this server.');
        if (type === ChannelType.GuildCategory) throw invalidForm('parent_id', 'A category cannot have a parent.');
        if (parent.children.cache.size >= guild.fake.limits.categoryChannels) {
          throw invalidForm('parent_id', 'Maximum number of channels in category reached (50).');
        }
      }
      if (this.cache.filter((c) => !c.isThread()).size >= guild.fake.limits.channels) throw apiError(30013);
      validateOverwrites(guild, overwrites);
      validateChannelFields(type, options);
      // Without permission_overwrites, Discord syncs a new channel with its category.
      const inherited = !overwrites && parent ? parent.permissionOverwrites.cache.map((o) => o.toJSON()) : null;
      const channel = createChannelInstance(guild, {
        name: discordChannelName(guild, name, type),
        type,
        parentId: parent?.id ?? null,
        rawPosition: position ?? nextRawPosition(guild, type, parent?.id ?? null),
        topic: topic ?? null,
        nsfw: options.nsfw,
        bitrate: options.bitrate,
        userLimit,
        rateLimitPerUser: options.rateLimitPerUser,
        permissionOverwrites: overwrites ?? inherited ?? [],
      });
      this.cache.set(channel.id, channel);
      this.client.dispatch(Events.ChannelCreate, channel);
      return channel;
    });
  }

  /** PATCH /channels/:id — returns a NEW object when Discord changes the type (like discord.js). */
  async edit(channel, options = {}) {
    const target = this.resolve(channel);
    if (!target) throw new DiscordjsTypeError(E.InvalidType, 'channel', 'GuildChannelResolvable');
    const parentId = options.parent === undefined ? undefined : options.parent && this.client.channels.resolveId(options.parent);
    if (options.position !== undefined) await this.setPosition(target, options.position, { reason: options.reason });
    let overwrites = options.permissionOverwrites?.map((o) => resolveOverwrite(o, this.guild));
    if (options.lockPermissions) {
      const newParent = parentId ? this.cache.get(parentId) : target.parent;
      if (newParent?.type === ChannelType.GuildCategory) overwrites = newParent.permissionOverwrites.cache.map((o) => o.toJSON());
    }
    const editKeys = { ...options };
    delete editKeys.position;
    if (overwrites && !editKeys.permissionOverwrites) editKeys.permissionOverwrites = overwrites;
    return this.client.calls.request('channel.edit', 'structure', meta(this.guild, target.name, editKeys, { targetId: target.id }), () => {
      const guild = this.guild;
      const current = this.cache.get(target.id);
      if (!current) throw apiError(10003);
      requirePermission(guild, current.isThread() ? P.ManageThreads : P.ManageChannels, current.isThread() ? current.parent : current);
      if (overwrites) requirePermission(guild, P.ManageRoles, current);
      const type = options.type ?? current.type;
      if (options.name !== undefined && (typeof options.name !== 'string' || !options.name.trim().length || options.name.length > 100)) {
        throw invalidForm('name', 'Must be between 1 and 100 in length.');
      }
      if (options.type !== undefined && options.type !== current.type) {
        if (!CONVERTIBLE_TYPES.has(current.type) || !CONVERTIBLE_TYPES.has(options.type)) throw apiError(50024);
        if (options.type === ChannelType.GuildAnnouncement && !guild.features.includes(GuildFeature.Community)) {
          throw invalidForm('type', 'Announcement channels need the COMMUNITY feature.');
        }
      }
      if (parentId !== undefined && parentId !== null) {
        const parent = this.cache.get(parentId);
        if (!parent || parent.type !== ChannelType.GuildCategory) throw invalidForm('parent_id', 'Not a category of this server.');
        if (current.type === ChannelType.GuildCategory) throw invalidForm('parent_id', 'A category cannot have a parent.');
        if (current.parentId !== parentId && parent.children.cache.size >= guild.fake.limits.categoryChannels) {
          throw invalidForm('parent_id', 'Maximum number of channels in category reached (50).');
        }
      }
      validateOverwrites(guild, overwrites);
      validateChannelFields(type, options);
      const old = snapshotChannel(current);
      let updated = current;
      if (options.type !== undefined && options.type !== current.type) {
        updated = createChannelInstance(guild, { ...current._data(), type: options.type });
        this.cache.set(updated.id, updated);
      }
      if (options.name !== undefined) updated.name = discordChannelName(guild, options.name, type);
      if (options.topic !== undefined && 'topic' in updated) updated.topic = options.topic;
      if (parentId !== undefined) updated.parentId = parentId ?? null;
      if (options.userLimit !== undefined && 'userLimit' in updated) updated.userLimit = options.userLimit;
      if (options.bitrate !== undefined && 'bitrate' in updated) updated.bitrate = options.bitrate;
      if (options.rateLimitPerUser !== undefined && 'rateLimitPerUser' in updated) updated.rateLimitPerUser = options.rateLimitPerUser;
      if (options.nsfw !== undefined && 'nsfw' in updated) updated.nsfw = Boolean(options.nsfw);
      if (options.archived !== undefined && 'archived' in updated) updated.archived = Boolean(options.archived);
      if (options.locked !== undefined && 'locked' in updated) updated.locked = Boolean(options.locked);
      if (overwrites) updated.permissionOverwrites._replace(overwrites);
      this.client.dispatch(Events.ChannelUpdate, old, updated);
      return updated;
    });
  }

  /** DELETE /channels/:id — a Community server's rules / updates channel cannot be deleted (50074). */
  async delete(channel, reason) {
    const id = this.resolveId(channel);
    if (!id) throw new DiscordjsTypeError(E.InvalidType, 'channel', 'GuildChannelResolvable');
    const label = this.cache.get(id)?.name ?? id;
    return this.client.calls.request('channel.delete', 'structure', { guildId: this.guild.id, targetId: id, target: label, args: [channel, reason], reason }, () => {
      const guild = this.guild;
      const ch = this.cache.get(id);
      if (!ch) throw apiError(10003);
      requirePermission(guild, ch.isThread() ? P.ManageThreads : P.ManageChannels, ch.isThread() ? ch.parent : ch);
      if (guild.features.includes(GuildFeature.Community) && [guild.rulesChannelId, guild.publicUpdatesChannelId].includes(id)) {
        throw apiError(50074);
      }
      this._remove(ch);
    });
  }

  /** @internal The channel is gone (request done or deleted by hand): what Discord does around it. */
  _remove(ch) {
    const guild = this.guild;
    this.cache.delete(ch.id);
    for (const c of this.cache.values()) {
      if (c.parentId !== ch.id) continue;
      if (c.isThread()) this.cache.delete(c.id);
      else c.parentId = null;
    }
    for (const state of guild.voiceStates.cache.values()) if (state.channelId === ch.id) state.channelId = null;
    for (const invite of guild.invites.cache.values()) if (invite.channelId === ch.id) guild.invites.cache.delete(invite.code);
    if (guild.systemChannelId === ch.id) guild.systemChannelId = null;
    if (guild.afkChannelId === ch.id) guild.afkChannelId = null;
    this.client.dispatch(Events.ChannelDelete, ch);
  }

  async setPosition(channel, position, { relative = false, reason } = {}) {
    const target = this.resolve(channel);
    if (!target) throw new DiscordjsTypeError(E.InvalidType, 'channel', 'GuildChannelResolvable');
    const value = relative ? target.position + position : position;
    await this.setPositions([{ channel: target.id, position: value }], reason);
    return target;
  }

  /** PATCH /guilds/:id/channels — [{ channel, position, parent?, lockPermissions? }]. */
  async setPositions(channelPositions) {
    const list = channelPositions.map((p) => ({
      id: this.client.channels.resolveId(p.channel),
      position: p.position,
      lockPermissions: p.lockPermissions,
      parentId: p.parent !== undefined ? this.resolveId(p.parent) : undefined,
    }));
    return this.client.calls.request('channels.setPositions', 'structure', { guildId: this.guild.id, target: `${list.length} channel(s)`, args: [channelPositions] }, () => {
      requirePermission(this.guild, P.ManageChannels);
      for (const p of list) {
        const ch = this.cache.get(p.id);
        if (!ch || ch.isThread()) throw invalidForm('id', `Unknown channel ${p.id}.`);
        if (p.parentId !== undefined && p.parentId !== null) {
          const parent = this.cache.get(p.parentId);
          if (!parent || parent.type !== ChannelType.GuildCategory) throw invalidForm('parent_id', 'Not a category of this server.');
          if (ch.type === ChannelType.GuildCategory) throw invalidForm('parent_id', 'A category cannot have a parent.');
        }
      }
      for (const p of list) {
        const ch = this.cache.get(p.id);
        if (p.position !== undefined) ch.rawPosition = p.position;
        if (p.parentId !== undefined && p.parentId !== ch.parentId) {
          ch.parentId = p.parentId ?? null;
          if (p.lockPermissions && ch.parent) ch.permissionOverwrites._replace(ch.parent.permissionOverwrites.cache.map((o) => o.toJSON()));
        }
      }
      return this.guild;
    });
  }
}

function nextRawPosition(guild, type, parentId) {
  const group = sortGroup(type);
  const siblings = [...guild.channels.cache.values()].filter(
    (c) => !c.isThread() && sortGroup(c.type) === group && (group === 'category' || c.parentId === parentId),
  );
  return siblings.length ? Math.max(...siblings.map((c) => c.rawPosition)) + 1 : 0;
}

function validateChannelFields(type, options) {
  if (options.topic !== undefined && options.topic !== null && String(options.topic).length > 1024) {
    throw invalidForm('topic', 'Must be 1024 or fewer in length.');
  }
  if (options.userLimit !== undefined && options.userLimit !== null) {
    const max = type === ChannelType.GuildStageVoice ? 10_000 : 99;
    if (!Number.isInteger(options.userLimit) || options.userLimit < 0 || options.userLimit > max) {
      throw invalidForm('user_limit', `Must be between 0 and ${max}.`);
    }
  }
  if (options.rateLimitPerUser !== undefined && (options.rateLimitPerUser < 0 || options.rateLimitPerUser > 21_600)) {
    throw invalidForm('rate_limit_per_user', 'Must be between 0 and 21600.');
  }
}

// ============================================================================ messages

/** discord.js MessagePayload#resolveBody + resolveFiles (client side), without Discord's checks. */
function resolveMessagePayload(client, options, { edit = false, interaction = false } = {}) {
  if (typeof options === 'string') options = { content: options };
  if (!options || typeof options !== 'object') options = {};
  const body = { deprecated: [] };
  if (options.content === null) body.content = '';
  else if (options.content !== undefined) {
    if (typeof options.content !== 'string') throw new DiscordjsRangeError(E.MessageContentType);
    body.content = options.content;
  }
  if (options.embeds !== undefined) body.embeds = options.embeds.map(toJSON);
  if (options.components !== undefined) body.components = options.components.map(toJSON);
  let flags = options.flags !== undefined ? new MessageFlagsBitField(options.flags).bitfield : 0;
  if ('ephemeral' in options) {
    body.deprecated.push('ephemeral');
    if (interaction && options.ephemeral) flags |= MessageFlags.Ephemeral;
  }
  if ('fetchReply' in options) body.deprecated.push('fetchReply');
  body.flags = flags;
  body.allowedMentions = options.allowedMentions === undefined ? client.options.allowedMentions : options.allowedMentions;
  if (options.files !== undefined) body.files = options.files.map(resolveFile);
  if (edit && options.attachments !== undefined) body.attachments = options.attachments.map((a) => a?.id ?? a);
  if (options.reply) body.reply = options.reply;
  if (options.poll) body.poll = options.poll;
  if (options.stickers?.length) body.stickers = options.stickers;
  return body;
}

/** discord.js MessagePayload.resolveFile: a path / Buffer, or { attachment, name } (e.g. AttachmentBuilder). */
function resolveFile(fileLike) {
  const own = typeof fileLike === 'string' || Buffer.isBuffer(fileLike) || typeof fileLike?.pipe === 'function';
  const attachment = own ? fileLike : fileLike?.attachment;
  const nameFrom = (thing) => (typeof thing === 'string' ? path.basename(thing) : thing?.path ? path.basename(thing.path) : 'file.jpg');
  const name = own ? nameFrom(attachment) : (fileLike.name ?? nameFrom(attachment));
  const { data } = readFileLike(attachment); // a { path, name } object (our internal format) has no `attachment` → ReqResourceType
  return {
    id: snowflake(),
    name,
    size: data.length,
    path: typeof attachment === 'string' ? attachment : null,
    description: fileLike?.description ?? null,
  };
}

function embedLength(e) {
  return (
    (e.title?.length ?? 0) +
    (e.description?.length ?? 0) +
    (e.fields ?? []).reduce((n, f) => n + (f.name?.length ?? 0) + (f.value?.length ?? 0), 0) +
    (e.footer?.text?.length ?? 0) +
    (e.author?.name?.length ?? 0)
  );
}

/** Discord's server-side checks of a message body (send, edit, interaction responses). */
function validateMessageBody(body, { interaction = false } = {}) {
  if (body.content !== undefined && body.content.length > 2000) throw invalidForm('content', 'Must be 2000 or fewer in length.');
  if (body.embeds) {
    if (body.embeds.length > 10) throw invalidForm('embeds', 'Must be 10 or fewer in length.');
    let total = 0;
    body.embeds.forEach((e, i) => {
      const f = `embeds.${i}`;
      if (e.title && e.title.length > 256) throw invalidForm(`${f}.title`, 'Must be 256 or fewer in length.');
      if (e.description && e.description.length > 4096) throw invalidForm(`${f}.description`, 'Must be 4096 or fewer in length.');
      if ((e.fields ?? []).length > 25) throw invalidForm(`${f}.fields`, 'Must be 25 or fewer in length.');
      (e.fields ?? []).forEach((field, j) => {
        if (!field.name || field.name.length > 256) throw invalidForm(`${f}.fields.${j}.name`, 'Must be between 1 and 256 in length.');
        if (!field.value || field.value.length > 1024) throw invalidForm(`${f}.fields.${j}.value`, 'Must be between 1 and 1024 in length.');
      });
      if (e.footer?.text && e.footer.text.length > 2048) throw invalidForm(`${f}.footer.text`, 'Must be 2048 or fewer in length.');
      if (e.author?.name && e.author.name.length > 256) throw invalidForm(`${f}.author.name`, 'Must be 256 or fewer in length.');
      const visible = e.title || e.description || e.fields?.length || e.image?.url || e.thumbnail?.url || e.author?.name || e.footer?.text || e.video;
      if (!visible) throw invalidForm(f, 'An embed needs a title, description, field, image, author or footer.');
      total += embedLength(e);
    });
    if (total > 6000) throw invalidForm('embeds', 'Embed size exceeds maximum size of 6000.');
  }
  if (body.components) validateComponents(body.components, body.flags);
  const am = body.allowedMentions;
  if (am) {
    const parse = am.parse ?? [];
    if (parse.some((p) => !['users', 'roles', 'everyone'].includes(p))) throw invalidForm('allowed_mentions.parse', 'Invalid value.');
    if (parse.includes('users') && am.users?.length) throw invalidForm('allowed_mentions', 'parse:["users"] and users: [ids] are mutually exclusive.');
    if (parse.includes('roles') && am.roles?.length) throw invalidForm('allowed_mentions', 'parse:["roles"] and roles: [ids] are mutually exclusive.');
  }
  const allowedFlags = SEND_FLAGS | (interaction ? MessageFlags.Ephemeral : 0);
  if (body.flags & ~allowedFlags) throw invalidForm('flags', 'Invalid message flags.');
  const bytes = (body.files ?? []).reduce((n, f) => n + f.size, 0);
  if (bytes > MAX_UPLOAD_BYTES) throw apiError(40005);
}

function validateComponents(components, flags = 0) {
  if (flags & MessageFlags.IsComponentsV2) return; // Components V2 layouts are not modelled here
  if (components.length > 5) throw invalidForm('components', 'Must be 5 or fewer in length.');
  const ids = new Set();
  components.forEach((row, i) => {
    if (row.type !== ComponentType.ActionRow) throw invalidForm(`components.${i}.type`, 'Top-level components must be action rows.');
    const children = row.components ?? [];
    if (!children.length || children.length > 5) throw invalidForm(`components.${i}.components`, 'Must be between 1 and 5 in length.');
    const selects = children.filter((c) => c.type !== ComponentType.Button);
    if (selects.length && children.length > 1) throw invalidForm(`components.${i}`, 'A select menu must be alone in its row.');
    children.forEach((c, j) => {
      const f = `components.${i}.components.${j}`;
      if (c.type === ComponentType.Button && c.style === ButtonStyle.Link) {
        if (!c.url || c.custom_id) throw invalidForm(f, 'Link buttons need a url and no custom_id.');
      } else if (!(c.type === ComponentType.Button && c.style === ButtonStyle.Premium)) {
        if (!c.custom_id || c.custom_id.length > 100) throw invalidForm(`${f}.custom_id`, 'Must be between 1 and 100 in length.');
        if (ids.has(c.custom_id)) throw invalidForm(`${f}.custom_id`, 'Component custom id cannot be duplicated.');
        ids.add(c.custom_id);
      }
      if (c.label && c.label.length > 80) throw invalidForm(`${f}.label`, 'Must be 80 or fewer in length.');
    });
  });
}

function assertNotEmpty(content, embeds, attachments, components, extra = false) {
  const hasContent = typeof content === 'string' && content.trim().length > 0;
  const hasAttachments = attachments instanceof Collection ? attachments.size > 0 : attachments.length > 0;
  if (!hasContent && !embeds.length && !hasAttachments && !components.length && !extra) throw apiError(50006);
}

function componentFromJSON(data) {
  return data.type === ComponentType.ActionRow ? new ActionRow(data) : { ...data, toJSON: () => data };
}

function mentionIds(content, pattern) {
  return [...new Set([...String(content ?? '').matchAll(pattern)].map((m) => m[1]))];
}

/** Test aid: who Discord would notify for this content + allowed_mentions. */
export function computePings(content, allowedMentions, repliedUserId = null) {
  const users = mentionIds(content, /<@!?(\d{15,21})>/g);
  const roles = mentionIds(content, /<@&(\d{15,21})>/g);
  const everyone = /@(everyone|here)\b/.test(String(content ?? ''));
  if (!allowedMentions) return { users, roles, everyone, repliedUser: Boolean(repliedUserId) };
  const parse = allowedMentions.parse ?? [];
  return {
    users: parse.includes('users') ? users : users.filter((id) => (allowedMentions.users ?? []).includes(id)),
    roles: parse.includes('roles') ? roles : roles.filter((id) => (allowedMentions.roles ?? []).includes(id)),
    everyone: everyone && parse.includes('everyone'),
    repliedUser: Boolean(repliedUserId) && allowedMentions.repliedUser === true,
  };
}

function buildMentions(message, override) {
  const guild = message.guild;
  const client = message.client;
  const content = message.content ?? '';
  const users = new Collection();
  const roles = new Collection();
  const channels = new Collection();
  const userList = override?.users ?? mentionIds(content, /<@!?(\d{15,21})>/g).map((id) => client.users.cache.get(id)).filter(Boolean);
  for (const u of userList) {
    const user = client.users.resolve(u) ?? u;
    users.set(user.id, user);
  }
  const roleList = override?.roles ?? mentionIds(content, /<@&(\d{15,21})>/g).map((id) => guild?.roles.cache.get(id)).filter(Boolean);
  for (const r of roleList) roles.set(r.id, r);
  for (const id of mentionIds(content, /<#(\d{15,21})>/g)) {
    const ch = guild?.channels.cache.get(id);
    if (ch) channels.set(id, ch);
  }
  return {
    users,
    roles,
    channels,
    everyone: override?.everyone ?? /@(everyone|here)\b/.test(content),
    repliedUser: override?.repliedUser ?? null,
    crosspostedChannels: new Collection(),
    get members() {
      return guild ? users.filter((u) => guild.members.cache.has(u.id)).mapValues((u) => guild.members.cache.get(u.id)) : null;
    },
    has(data) {
      const id = data?.id ?? data;
      return users.has(id) || roles.has(id) || channels.has(id);
    },
  };
}

export class FakeMessage {
  /**
   * @param {FakeGuildChannel} channel
   * @param {object} data { author, content, embeds (JSON), components (JSON), attachments, type, flags,
   *   webhookId, createdTimestamp, reference, mentions, member (override), payload, allowedMentions }
   */
  constructor(channel, data = {}) {
    Object.defineProperty(this, 'client', { value: channel.client });
    this.channelId = channel.id;
    this.guildId = channel.guild?.id ?? null;
    this.id = data.id ?? (data.createdTimestamp !== undefined ? snowflakeAt(data.createdTimestamp) : snowflake());
    this.type = data.type ?? MessageType.Default;
    this.system = !NON_SYSTEM_MESSAGE_TYPES.has(this.type);
    this.author = data.author ?? null;
    this.webhookId = data.webhookId ?? null;
    this.applicationId = data.applicationId ?? null;
    this.content = data.content ?? '';
    this.embeds = (data.embeds ?? []).map((e) => new Embed(toJSON(e)));
    this.components = (data.components ?? []).map((c) => componentFromJSON(toJSON(c)));
    this.attachments = new Collection((data.attachments ?? []).map((a) => [a.id ?? snowflake(), attachmentFromFile(a)]));
    this.stickers = new Collection();
    this.reactions = { cache: new Collection() };
    this.flags = new MessageFlagsBitField(data.flags ?? 0).freeze();
    this.reference = data.reference ?? null;
    this.pinned = false;
    this.tts = false;
    this.nonce = null;
    this.poll = data.poll ?? null;
    this.editedTimestamp = null;
    this.interactionMetadata = data.interactionMetadata ?? null;
    if ('member' in data) Object.defineProperty(this, 'member', { value: data.member, writable: true, configurable: true });
    this.mentions = buildMentions(this, data.mentions);
    /** Test aid: the options object passed to send/reply (last edit: see `edits`). */
    this.payload = data.payload ?? null;
    /** Test aid: allowedMentions as sent (after discord.js applied the client default). */
    this.allowedMentions = data.allowedMentions ?? null;
    /** Test aid: who Discord notified: { users, roles, everyone, repliedUser }. */
    this.pings = data.pings ?? computePings(this.content, data.allowedMentions ?? null, this.reference?.authorId ?? null);
    /** Test aid: payloads of later edits, in order. */
    this.edits = [];
    /** Test aid: true once the message was deleted. */
    this.deleted = false;
  }

  /** discord.js Message#partial: no text or no author = a message discord.js had not cached (see partialMessage()). */
  get partial() {
    return typeof this.content !== 'string' || !this.author;
  }

  get channel() {
    return this.client.channels.cache.get(this.channelId) ?? null;
  }

  get guild() {
    return this.client.guilds.cache.get(this.guildId) ?? null;
  }

  get member() {
    return this.guild?.members.resolve(this.author) ?? null;
  }

  get createdTimestamp() {
    return timestampOf(this.id);
  }

  get createdAt() {
    return new Date(this.createdTimestamp);
  }

  get editedAt() {
    return this.editedTimestamp ? new Date(this.editedTimestamp) : null;
  }

  get url() {
    return `https://discord.com/channels/${this.guildId ?? '@me'}/${this.channelId}/${this.id}`;
  }

  get editable() {
    return Boolean(this.author?.id === this.client.user.id && (!this.guild || this.channel?.viewable));
  }

  get deletable() {
    if (!this.guild) return this.author?.id === this.client.user.id;
    if (!this.channel?.viewable) return false;
    const permissions = this.channel.permissionsFor(this.client.user);
    if (!permissions) return false;
    if (permissions.has(P.Administrator, false)) return true;
    return this.author?.id === this.client.user.id || permissions.has(P.ManageMessages, false);
  }

  get crosspostable() {
    const bits = P.SendMessages | (this.author?.id === this.client.user.id ? 0n : P.ManageMessages);
    const { channel } = this;
    return Boolean(
      channel?.type === ChannelType.GuildAnnouncement &&
        !this.flags.has(MessageFlags.Crossposted) &&
        this.type === MessageType.Default &&
        channel.viewable &&
        channel.permissionsFor(this.client.user)?.has(bits, false),
    );
  }

  inGuild() {
    return Boolean(this.guildId);
  }

  async edit(options) {
    if (!this.channel) throw new DiscordjsError(E.ChannelNotCached);
    return this.channel.messages.edit(this, options);
  }

  async delete() {
    if (!this.channel) throw new DiscordjsError(E.ChannelNotCached);
    await this.channel.messages.delete(this.id);
    return this;
  }

  async crosspost() {
    if (!this.channel) throw new DiscordjsError(E.ChannelNotCached);
    return this.channel.messages.crosspost(this.id);
  }

  async reply(options) {
    if (!this.channel) throw new DiscordjsError(E.ChannelNotCached);
    const data = typeof options === 'string' ? { content: options } : { ...options };
    return sendMessage(this.channel, { ...data, reply: { messageReference: this } });
  }

  async fetch(force = true) {
    if (!this.channel) throw new DiscordjsError(E.ChannelNotCached);
    return this.channel.messages.fetch({ message: this.id, force });
  }

  async pin(reason) {
    if (!this.channel) throw new DiscordjsError(E.ChannelNotCached);
    return this.channel.messages.pin(this.id, reason);
  }

  async unpin(reason) {
    if (!this.channel) throw new DiscordjsError(E.ChannelNotCached);
    return this.channel.messages.unpin(this.id, reason);
  }

  async react(emoji) {
    if (!this.channel) throw new DiscordjsError(E.ChannelNotCached);
    return this.channel.messages.react(this.id, emoji);
  }

  toString() {
    return this.content;
  }

  /** @internal Apply an edit body like Discord does (content/embeds/components replaced only if sent). */
  _applyEdit(body, { interaction = false } = {}) {
    validateMessageBody(body, { interaction });
    const content = body.content !== undefined ? body.content : this.content;
    const embeds = body.embeds !== undefined ? body.embeds.map((e) => new Embed(e)) : this.embeds;
    const components = body.components !== undefined ? body.components.map(componentFromJSON) : this.components;
    let attachments = this.attachments;
    if (body.attachments !== undefined) attachments = attachments.filter((a) => body.attachments.includes(a.id));
    if (body.files?.length) {
      attachments = attachments.clone();
      for (const f of body.files) attachments.set(f.id, attachmentFromFile(f));
    }
    assertNotEmpty(content, embeds, attachments, components, Boolean(this.poll));
    this.content = content;
    this.embeds = embeds;
    this.components = components;
    this.attachments = attachments;
    if (body.flags !== undefined && (body.flags & MessageFlags.SuppressEmbeds) !== (this.flags.bitfield & MessageFlags.SuppressEmbeds)) {
      this.flags = new MessageFlagsBitField((this.flags.bitfield & ~MessageFlags.SuppressEmbeds) | (body.flags & MessageFlags.SuppressEmbeds)).freeze();
    }
    if (this.flags.has(MessageFlags.Loading)) this.flags = new MessageFlagsBitField(this.flags.bitfield & ~MessageFlags.Loading).freeze();
    this.editedTimestamp = Date.now();
    this.allowedMentions = body.allowedMentions ?? this.allowedMentions;
    this.mentions = buildMentions(this);
    this.pings = computePings(this.content, body.allowedMentions ?? null, this.reference?.authorId ?? null);
    return this;
  }

  [custom]() {
    return `FakeMessage(${this.id} in ${this.channelId}: ${JSON.stringify(String(this.content).slice(0, 40))}${this.embeds.length ? ` +${this.embeds.length} embed(s)` : ''})`;
  }
}

function attachmentFromFile(f) {
  return {
    id: f.id ?? snowflake(),
    name: f.name,
    size: f.size ?? 0,
    path: f.path ?? null,
    description: f.description ?? null,
    contentType: f.contentType ?? null,
    url: f.url ?? `https://cdn.discordapp.com/attachments/fake/${f.id ?? 'x'}/${f.name}`,
    proxyURL: f.proxyURL ?? `https://media.discordapp.net/attachments/fake/${f.id ?? 'x'}/${f.name}`,
  };
}

/** POST /channels/:id/messages as the bot (async like discord.js: client-side errors reject). */
async function sendMessage(channel, options) {
  const client = channel.client;
  const body = resolveMessagePayload(client, options);
  return client.calls.request('channel.send', 'message', { guildId: channel.guild.id, targetId: channel.id, target: channel.name, keys: keysOf(typeof options === 'string' ? { content: options } : options), args: [options] }, () => {
    const guild = channel.guild;
    const current = guild.channels.cache.get(channel.id);
    if (!current) throw apiError(10003);
    requirePermission(guild, current.isThread() ? P.SendMessagesInThreads : P.SendMessages, current);
    if (body.files?.length) requirePermission(guild, P.AttachFiles, current);
    if (current.isThread() && (current.archived || current.locked)) throw apiError(50083, 'Thread is archived');
    validateMessageBody(body, {});
    const reference = body.reply?.messageReference;
    const referenced = reference ? (reference instanceof FakeMessage ? reference : current.messages.cache.get(reference)) : null;
    const message = new FakeMessage(current, {
      author: client.user,
      content: body.content ?? '',
      embeds: body.embeds ?? [],
      components: body.components ?? [],
      attachments: body.files ?? [],
      flags: body.flags,
      type: referenced ? MessageType.Reply : MessageType.Default,
      reference: referenced ? { messageId: referenced.id, channelId: current.id, guildId: guild.id, authorId: referenced.author?.id } : null,
      payload: options,
      allowedMentions: body.allowedMentions,
      poll: body.poll ?? null,
    });
    assertNotEmpty(message.content, message.embeds, message.attachments, message.components, Boolean(body.poll || body.stickers));
    current.messages.cache.set(message.id, message);
    current.lastMessageId = message.id;
    client.dispatch(Events.MessageCreate, message);
    return message;
  });
}

class FakeMessageManager {
  constructor(channel) {
    Object.defineProperty(this, 'channel', { value: channel, writable: true });
    this.cache = new Collection();
  }

  get client() {
    return this.channel.client;
  }

  /** Messages are kept on the channel object that currently has this id (it changes on a type change). */
  get _current() {
    return this.channel.guild.channels.cache.get(this.channel.id) ?? this.channel;
  }

  resolve(message) {
    if (message instanceof FakeMessage) return message;
    return typeof message === 'string' ? (this._current.messages.cache.get(message) ?? null) : null;
  }

  resolveId(message) {
    if (message instanceof FakeMessage) return message.id;
    return typeof message === 'string' ? message : null;
  }

  /** fetch(id | { message }) → one message (10008 if gone); fetch({ limit, before, after }) → newest first. */
  async fetch(options) {
    if (typeof options === 'string' || options?.message) {
      const id = typeof options === 'string' ? options : this.resolveId(options.message);
      const cached = this._current.messages.cache.get(id);
      if (cached && !options?.force) return cached;
      return this.client.calls.request('messages.fetch', 'read', { guildId: this.channel.guild.id, targetId: this.channel.id, target: this.channel.name, args: [options] }, () => {
        const ch = this._channelOrThrow();
        requirePermission(ch.guild, P.ReadMessageHistory, ch.isThread() ? ch.parent : ch);
        const found = ch.messages.cache.get(id);
        if (!found) throw apiError(10008);
        return found;
      });
    }
    const { limit = 50, before, after, around } = options ?? {};
    return this.client.calls.request('messages.fetch', 'read', { guildId: this.channel.guild.id, targetId: this.channel.id, target: this.channel.name, args: [options] }, () => {
      const ch = this._channelOrThrow();
      requirePermission(ch.guild, P.ReadMessageHistory, ch.isThread() ? ch.parent : ch);
      if (limit < 1 || limit > 100) throw invalidForm('limit', 'Must be between 1 and 100.');
      let list = [...ch.messages.cache.values()].sort((a, b) => (BigInt(b.id) > BigInt(a.id) ? 1 : -1));
      if (before) list = list.filter((m) => BigInt(m.id) < BigInt(before));
      if (after) list = list.filter((m) => BigInt(m.id) > BigInt(after));
      if (around) {
        const i = list.findIndex((m) => m.id === around);
        list = i >= 0 ? list.slice(Math.max(0, i - Math.floor(limit / 2))) : list;
      }
      return new Collection(list.slice(0, limit).map((m) => [m.id, m]));
    });
  }

  /** DELETE — own messages always; other people's need Manage Messages. */
  async delete(message) {
    const id = this.resolveId(message);
    if (!id) throw new DiscordjsTypeError(E.InvalidType, 'message', 'MessageResolvable');
    return this.client.calls.request('message.delete', 'message', { guildId: this.channel.guild.id, targetId: id, target: this.channel.name, args: [message] }, () => {
      const ch = this._channelOrThrow();
      const found = ch.messages.cache.get(id);
      if (!found) throw apiError(10008);
      if (found.author?.id !== this.client.user.id) requirePermission(ch.guild, P.ManageMessages, ch.isThread() ? ch.parent : ch);
      found.deleted = true;
      ch.messages.cache.delete(id);
      this.client.dispatch(Events.MessageDelete, found);
    });
  }

  /** PATCH — only the bot's own messages (50005). */
  async edit(message, options) {
    const id = this.resolveId(message);
    if (!id) throw new DiscordjsTypeError(E.InvalidType, 'message', 'MessageResolvable');
    const body = resolveMessagePayload(this.client, options, { edit: true });
    return this.client.calls.request('message.edit', 'message', { guildId: this.channel.guild.id, targetId: id, target: this.channel.name, keys: keysOf(typeof options === 'string' ? { content: options } : options), args: [options] }, () => {
      const ch = this._channelOrThrow();
      const found = ch.messages.cache.get(id);
      if (!found) throw apiError(10008);
      if (found.author?.id !== this.client.user.id) throw apiError(50005);
      const old = cloneObject(found);
      found._applyEdit(body);
      found.edits.push(options);
      this.client.dispatch(Events.MessageUpdate, old, found);
      return found;
    });
  }

  /** POST /channels/:id/messages/:id/crosspost — announcement channels only, once. */
  async crosspost(message) {
    const id = this.resolveId(message);
    if (!id) throw new DiscordjsTypeError(E.InvalidType, 'message', 'MessageResolvable');
    return this.client.calls.request('message.crosspost', 'message', { guildId: this.channel.guild.id, targetId: id, target: this.channel.name, args: [message] }, () => {
      const ch = this._channelOrThrow();
      const found = ch.messages.cache.get(id);
      if (!found) throw apiError(10008);
      if (ch.type !== ChannelType.GuildAnnouncement) throw apiError(50024);
      if (found.flags.has(MessageFlags.Crossposted)) throw apiError(40033);
      if (found.author?.id !== this.client.user.id) requirePermission(ch.guild, P.ManageMessages, ch);
      found.flags = new MessageFlagsBitField(found.flags.bitfield | MessageFlags.Crossposted).freeze();
      return found;
    });
  }

  async pin(message, reason) {
    const id = this.resolveId(message);
    return this.client.calls.request('message.pin', 'message', { guildId: this.channel.guild.id, targetId: id, target: this.channel.name, args: [message, reason], reason }, () => {
      const ch = this._channelOrThrow();
      const found = ch.messages.cache.get(id);
      if (!found) throw apiError(10008);
      requirePermission(ch.guild, P.ManageMessages, ch);
      found.pinned = true;
    });
  }

  async unpin(message, reason) {
    const id = this.resolveId(message);
    return this.client.calls.request('message.unpin', 'message', { guildId: this.channel.guild.id, targetId: id, target: this.channel.name, args: [message, reason], reason }, () => {
      const found = this._channelOrThrow().messages.cache.get(id);
      if (!found) throw apiError(10008);
      found.pinned = false;
    });
  }

  async react(message, emoji) {
    const id = this.resolveId(message);
    return this.client.calls.request('message.react', 'message', { guildId: this.channel.guild.id, targetId: id, target: this.channel.name, args: [message, emoji] }, () => {
      const found = this._channelOrThrow().messages.cache.get(id);
      if (!found) throw apiError(10008);
      const key = String(emoji?.id ?? emoji);
      found.reactions.cache.set(key, { emoji, count: (found.reactions.cache.get(key)?.count ?? 0) + 1, me: true });
    });
  }

  _channelOrThrow() {
    const ch = this.channel.guild.channels.cache.get(this.channel.id);
    if (!ch) throw apiError(10003);
    return ch;
  }
}

// ============================================================================ invites and emojis

let inviteCounter = 0;

export class FakeInvite {
  constructor(guild, data) {
    Object.defineProperty(this, 'client', { value: guild.client });
    this.guild = guild;
    this.code = data.code ?? `fake${(++inviteCounter).toString(36).padStart(4, '0')}`;
    this.channelId = data.channelId;
    this.inviterId = data.inviterId ?? null;
    this.maxAge = data.maxAge ?? 86_400;
    this.maxUses = data.maxUses ?? 0;
    this.uses = data.uses ?? 0;
    this.temporary = Boolean(data.temporary);
    this.createdTimestamp = data.createdTimestamp ?? Date.now();
  }

  get channel() {
    return this.guild.channels.cache.get(this.channelId) ?? null;
  }

  get inviter() {
    return this.client.users.cache.get(this.inviterId) ?? null;
  }

  get url() {
    return `https://discord.gg/${this.code}`;
  }

  get expiresTimestamp() {
    return this.maxAge ? this.createdTimestamp + this.maxAge * 1000 : null;
  }

  delete(reason) {
    return this.guild.invites.delete(this.code, reason);
  }

  toString() {
    return this.url;
  }

  [custom]() {
    return `FakeInvite(${this.code} → ${this.channelId})`;
  }
}

class FakeGuildInviteManager {
  constructor(guild) {
    Object.defineProperty(this, 'client', { value: guild.client });
    this.guild = guild;
    this.cache = new Collection();
  }

  /** discord.js GuildInviteManager#fetch: () → all; ({ channelId }) → that channel's; (code) → one. */
  async fetch(options) {
    if (typeof options === 'string' || options?.code) {
      const code = String(options?.code ?? options).replace(/^.*\//, '');
      return this.client.calls.request('invites.fetch', 'read', { guildId: this.guild.id, target: code, args: [options] }, () => {
        const found = this.cache.get(code);
        if (!found) throw apiError(10006);
        return found;
      });
    }
    if (options && !options.channelId && !('cache' in options)) throw new DiscordjsError(E.InviteResolveCode);
    const channelId = options?.channelId ? this.guild.channels.resolveId(options.channelId) : null;
    return this.client.calls.request('invites.fetch', 'read', { guildId: this.guild.id, targetId: channelId, args: [options] }, () => {
      if (channelId) {
        const ch = this.guild.channels.cache.get(channelId);
        if (!ch) throw apiError(10003);
        requirePermission(this.guild, P.ManageChannels, ch);
        return this.cache.filter((i) => i.channelId === channelId);
      }
      requirePermission(this.guild, P.ManageGuild);
      return this.cache.clone();
    });
  }

  /** POST /channels/:id/invites — with unique: false Discord hands back an identical existing invite of the bot. */
  async create(channel, { temporary = false, maxAge = 86_400, maxUses = 0, unique = false, reason } = {}) {
    const channelId = this.guild.channels.resolveId(channel);
    if (!channelId) throw new DiscordjsError(E.GuildChannelResolve);
    const options = { temporary, maxAge, maxUses, unique };
    return this.client.calls.request('invites.create', 'structure', meta(this.guild, this.guild.channels.cache.get(channelId)?.name ?? channelId, options, { targetId: channelId, reason }), () => {
      const ch = this.guild.channels.cache.get(channelId);
      if (!ch) throw apiError(10003);
      requirePermission(this.guild, P.CreateInstantInvite, ch);
      if (maxAge < 0 || maxAge > 604_800) throw invalidForm('max_age', 'Must be between 0 and 604800.');
      if (maxUses < 0 || maxUses > 100) throw invalidForm('max_uses', 'Must be between 0 and 100.');
      if (!unique) {
        const same = this.cache.find(
          (i) => i.channelId === channelId && i.inviterId === this.client.user.id && i.maxAge === maxAge && i.maxUses === maxUses && i.temporary === temporary,
        );
        if (same) return same;
      }
      const invite = new FakeInvite(this.guild, { channelId, inviterId: this.client.user.id, maxAge, maxUses, temporary });
      this.cache.set(invite.code, invite);
      this.client.dispatch(Events.InviteCreate, invite);
      return invite;
    });
  }

  async delete(invite, reason) {
    const code = String(invite?.code ?? invite);
    return this.client.calls.request('invite.delete', 'structure', { guildId: this.guild.id, target: code, args: [invite, reason], reason }, () => {
      const found = this.cache.get(code);
      if (!found) throw apiError(10006);
      requirePermission(this.guild, P.ManageGuild);
      this.cache.delete(code);
      this.client.dispatch(Events.InviteDelete, found);
    });
  }
}

export class FakeGuildEmoji {
  constructor(guild, data) {
    Object.defineProperty(this, 'client', { value: guild.client });
    this.guild = guild;
    this.id = data.id ?? snowflake();
    this.name = data.name;
    this.animated = Boolean(data.animated);
    this.available = true;
    this.managed = false;
    this.requireColons = true;
    this.roles = { cache: new Collection() };
  }

  get identifier() {
    return `${this.animated ? 'a:' : ''}${this.name}:${this.id}`;
  }

  get url() {
    return `https://cdn.discordapp.com/emojis/${this.id}.${this.animated ? 'gif' : 'png'}`;
  }

  imageURL() {
    return this.url;
  }

  delete(reason) {
    return this.guild.emojis.delete(this.id, reason);
  }

  toString() {
    return `<${this.animated ? 'a' : ''}:${this.name}:${this.id}>`;
  }

  [custom]() {
    return `FakeGuildEmoji(${this.name} ${this.id})`;
  }
}

class FakeGuildEmojiManager {
  constructor(guild) {
    Object.defineProperty(this, 'client', { value: guild.client });
    this.guild = guild;
    this.cache = new Collection();
  }

  resolve(emoji) {
    if (emoji instanceof FakeGuildEmoji) return emoji;
    return typeof emoji === 'string' ? (this.cache.get(emoji) ?? null) : null;
  }

  resolveId(emoji) {
    if (emoji instanceof FakeGuildEmoji) return emoji.id;
    return typeof emoji === 'string' ? emoji : null;
  }

  async fetch(id, { force = false } = {}) {
    if (id && !force && this.cache.has(id)) return this.cache.get(id);
    return this.client.calls.request('emojis.fetch', 'read', { guildId: this.guild.id, targetId: id ?? null, args: [id] }, () => {
      if (!id) return this.cache.clone();
      const found = this.cache.get(id);
      if (!found) throw apiError(10014);
      return found;
    });
  }

  /** POST /guilds/:id/emojis — discord.js reads the file first; Discord: name 2-32 [\w], ≤ 256 KiB, slots. */
  async create({ attachment, name, roles, reason } = {}) {
    const image = imageInfo(attachment);
    const options = { attachment, name, roles };
    return this.client.calls.request('emojis.create', 'structure', meta(this.guild, name, options, { reason }), () => {
      const guild = this.guild;
      requirePermission(guild, P.CreateGuildExpressions);
      if (typeof name !== 'string' || !/^\w{2,32}$/.test(name)) throw invalidForm('name', 'Must be 2-32 characters: letters, digits and _.');
      if (image.size > 256 * 1024) throw apiError(50138);
      const slots = EMOJI_SLOTS[guild.premiumTier] ?? 50;
      if (this.cache.filter((e) => e.animated === image.animated).size >= slots) throw apiError(30008);
      const emoji = new FakeGuildEmoji(guild, { name, animated: image.animated });
      this.cache.set(emoji.id, emoji);
      this.client.dispatch(Events.GuildEmojiCreate, emoji);
      return emoji;
    });
  }

  async delete(emoji, reason) {
    const id = this.resolveId(emoji);
    return this.client.calls.request('emoji.delete', 'structure', { guildId: this.guild.id, targetId: id, target: this.cache.get(id)?.name ?? id, args: [emoji, reason], reason }, () => {
      const found = this.cache.get(id);
      if (!found) throw apiError(10014);
      requirePermission(this.guild, P.ManageGuildExpressions);
      this.cache.delete(id);
      this.client.dispatch(Events.GuildEmojiDelete, found);
    });
  }
}

// ============================================================================ guild

export class FakeGuild {
  constructor(client, opts = {}) {
    Object.defineProperty(this, 'client', { value: client });
    this.id = opts.id ?? snowflake();
    this.name = opts.name ?? 'Test Server';
    this.ownerId = opts.ownerId ?? null;
    this.features = [...(opts.features ?? [])];
    this.verificationLevel = opts.verificationLevel ?? GuildVerificationLevel.None;
    this.explicitContentFilter = opts.explicitContentFilter ?? GuildExplicitContentFilter.Disabled;
    this.defaultMessageNotifications = opts.defaultMessageNotifications ?? GuildDefaultMessageNotifications.AllMessages;
    this.systemChannelFlags = new SystemChannelFlagsBitField(opts.systemChannelFlags ?? 0).freeze();
    this.systemChannelId = null;
    this.rulesChannelId = opts.rulesChannelId ?? null;
    this.publicUpdatesChannelId = opts.publicUpdatesChannelId ?? null;
    this.safetyAlertsChannelId = null;
    this.afkChannelId = null;
    this.afkTimeout = 300;
    this.premiumTier = opts.premiumTier ?? 0;
    this.premiumSubscriptionCount = 0;
    this.preferredLocale = opts.preferredLocale ?? 'en-US';
    this.vanityURLCode = opts.vanityURLCode ?? null;
    this.description = null;
    this.icon = null;
    this.banner = null;
    this.splash = null;
    this.available = true;
    this.large = false;
    this.mfaLevel = 0;
    this.nsfwLevel = 0;
    this.maximumMembers = 500_000;
    this.joinedTimestamp = Date.now();
    this.roles = new FakeRoleManager(this);
    this.members = new FakeGuildMemberManager(this);
    this.channels = new FakeGuildChannelManager(this);
    this.invites = new FakeGuildInviteManager(this);
    this.emojis = new FakeGuildEmojiManager(this);
    this.bans = new FakeGuildBanManager(this);
    this.voiceStates = { cache: new Collection() };
    this.commands = {
      cache: new Collection(),
      set: async (commands) => {
        this.commands.cache = new Collection(commands.map((c, i) => [String(i), toJSON(c)]));
        return this.commands.cache;
      },
    };
    /** Test-only state and handles (see createFakeGuild). */
    this.fake = {
      owner: null,
      bot: null,
      botRole: null,
      textCategory: null,
      voiceCategory: null,
      general: null,
      generalVoice: null,
      /** 'accept' | 'reject' (guild.edit throws 50035) | 'ignore' (accepted, but the feature is not added) */
      communityMode: opts.communityMode ?? 'accept',
      nameQuirk: opts.nameQuirk ?? null,
      limits: { ...DEFAULT_LIMITS, ...(opts.limits ?? {}) },
      /** Entries returned by fetchAuditLogs(): { action, targetId, executorId, reason, createdTimestamp, … }. */
      auditLog: [],
      memberCount: opts.memberCount ?? null,
    };
  }

  get calls() {
    return this.client.calls;
  }

  get memberCount() {
    return this.fake.memberCount ?? this.members.cache.size;
  }

  get systemChannel() {
    return this.channels.cache.get(this.systemChannelId) ?? null;
  }

  get rulesChannel() {
    return this.channels.cache.get(this.rulesChannelId) ?? null;
  }

  get publicUpdatesChannel() {
    return this.channels.cache.get(this.publicUpdatesChannelId) ?? null;
  }

  get afkChannel() {
    return this.channels.cache.get(this.afkChannelId) ?? null;
  }

  get createdTimestamp() {
    return timestampOf(this.id);
  }

  get createdAt() {
    return new Date(this.createdTimestamp);
  }

  get partnered() {
    return this.features.includes(GuildFeature.Partnered);
  }

  get verified() {
    return this.features.includes(GuildFeature.Verified);
  }

  iconURL() {
    return this.icon ? `https://cdn.discordapp.com/icons/${this.id}/${this.icon}.png` : null;
  }

  bannerURL() {
    return null;
  }

  toString() {
    return this.name;
  }

  async fetch() {
    return this;
  }

  fetchOwner(options) {
    return this.members.fetch({ ...options, user: this.ownerId });
  }

  /**
   * PATCH /guilds/:id. Enabling COMMUNITY needs text rules + public updates channels, verification ≥ Low
   * and the explicit content filter on all members (else 50035); `guild.fake.communityMode` can make
   * Discord refuse it ('reject') or silently not add it ('ignore').
   */
  async edit(options = {}) {
    const icon = options.icon ? imageInfo(options.icon) : null; // discord.js resolveImage (reads the file)
    const flags = options.systemChannelFlags === undefined ? undefined : SystemChannelFlagsBitField.resolve(options.systemChannelFlags);
    const resolveId = (x) => (x === undefined ? undefined : x === null ? null : this.client.channels.resolveId(x));
    const rulesId = resolveId(options.rulesChannel);
    const updatesId = resolveId(options.publicUpdatesChannel);
    const systemId = resolveId(options.systemChannel);
    const afkId = resolveId(options.afkChannel);
    return this.client.calls.request('guild.edit', 'structure', meta(this, this.name, options, { targetId: this.id }), () => {
      requirePermission(this, P.ManageGuild);
      const textChannel = (id) => this.channels.cache.get(id)?.type === ChannelType.GuildText;
      if (options.name !== undefined && (options.name.length < 2 || options.name.length > 100)) throw invalidForm('name', 'Must be between 2 and 100 in length.');
      const features = options.features ? [...new Set(options.features)] : null;
      const has = this.features.includes(GuildFeature.Community);
      const wants = features ? features.includes(GuildFeature.Community) : has;
      const rules = rulesId !== undefined ? rulesId : this.rulesChannelId;
      const updates = updatesId !== undefined ? updatesId : this.publicUpdatesChannelId;
      const verification = options.verificationLevel ?? this.verificationLevel;
      const filter = options.explicitContentFilter ?? this.explicitContentFilter;
      if (wants && !has && this.fake.communityMode === 'reject') throw invalidForm('features', 'Discord refused to enable COMMUNITY (fake: communityMode "reject").');
      if (wants) {
        if (!rules || !textChannel(rules)) throw invalidForm('rules_channel_id', 'A Community server needs a text rules channel.');
        if (!updates || !textChannel(updates)) throw invalidForm('public_updates_channel_id', 'A Community server needs a text updates channel.');
        if (!has && verification < GuildVerificationLevel.Low) throw invalidForm('verification_level', 'Community servers need verification level Low or higher.');
        if (!has && filter !== GuildExplicitContentFilter.AllMembers) throw invalidForm('explicit_content_filter', 'Community servers must scan media from all members.');
      } else {
        if (rulesId && !textChannel(rulesId)) throw invalidForm('rules_channel_id', 'Not a text channel.');
        if (updatesId && !textChannel(updatesId)) throw invalidForm('public_updates_channel_id', 'Not a text channel.');
      }
      const old = cloneObject(this, { features: [...this.features] });
      if (options.name !== undefined) this.name = options.name;
      if (features) {
        const accepted = wants && !has && this.fake.communityMode === 'ignore' ? features.filter((f) => f !== GuildFeature.Community) : features;
        this.features = accepted;
      }
      if (options.verificationLevel !== undefined) this.verificationLevel = options.verificationLevel;
      if (options.explicitContentFilter !== undefined) this.explicitContentFilter = options.explicitContentFilter;
      if (options.defaultMessageNotifications !== undefined) this.defaultMessageNotifications = options.defaultMessageNotifications;
      if (flags !== undefined) this.systemChannelFlags = new SystemChannelFlagsBitField(flags).freeze();
      if (rulesId !== undefined) this.rulesChannelId = rulesId;
      if (updatesId !== undefined) this.publicUpdatesChannelId = updatesId;
      if (systemId !== undefined) this.systemChannelId = systemId;
      if (afkId !== undefined) this.afkChannelId = afkId;
      if (options.afkTimeout !== undefined) this.afkTimeout = options.afkTimeout;
      if (options.preferredLocale !== undefined) this.preferredLocale = options.preferredLocale;
      if (options.icon !== undefined) this.icon = options.icon === null ? null : icon.hash;
      this.client.dispatch(Events.GuildUpdate, old, this);
      return this;
    });
  }

  setIcon(icon, reason) {
    return this.edit({ icon, reason });
  }

  setName(name, reason) {
    return this.edit({ name, reason });
  }

  setSystemChannel(systemChannel, reason) {
    return this.edit({ systemChannel, reason });
  }

  setSystemChannelFlags(systemChannelFlags, reason) {
    return this.edit({ systemChannelFlags, reason });
  }

  setRulesChannel(rulesChannel, reason) {
    return this.edit({ rulesChannel, reason });
  }

  setPublicUpdatesChannel(publicUpdatesChannel, reason) {
    return this.edit({ publicUpdatesChannel, reason });
  }

  setDefaultMessageNotifications(defaultMessageNotifications, reason) {
    return this.edit({ defaultMessageNotifications, reason });
  }

  setVerificationLevel(verificationLevel, reason) {
    return this.edit({ verificationLevel, reason });
  }

  setExplicitContentFilter(explicitContentFilter, reason) {
    return this.edit({ explicitContentFilter, reason });
  }

  /** Entries from `guild.fake.auditLog`, newest first, as { entries: Collection }. */
  async fetchAuditLogs({ type, user, limit = 50 } = {}) {
    return this.client.calls.request('guild.fetchAuditLogs', 'read', { guildId: this.id, args: [{ type, user, limit }] }, () => {
      requirePermission(this, P.ViewAuditLog);
      const userId = user ? this.client.users.resolveId(user) : null;
      const list = this.fake.auditLog
        .filter((e) => (type === undefined || type === null || e.action === type) && (!userId || e.executorId === userId))
        .sort((a, b) => (b.createdTimestamp ?? 0) - (a.createdTimestamp ?? 0))
        .slice(0, limit);
      return { entries: new Collection(list.map((e) => [e.id ?? snowflake(), e])) };
    });
  }

  async leave() {
    this.client.guilds.cache.delete(this.id);
  }

  [custom]() {
    return `FakeGuild(${this.name} ${this.id})`;
  }
}

/**
 * A fresh server the way Discord creates it: @everyone (default permissions incl. MentionEveryone),
 * the bot (managed role just above @everyone, Administrator by default), the owner, and the default
 * "Text Channels" / "Voice Channels" categories with #general (system channel) and 🔊 General.
 *
 * @param {object} [opts]
 * @param {FakeClient} [opts.client] default: a new client
 * @param {string} [opts.id] / [opts.name] / [opts.ownerId]
 * @param {string[]} [opts.features] e.g. ['COMMUNITY'] (then also pass rules/public updates via guild.edit or opts)
 * @param {bigint} [opts.botPermissions] permissions of the bot's managed role (default Administrator)
 * @param {bigint} [opts.everyonePermissions] default DEFAULT_EVERYONE_PERMISSIONS
 * @param {boolean} [opts.defaultChannels] default true
 * @param {'accept'|'reject'|'ignore'} [opts.communityMode] how Discord answers a request to enable COMMUNITY
 * @param {(name: string, type: number) => string} [opts.nameQuirk] extra server-side name normalisation
 * @param {{ roles?: number, channels?: number, categoryChannels?: number }} [opts.limits]
 * @returns {FakeGuild}
 */
export function createFakeGuild(opts = {}) {
  const client = opts.client ?? createFakeClient();
  const guild = new FakeGuild(client, opts);
  client.guilds.cache.set(guild.id, guild);

  guild.roles.cache.set(guild.id, new FakeRole(guild, { id: guild.id, name: '@everyone', rawPosition: 0, permissions: opts.everyonePermissions ?? DEFAULT_EVERYONE_PERMISSIONS }));
  const botRole = guild.roles._insert({ name: client.user.username, managed: true, tags: { botId: client.user.id }, permissions: opts.botPermissions ?? P.Administrator });
  guild.fake.botRole = botRole;
  guild.fake.bot = createMember(guild, { user: client.user, roles: [botRole] });
  const owner = createMember(guild, { id: opts.ownerId, username: opts.ownerName ?? 'owner' });
  guild.ownerId = owner.id;
  guild.fake.owner = owner;

  if (opts.defaultChannels !== false) {
    const text = addChannel(guild, { name: 'Text Channels', type: ChannelType.GuildCategory });
    const voice = addChannel(guild, { name: 'Voice Channels', type: ChannelType.GuildCategory });
    const general = addChannel(guild, { name: 'general', type: ChannelType.GuildText, parent: text });
    const generalVoice = addChannel(guild, { name: 'General', type: ChannelType.GuildVoice, parent: voice });
    guild.systemChannelId = general.id;
    Object.assign(guild.fake, { textCategory: text, voiceCategory: voice, general, generalVoice });
  }
  return guild;
}

// ============================================================================ things made "by hand" (no request recorded)

/**
 * A member joins. `roles`: roles or ids; `admin: true` adds a "Test Admin" role (Administrator) right
 * below the bot's role; `bot: true` makes the user a bot. Pass `user` to reuse an existing user.
 */
export function createMember(guild, { user, id, username, globalName, nickname, roles = [], admin = false, bot = false, joinedTimestamp, createdTimestamp, dmsOpen } = {}) {
  const client = guild.client;
  const u = user ?? (id && client.users.cache.get(id)) ?? new FakeUser(client, { id, username, globalName, bot, createdTimestamp, dmsOpen });
  client.users.cache.set(u.id, u);
  const roleList = [...roles];
  if (admin) roleList.push(testAdminRole(guild));
  const member = new FakeGuildMember(guild, u, { roles: roleList, nickname, joinedTimestamp });
  guild.members.cache.set(member.id, member);
  return member;
}

function testAdminRole(guild) {
  let role = guild.roles.cache.find((r) => r.name === 'Test Admin' && r.permissions.has(P.Administrator, false));
  if (!role) {
    const top = guild.fake.botRole ?? guild.roles.highest;
    role = guild.roles._insert({ name: 'Test Admin', permissions: P.Administrator, hoist: true }, top.rawPosition);
  }
  return role;
}

/** A role created by hand (default: at the bottom, like Discord; `position` = raw position to insert at). */
export function addRole(guild, { name = 'new role', permissions = 0n, color = 0, hoist = false, mentionable = false, managed = false, tags = null, position } = {}) {
  return guild.roles._insert(
    { name, permissions: PermissionsBitField.resolve(permissions), colors: { primaryColor: color }, hoist, mentionable, managed, tags },
    position ?? 1,
  );
}

/**
 * A channel created by hand (normalised like Discord, at the end of its group, no checks). Without
 * `permissionOverwrites` it is synced with its category, like Discord does.
 */
export function addChannel(guild, { name, type = ChannelType.GuildText, parent = null, permissionOverwrites, topic = null, position, userLimit, id } = {}) {
  const parentId = parent ? guild.channels.resolveId(parent) : null;
  const inherited = permissionOverwrites === undefined && parentId ? guild.channels.cache.get(parentId)?.permissionOverwrites.cache.map((o) => o.toJSON()) : null;
  const channel = createChannelInstance(guild, {
    id,
    name: discordChannelName(guild, name, type),
    type,
    parentId,
    topic,
    userLimit,
    rawPosition: position ?? nextRawPosition(guild, type, parentId),
    permissionOverwrites: inherited ?? (permissionOverwrites ?? []).map((o) => resolveOverwrite(o, guild)),
  });
  guild.channels.cache.set(channel.id, channel);
  return channel;
}

/** An emoji uploaded by hand. */
export function addEmoji(guild, { name, animated = false, id } = {}) {
  const emoji = new FakeGuildEmoji(guild, { name, animated, id });
  guild.emojis.cache.set(emoji.id, emoji);
  return emoji;
}

/** Somebody deleted the channel in Discord (no request; its channels lose their category, like Discord does). */
export function removeChannel(channel) {
  channel.guild.channels._remove(channel);
}

/** Somebody deleted the role in Discord (no request): members and overwrites lose it too. */
export function removeRole(role) {
  const { guild } = role;
  guild.roles.cache.delete(role.id);
  for (const member of guild.members.cache.values()) member._roles = member._roles.filter((id) => id !== role.id);
  for (const ch of guild.channels.cache.values()) ch.permissionOverwrites?.cache.delete(role.id);
}

/**
 * Somebody dragged the role in Server Settings → Roles (no request). `rawPosition` 1 = just above
 * @everyone; the other roles keep their order (positions stay dense, like Discord keeps them).
 * E.g. `moveRole(guild.fake.botRole, 1)`: the bot's role is now below every other role.
 */
export function moveRole(role, rawPosition) {
  const { guild } = role;
  const others = [...guild.roles.cache.values()]
    .filter((r) => r.id !== guild.id && r.id !== role.id)
    .sort((a, b) => a.rawPosition - b.rawPosition || (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  others.splice(Math.max(0, Math.min(others.length, rawPosition - 1)), 0, role);
  others.forEach((r, i) => {
    r.rawPosition = i + 1;
  });
  return role;
}

/**
 * Somebody changed the member's roles in Discord (an admin by hand, another bot …): no request is
 * recorded and no event emitted. `roles`: roles or ids (array or Collection; unknown ids and @everyone
 * are ignored). Returns `{ oldMember, newMember }` for
 * `client.emitAsync(Events.GuildMemberUpdate, oldMember, newMember)`; `newMember` is the cached member.
 */
export function setMemberRoles(member, roles) {
  const { guild } = member;
  const list = roles instanceof Collection ? [...roles.values()] : [...roles];
  const oldMember = member._clone();
  member._roles = [
    ...new Set(list.map((r) => guild.roles.resolveId(r)).filter((id) => id && id !== guild.id && guild.roles.cache.has(id))),
  ];
  return { oldMember, newMember: member };
}

/**
 * The old member discord.js passes to guildMemberUpdate when the member was not cached yet
 * (Partials.GuildMember): `partial` is true, and it has no roles, nickname or join date.
 */
export function partialMember(member) {
  const clone = member._clone();
  clone._roles = [];
  clone.nickname = null;
  clone.joinedTimestamp = null;
  clone.communicationDisabledUntilTimestamp = null;
  return clone;
}

/**
 * Somebody deleted the message in Discord (no request): it leaves its channel (a later fetch → 10008
 * Unknown Message) and MessageDelete is emitted when the client has `{ events: true }`. Returns the message.
 */
export function removeMessage(message) {
  message.deleted = true;
  message.channel?.messages.cache.delete(message.id);
  message.client.dispatch(Events.MessageDelete, message);
  return message;
}

/** A thread in `channel` (public by default). */
export function createThread(channel, { name = 'thread', type = ChannelType.PublicThread, archived = false, locked = false, ownerId } = {}) {
  if (!THREAD_TYPES.has(type)) throw new Error(`fake-discord: ${type} is not a thread type`);
  const thread = createChannelInstance(channel.guild, { name, type, parentId: channel.id, archived, locked, ownerId });
  channel.guild.channels.cache.set(thread.id, thread);
  channel.threads?.cache.set(thread.id, thread);
  return thread;
}

/**
 * A message somebody posted (as it would arrive from the gateway; stored in the channel, not recorded).
 * `author`: a FakeUser or FakeGuildMember. Emit it yourself: `client.emitAsync(Events.MessageCreate, msg)`.
 */
export function createMessage(channel, { author, content = '', embeds = [], components = [], attachments = [], type, webhookId, createdTimestamp, mentions, reference, member, flags } = {}) {
  const user = author instanceof FakeGuildMember ? author.user : author;
  const data = { author: user ?? null, content, embeds, components, attachments, type, webhookId, createdTimestamp, mentions, reference, flags };
  if (member !== undefined) data.member = member;
  const message = new FakeMessage(channel, data);
  channel.messages.cache.set(message.id, message);
  channel.lastMessageId = message.id;
  return message;
}

/** The member joins / moves to / leaves (`channel: null`) a voice channel. Returns the states for voiceStateUpdate. */
export function setVoiceChannel(member, channel) {
  const oldState = member.voice._clone();
  member.voice.channelId = channel ? member.guild.channels.resolveId(channel) : null;
  member.voice.sessionId = member.voice.channelId ? `session-${member.id}` : null;
  return { oldState, newState: member.voice._clone() };
}

// ============================================================================ interactions

class FakeInteractionResponse {
  constructor(interaction) {
    this.interaction = interaction;
    this.id = interaction.id;
  }

  edit(options) {
    return this.interaction.editReply(options);
  }

  delete() {
    return this.interaction.deleteReply();
  }

  fetch() {
    return this.interaction.fetchReply();
  }
}

class FakeBaseInteraction {
  constructor(type, { guild, member, user, channel, locale = 'en-US', guildLocale } = {}) {
    if (!guild) throw new Error('fake-discord: interactions need a `guild`');
    Object.defineProperty(this, 'client', { value: guild.client });
    this.type = type;
    this.id = snowflake();
    this.applicationId = guild.client.user.id;
    this.token = `fake-token-${this.id}`;
    this.version = 1;
    this.guildId = guild.id;
    this.member = member ?? (user ? guild.members.resolve(user) : null);
    this.user = this.member?.user ?? user ?? null;
    if (!this.user) throw new Error('fake-discord: interactions need a `member` (or `user`)');
    this.channelId = channel?.id ?? null;
    this.locale = locale;
    this.guildLocale = guildLocale ?? guild.preferredLocale;
    this.entitlements = new Collection();
    this.context = 0;
  }

  get guild() {
    return this.client.guilds.cache.get(this.guildId) ?? null;
  }

  get channel() {
    return this.client.channels.cache.get(this.channelId) ?? null;
  }

  get createdTimestamp() {
    return timestampOf(this.id);
  }

  get createdAt() {
    return new Date(this.createdTimestamp);
  }

  /** Permissions of the member in the channel, as Discord sends them. */
  get memberPermissions() {
    if (!this.member) return null;
    return this.channel ? this.channel.permissionsFor(this.member) : this.member.permissions;
  }

  /** Permissions of the bot in the channel, as Discord sends them. */
  get appPermissions() {
    const me = this.guild?.members.me;
    if (!me) return null;
    return this.channel ? this.channel.permissionsFor(me) : me.permissions;
  }

  inGuild() {
    return Boolean(this.guildId && this.member);
  }

  inCachedGuild() {
    return Boolean(this.guild && this.member);
  }

  inRawGuild() {
    return false;
  }

  isRepliable() {
    return false;
  }

  isCommand() {
    return false;
  }

  isChatInputCommand() {
    return false;
  }

  isContextMenuCommand() {
    return false;
  }

  isAutocomplete() {
    return false;
  }

  isMessageComponent() {
    return false;
  }

  isButton() {
    return false;
  }

  isStringSelectMenu() {
    return false;
  }

  isAnySelectMenu() {
    return false;
  }

  isModalSubmit() {
    return false;
  }

  isFromMessage() {
    return false;
  }

  [custom]() {
    return `${this.constructor.name}(${this.commandName ?? this.customId ?? this.id})`;
  }
}

/** Replies, deferrals, edits, follow-ups and modals with discord.js's state rules; all recorded. */
class FakeRepliableInteraction extends FakeBaseInteraction {
  constructor(type, opts) {
    super(type, opts);
    this.deferred = false;
    this.replied = false;
    this.ephemeral = null;
    /** Test aid: every response in order: { type: 'reply'|'deferReply'|'editReply'|'followUp'|'deleteReply'|'update'|'deferUpdate'|'showModal', payload, message }. */
    this.responses = [];
    /** Test aid: follow-up messages. */
    this.followUps = [];
    /** Test aid: the modal shown (JSON), if any. */
    this.modal = null;
    /** Test aid: deprecated options used (e.g. 'ephemeral' instead of flags). */
    this.deprecations = [];
    this._original = null;
    this._updateTarget = null;
  }

  isRepliable() {
    return true;
  }

  /** Test aid: the original response as a message (after every edit), or null. */
  get response() {
    return this._original ?? this._updateTarget;
  }

  /** Test aid: the last recorded response entry. */
  get lastResponse() {
    return this.responses.at(-1) ?? null;
  }

  _record(type, options, perform) {
    return this.client.calls.request(`interaction.${type}`, 'interaction', { guildId: this.guildId, targetId: this.id, target: this.commandName ?? this.customId ?? null, keys: keysOf(typeof options === 'string' ? { content: options } : options), args: [options] }, (entry) => {
      const result = perform(entry);
      this.responses.push({ type, payload: options, message: result instanceof FakeMessage ? result : (this._original ?? this._updateTarget) });
      return result;
    });
  }

  _responseMessage(body, { placeholder = false } = {}) {
    const channel = this.channel;
    const ephemeral = Boolean(body.flags & MessageFlags.Ephemeral);
    const host = channel ?? this.guild.channels.cache.first();
    const message = new FakeMessage(host, {
      author: this.client.user,
      content: body.content ?? '',
      embeds: body.embeds ?? [],
      components: body.components ?? [],
      attachments: body.files ?? [],
      flags: body.flags | (placeholder ? MessageFlags.Loading : 0),
      type: MessageType.ChatInputCommand,
      payload: body.payload,
      allowedMentions: body.allowedMentions,
      interactionMetadata: { id: this.id, type: this.type, user: this.user },
    });
    if (!placeholder) assertNotEmpty(message.content, message.embeds, message.attachments, message.components, Boolean(body.poll));
    if (!ephemeral && channel?.messages) channel.messages.cache.set(message.id, message);
    return message;
  }

  async deferReply(options = {}) {
    if (this.deferred || this.replied) throw new DiscordjsError(E.InteractionAlreadyReplied);
    const flags = new MessageFlagsBitField(options.flags);
    if ('ephemeral' in options) this.deprecations.push('ephemeral');
    if (options.ephemeral) flags.add(MessageFlags.Ephemeral);
    return this._record('deferReply', options, () => {
      if (flags.bitfield & ~(MessageFlags.Ephemeral | MessageFlags.SuppressNotifications)) throw invalidForm('flags', 'Invalid flags for a deferred reply.');
      this.deferred = true;
      this.ephemeral = flags.has(MessageFlags.Ephemeral);
      this._original = this._responseMessage({ flags: flags.bitfield }, { placeholder: true });
      return new FakeInteractionResponse(this);
    });
  }

  async reply(options) {
    if (this.deferred || this.replied) throw new DiscordjsError(E.InteractionAlreadyReplied);
    const body = resolveMessagePayload(this.client, options, { interaction: true });
    this.deprecations.push(...body.deprecated);
    return this._record('reply', options, () => {
      validateMessageBody(body, { interaction: true });
      this._original = this._responseMessage({ ...body, payload: options });
      this.ephemeral = Boolean(body.flags & MessageFlags.Ephemeral);
      this.replied = true;
      return new FakeInteractionResponse(this);
    });
  }

  async editReply(options) {
    if (!this.deferred && !this.replied) throw new DiscordjsError(E.InteractionNotReplied);
    const body = resolveMessagePayload(this.client, options, { edit: true, interaction: true });
    const which = typeof options === 'object' && options?.message && options.message !== '@original' ? options.message : '@original';
    return this._record('editReply', options, () => {
      const target = which === '@original' ? this.response : this.followUps.find((m) => m.id === (which.id ?? which));
      if (!target) throw apiError(10008);
      target._applyEdit(body, { interaction: true });
      target.edits.push(options);
      this.replied = true;
      return target;
    });
  }

  async deleteReply(message = '@original') {
    if (!this.deferred && !this.replied) throw new DiscordjsError(E.InteractionNotReplied);
    return this._record('deleteReply', message, () => {
      const target = message === '@original' ? this.response : this.followUps.find((m) => m.id === (message.id ?? message));
      if (!target || target.deleted) throw apiError(10008);
      target.deleted = true;
      target.channel?.messages?.cache.delete(target.id);
    });
  }

  async fetchReply(message = '@original') {
    const target = message === '@original' ? this.response : this.followUps.find((m) => m.id === (message.id ?? message));
    if (!target || target.deleted) throw apiError(10008);
    return target;
  }

  async followUp(options) {
    if (!this.deferred && !this.replied) throw new DiscordjsError(E.InteractionNotReplied);
    const body = resolveMessagePayload(this.client, options, { interaction: true });
    this.deprecations.push(...body.deprecated);
    return this._record('followUp', options, () => {
      validateMessageBody(body, { interaction: true });
      const message = this._responseMessage({ ...body, payload: options });
      this.followUps.push(message);
      this.replied = true;
      return message;
    });
  }

  async showModal(modal) {
    if (this.deferred || this.replied) throw new DiscordjsError(E.InteractionAlreadyReplied);
    const data = toJSON(modal);
    return this._record('showModal', data, () => {
      validateModal(data);
      this.modal = data;
      this.replied = true;
    });
  }
}

function validateModal(data) {
  if (!data?.title || data.title.length > 45) throw invalidForm('data.title', 'Must be between 1 and 45 in length.');
  if (!data.custom_id || data.custom_id.length > 100) throw invalidForm('data.custom_id', 'Must be between 1 and 100 in length.');
  const rows = data.components ?? [];
  if (!rows.length || rows.length > 5) throw invalidForm('data.components', 'Must be between 1 and 5 in length.');
  for (const row of rows) {
    const inputs = row.type === ComponentType.ActionRow ? row.components : row.component ? [row.component] : [];
    for (const input of inputs) {
      if (!input.custom_id || input.custom_id.length > 100) throw invalidForm('data.components.custom_id', 'Must be between 1 and 100 in length.');
      if (input.label && input.label.length > 45) throw invalidForm('data.components.label', 'Must be 45 or fewer in length.');
      if (input.max_length && input.max_length > 4000) throw invalidForm('data.components.max_length', 'Must be 4000 or less.');
      if (input.value && input.value.length > 4000) throw invalidForm('data.components.value', 'Must be 4000 or fewer in length.');
      if (input.placeholder && input.placeholder.length > 100) throw invalidForm('data.components.placeholder', 'Must be 100 or fewer in length.');
    }
  }
}

/** update / deferUpdate (edit the message the component is on). */
const Updatable = (Base) =>
  class extends Base {
    async deferUpdate(options = {}) {
      if (this.deferred || this.replied) throw new DiscordjsError(E.InteractionAlreadyReplied);
      return this._record('deferUpdate', options, () => {
        if (!this.message) throw invalidForm('type', 'This interaction has no message to update.');
        this.deferred = true;
        this._updateTarget = this.message;
        return new FakeInteractionResponse(this);
      });
    }

    async update(options = {}) {
      if (this.deferred || this.replied) throw new DiscordjsError(E.InteractionAlreadyReplied);
      const body = resolveMessagePayload(this.client, options, { edit: true, interaction: true });
      return this._record('update', options, () => {
        if (!this.message) throw invalidForm('type', 'This interaction has no message to update.');
        this.message._applyEdit(body, { interaction: true });
        this.message.edits.push(options);
        this._updateTarget = this.message;
        this.replied = true;
        return new FakeInteractionResponse(this);
      });
    }
  };

export class FakeChatInputCommandInteraction extends FakeRepliableInteraction {
  constructor(opts, { commandName, commandId, options, resolved }) {
    super(InteractionType.ApplicationCommand, opts);
    this.commandName = commandName;
    this.commandId = commandId ?? snowflake();
    this.commandType = ApplicationCommandType.ChatInput;
    this.commandGuildId = this.guildId;
    this.options = new CommandInteractionOptionResolver(this.client, options, resolved);
  }

  isCommand() {
    return true;
  }

  isChatInputCommand() {
    return true;
  }

  toString() {
    return `/${this.commandName}`;
  }
}

export class FakeAutocompleteInteraction extends FakeBaseInteraction {
  constructor(opts, { commandName, commandId, options, resolved }) {
    super(InteractionType.ApplicationCommandAutocomplete, opts);
    this.commandName = commandName;
    this.commandId = commandId ?? snowflake();
    this.commandType = ApplicationCommandType.ChatInput;
    this.options = new CommandInteractionOptionResolver(this.client, options, resolved);
    this.responded = false;
    /** Test aid: the choices sent with respond(). */
    this.choices = null;
  }

  isAutocomplete() {
    return true;
  }

  async respond(options) {
    if (this.responded) throw new DiscordjsError(E.InteractionAlreadyReplied);
    return this.client.calls.request('interaction.respond', 'interaction', { guildId: this.guildId, targetId: this.id, target: this.commandName, args: [options] }, () => {
      if (options.length > 25) throw invalidForm('data.choices', 'Must be 25 or fewer in length.');
      for (const c of options) {
        if (!c.name || String(c.name).length > 100) throw invalidForm('data.choices.name', 'Must be between 1 and 100 in length.');
        if (typeof c.value === 'string' && c.value.length > 100) throw invalidForm('data.choices.value', 'Must be 100 or fewer in length.');
      }
      this.choices = options;
      this.responded = true;
    });
  }
}

export class FakeMessageComponentInteraction extends Updatable(FakeRepliableInteraction) {
  constructor(opts, { customId, componentType, message, values }) {
    super(InteractionType.MessageComponent, opts);
    this.customId = customId;
    this.componentType = componentType;
    this.message = message;
    if (values !== undefined) this.values = values;
  }

  get component() {
    for (const row of this.message?.components ?? []) {
      for (const c of row.components ?? []) if ((c.customId ?? c.custom_id) === this.customId) return c;
    }
    return null;
  }

  isMessageComponent() {
    return true;
  }

  isButton() {
    return this.componentType === ComponentType.Button;
  }

  isStringSelectMenu() {
    return this.componentType === ComponentType.StringSelect;
  }

  isAnySelectMenu() {
    return this.componentType !== ComponentType.Button;
  }
}

/** Modal submits have no showModal() in discord.js; update()/deferUpdate() need a message. */
class ModalBase extends Updatable(FakeRepliableInteraction) {}
Object.defineProperty(ModalBase.prototype, 'showModal', { value: undefined });

export class FakeModalSubmitInteraction extends ModalBase {
  constructor(opts, { customId, fields, message }) {
    super(InteractionType.ModalSubmit, opts);
    this.customId = customId;
    this.message = message ?? null;
    this.components = Object.entries(fields).map(([id, value]) => ({
      type: ComponentType.ActionRow,
      components: [{ type: ComponentType.TextInput, customId: id, value: String(value) }],
    }));
    this.fields = new ModalSubmitFields(this.components, null);
  }

  isModalSubmit() {
    return true;
  }

  isFromMessage() {
    return Boolean(this.message);
  }
}

// ----------------------------------------------------------------------------- building interactions

/** A bot message in `channel` carrying one button / select with `customId` (for component interactions). */
function messageWithComponent(channel, customId, componentType) {
  const component =
    componentType === ComponentType.Button
      ? { type: ComponentType.Button, style: ButtonStyle.Secondary, custom_id: customId, label: 'button' }
      : { type: componentType, custom_id: customId, options: [{ label: 'a', value: 'a' }] };
  const message = new FakeMessage(channel, {
    author: channel.client.user,
    content: '',
    embeds: [{ description: 'panel' }],
    components: [{ type: ComponentType.ActionRow, components: [component] }],
  });
  channel.messages?.cache.set(message.id, message);
  return message;
}

const OPTION_TYPE_NAMES = Object.fromEntries(Object.entries(ApplicationCommandOptionType).filter(([, v]) => typeof v === 'number').map(([k, v]) => [v, k]));

function inferOptionType(value) {
  if (typeof value === 'boolean') return ApplicationCommandOptionType.Boolean;
  if (typeof value === 'number') return Number.isInteger(value) ? ApplicationCommandOptionType.Integer : ApplicationCommandOptionType.Number;
  if (typeof value === 'string') return ApplicationCommandOptionType.String;
  if (value instanceof FakeGuildMember || value instanceof FakeUser) return ApplicationCommandOptionType.User;
  if (value instanceof FakeGuildChannel) return ApplicationCommandOptionType.Channel;
  if (value instanceof FakeRole) return ApplicationCommandOptionType.Role;
  if (value && typeof value === 'object' && 'url' in value && 'name' in value) return ApplicationCommandOptionType.Attachment;
  throw new Error(`fake-discord: cannot infer the option type of ${inspect(value)}; pass { type, value }`);
}

/** One option as discord.js's CommandInteraction#transformOption makes it, validated against its definition. */
function makeOption(guild, name, type, value, def, focused) {
  const client = guild.client;
  const T = ApplicationCommandOptionType;
  const fail = (why) => {
    throw new Error(`fake-discord: option "${name}" (${OPTION_TYPE_NAMES[type]}) ${why}`);
  };
  const option = { name, type };
  if (focused) {
    option.value = String(value);
    option.focused = true;
    return option;
  }
  switch (type) {
    case T.String:
      if (typeof value !== 'string') fail('needs a string');
      if (def?.min_length !== undefined && value.length < def.min_length) fail(`is shorter than ${def.min_length}`);
      if (def?.max_length !== undefined && value.length > def.max_length) fail(`is longer than ${def.max_length}`);
      option.value = value;
      break;
    case T.Integer:
    case T.Number:
      if (typeof value !== 'number' || (type === T.Integer && !Number.isInteger(value))) fail('needs a number of that kind');
      if (def?.min_value !== undefined && value < def.min_value) fail(`is below ${def.min_value}`);
      if (def?.max_value !== undefined && value > def.max_value) fail(`is above ${def.max_value}`);
      option.value = value;
      break;
    case T.Boolean:
      if (typeof value !== 'boolean') fail('needs true/false');
      option.value = value;
      break;
    case T.User:
    case T.Mentionable: {
      const role = type === T.Mentionable ? guild.roles.resolve(value) : null;
      if (role) {
        option.value = role.id;
        option.role = role;
        break;
      }
      const user = client.users.resolve(value);
      if (!user) fail('needs a member or user');
      option.value = user.id;
      option.user = user;
      const member = guild.members.resolve(value instanceof FakeGuildMember ? value : user);
      if (member) option.member = member;
      break;
    }
    case T.Channel: {
      const channel = guild.channels.resolve(value);
      if (!channel) fail('needs a channel of this guild');
      if (def?.channel_types?.length && !def.channel_types.includes(channel.type)) fail(`does not accept channel type ${channel.type}`);
      option.value = channel.id;
      option.channel = channel;
      break;
    }
    case T.Role: {
      const role = guild.roles.resolve(value);
      if (!role) fail('needs a role of this guild');
      option.value = role.id;
      option.role = role;
      break;
    }
    case T.Attachment:
      option.value = value.id ?? snowflake();
      option.attachment = { id: option.value, size: 0, contentType: null, ...value };
      break;
    default:
      fail('has an unsupported type');
  }
  if (def?.choices?.length && !def.choices.some((c) => c.value === option.value)) fail(`must be one of the choices (${def.choices.map((c) => c.value).join(', ')})`);
  return option;
}

/** The option tree discord.js builds for a chat-input interaction, checked against the command's JSON. */
function buildCommandOptions(guild, json, { subcommandGroup, subcommand, options = {}, focused = null, autocomplete = false }) {
  const T = ApplicationCommandOptionType;
  let defs = json?.options ?? null;
  const path_ = [];
  if (subcommandGroup) {
    const group = defs?.find((o) => o.type === T.SubcommandGroup && o.name === subcommandGroup);
    if (json && !group) throw new Error(`fake-discord: /${json.name} has no subcommand group "${subcommandGroup}"`);
    path_.push({ name: subcommandGroup, type: T.SubcommandGroup });
    defs = group?.options ?? null;
  }
  if (subcommand) {
    const sub = defs?.find((o) => o.type === T.Subcommand && o.name === subcommand);
    if (json && !sub) throw new Error(`fake-discord: /${json.name} has no subcommand "${subcommand}"`);
    path_.push({ name: subcommand, type: T.Subcommand });
    defs = sub?.options ?? null;
  } else if (defs?.some((o) => o.type === T.Subcommand || o.type === T.SubcommandGroup)) {
    throw new Error(`fake-discord: /${json.name} needs a \`subcommand\``);
  }
  const entries = Array.isArray(options) ? options : Object.entries(options).map(([name, value]) => ({ name, value }));
  const list = [];
  for (const entry of entries) {
    const explicit = entry.value && typeof entry.value === 'object' && 'type' in entry.value && 'value' in entry.value && !(entry.value instanceof FakeGuildChannel);
    const value = explicit ? entry.value.value : entry.value;
    if (value === undefined || value === null) continue;
    const def = defs?.find((o) => o.name === entry.name);
    if (defs && !def) throw new Error(`fake-discord: /${json.name} has no option "${entry.name}"`);
    const type = def?.type ?? (explicit ? entry.value.type : (entry.type ?? inferOptionType(value)));
    list.push(makeOption(guild, entry.name, type, value, def, focused === entry.name));
  }
  if (defs && !autocomplete) {
    for (const def of defs) {
      if (def.required && !list.some((o) => o.name === def.name)) throw new Error(`fake-discord: required option "${def.name}" is missing`);
    }
  }
  let tree = list;
  for (const level of path_.reverse()) tree = [{ ...level, options: tree }];
  return tree;
}

function resolvedOf(tree) {
  const resolved = { users: new Collection(), members: new Collection(), channels: new Collection(), roles: new Collection(), attachments: new Collection() };
  const walk = (opts) => {
    for (const o of opts) {
      if (o.user) resolved.users.set(o.user.id, o.user);
      if (o.member) resolved.members.set(o.member.id, o.member);
      if (o.channel) resolved.channels.set(o.channel.id, o.channel);
      if (o.role) resolved.roles.set(o.role.id, o.role);
      if (o.attachment) resolved.attachments.set(o.attachment.id, o.attachment);
      if (o.options) walk(o.options);
    }
  };
  walk(tree);
  return resolved;
}

/**
 * A slash command interaction. Pass the module's builder as `command` (e.g. `setup.commands[0]`) to get
 * Discord's checks: unknown / missing required options, choices, min/max, channel types, subcommands.
 * `options`: { name: value } — booleans, numbers, strings, members/users, channels, roles; or
 * { name: { type: ApplicationCommandOptionType.X, value } } when no `command` is given.
 */
export function createChatInput({ guild, member, user, channel, command, commandName, subcommandGroup, subcommand, options = {}, locale, guildLocale } = {}) {
  const json = command ? toJSON(command) : null;
  const name = json?.name ?? commandName;
  if (!name) throw new Error('fake-discord: createChatInput needs `command` (the SlashCommandBuilder) or `commandName`');
  const tree = buildCommandOptions(guild, json, { subcommandGroup, subcommand, options });
  return new FakeChatInputCommandInteraction({ guild, member, user, channel, locale, guildLocale }, { commandName: name, options: tree, resolved: resolvedOf(tree) });
}

/** An autocomplete interaction; `focused` = the name of the option being typed (its value is a string). */
export function createAutocomplete({ guild, member, user, channel, command, commandName, subcommandGroup, subcommand, options = {}, focused, locale } = {}) {
  const json = command ? toJSON(command) : null;
  const name = json?.name ?? commandName;
  const tree = buildCommandOptions(guild, json, { subcommandGroup, subcommand, options, focused, autocomplete: true });
  return new FakeAutocompleteInteraction({ guild, member, user, channel, locale }, { commandName: name, options: tree, resolved: resolvedOf(tree) });
}

/** A button press. Without `message`, a bot message carrying that button is created in `channel`. */
export function createButton({ guild, member, user, channel, customId, message, locale } = {}) {
  if (!customId || customId.length > 100) throw new Error('fake-discord: a button needs a customId of 1-100 characters');
  const host = message ?? messageWithComponent(channel, customId, ComponentType.Button);
  return new FakeMessageComponentInteraction({ guild, member, user, channel: channel ?? host.channel, locale }, { customId, componentType: ComponentType.Button, message: host });
}

/** A string select menu choice (`values`: the selected option values). */
export function createStringSelect({ guild, member, user, channel, customId, values = [], message, locale } = {}) {
  const host = message ?? messageWithComponent(channel, customId, ComponentType.StringSelect);
  return new FakeMessageComponentInteraction({ guild, member, user, channel: channel ?? host.channel, locale }, { customId, componentType: ComponentType.StringSelect, message: host, values });
}

/** A modal submit; `fields`: { textInputCustomId: value }. Pass `message` if the modal came from a component. */
export function createModalSubmit({ guild, member, user, channel, customId, fields = {}, message, locale } = {}) {
  return new FakeModalSubmitInteraction({ guild, member, user, channel, locale }, { customId, fields, message });
}

// ============================================================================ the bot context

/** A logger like core/logger.js that records instead of printing (TEST_LOG=1 also prints). */
export function createLogCollector({ echo = Boolean(process.env.TEST_LOG) } = {}) {
  const entries = [];
  const format = (args) =>
    args.map((a) => (a instanceof Error ? a.message : typeof a === 'string' ? a : inspect(a, { depth: 2, breakLength: Infinity }))).join(' ');
  const log = {};
  for (const level of ['debug', 'info', 'warn', 'error']) {
    log[level] = (...args) => {
      const text = format(args);
      entries.push({ level, text, args });
      if (echo) console.log(`[${level}] ${text}`);
    };
  }
  return {
    log,
    entries,
    /** Texts logged at `level`. */
    of: (level) => entries.filter((e) => e.level === level).map((e) => e.text),
    /** Whether something matching `pattern` (string or RegExp) was logged (at `level`, if given). */
    has: (pattern, level) =>
      entries.some((e) => (!level || e.level === level) && (pattern instanceof RegExp ? pattern.test(e.text) : e.text.includes(pattern))),
    clear: () => {
      entries.length = 0;
    },
  };
}

const tempDirs = new Set();

function removeAtExit(dir) {
  if (!tempDirs.size) {
    process.once('exit', () => {
      for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
    });
  }
  tempDirs.add(dir);
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

/** Recursive merge of plain objects; arrays and other values replace. */
export function deepMerge(base, patch) {
  if (patch === undefined) return base;
  if (!isPlainObject(patch) || !isPlainObject(base)) return patch;
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) out[key] = isPlainObject(value) && isPlainObject(out[key]) ? deepMerge(out[key], value) : value;
  return out;
}

function applyOverrides(value, overrides) {
  const copy = structuredClone(value);
  if (typeof overrides === 'function') return overrides(copy) ?? copy;
  return deepMerge(copy, overrides);
}

/**
 * The real bot context (src/core/context.js) for tests:
 *  - config/layout: the shipped config/config.js + config/layout.js via loadSettings() (must be valid),
 *    copied and changed by `config` / `layout` (an object deep-merged in, or a function (copy) => copy);
 *  - store: a JSON store in a new os.tmpdir() folder (cleanup() stops saving; the folder is removed at exit);
 *  - log: recorded in `logs` (createLogCollector);
 *  - ctx.syncAll: like src/bot.js (each module's sync() in order, errors → strings, one run per guild at
 *    a time) over `modules`, unless `syncAll` replaces it; every call is counted in `syncAllCalls`;
 *  - ctx.guildId: `guildId` (default null = every guild is managed, whatever GUILD_ID says).
 *
 * @param {object} [opts]
 * @param {FakeClient} [opts.client]
 * @param {object|Function} [opts.config] (alias: configOverrides)
 * @param {object|Function} [opts.layout] (alias: layoutOverrides)
 * @param {object[]} [opts.modules] feature modules (ctx.modules; their sync() runs in ctx.syncAll)
 * @param {(guild) => Promise<string[]>} [opts.syncAll]
 * @param {boolean} [opts.init] call each module's init(ctx) (registers its listeners on the fake client)
 * @param {string|null} [opts.guildId]
 * @param {import('node:test').TestContext} [opts.t] registers cleanup() with t.after()
 */
export async function makeTestContext({
  client = createFakeClient(),
  config,
  layout,
  configOverrides = config,
  layoutOverrides = layout,
  modules = [],
  syncAll,
  init = false,
  guildId = null,
  t,
} = {}) {
  const read = async () => {
    const s = await loadSettings();
    return {
      config: applyOverrides(s.config, configOverrides),
      layout: applyOverrides(s.layout, layoutOverrides),
      warnings: s.warnings,
      errors: s.errors,
    };
  };
  const first = await read();
  if (first.errors.length) throw new Error(`fake-discord: the shipped settings are invalid:\n  - ${first.errors.join('\n  - ')}`);
  const state = {
    config: first.config,
    layout: first.layout,
    /** Like src/bot.js: re-read the files (re-applying the overrides); throw on errors, return warnings. */
    async reload() {
      const next = await read();
      if (next.errors.length) throw new Error(`Invalid settings:\n  - ${next.errors.join('\n  - ')}`);
      state.config = next.config;
      state.layout = next.layout;
      return next.warnings;
    },
  };

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbot-test-'));
  const store = createStore(path.join(dir, 'db.json'));
  const logs = createLogCollector();
  const ctx = createContext({ client, store, log: logs.log, state });
  ctx.guildId = guildId;
  ctx.modules = modules;

  const syncAllCalls = [];
  const queues = new Map();
  const runSyncAll = async (guild) => {
    const errors = [];
    for (const m of modules) {
      if (typeof m.sync !== 'function') continue;
      try {
        await m.sync(ctx, guild);
      } catch (err) {
        logs.log.error(`[${m.name}] sync failed in ${guild.name}:`, err);
        errors.push(`${m.name}: ${err.message}`);
      }
    }
    return errors;
  };
  ctx.syncAll = (guild) => {
    syncAllCalls.push(guild.id);
    if (syncAll) return syncAll(guild);
    const previous = queues.get(guild.id) ?? Promise.resolve();
    const run = previous.then(() => runSyncAll(guild));
    queues.set(guild.id, run.catch(() => {}));
    return run;
  };

  if (init) for (const m of modules) m.init?.(ctx);

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    store.flush();
    store.save = () => {}; // late saves from background work are dropped
    // The folder goes when the test process exits: a debounced save scheduled with real timers may still
    // fire after the test (a mocked clearTimeout cannot cancel it) and must find its folder.
    removeAtExit(dir);
  };
  t?.after(cleanup);
  return { ctx, client, store, state, logs, dir, syncAllCalls, cleanup };
}

/**
 * What src/bot.js's InteractionCreate router does (keep in sync with it): only cached, managed guilds;
 * chat input → handlers[commandName]; autocomplete; components/modals → components[customId prefix];
 * a throwing handler is logged and answered with COMMON.error (ephemeral).
 */
export async function routeInteraction(ctx, interaction, modules = ctx.modules) {
  const { COMMON, tr } = await import('../../src/core/i18n.js');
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
    if (interaction.isChatInputCommand()) await find('handlers', interaction.commandName)?.(ctx, interaction);
    else if (interaction.isAutocomplete()) {
      const handler = find('autocomplete', interaction.commandName);
      if (handler) await handler(ctx, interaction);
      else await interaction.respond([]);
    } else if (interaction.isMessageComponent() || interaction.isModalSubmit()) {
      await find('components', interaction.customId.split(':')[0])?.(ctx, interaction);
    }
  } catch (err) {
    ctx.log.error(`Interaction failed (${interaction.commandName ?? interaction.customId}):`, err);
    if (interaction.isAutocomplete()) {
      if (!interaction.responded) await interaction.respond([]).catch(() => {});
    } else if (interaction.isRepliable()) {
      await replyError(tr(COMMON, ctx.interactionLang(interaction), 'error'));
    }
  }
}

// ============================================================================ assertions helpers

/** Channels (not categories/threads, unless asked) that `who` (member or role) can see. */
export function visibleChannels(guild, who, { categories = false, threads = false } = {}) {
  return [...guild.channels.cache.values()].filter(
    (c) =>
      (categories || c.type !== ChannelType.GuildCategory) &&
      (threads || !c.isThread()) &&
      Boolean(c.permissionsFor(who)?.has(P.ViewChannel)),
  );
}

/** All text of a payload / message / embed / interaction response: content, embed titles, descriptions, fields, footers. */
export function textOf(x) {
  if (!x) return '';
  if (x instanceof FakeRepliableInteraction) return textOf(x.response);
  if (typeof x === 'string') return x;
  const parts = [];
  if (x.content) parts.push(x.content);
  for (const raw of x.embeds ?? []) {
    const e = raw?.data ?? toJSON(raw);
    for (const v of [e.author?.name, e.title, e.description, ...(e.fields ?? []).flatMap((f) => [f.name, f.value]), e.footer?.text]) {
      if (v) parts.push(v);
    }
  }
  return parts.join('\n');
}

// ============================================================================ bans, audit log, partials, seeded servers
// (Added for the automod / serverlog / wipe tests. Same rules as above: discord.js shapes, Discord's
// server-side behaviour, and "by hand" helpers that record no request.)

/**
 * discord.js GuildBan. A ban from `guild.bans.fetch()` carries its reason; the one in a guildBanAdd /
 * guildBanRemove event does not (the gateway does not send it), so it is `partial` (discord.js:
 * `partial` = no `reason` property).
 */
export class FakeGuildBan {
  constructor(guild, user, data = {}) {
    Object.defineProperty(this, 'client', { value: guild.client });
    this.guild = guild;
    this.user = user;
    if ('reason' in data) this.reason = data.reason ?? null;
  }

  get partial() {
    return !('reason' in this);
  }

  fetch(force = true) {
    return this.guild.bans.fetch({ user: this.user, force });
  }

  [custom]() {
    return `FakeGuildBan(${this.user?.tag ?? this.user?.id}${this.partial ? ', partial' : ''})`;
  }
}

/** A FakeUser for a user, member or id (an unknown id becomes a new cached user, like discord.js users._add). */
function userOf(guild, user) {
  if (user instanceof FakeGuildMember) return user.user;
  if (user instanceof FakeUser) return user;
  const id = String(user?.id ?? user);
  let found = guild.client.users.cache.get(id);
  if (!found) {
    found = new FakeUser(guild.client, { id });
    guild.client.users.cache.set(id, found);
  }
  return found;
}

/**
 * Discord writes an audit-log entry (what `guild.fetchAuditLogs()` returns), shaped like discord.js's
 * GuildAuditLogsEntry: `id`, `action` (AuditLogEvent), `actionType`, `targetType`, `targetId` / `target`,
 * `executorId` / `executor` (a User), `reason`, `changes`, `extra`, `createdTimestamp` (= the id's time).
 * The fake writes these itself for the bot's bans, unbans and kicks (executor = the bot, reason = the
 * audit-log reason sent); use this for everything else (e.g. an entry Discord writes late).
 * `target` / `executor`: users or members.
 */
export function addAuditLogEntry(guild, { action, target = null, targetId, executor = null, executorId, reason = null, createdTimestamp = Date.now(), changes = [], extra = null } = {}) {
  if (typeof action !== 'number') throw new Error('fake-discord: addAuditLogEntry needs an `action` (AuditLogEvent)');
  const targetUser = target instanceof FakeGuildMember ? target.user : target;
  const executorUser = executor ? userOf(guild, executor) : null;
  const id = snowflakeAt(createdTimestamp);
  const entry = {
    id,
    action,
    actionType: GuildAuditLogsEntry.actionType(action),
    targetType: GuildAuditLogsEntry.targetType(action),
    targetId: targetId ?? targetUser?.id ?? null,
    target: targetUser,
    executorId: executorId ?? executorUser?.id ?? null,
    executor: executorUser,
    reason: reason ?? null,
    changes,
    extra,
    createdTimestamp: timestampOf(id),
    createdAt: new Date(timestampOf(id)),
  };
  guild.fake.auditLog.push(entry);
  return entry;
}

/** @internal The entry Discord writes for a moderation request of the bot itself. */
function writeAuditEntry(guild, action, target, reason) {
  return addAuditLogEntry(guild, { action, target, executor: guild.client.user, reason: reason ?? null });
}

/**
 * Somebody banned `user` in Discord itself (a moderator in the app, another bot …), not through this bot:
 * the ban is stored, the member (if any) leaves the server, and Discord writes the audit-log entry
 * (`executor`, `reason`). No request is recorded. Returns the GuildBan of the guildBanAdd event (partial:
 * no reason) for `client.emitAsync(Events.GuildBanAdd, ban)`; with `{ events: true }` the fake emits
 * guildMemberRemove + guildBanAdd itself. `audit: false` = Discord has not written the entry yet.
 */
export function addBan(guild, user, { executor = null, reason = null, audit = true } = {}) {
  const u = userOf(guild, user);
  guild.bans.cache.set(u.id, new FakeGuildBan(guild, u, { reason }));
  const member = guild.members.cache.get(u.id);
  if (member) guild.members._removeMember(member);
  if (audit) addAuditLogEntry(guild, { action: AuditLogEvent.MemberBanAdd, target: u, executor, reason });
  const ban = new FakeGuildBan(guild, u);
  guild.client.dispatch(Events.GuildBanAdd, ban);
  return ban;
}

/** Somebody lifted the ban in Discord itself (no request); like addBan(). Returns the guildBanRemove GuildBan. */
export function removeBan(guild, user, { executor = null, reason = null, audit = true } = {}) {
  const u = userOf(guild, user);
  guild.bans.cache.delete(u.id);
  if (audit) addAuditLogEntry(guild, { action: AuditLogEvent.MemberBanRemove, target: u, executor, reason });
  const ban = new FakeGuildBan(guild, u);
  guild.client.dispatch(Events.GuildBanRemove, ban);
  return ban;
}

/**
 * The member left the server (no request). Returns the member the way discord.js passes it to
 * guildMemberRemove: the cached member, roles included; `guild.memberCount` is one lower. Emits
 * guildMemberRemove itself with `{ events: true }`.
 */
export function removeMember(member) {
  member.guild.members._removeMember(member);
  return member;
}

/**
 * Somebody changed the member's nickname in Discord (no request, no event; '' / null = reset).
 * Returns `{ oldMember, newMember }` for `client.emitAsync(Events.GuildMemberUpdate, oldMember, newMember)`.
 */
export function setMemberNickname(member, nickname) {
  const oldMember = member._clone();
  member.nickname = nickname || null;
  return { oldMember, newMember: member };
}

/**
 * What discord.js passes to messageDelete (and to messageUpdate as the old message) for a message it had
 * not cached (Partials.Message): only `id`, `channelId`, `guildId` (and so `createdTimestamp`) are known;
 * content, author, type, system … are null, embeds/attachments empty, `partial` is true. The message itself
 * stays where it is on "Discord": `fetch()` returns it (10008 Unknown Message once it was removed).
 */
export function partialMessage(message) {
  const clone = cloneObject(message);
  delete clone.member; // a createMessage({ member }) override: back to discord.js's getter (no author → null)
  Object.assign(clone, {
    type: null,
    system: null,
    content: null,
    author: null,
    pinned: null,
    tts: null,
    nonce: null,
    webhookId: null,
    applicationId: null,
    editedTimestamp: null,
    reference: null,
    poll: null,
    interactionMetadata: null,
    embeds: [],
    components: [],
    attachments: new Collection(),
    stickers: new Collection(),
    reactions: { cache: new Collection() },
    flags: new MessageFlagsBitField(0).freeze(),
    payload: null,
    allowedMentions: null,
    edits: [],
  });
  clone.mentions = buildMentions(clone);
  clone.pings = computePings('', null);
  return clone;
}

/**
 * The author edited their message in Discord (no request, no event). Returns `{ oldMessage, newMessage }`
 * the way discord.js passes them to messageUpdate: a copy from before, and the cached message after (new
 * text, `editedTimestamp`, mentions read again from the text). Only `embeds` (a link preview that loaded)
 * = an update whose text did not change, like Discord sends.
 */
export function editMessage(message, { content, embeds } = {}) {
  const oldMessage = cloneObject(message);
  if (content !== undefined) {
    message.content = content;
    message.editedTimestamp = Date.now();
  }
  if (embeds !== undefined) message.embeds = embeds.map((e) => new Embed(toJSON(e)));
  message.mentions = buildMentions(message);
  message.pings = computePings(message.content, null, message.reference?.authorId ?? null);
  return { oldMessage, newMessage: message };
}

/**
 * Somebody created an invite to this server in Discord (no request): `client.fetchInvite(code)` resolves
 * it to this guild. Default: a permanent invite to `channel` (default: the first text channel).
 */
export function addInvite(guild, { channel, code, inviter = null, maxAge = 0, maxUses = 0, temporary = false } = {}) {
  const target = channel ?? guild.channels.cache.find((c) => c.type === ChannelType.GuildText);
  const invite = new FakeInvite(guild, {
    code,
    channelId: guild.channels.resolveId(target),
    inviterId: inviter ? guild.client.users.resolveId(inviter) : null,
    maxAge,
    maxUses,
    temporary,
  });
  guild.invites.cache.set(invite.code, invite);
  return invite;
}

const PLAN_CHANNEL_TYPES = {
  text: ChannelType.GuildText,
  announcement: ChannelType.GuildAnnouncement,
  forum: ChannelType.GuildForum,
  voice: ChannelType.GuildVoice,
  stage: ChannelType.GuildStageVoice,
};
const PLAN_TYPE_FALLBACK = { announcement: 'text', forum: 'text', stage: 'voice' };
const permissionBits = (names = []) => names.reduce((bits, name) => bits | P[name], 0n);

/**
 * A server that looks set up, without running /setup (by hand: no request recorded). From the real plan
 * (`ctx.plan`): its four roles (admin > moderator > ru > en, below the bot), and the given layout channels
 * with their categories — plan names, types, topics and permission overwrites. Ids are stored the way /setup
 * stores them, so ctx.role / ctx.channel / ctx.category / ctx.channelKeyOf work. Community-only types keep
 * their type with `community: true` (the guild gets COMMUNITY), else they get /setup's fallback (text/voice).
 * `setUp: true` also marks /setup as done. Calling it again adds channels; existing keys are kept.
 *
 *   const { roles, channels } = seedLayout(ctx, guild, { channels: ['ru.chat', 'staff.serverlog'], setUp: true });
 *
 * @param {object} ctx makeTestContext().ctx
 * @param {FakeGuild} guild
 * @param {{ channels?: string[], setUp?: boolean, community?: boolean }} [opts] channels: layout keys
 * @returns {{ roles: Record<string, FakeRole>, channels: Record<string, FakeGuildChannel>, categories: Record<string, FakeCategoryChannel> }}
 */
export function seedLayout(ctx, guild, { channels = [], setUp = false, community = true } = {}) {
  const g = ctx.store.guild(guild.id);
  const { plan } = ctx;
  const out = { roles: {}, channels: {}, categories: {} };
  for (const def of plan.roles) {
    let role = g.roles[def.key] ? guild.roles.cache.get(g.roles[def.key]) : null;
    if (!role) {
      // Each new role goes to the bottom (raw position 1), so plan order ends up highest first.
      role = addRole(guild, {
        name: def.name,
        permissions: permissionBits(def.permissions),
        color: def.color ? resolveColor(def.color) : 0,
        hoist: def.hoist,
        mentionable: def.mentionable,
      });
      g.roles[def.key] = role.id;
    }
    out.roles[def.key] = role;
  }
  const ids = { everyone: guild.id, ...Object.fromEntries(Object.entries(out.roles).map(([key, role]) => [key, role.id])) };
  const overwrites = (list) =>
    list
      .filter((o) => ids[o.target])
      .map((o) => ({ id: ids[o.target], type: OverwriteType.Role, allow: permissionBits(o.allow), deny: permissionBits(o.deny) }));
  const category = (key) => {
    let cat = g.categories[key] ? guild.channels.cache.get(g.categories[key]) : null;
    if (!cat) {
      const def = plan.categories.find((c) => c.key === key);
      cat = addChannel(guild, { name: def.name, type: ChannelType.GuildCategory, permissionOverwrites: overwrites(def.overwrites) });
      g.categories[key] = cat.id;
    }
    out.categories[key] = cat;
    return cat;
  };
  for (const key of channels) {
    const def = plan.channels.find((c) => c.key === key);
    if (!def) throw new Error(`fake-discord: seedLayout: there is no channel "${key}" in the layout plan`);
    let ch = g.channels[key] ? guild.channels.cache.get(g.channels[key]) : null;
    if (!ch) {
      const needsCommunity = def.type in PLAN_TYPE_FALLBACK;
      if (needsCommunity && community && !guild.features.includes(GuildFeature.Community)) guild.features.push(GuildFeature.Community);
      const type = PLAN_CHANNEL_TYPES[needsCommunity && !community ? PLAN_TYPE_FALLBACK[def.type] : def.type];
      ch = addChannel(guild, {
        name: def.name,
        type,
        parent: category(def.categoryKey),
        topic: def.topic,
        userLimit: def.userLimit ?? undefined,
        permissionOverwrites: overwrites(def.overwrites),
      });
      g.channels[key] = ch.id;
    }
    out.channels[key] = ch;
  }
  if (setUp) g.setup = { done: true, at: Date.now(), community: guild.features.includes(GuildFeature.Community) };
  return out;
}
