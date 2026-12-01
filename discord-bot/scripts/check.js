// Offline validator: `npm run check`. Needs no token and never connects to Discord.
// Validates config + layout, renders every content file and template with fake ids,
// checks Discord's size limits, lists the images found in assets/ and validates all
// slash-command definitions.
import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../src/core/paths.js';
import { loadSettings } from '../src/core/loader.js';
import { buildPlan } from '../src/core/layout.js';
import { LANGS } from '../src/core/i18n.js';
import { listChannelContent, readTextFile, readTemplate, render, toPayloads, parseEmbedTemplate } from '../src/core/template.js';
import { resolveAsset, listEmojiAssets } from '../src/core/assets.js';

const errors = [];
const warnings = [];
const ok = (msg) => console.log(`  ✔ ${msg}`);
const section = (title) => console.log(`\n${title}`);

// ------------------------------------------------------------------ settings
section('Settings (config/config.js + config/layout.js)');
let settings;
try {
  settings = await loadSettings();
} catch (err) {
  console.error(`  ✖ Could not load the settings files: ${err.message}`);
  if (err instanceof SyntaxError || err?.name === 'SyntaxError') {
    console.error('    To see the exact line, run:  node --check config/config.js   and   node --check config/layout.js');
  }
  process.exit(1);
}
errors.push(...settings.errors);
warnings.push(...settings.warnings);
const { config, layout } = settings;
const plan = buildPlan(layout, config);
ok(`${plan.roles.length} roles, ${plan.categories.length} categories, ${plan.channels.length} channels`);

// ------------------------------------------------------------------ fake context for rendering
const fakeIds = new Map();
let n = 100000000000000000n;
const fakeId = (key) => {
  if (!fakeIds.has(key)) fakeIds.set(key, String(n++));
  return fakeIds.get(key);
};
const planKeys = new Set(plan.channels.map((c) => c.key));
const ctx = {
  config,
  log: { warn: (m) => warnings.push(m), info() {}, error() {}, debug() {} },
  store: { guild: () => ({ emojis: {}, invite: 'example' }) },
  inviteUrl: () => config.links?.discord || 'https://discord.gg/example',
  channel: (guild, key) => (planKeys.has(key) ? { id: fakeId(key) } : null),
  role: (guild, key) => (['admin', 'moderator', ...LANGS].includes(key) ? { id: fakeId(`role:${key}`) } : null),
};
const guild = { id: '1', name: 'My Server', memberCount: 1000, emojis: { cache: new Map() } };

const emojiFiles = new Set(listEmojiAssets().map((e) => e.name));
/** Warn about placeholders in the RAW text that will not resolve to anything. */
function leftovers(raw, lang, where) {
  const text = render(ctx, guild, raw, { lang, vars: { user: '<@1>', username: 'Player' } });
  // {servers} expands to lines that may contain placeholders too, so look at both.
  for (const m of `${raw}\n${text}`.matchAll(/\{(link|channel|role|emoji):([^{}\s]+)\}/g)) {
    const [, kind, arg] = m;
    let fine = true;
    // An empty link is hidden on purpose (its line disappears); only an unknown name is a typo.
    if (kind === 'link') fine = Object.prototype.hasOwnProperty.call(config.links ?? {}, arg);
    if (kind === 'role') fine = ['admin', 'moderator', ...LANGS].includes(arg);
    if (kind === 'emoji') fine = config.emojiFallbacks?.[arg] !== undefined || emojiFiles.has(arg);
    if (kind === 'channel') {
      const candidates = arg.includes('.') ? [arg] : [`${lang}.${arg}`, `gate.${arg}`, `staff.${arg}`];
      fine = candidates.some((k) => planKeys.has(k));
    }
    if (!fine) warnings.push(`${where}: ${m[0]} does not match anything (check the name).`);
  }
}

// ------------------------------------------------------------------ channel content
section('Channel content (content/channels/**.md)');
const files = listChannelContent();
if (!files.length) warnings.push('No content files found in content/channels/.');
for (const f of files) {
  const rel = path.relative(PATHS.root, f.file);
  if (!planKeys.has(f.channelKey)) {
    warnings.push(`${rel}: there is no channel "${f.channelKey}" in config/layout.js — this file is ignored.`);
    continue;
  }
  const target = plan.channels.find((c) => c.key === f.channelKey);
  if (!['text', 'announcement'].includes(target.type)) {
    warnings.push(`${rel}: "${f.channelKey}" is a ${target.type} channel; only text/announcement channels get content.`);
    continue;
  }
  const rendered = render(ctx, guild, readTextFile(f.file) ?? '', { lang: f.lang });
  for (const m of rendered.matchAll(/\{attach:([^{}\s]+)\}/g)) {
    if (!resolveAsset(config.assets?.[m[1]] ?? m[1], f.lang)) {
      warnings.push(`${rel}: image "${m[1]}" not found in assets/ (it will be skipped).`);
    }
  }
  const payloads = toPayloads({ ...ctx, log: { warn() {} } }, rendered, f.lang);
  leftovers(readTextFile(f.file) ?? "", f.lang, rel);
  const tooLong = payloads.filter((p) => (p.content ?? '').length > 2000);
  if (tooLong.length) errors.push(`${rel}: a message is longer than 2000 characters.`);
  ok(`${rel} → #${f.channelKey}: ${payloads.length} message(s), ${payloads.reduce((a, p) => a + (p.files?.length ?? 0), 0)} image(s)`);
}

