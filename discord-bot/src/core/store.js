import fs from 'node:fs';
import path from 'node:path';
import { log } from './logger.js';

/**
 * Per-guild persistent state. Every field is documented here; modules mutate the
 * object returned by store.guild(id) and then call store.save().
 */
export function defaultGuildState() {
  return {
    /** Result of the last /setup. */
    setup: { done: false, at: null, community: false },
    /** Role key ('admin' | 'moderator' | 'ru' | 'en') → role id. */
    roles: {},
    /** Category key ('gate', 'ru.information', 'staff', 'tickets', …) → channel id. */
    categories: {},
    /** Channel key ('gate.language', 'ru.rules', 'en.voicehub', 'staff.modlog', …) → channel id. */
    channels: {},
    /** Synced bot messages: record key → { channelId, messageIds: string[], hash }. */
    messages: {},
    /** Code of the permanent invite created by /setup (or null). */
    invite: null,
    /** Custom emojis uploaded from assets/emojis: name → { id, animated }. */
    emojis: {},
    /** Moderation cases (see features/moderation/cases.js). */
    cases: [],
    nextCase: 1,
    /** Temporary bans: userId → { until: epochMs, caseId }. */
    tempbans: {},
    /** Tickets: next number + open tickets by channel id → { userId, number, lang, createdAt, subject, claimedBy? }. */
    tickets: { next: 1, open: {} },
    /** Join-to-create voice channels: channelId → { ownerId, createdAt }. */
    tempVoice: {},
    /** Members already welcomed: userId → ['ru', 'en']. */
    welcomed: {},
    /**
     * Misc values: iconHash (server icon file hash, setup), channelNames ({ channelId → { wanted, actual } },
     * setup's memo of how Discord stored a layout name), locks ({ channelId → { roles: [roleId] } }, /lock).
     */
    meta: {},
  };
}

function migrateGuild(state) {
  const base = defaultGuildState();
  const merged = { ...base, ...state };
  for (const key of Object.keys(base)) {
    const b = base[key];
    if (b && typeof b === 'object' && !Array.isArray(b)) {
      merged[key] = { ...b, ...(state?.[key] ?? {}) };
    } else if (Array.isArray(b) && !Array.isArray(merged[key])) {
      merged[key] = [];
    }
  }
  return merged;
}

/**
 * JSON file store with debounced, atomic writes (temp file + rename).
 * @param {string} file absolute path of the JSON file
 */
export function createStore(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let data = { version: 1, meta: {}, guilds: {} };
  if (fs.existsSync(file)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
      data = { version: 1, meta: {}, guilds: {}, ...parsed };
      for (const id of Object.keys(data.guilds)) data.guilds[id] = migrateGuild(data.guilds[id]);
    } catch (err) {
      const backup = `${file}.corrupt-${Date.now()}`;
      log.error(`Could not read ${file} (${err.message}). Moved it to ${backup} and started fresh.`);
      try {
        fs.renameSync(file, backup);
      } catch {
        /* ignore */
      }
    }
  }

  let timer = null;

  function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const json = JSON.stringify(data, null, 2);
    const tmp = `${file}.tmp`;
    try {
      fs.writeFileSync(tmp, json, 'utf8');
      fs.renameSync(tmp, file);
    } catch (err) {
      // Rename can fail on Windows if another program holds the file; fall back to a direct write.
      try {
        fs.writeFileSync(file, json, 'utf8');
      } catch (err2) {
        log.error('Failed to save data file:', err2);
      }
      log.debug('Atomic save failed, used direct write:', err.message);
    }
  }

  return {
    /** Whole data object ({ version, meta, guilds }). `meta` is global (e.g. avatarHash). */
    get data() {
      return data;
    },
    /** Guild state (created on first use). */
    guild(id) {
      if (!data.guilds[id]) data.guilds[id] = defaultGuildState();
      return data.guilds[id];
    },
    /** Schedule a save (debounced). */
    save() {
      if (timer) return;
      timer = setTimeout(flush, 300);
    },
    /** Save immediately (used on shutdown). */
    flush,
  };
}
