import path from 'node:path';
import { Client, Events, GatewayIntentBits, MessageFlags, Partials } from 'discord.js';
import { PATHS } from './core/paths.js';
import { log } from './core/logger.js';
import { createStore } from './core/store.js';
import { createContext } from './core/context.js';
import { loadSettings } from './core/loader.js';
import { COMMON, tr } from './core/i18n.js';
import { MODULES } from './features/index.js';
import { deletedBySync } from './core/messages.js';

/**
 * Exit codes (start.bat relies on them):
 *   2 = needs a human (bad settings, missing/invalid token, intents off) → start.bat waits for a key
 *   1 = anything else (network down, crash)                              → start.bat restarts by itself
 */
const EXIT_NEEDS_FIX = 2;
const EXIT_RETRY = 1;

// ----------------------------------------------------------------------------- settings
const state = {
  config: null,
  layout: null,
  /** Load + validate settings; returns the warnings (throws on errors, keeping the old settings). */
  async reload() {
    const s = await loadSettings();
    for (const w of s.warnings) log.warn(w);
    if (s.errors.length) throw new Error(`Invalid settings:\n  - ${s.errors.join('\n  - ')}`);
    state.config = s.config;
    state.layout = s.layout;
    return s.warnings;
  },
};

try {
  await state.reload();
} catch (err) {
  log.error(err.message);
  if (err instanceof SyntaxError || err?.name === 'SyntaxError') {
    // Node does not say WHERE a syntax error in an ES module is; `node --check` does.
    log.error('There is a typing mistake in a settings file. To see the exact line, run:');
    log.error('  node --check config/config.js');
    log.error('  node --check config/layout.js');
  }
  log.error('Fix config/config.js or config/layout.js and start the bot again.');
  process.exit(EXIT_NEEDS_FIX);
}

const token = process.env.DISCORD_TOKEN?.trim();
if (!token) {
  log.error('DISCORD_TOKEN is missing. Copy .env.example to .env and paste your bot token into it.');
  process.exit(EXIT_NEEDS_FIX);
}

// ----------------------------------------------------------------------------- client
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers, // privileged: "Server Members Intent"
    GatewayIntentBits.GuildModeration,
    GatewayIntentBits.GuildExpressions,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent, // privileged: "Message Content Intent"
  ],
  partials: [Partials.Message, Partials.Channel, Partials.GuildMember, Partials.User],
  allowedMentions: { parse: ['users'], repliedUser: false },
  rest: {
    // Big uploads (ticket files, banners) from a home connection need more than the default 15 s.
    timeout: 60_000,
    // Discord allows only 2 name/topic changes per channel per 10 minutes. Instead of silently
    // sleeping for up to 10 minutes (freezing /setup), such requests fail with a RateLimitError
    // that the caller turns into a "try again later" warning.
    rejectOnRateLimit: (data) => data.sublimitTimeout > 30_000,
  },
});

const store = createStore(path.join(PATHS.data, 'db.json'));
const ctx = createContext({ client, store, log, state });
ctx.modules = MODULES;

async function runSyncAll(guild) {
  // The first server that is fully set up becomes the bot's home server (unless GUILD_ID is set):
  // from then on, copies of the bot added to other servers stay inert.
  if (ctx.isSetUp(guild)) ctx.pinHomeGuild(guild);
  const errors = [];
  for (const m of MODULES) {
    if (typeof m.sync !== 'function') continue;
    try {
      await m.sync(ctx, guild);
    } catch (err) {
      log.error(`[${m.name}] sync failed in ${guild.name}:`, err);
      errors.push(`${m.name}: ${err.message}`);
    }
  }
  return errors;
}

// Syncs of the same guild run one after another (startup, /setup and /refresh can overlap):
// two overlapping syncs of the same message record could otherwise post it twice.
const syncQueues = new Map();
ctx.syncAll = (guild) => {
  const previous = syncQueues.get(guild.id) ?? Promise.resolve();
  const run = previous.then(() => runSyncAll(guild));
  const tail = run.catch(() => {});
  syncQueues.set(guild.id, tail);
  tail.then(() => {
    if (syncQueues.get(guild.id) === tail) syncQueues.delete(guild.id);
  });
  return run;
};

// ----------------------------------------------------------------------------- commands & handlers
const commandHandlers = new Map();
const autocompleteHandlers = new Map();
const componentHandlers = new Map();
const commandJSON = [];

