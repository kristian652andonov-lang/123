/**
 * Join-to-create voice channels.
 *
 * Joining a hub (layout voice channels with tempVoiceHub: true, e.g. "➕ Create a channel") creates
 * a personal voice channel named after the member (config.tempVoice.name, e.g. "🔊│Alex") in the
 * hub's category and moves the member into it. The channel copies the category's permissions, so
 * it stays inside that language's section, and its owner may rename it, set a user limit and move
 * people (Manage Channels / Move Members on that channel only). Who may see and join it comes only
 * from the category's (language role) permissions — the owner's own overwrite grants neither — so
 * an owner who switches language loses it like the rest of that section. It is deleted once it is empty.
 *
 * A member who still owns a channel in that section is moved back into it instead of getting a
 * second one. A member gets at most one new channel every 10 seconds: joining the hub during that
 * time does nothing (they stay in the hub and can simply join it again a bit later).
 *
 * Store, g.tempVoice[channelId] = { ownerId, createdAt }. Channels left over from before a restart
 * are cleaned up on start-up; records of channels deleted by hand are dropped on channelDelete.
 * A record is never dropped while Discord has not sent the server (guild.available = false): its
 * channels are unknown then, not deleted.
 */
import { ChannelType, Events, OverwriteType, PermissionFlagsBits, RESTJSONErrorCodes } from 'discord.js';
import { LANGS, pickLang, tr } from '../core/i18n.js';
import { discordCode } from '../core/util.js';

/** Minimum time between two new channels of the same member. */
const COOLDOWN_MS = 10_000;
/** How long a channel someone was just moved into is protected from "is it empty?" (see `arriving`). */
const ARRIVAL_GRACE_MS = 5_000;
/** Discord's limit for channel names. */
const MAX_NAME = 100;
const DEFAULT_NAME = '🔊│{username}';
/**
 * What the owner may do in their own channel, on top of the category's permissions. Not View Channel
 * or Connect: a member overwrite beats the role overwrites, so the owner would keep seeing and joining
 * the channel after switching to the other language (seeing and joining come from the language role).
 */
const OWNER_PERMISSIONS =
  PermissionFlagsBits.ManageChannels |
  PermissionFlagsBits.MoveMembers |
  PermissionFlagsBits.Speak |
  PermissionFlagsBits.Stream;
/** Move failures meaning "the member is no longer in voice / on the server": normal, not logged. */
const MEMBER_GONE = new Set([RESTJSONErrorCodes.TargetUserIsNotConnectedToVoice, RESTJSONErrorCodes.UnknownMember]);
/** Expected reasons why a channel cannot be created (logged as a warning, without a stack trace). */
const CREATE_ERRORS = new Set([
  RESTJSONErrorCodes.MissingPermissions,
  RESTJSONErrorCodes.MissingAccess,
  RESTJSONErrorCodes.MaximumNumberOfGuildChannelsReached,
]);

/** Discord refuses a 51st channel in a category: "Invalid Form Body … CHANNEL_PARENT_MAX_CHANNELS". */
function isCategoryFull(err) {
  return (
    discordCode(err) === RESTJSONErrorCodes.InvalidFormBodyOrContentType &&
    /CHANNEL_PARENT_MAX_CHANNELS/.test(err.message)
  );
}

// Audit-log reasons (config.staffLanguage). Members never see any other text of this module:
// the channel name comes from config.tempVoice.name.
const S = {
  en: {
    reasonCreate: 'Join-to-create: personal voice channel of {tag}',
    reasonEmpty: 'Join-to-create: the voice channel is empty',
  },
  ru: {
    reasonCreate: 'Создание каналов: личный голосовой канал {tag}',
    reasonEmpty: 'Создание каналов: голосовой канал опустел',
  },
};

/** userId → when their last channel was created (entries are dropped once the cooldown is over). */
const lastCreated = new Map();
/** Members whose hub join is being handled: a second join meanwhile (quick double join) is ignored. */
const busy = new Set();
/**
 * channelId → number of members being moved into it. Discord reports a member inside a channel only
 * a moment after the move, so until then (plus ARRIVAL_GRACE_MS) the channel may look empty: it is
 * not deleted meanwhile, and is checked again afterwards.
 */
const arriving = new Map();

const staffLang = (ctx) => ctx.config.staffLanguage ?? 'en';

/** Hub channels of `guild`: channel id → { channel, lang } (lang = prefix of the layout key, 'ru.voicehub'). */
function hubsOf(ctx, guild) {
  const hubs = new Map();
  for (const key of ctx.plan.hubs) {
    const channel = ctx.channel(guild, key);
    if (channel?.type !== ChannelType.GuildVoice) continue;
    const prefix = key.split('.')[0];
    hubs.set(channel.id, { channel, lang: LANGS.includes(prefix) ? prefix : 'en' });
  }
  return hubs;
}

