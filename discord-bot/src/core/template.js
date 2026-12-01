/**
 * Text templates: reading content/*.md files and rendering placeholders.
 *
 * Placeholders (usable in every content file and in config texts):
 *   {server}            server name              {memberCount}   member count
 *   {invite}            Discord invite link      {link:NAME}     config.links.NAME
 *   {channel:KEY}       #channel mention — KEY like 'rules' (current language), or a full key
 *                       like 'ru.rules' / 'gate.language' / 'staff.modlog'
 *   {role:KEY}          @role mention ('admin', 'moderator', 'ru', 'en')
 *   {emoji:NAME}        custom emoji uploaded from assets/emojis/NAME.png, else config.emojiFallbacks.NAME
 *   {servers}           game server list from config.servers
 *   {user} {username}   (welcome / panels) — passed in by the caller as `vars`
 * Content-file only:
 *   {attach:NAME}       attach an image (config.assets.NAME or a file name in assets/)
 *   ---                 (a line with only three dashes) start a new message
 *   <!-- … -->          comments, removed before posting
 */
import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from './paths.js';
import { LANGS } from './i18n.js';
import { assetFile } from './assets.js';
import { splitText, truncate } from './util.js';

export const MAX_CONTENT = 2000;

/** Read a text file as LF-normalised UTF-8 without BOM and without <!-- comments -->. */
export function readTextFile(file) {
  try {
    return fs
      .readFileSync(file, 'utf8')
      .replace(/^﻿/, '')
      .replace(/\r\n?/g, '\n')
      .replace(/<!--[\s\S]*?-->\n?/g, '');
  } catch {
    return null;
  }
}

/** content/templates/<name>.<lang>.md, falling back to <name>.md. Null if missing. */
export function readTemplate(name, lang) {
  const candidates = lang ? [`${name}.${lang}.md`, `${name}.md`] : [`${name}.md`];
  for (const c of candidates) {
    const text = readTextFile(path.join(PATHS.templates, c));
    if (text !== null) return text;
  }
  return null;
}

/**
 * All channel content files: content/channels/<scope>/<key>.md → channel key '<scope>.<key>'.
 * @returns {{ channelKey: string, scope: string, lang: string, file: string }[]}
 */
export function listChannelContent() {
  const out = [];
  let scopes = [];
  try {
    scopes = fs.readdirSync(PATHS.channelContent, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return out;
  }
  for (const dir of scopes) {
    const scope = dir.name;
    let files = [];
    try {
      files = fs.readdirSync(path.join(PATHS.channelContent, scope));
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.toLowerCase().endsWith('.md')) continue;
      const key = f.slice(0, -3);
      out.push({
        channelKey: `${scope}.${key}`,
        scope,
        lang: LANGS.includes(scope) ? scope : 'en',
        file: path.join(PATHS.channelContent, scope, f),
      });
    }
  }
  return out;
}

function channelCandidates(arg, lang) {
  if (arg.includes('.')) return [arg];
  return [`${lang}.${arg}`, `gate.${arg}`, `staff.${arg}`];
}

/** `<:name:id>` for an uploaded emoji, else the configured fallback, else ''. */
export function emojiString(ctx, guild, name) {
  const stored = ctx.store.guild(guild.id).emojis?.[name];
  if (stored?.id && guild.emojis.cache.has(stored.id)) {
    return `<${stored.animated ? 'a' : ''}:${name}:${stored.id}>`;
  }
  return ctx.config.emojiFallbacks?.[name] ?? '';
}

/**
 * Replace placeholders in `text`.
 * @param {object} ctx bot context
 * @param {import('discord.js').Guild} guild
 * @param {string} text
 * @param {{ lang?: string, vars?: Record<string, string|number> }} [opts]
 */