for (const m of MODULES) {
  for (const builder of m.commands ?? []) {
    const data = typeof builder.toJSON === 'function' ? builder.toJSON() : builder;
    if (commandJSON.some((c) => c.name === data.name)) throw new Error(`Duplicate command /${data.name} (${m.name})`);
    commandJSON.push(data);
  }
  for (const [name, fn] of Object.entries(m.handlers ?? {})) commandHandlers.set(name, fn);
  for (const [name, fn] of Object.entries(m.autocomplete ?? {})) autocompleteHandlers.set(name, fn);
  for (const [prefix, fn] of Object.entries(m.components ?? {})) {
    if (componentHandlers.has(prefix)) throw new Error(`Duplicate component prefix "${prefix}" (${m.name})`);
    componentHandlers.set(prefix, fn);
  }
}
for (const c of commandJSON) {
  if (!commandHandlers.has(c.name)) log.warn(`Command /${c.name} has no handler.`);
}

for (const m of MODULES) {
  try {
    m.init?.(ctx);
  } catch (err) {
    log.error(`[${m.name}] init failed:`, err);
  }
}

async function replyError(interaction, text) {
  const payload = { content: text, flags: MessageFlags.Ephemeral };
  try {
    if (interaction.deferred || interaction.replied) await interaction.followUp(payload);
    else await interaction.reply(payload);
  } catch {
    /* interaction expired */
  }
}

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.inCachedGuild() || !ctx.isManagedGuild(interaction.guild)) {
    if (interaction.isRepliable()) await replyError(interaction, tr(COMMON, ctx.interactionLang(interaction), 'wrongGuild'));
    return;
  }
  try {
    if (interaction.isChatInputCommand()) {
      const handler = commandHandlers.get(interaction.commandName);
      if (handler) await handler(ctx, interaction);
    } else if (interaction.isAutocomplete()) {
      const handler = autocompleteHandlers.get(interaction.commandName);
      if (handler) await handler(ctx, interaction);
      else await interaction.respond([]);
    } else if (interaction.isMessageComponent() || interaction.isModalSubmit()) {
      const prefix = interaction.customId.split(':')[0];
      const handler = componentHandlers.get(prefix);
      if (handler) await handler(ctx, interaction);
    }
  } catch (err) {
    log.error(`Interaction failed (${interaction.isChatInputCommand() ? `/${interaction.commandName}` : interaction.customId ?? interaction.type}):`, err);
    if (interaction.isAutocomplete()) {
      if (!interaction.responded) await interaction.respond([]).catch(() => {});
    } else if (interaction.isRepliable()) {
      await replyError(interaction, tr(COMMON, ctx.interactionLang(interaction), 'error'));
    }
  }
});

// ----------------------------------------------------------------------------- guild lifecycle
async function prepareGuild(guild) {
  if (!guild.available) {
    // Discord outage: the guild's channels/roles are not loaded. Running the modules now would
    // treat every stored channel as deleted. GuildAvailable (below) prepares it later.
    log.warn(`Server ${guild.id} is temporarily unavailable — it will be prepared as soon as Discord sends it.`);
    return;
  }
  if (!ctx.isManagedGuild(guild)) {
    const home = ctx.guildId ?? store.data.meta.homeGuildId;
    log.warn(
      `The bot is also in server "${guild.name}" (${guild.id}), but it only works in its home server ${home}. ` +
        'Remove it from that server (and turn off "Public Bot" in the Developer Portal so nobody else can add it).',
    );
    // Remove slash commands that may have been registered there before the home server was known.
    await guild.commands.set([]).catch(() => {});
    return;
  }
  try {
    await guild.commands.set(commandJSON);
    log.info(`Registered ${commandJSON.length} slash commands in "${guild.name}".`);
  } catch (err) {
    log.error(`Could not register slash commands in "${guild.name}":`, err);
  }
  for (const m of MODULES) {
    try {
      await m.onReady?.(ctx, guild);
    } catch (err) {
      log.error(`[${m.name}] onReady failed in ${guild.name}:`, err);
    }
  }
  if (ctx.isSetUp(guild)) {
    await ctx.syncAll(guild);
  } else {
    log.info(`"${guild.name}" is not set up yet → run /setup in that server (as the owner or an admin).`);
  }
}