// ------------------------------------------------------------------ templates
section('Templates (content/templates)');
const templates = [
  ['language-panel', [null]],
  ['welcome', LANGS],
  ['tickets-panel', LANGS],
  ['wipe', LANGS],
];
for (const [name, langs] of templates) {
  for (const lang of langs) {
    const text = readTemplate(name, lang ?? undefined);
    const label = lang ? `${name}.${lang}` : name;
    if (text === null) {
      warnings.push(`Template ${label}.md is missing — the bot will use a minimal fallback text.`);
      continue;
    }
    const rendered = render(ctx, guild, text, {
      lang: lang ?? 'en',
      vars: { user: '<@1>', username: 'Player', maxFileSize: lang === 'ru' ? '8 МБ' : '8 MB' },
    });
    const { title, description } = parseEmbedTemplate(rendered);
    if (rendered.trim().length > 4096 + 260) errors.push(`Template ${label}: longer than an embed allows (4096).`);
    leftovers(text, lang ?? "en", `template ${label}`);
    ok(`${label}: ${title ? `"${title}" + ` : ''}${description?.length ?? 0} chars`);
  }
}

// ------------------------------------------------------------------ assets
section('Images (assets/)');
for (const [key, name] of Object.entries(config.assets ?? {})) {
  const found = LANGS.map((l) => resolveAsset(name, l)).find(Boolean) ?? resolveAsset(name);
  if (found) {
    const kb = Math.round(fs.statSync(found).size / 1024);
    ok(`${key}: ${path.relative(PATHS.root, found)} (${kb} KB)`);
    if (kb > 8 * 1024) warnings.push(`${key}: ${kb} KB is large — Discord's upload limit for bots is 8-10 MB; use a smaller file.`);
  } else {
    warnings.push(`assets.${key} ("${name}") not found in assets/ — that picture will be skipped. See assets/README.md.`);
  }
}
if (config.language?.panelImage) {
  const panel = resolveAsset(config.assets?.[config.language.panelImage] ?? config.language.panelImage);
  if (panel) ok(`language panel image: ${path.relative(PATHS.root, panel)}`);
  else warnings.push(`language.panelImage ("${config.language.panelImage}") not found in assets/ — the panel will show without a picture.`);
}
if (config.wipe?.image) {
  const wipeImg = resolveAsset(config.assets?.[config.wipe.image] ?? config.wipe.image);
  if (wipeImg) ok(`wipe image: ${path.relative(PATHS.root, wipeImg)}`);
  else warnings.push(`wipe.image ("${config.wipe.image}") not found in assets/ — wipe posts will have no picture.`);
}
const emojis = listEmojiAssets();
for (const e of emojis) {
  if (e.size > 256 * 1024) errors.push(`assets/emojis: ${e.name} is larger than 256 KB (Discord limit for emojis).`);
}
ok(`${emojis.length} custom emoji file(s) in assets/emojis/`);

// ------------------------------------------------------------------ commands
section('Slash commands');
try {
  const { MODULES } = await import('../src/features/index.js');
  const names = new Set();
  let total = 0;
  for (const m of MODULES) {
    for (const builder of m.commands ?? []) {
      const data = typeof builder.toJSON === 'function' ? builder.toJSON() : builder;
      if (names.has(data.name)) errors.push(`Duplicate command /${data.name}.`);
      names.add(data.name);
      total++;
      if (!(m.handlers ?? {})[data.name]) errors.push(`/${data.name} has no handler in module ${m.name}.`);
      const size = JSON.stringify(data).length;
      if (size > 8000) errors.push(`/${data.name} definition is too large (${size} chars).`);
    }
  }
  if (total > 100) errors.push(`${total} commands — Discord allows 100 per server.`);
  ok(`${total} commands: ${[...names].map((x) => `/${x}`).join(' ')}`);
} catch (err) {
  errors.push(`Command definitions are invalid: ${err.message}`);
}

// ------------------------------------------------------------------ summary
section('Result');
for (const w of [...new Set(warnings)]) console.log(`  ⚠ ${w}`);
for (const e of [...new Set(errors)]) console.log(`  ✖ ${e}`);
if (errors.length) {
  console.log(`\n✖ ${errors.length} error(s). Fix them before starting the bot.`);
  process.exit(1);
}
console.log(`\n✔ Everything looks good${warnings.length ? ` (${new Set(warnings).size} warning(s) above)` : ''}.`);