/** Number of members in voice channel `channelId`, from the voice states (cached for every member in voice). */
function occupants(guild, channelId) {
  let count = 0;
  for (const state of guild.voiceStates.cache.values()) if (state.channelId === channelId) count++;
  return count;
}

/** `text` cut to at most `max` UTF-16 units, without splitting a character in two. */
function clip(text, max) {
  let out = '';
  for (const char of String(text)) {
    if (out.length + char.length > max) break;
    out += char;
  }
  return out;
}

/** Name of a new channel: config.tempVoice.name with {username}, at most 100 characters in total. */
function channelName(ctx, member, lang) {
  const template = String(pickLang(ctx.config.tempVoice?.name, lang) || DEFAULT_NAME);
  // The member's name is shortened so that the rest of the template always fits.
  const room = Math.max(0, MAX_NAME - template.replace('{username}', '').length);
  const name = clip(template.split('{username}').join(clip(member.displayName, room)), MAX_NAME).trim();
  return name || clip(member.user.username, MAX_NAME);
}

/** True if `userId` got a new channel less than COOLDOWN_MS ago. Also forgets older entries. */
function onCooldown(userId, now) {
  for (const [id, at] of lastCreated) {
    if (now - at >= COOLDOWN_MS) lastCreated.delete(id);
  }
  return lastCreated.has(userId);
}

/** The member's existing temporary channel in the category `parentId`, or null. */
function ownChannel(ctx, guild, userId, parentId) {
  for (const [id, record] of Object.entries(ctx.store.guild(guild.id).tempVoice)) {
    if (record?.ownerId !== userId) continue;
    const channel = guild.channels.cache.get(id);
    if (channel && channel.parentId === parentId) return channel;
  }
  return null;
}

/**
 * Delete a temporary channel and forget it. Never throws.
 * @returns {Promise<boolean>} false if Discord refused (the channel stays on record and is retried later)
 */
async function deleteTempChannel(ctx, guild, channelId) {
  const g = ctx.store.guild(guild.id);
  const record = g.tempVoice[channelId];
  const channel = guild.channels.cache.get(channelId);
  // Discord has not sent the server (outage): the channel is unknown, not gone. Keep it on record.
  if (!channel && !guild.available) return false;
  // Forgotten first, so that its owner re-joining the hub meanwhile is not sent into it.
  delete g.tempVoice[channelId];
  ctx.store.save();
  if (!channel) return true;
  try {
    await channel.delete(tr(S, staffLang(ctx), 'reasonEmpty'));
    return true;
  } catch (err) {
    if (discordCode(err) === RESTJSONErrorCodes.UnknownChannel) return true;
    ctx.log.warn(`[tempvoice] Could not delete the voice channel "${channel.name}" in "${guild.name}": ${err.message}`);
    // Back on record: retried when the next member leaves it, or on the next start.
    if (record && !g.tempVoice[channelId]) {
      g.tempVoice[channelId] = record;
      ctx.store.save();
    }
    return false;
  }
}

/** Delete temporary channel `channelId` if nobody is in it and nobody is being moved in. */
async function deleteIfEmpty(ctx, guild, channelId) {
  if (!ctx.store.guild(guild.id).tempVoice[channelId] || arriving.has(channelId)) return;
  if (occupants(guild, channelId) > 0) return;
  await deleteTempChannel(ctx, guild, channelId);
}

/**
 * Move `member` into `channel`. The channel is protected from deletion while that happens (and for
 * ARRIVAL_GRACE_MS after), then checked again.
 * @returns {Promise<boolean>} false if the member could not be moved (e.g. they left voice meanwhile)
 */
async function moveInto(ctx, member, channel) {
  arriving.set(channel.id, (arriving.get(channel.id) ?? 0) + 1);
  try {
    await member.voice.setChannel(channel);
    return true;
  } catch (err) {
    if (!MEMBER_GONE.has(discordCode(err))) {
      ctx.log.warn(`[tempvoice] Could not move ${member.user.tag} into "${channel.name}": ${err.message}`);
    }
    return false;
  } finally {
    setTimeout(() => {
      const left = (arriving.get(channel.id) ?? 1) - 1;
      if (left > 0) {
        arriving.set(channel.id, left);
        return;
      }
      arriving.delete(channel.id);
      deleteIfEmpty(ctx, member.guild, channel.id).catch((err) => ctx.log.error('[tempvoice] Clean-up failed:', err));
    }, ARRIVAL_GRACE_MS).unref();
  }
}

