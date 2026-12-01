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
    /** Custom emojis uploaded from assets/emojis: name → { id, animated, hash? }. */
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
     * setup's memo of how Discord stored a layout name), locks ({ channelId → { … } }, /lock).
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

/** Parse a store file; returns null when it is missing, empty or not valid JSON. */
function readStoreFile(file) {
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
    if (!text.trim()) return null;
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Synchronous short pause (used only between file-rename retries). */
function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const BACKUP_EVERY_MS = 10 * 60 * 1000;

/**
 * JSON file store with debounced, crash-safe writes:
 *  - the new content is written to <file>.tmp and fsync'ed, then renamed over <file>
 *    (with retries, because Windows antivirus / indexers can briefly lock the file);
 *  - if the rename keeps failing, the content is written directly into <file> instead;
 *  - every ~10 minutes the previous good file is copied to <file>.bak;
 *  - on start, a valid <file>.tmp that is newer than <file> (a save whose rename failed) wins, and a
 *    damaged <file> is recovered from <file>.tmp or <file>.bak. Every save is stamped with `savedAt`.
 * @param {string} file absolute path of the JSON file
 */
export function createStore(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  const bak = `${file}.bak`;
  let data = { version: 1, meta: {}, guilds: {} };

  if (fs.existsSync(file) || fs.existsSync(tmp) || fs.existsSync(bak)) {
    const main = readStoreFile(file);
    let loaded = main;
    const pending = main ? readStoreFile(tmp) : null;
    if (pending && (pending.savedAt ?? 0) > (main.savedAt ?? 0)) {
      // The last save was written to <file>.tmp but could not replace <file> (e.g. a locked file on
      // Windows): that copy is newer, so use it and move it into place.
      loaded = pending;
      log.warn(`Recovered the newest data from ${tmp} (the last save could not replace ${file}).`);
      try {
        fs.renameSync(tmp, file);
      } catch {
        /* will be written by the next save */
      }
    } else if (!main) {
      // The main file is damaged (e.g. power loss during a save): try the newest other copy.
      for (const candidate of [tmp, bak]) {
        loaded = readStoreFile(candidate);
        if (loaded) {
          log.warn(`${file} was damaged — recovered the bot's data from ${candidate}.`);
          break;
        }
      }
      if (fs.existsSync(file)) {
        const aside = `${file}.corrupt-${Date.now()}`;
        try {
          fs.renameSync(file, aside);
          log.error(`The damaged data file was kept as ${aside}.`);
        } catch {
          /* ignore */
        }
      }
      if (!loaded) {
        log.error(
          `Could not read the bot's data (${file}) or any backup — starting with empty data. ` +
            'Run /setup again in Discord: it finds the existing roles and channels by name.',
        );
      }
    }
    if (loaded) {
      data = { version: 1, meta: {}, guilds: {}, ...loaded };
      data.meta ??= {};
      for (const id of Object.keys(data.guilds ?? {})) data.guilds[id] = migrateGuild(data.guilds[id]);
    }
  }

  let timer = null;
  let lastBackup = 0;

  function write() {
    data.savedAt = Date.now();
    const json = JSON.stringify(data);
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, json, null, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (Date.now() - lastBackup > BACKUP_EVERY_MS && fs.existsSync(file)) {
      try {
        fs.copyFileSync(file, bak);
        lastBackup = Date.now();
      } catch (err) {
        log.debug('Could not refresh the data backup:', err.message);
      }
    }
    let lastError = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.renameSync(tmp, file);
        return;
      } catch (err) {
        lastError = err;
        pause(40 * (attempt + 1));
      }
    }
    // Rename still refused (some tools block rename/delete but not writing): write the content
    // directly. If even that fails, the complete copy stays in <file>.tmp and wins on the next start.
    try {
      fs.writeFileSync(file, json, 'utf8');
      fs.rmSync(tmp, { force: true });
      return;
    } catch {
      throw lastError;
    }
  }

  /**
   * Save now. With { onlyIfPending: true } nothing is written unless a debounced save is waiting.
   */
  function flush({ onlyIfPending = false } = {}) {
    if (onlyIfPending && !timer) return;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    try {
      write();
    } catch (err) {
      log.error(`Failed to save the bot's data (${err.code ?? err.message}). It will be retried with the next change.`);
    }
  }

  return {
    /** Whole data object ({ version, meta, guilds }). `meta` is global (e.g. avatarHash, homeGuildId). */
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
      timer = setTimeout(() => flush(), 300);
    },
    /** Save immediately (used on shutdown). */
    flush,
  };
}