export function render(ctx, guild, text, { lang = 'en', vars = {} } = {}) {
  const cfg = ctx.config;
  // A link that exists in config.links but is empty means "I don't have this": drop every line
  // that uses it (a missing key is a typo and stays visible as {link:x} so it gets noticed).
  const links = cfg.links ?? {};
  const kept = String(text)
    .split('\n')
    .filter((line) => {
      for (const m of line.matchAll(/\{link:([^{}\s]+)\}/g)) {
        if (Object.prototype.hasOwnProperty.call(links, m[1]) && !links[m[1]]) return false;
      }
      return true;
    })
    .join('\n');
  const replaceOnce = (input) =>
    String(input).replace(/\{(\w+)(?::([^{}\s]+))?\}/g, (match, kind, arg) => {
      switch (kind) {
        case 'server':
          return guild.name;
        case 'memberCount':
          return String(guild.memberCount ?? '');
        case 'invite':
          return ctx.inviteUrl(guild) ?? '';
        case 'link':
          return arg && cfg.links?.[arg] ? cfg.links[arg] : match;
        case 'channel': {
          if (!arg) return match;
          for (const key of channelCandidates(arg, lang)) {
            const ch = ctx.channel(guild, key);
            if (ch) return `<#${ch.id}>`;
          }
          return `#${arg}`;
        }
        case 'role': {
          const role = arg ? ctx.role(guild, arg) : null;
          return role ? `<@&${role.id}>` : match;
        }
        case 'emoji':
          return arg ? emojiString(ctx, guild, arg) : match;
        case 'servers':
          return (cfg.servers ?? [])
            .filter((s) => s?.address)
            .map((s) =>
              String(cfg.serverLine ?? '{name} | connect {address}')
                .replace(/\{name\}/g, s.name ?? '')
                .replace(/\{address\}/g, s.address ?? ''),
            )
            .join('\n');
        default:
          if (!arg && vars[kind] !== undefined && vars[kind] !== null) return String(vars[kind]);
          return match;
      }
    });
  // Two passes so placeholders produced by {servers} (e.g. {emoji:signal}) are resolved too.
  return replaceOnce(replaceOnce(kept));
}

/**
 * Fill {name} placeholders from `vars` in ONE pass — inserted values are never scanned again,
 * so user input (a promocode, a nickname…) cannot smuggle in other placeholders.
 * A line that uses a var whose value is '' / null / undefined is removed entirely
 * (e.g. an optional {note} line). Placeholders not in `vars` are left untouched.
 */
export function fillVars(text, vars = {}) {
  const has = (k) => Object.prototype.hasOwnProperty.call(vars, k);
  const empty = (k) => has(k) && (vars[k] === '' || vars[k] === null || vars[k] === undefined);
  return String(text)
    .split('\n')
    .filter((line) => ![...line.matchAll(/\{(\w+)\}/g)].some(([, k]) => empty(k)))
    .join('\n')
    .replace(/\{(\w+)\}/g, (m, k) => (has(k) && !empty(k) ? String(vars[k]) : m));
}

/**
 * Turn a rendered content file into message payloads (core/messages.js format):
 * splits on `---` lines and at 2000 characters, extracts {attach:NAME} into files.
 * @returns {{ content?: string, files: { path: string, name: string }[] }[]}
 */
export function toPayloads(ctx, renderedText, lang) {
  const payloads = [];
  for (const block of String(renderedText).split(/^[ \t]*---[ \t]*$/m)) {
    const files = [];
    const text = block
      .replace(/\{attach:([^{}\s]+)\}/g, (m, name) => {
        const file = assetFile(ctx.config.assets?.[name] ?? name, lang);
        if (file) {
          let fname = file.name;
          let i = 2;
          while (files.some((f) => f.name === fname)) fname = `${i++}_${file.name}`;
          files.push({ ...file, name: fname });
        } else {
          ctx.log.warn(`{attach:${name}}: no such image in assets/ — skipped.`);
        }
        return '';
      })
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (!text && !files.length) continue;
    const pieces = text ? splitText(text, MAX_CONTENT) : [''];
    pieces.forEach((piece, i) => {
      const payload = { files: i === pieces.length - 1 ? files : [] };
      if (piece) payload.content = piece;
      payloads.push(payload);
    });
  }
  return payloads;
}

/**
 * Split a template into an embed title + description: an optional first line
 * starting with "# " becomes the title. Lengths are clamped to Discord's limits.
 */
export function parseEmbedTemplate(text) {
  const lines = String(text ?? '').trim().split('\n');
  let title = null;
  if (lines[0]?.startsWith('# ')) title = lines.shift().slice(2).trim();
  const description = lines.join('\n').trim();
  return {
    title: title ? truncate(title, 256) : null,
    description: description ? truncate(description, 4096) : null,
  };
}