/** Create the member's channel in the hub's category (copying the category's permissions). */
async function createChannel(ctx, member, hub) {
  const { guild } = member;
  const parent = hub.channel.parent;
  // Who may see / join: the same as in the rest of the section (the hub's own permissions without a category).
  const overwrites = new Map();
  for (const o of (parent ?? hub.channel).permissionOverwrites.cache.values()) {
    overwrites.set(o.id, { id: o.id, type: o.type, allow: o.allow.bitfield, deny: o.deny.bitfield });
  }
  const own = overwrites.get(member.id);
  overwrites.set(member.id, {
    id: member.id,
    type: OverwriteType.Member,
    allow: (own?.allow ?? 0n) | OWNER_PERMISSIONS,
    deny: (own?.deny ?? 0n) & ~OWNER_PERMISSIONS,
  });

  const limit = ctx.config.tempVoice?.userLimit;
  const channel = await guild.channels.create({
    name: channelName(ctx, member, hub.lang),
    type: ChannelType.GuildVoice,
    parent: parent?.id ?? null,
    permissionOverwrites: [...overwrites.values()],
    userLimit: Number.isInteger(limit) && limit > 0 ? Math.min(limit, 99) : 0, // 0 = no limit
    reason: tr(S, staffLang(ctx), 'reasonCreate', { tag: member.user.tag }),
  });
  ctx.store.guild(guild.id).tempVoice[channel.id] = { ownerId: member.id, createdAt: Date.now() };
  ctx.store.save();
  return channel;
}

/** `member` joined `hub`: move them to their own channel, creating it if needed. */
async function onHubJoin(ctx, member, hub) {
  if (busy.has(member.id)) return;
  busy.add(member.id);
  try {
    const { guild } = member;
    // Only if they are still in the hub: someone who has moved on meanwhile is not pulled back.
    const stillInHub = () => member.voice.channelId === hub.channel.id;

    const own = ownChannel(ctx, guild, member.id, hub.channel.parentId);
    if (own) {
      if (stillInHub()) await moveInto(ctx, member, own);
      return;
    }

    const now = Date.now();
    if (onCooldown(member.id, now)) return;
    lastCreated.set(member.id, now);

    let channel;
    try {
      channel = await createChannel(ctx, member, hub);
    } catch (err) {
      if (!CREATE_ERRORS.has(discordCode(err)) && !isCategoryFull(err)) throw err;
      ctx.log.warn(`[tempvoice] Could not create a voice channel for ${member.user.tag} in "${guild.name}": ${err.message}`);
      return;
    }
    const moved = stillInHub() && (await moveInto(ctx, member, channel));
    if (!moved) await deleteTempChannel(ctx, guild, channel.id);
  } finally {
    busy.delete(member.id);
  }
}

async function onVoiceStateUpdate(ctx, oldState, newState) {
  const { guild } = newState;
  // Same channel: only mute / deafen / stream changed.
  if (!ctx.isManagedGuild(guild) || oldState.channelId === newState.channelId) return;

  // Left (or moved out of) a temporary channel: delete it if that was the last member. Handled
  // before the join below, so that an owner moving from their empty channel into the hub gets a
  // fresh channel instead of being sent back into one that is being deleted.
  if (oldState.channelId && ctx.store.guild(guild.id).tempVoice[oldState.channelId]) {
    await deleteIfEmpty(ctx, guild, oldState.channelId);
  }

  if (!newState.channelId || !ctx.config.tempVoice?.enabled) return;
  const hub = hubsOf(ctx, guild).get(newState.channelId);
  const { member } = newState;
  if (hub && member && !member.user.bot) await onHubJoin(ctx, member, hub);
}

export default {
  name: 'tempvoice',

  init(ctx) {
    ctx.client.on(Events.VoiceStateUpdate, async (oldState, newState) => {
      try {
        await onVoiceStateUpdate(ctx, oldState, newState);
      } catch (err) {
        ctx.log.error('[tempvoice] voiceStateUpdate handler failed:', err);
      }
    });

    // A temporary channel deleted by hand (or by its owner): forget it.
    ctx.client.on(Events.ChannelDelete, (channel) => {
      try {
        if (channel.isDMBased() || !ctx.isManagedGuild(channel.guild)) return;
        const g = ctx.store.guild(channel.guild.id);
        if (!g.tempVoice[channel.id]) return;
        delete g.tempVoice[channel.id];
        ctx.store.save();
      } catch (err) {
        ctx.log.error('[tempvoice] channelDelete handler failed:', err);
      }
    });
  },

  /** Channels left over from before the restart: forget the deleted ones, delete the empty ones. */
  async onReady(ctx, guild) {
    // Discord has not sent the server yet (outage): no channels or voice states are loaded, so every
    // channel would look deleted or empty. src/bot.js calls onReady again once the server is available.
    if (!guild.available) return;
    const g = ctx.store.guild(guild.id);
    let cleaned = 0;
    for (const id of Object.keys(g.tempVoice)) {
      if (!guild.channels.cache.has(id)) {
        delete g.tempVoice[id];
        ctx.store.save();
        cleaned++;
      } else if (occupants(guild, id) === 0 && (await deleteTempChannel(ctx, guild, id))) {
        cleaned++;
      }
    }
    if (cleaned) {
      ctx.log.info(`[tempvoice] "${guild.name}": cleaned up ${cleaned} temporary voice channel(s) from before the restart.`);
    }
  },
};
