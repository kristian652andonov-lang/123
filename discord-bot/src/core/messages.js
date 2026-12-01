/**
 * Persistent bot messages (panels, info posts) that are kept in sync with the config:
 * unchanged → nothing happens; changed → edited in place; deleted/moved → re-posted.
 *
 * Payload format used throughout the bot:
 *   { content?: string, embeds?: (EmbedBuilder|APIEmbed)[], components?: (ActionRowBuilder|APIActionRow)[],
 *     files?: { path: string, name: string }[], allowedMentions?: object }
 * Embeds may reference a file as `attachment://<name>`.
 */
import crypto from 'node:crypto';
import { AttachmentBuilder, RESTJSONErrorCodes } from 'discord.js';
import { fileHash } from './assets.js';
import { discordCode } from './util.js';

const json = (x) => (x && typeof x.toJSON === 'function' ? x.toJSON() : x);

/** Stable hash of payloads (including the bytes of attached files). */
export function payloadHash(payloads) {
  const norm = payloads.map((p) => ({
    content: p.content ?? null,
    embeds: (p.embeds ?? []).map(json),
    components: (p.components ?? []).map(json),
    files: (p.files ?? []).map((f) => ({ name: f.name, hash: fileHash(f.path) })),
  }));
  return crypto.createHash('sha1').update(JSON.stringify(norm)).digest('hex');
}

/** Convert our payload format into discord.js send/edit options. */
export function toDiscordPayload(p, { edit = false } = {}) {
  const out = {
    embeds: p.embeds ?? [],
    components: p.components ?? [],
    files: (p.files ?? []).map((f) => new AttachmentBuilder(f.path, { name: f.name })),
    allowedMentions: p.allowedMentions ?? { parse: [] },
  };
  if (edit) {
    out.content = p.content ? p.content : null;
    out.attachments = []; // drop old attachments; the new ones come from `files`
  } else if (p.content) {
    out.content = p.content;
  }
  return out;
}

const GONE = new Set([RESTJSONErrorCodes.UnknownMessage, RESTJSONErrorCodes.UnknownChannel]);

// Messages syncMessages deleted itself (id → time). src/bot.js reposts a tracked message when someone
// deletes it; the bot's own deletions (while replacing a post) must not trigger that, or a repost that
// keeps failing would loop every few seconds.
const OWN_DELETION_TTL_MS = 2 * 60 * 1000;
const ownDeletions = new Map();

function markOwnDeletion(id) {
  const now = Date.now();
  for (const [key, at] of ownDeletions) if (now - at > OWN_DELETION_TTL_MS) ownDeletions.delete(key);
  ownDeletions.set(id, now);
}

/** True when `messageId` was deleted by syncMessages itself in the last two minutes. */
export function deletedBySync(messageId) {
  const at = ownDeletions.get(messageId);
  return at !== undefined && Date.now() - at <= OWN_DELETION_TTL_MS;
}

/** Delete our own message (marked first, so the deletion event is recognised). Never throws. */
async function deleteOwn(message) {
  markOwnDeletion(message.id);
  await message.delete().catch(() => {});
}

async function fetchOrNull(channel, id) {
  try {
    return await channel.messages.fetch(id);
  } catch (err) {
    if (GONE.has(discordCode(err))) return null;
    throw err; // network / permission problem: don't risk duplicate posts
  }
}

/**
 * Make `channel` contain exactly `payloads` (in order) for record `key`.
 * @param {object} ctx
 * @param {import('discord.js').Guild} guild
 * @param {string} key unique record key, e.g. 'panel:language', 'content:ru.info'
 * @param {import('discord.js').GuildTextBasedChannel} channel
 * @param {object[]} payloads see the format above (empty array → remove the messages)
 * @param {{ force?: boolean }} [opts] force = edit even if unchanged
 * @returns {Promise<{ status: 'unchanged'|'edited'|'posted'|'removed', messages: import('discord.js').Message[] }>}
 */
export async function syncMessages(ctx, guild, key, channel, payloads, { force = false } = {}) {
  const g = ctx.store.guild(guild.id);
  const rec = g.messages[key];
  const hash = payloadHash(payloads);

  const existing = [];
  if (rec && rec.channelId === channel.id) {
    for (const id of rec.messageIds ?? []) existing.push(await fetchOrNull(channel, id));
  } else if (rec) {
    // The record points to another channel (channel re-created or moved): clean up there.
    const old = guild.channels.cache.get(rec.channelId);
    if (old?.isTextBased()) {
      for (const id of rec.messageIds ?? []) {
        markOwnDeletion(id);
        await old.messages.delete(id).catch(() => {});
      }
    }
  }

  if (!payloads.length) {
    for (const m of existing) if (m) await deleteOwn(m);
    delete g.messages[key];
    ctx.store.save();
    return { status: 'removed', messages: [] };
  }

  const allPresent = existing.length === payloads.length && existing.every(Boolean);
  if (allPresent && rec.hash === hash && !force) return { status: 'unchanged', messages: existing };

  if (allPresent) {
    for (let i = 0; i < payloads.length; i++) {
      existing[i] = await existing[i].edit(toDiscordPayload(payloads[i], { edit: true }));
    }
    g.messages[key] = { channelId: channel.id, messageIds: existing.map((m) => m.id), hash };
    ctx.store.save();
    return { status: 'edited', messages: existing };
  }

  for (const m of existing) if (m) await deleteOwn(m);
  // Record every message as soon as it is sent: if a later send fails, the next sync still knows
  // (and deletes) the parts that were posted, instead of leaving orphaned duplicates behind.
  const record = { channelId: channel.id, messageIds: [], hash: `partial:${hash}` };
  g.messages[key] = record;
  ctx.store.save();
  const sent = [];
  for (const p of payloads) {
    const message = await channel.send(toDiscordPayload(p));
    sent.push(message);
    record.messageIds.push(message.id);
    ctx.store.save();
  }
  record.hash = hash;
  ctx.store.save();
  return { status: 'posted', messages: sent };
}

/** Send a message that deletes itself after `ms` milliseconds. Never throws. */
export async function sendTemporary(channel, payload, ms = 8000) {
  try {
    const msg = await channel.send({ allowedMentions: { parse: ['users'] }, ...payload });
    setTimeout(() => msg.delete().catch(() => {}), ms).unref?.();
    return msg;
  } catch {
    return null;
  }
}

/** DM a user. Returns true if delivered (closed DMs are normal and return false). */
export async function safeDM(user, payload) {
  try {
    await user.send(payload);
    return true;
  } catch {
    return false;
  }
}