client.once(Events.ClientReady, async (c) => {
  log.info(`Logged in as ${c.user.tag}.`);
  const invite = `https://discord.com/oauth2/authorize?client_id=${c.user.id}&scope=bot%20applications.commands&permissions=8`;
  if (!c.guilds.cache.size) log.warn(`The bot is not in any server yet. Invite it with:\n  ${invite}`);
  else log.info(`Invite link (if you need it again): ${invite}`);
  for (const guild of c.guilds.cache.values()) await prepareGuild(guild);
  log.info('Ready.');
});

client.on(Events.GuildCreate, (guild) => {
  log.info(`Added to server "${guild.name}".`);
  prepareGuild(guild).catch((err) => log.error(err));
});

// A server that was unavailable at startup (or during an outage) is ready now.
client.on(Events.GuildAvailable, (guild) => {
  // At startup discord.js emits this for EVERY guild before ClientReady; those are prepared by ClientReady.
  if (!client.isReady()) return;
  log.info(`Server "${guild.name}" is available again.`);
  prepareGuild(guild).catch((err) => log.error(err));
});

// If someone deletes one of the bot's persistent messages (language panel, ticket panel, info
// post…), put it back shortly — otherwise e.g. new members would find no language buttons until
// an admin ran /refresh. Debounced per server; syncMessages only reposts what is really missing.
const resyncTimers = new Map();
function isTrackedMessage(guild, messageId) {
  const records = store.guild(guild.id).messages;
  return Object.values(records).some((r) => r.messageIds?.includes(messageId));
}
function scheduleResync(guild) {
  if (resyncTimers.has(guild.id)) return;
  const timer = setTimeout(() => {
    resyncTimers.delete(guild.id);
    if (ctx.isSetUp(guild)) ctx.syncAll(guild).catch((err) => log.error(err));
  }, 5000);
  timer.unref?.();
  resyncTimers.set(guild.id, timer);
}
client.on(Events.MessageDelete, (message) => {
  if (!message.guild || !ctx.isManagedGuild(message.guild) || deletedBySync(message.id)) return;
  if (isTrackedMessage(message.guild, message.id)) {
    scheduleResync(message.guild);
  }
});
client.on(Events.MessageBulkDelete, (messages, channel) => {
  const guild = channel?.guild;
  if (!guild || !ctx.isManagedGuild(guild)) return;
  if ([...messages.keys()].some((id) => !deletedBySync(id) && isTrackedMessage(guild, id))) {
    scheduleResync(guild);
  }
});

client.on(Events.Error, (err) => log.error('Client error:', err));
client.on(Events.Warn, (msg) => log.warn(msg));
process.on('unhandledRejection', (err) => log.error('Unhandled promise rejection:', err));

// ----------------------------------------------------------------------------- shutdown
let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log.info(`${signal} received, shutting down…`);
  store.flush();
  await client.destroy().catch(() => {});
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
// Windows: closing the console window sends SIGHUP, Ctrl+Break sends SIGBREAK.
process.on('SIGHUP', () => shutdown('SIGHUP'));
process.on('SIGBREAK', () => shutdown('SIGBREAK'));
// Last resort for any other exit: write changes that are still waiting in the save debounce.
process.on('exit', () => store.flush({ onlyIfPending: true }));

// ----------------------------------------------------------------------------- login
try {
  await client.login(token);
} catch (err) {
  let code = EXIT_RETRY;
  if (err.code === 'TokenInvalid') {
    log.error('Discord rejected the token. Copy a fresh one from the Developer Portal (Bot → Reset Token) into .env.');
    code = EXIT_NEEDS_FIX;
  } else if (err.code === 'DisallowedIntents' || /disallowed intents/i.test(err.message)) {
    log.error(
      'Discord refused the privileged intents. In the Developer Portal → your app → Bot, enable\n' +
        '  • SERVER MEMBERS INTENT\n  • MESSAGE CONTENT INTENT\nthen start the bot again.',
    );
    code = EXIT_NEEDS_FIX;
  } else if (['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'].includes(err.code ?? err.cause?.code)) {
    log.error(`Could not reach Discord (${err.code ?? err.cause?.code}). Check the internet connection, VPN or firewall.`);
  } else {
    log.error('Login failed:', err);
  }
  store.flush();
  process.exit(code);
}
