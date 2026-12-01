import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseDuration, formatDuration, MAX_TIMEOUT_MS } from '../src/core/duration.js';
import { splitText, toChannelSlug, parseColor, truncate } from '../src/core/util.js';
import { loadEnvFile } from '../src/core/env.js';
import { createStore } from '../src/core/store.js';
import { tr, fill, pickLang, localeToLang } from '../src/core/i18n.js';
import { validateConfig } from '../src/core/configcheck.js';
import config from '../config/config.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dbot-'));

test('parseDuration: English, Russian, combined, bare minutes and garbage', () => {
  assert.equal(parseDuration('10m'), 10 * 60e3);
  assert.equal(parseDuration('1h30m'), 90 * 60e3);
  assert.equal(parseDuration('2d'), 2 * 864e5);
  assert.equal(parseDuration('1w'), 7 * 864e5);
  assert.equal(parseDuration('1 час'), 36e5);
  assert.equal(parseDuration('3д 4ч'), 3 * 864e5 + 4 * 36e5);
  assert.equal(parseDuration('15 мин'), 15 * 60e3);
  assert.equal(parseDuration('2 недели'), 14 * 864e5);
  assert.equal(parseDuration('90'), 90 * 60e3);
  assert.equal(parseDuration('1.5h'), 90 * 60e3);
  assert.equal(parseDuration('1,5h'), 90 * 60e3);
  for (const bad of ['', 'abc', '10x', '0', '-5m', '1h and 2m', null, undefined]) assert.equal(parseDuration(bad), null, String(bad));
  assert.equal(MAX_TIMEOUT_MS, 28 * 864e5);
});

test('formatDuration in both languages', () => {
  assert.equal(formatDuration(90 * 60e3, 'en'), '1h 30m');
  assert.equal(formatDuration(90 * 60e3, 'ru'), '1 ч 30 мин');
  assert.equal(formatDuration(2 * 864e5 + 36e5, 'en'), '2d 1h');
  assert.equal(formatDuration(45e3, 'en'), '45s');
  assert.equal(formatDuration(0, 'en'), '0s');
});

test('splitText keeps pieces under the limit and prefers line breaks', () => {
  const text = Array.from({ length: 50 }, (_, i) => `line ${i} `.repeat(10)).join('\n');
  const parts = splitText(text, 300);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((p) => p.length <= 300));
  assert.equal(parts.join('\n').replace(/\n/g, ''), text.replace(/\n/g, ''));
  assert.deepEqual(splitText('short', 2000), ['short']);
  assert.ok(splitText('x'.repeat(4500), 2000).every((p) => p.length <= 2000));
});

test('toChannelSlug, parseColor, truncate', () => {
  assert.equal(toChannelSlug('Иван Петров!!'), 'иван-петров');
  assert.equal(toChannelSlug('  ★彡 xX_Pro_Xx 彡★ '), '彡-xx-pro-xx-彡');
  assert.equal(toChannelSlug('***', 20, 'user'), 'user');
  assert.equal(parseColor('#7CB342'), 0x7cb342);
  assert.equal(parseColor('7cb342'), 0x7cb342);
  assert.equal(parseColor('red'), null);
  assert.equal(truncate('abcdef', 4), 'abc…');
  assert.equal(truncate('abc', 4), 'abc');
});

test('i18n helpers', () => {
  const S = { en: { hi: 'Hi {name}', only: 'EN only' }, ru: { hi: 'Привет, {name}' } };
  assert.equal(tr(S, 'ru', 'hi', { name: 'Вася' }), 'Привет, Вася');
  assert.equal(tr(S, 'ru', 'only'), 'EN only');
  assert.equal(tr(S, 'en', 'missing'), 'missing');
  assert.equal(fill('{a} {b}', { a: 1 }), '1 {b}');
  assert.equal(pickLang({ ru: 'р', en: 'e' }, 'ru'), 'р');
  assert.equal(pickLang('same', 'ru'), 'same');
  assert.equal(localeToLang('ru'), 'ru');
  assert.equal(localeToLang('en-US'), 'en');
  assert.equal(localeToLang(undefined), 'en');
});

test('.env loader: quotes, comments, export, BOM, existing vars win', () => {
  const dir = tmp();
  const file = path.join(dir, '.env');
  fs.writeFileSync(file, '﻿# comment\nTEST_A=plain # inline\nexport TEST_B="quoted # not comment"\nTEST_C=\'single\'\r\nTEST_D=keep\n');
  process.env.TEST_D = 'existing';
  assert.equal(loadEnvFile(file), true);
  assert.equal(process.env.TEST_A, 'plain');
  assert.equal(process.env.TEST_B, 'quoted # not comment');
  assert.equal(process.env.TEST_C, 'single');
  assert.equal(process.env.TEST_D, 'existing');
  assert.equal(loadEnvFile(path.join(dir, 'nope')), false);
});

test('store: defaults, save/flush, reload, migration and corrupt-file recovery', () => {
  const dir = tmp();
  const file = path.join(dir, 'db.json');
  const s1 = createStore(file);
  const g = s1.guild('1');
  assert.equal(g.nextCase, 1);
  assert.deepEqual(g.tickets, { next: 1, open: {} });
  g.roles.ru = '42';
  s1.flush();
  const s2 = createStore(file);
  assert.equal(s2.guild('1').roles.ru, '42');

  // Old files missing new fields are migrated.
  fs.writeFileSync(file, JSON.stringify({ version: 1, guilds: { 9: { roles: { en: '7' }, tickets: { next: 5 } } } }));
  const s3 = createStore(file);
  assert.equal(s3.guild('9').roles.en, '7');
  assert.equal(s3.guild('9').tickets.next, 5);
  assert.deepEqual(s3.guild('9').tickets.open, {});
  assert.ok(Array.isArray(s3.guild('9').cases));

  fs.writeFileSync(file, '{ broken json');
  const s4 = createStore(file);
  assert.deepEqual(s4.data.guilds, {});
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('db.json.corrupt-')));
});

test('shipped config validates (the missing server IP is only a warning)', () => {
  const { errors, warnings } = validateConfig(config);
  assert.deepEqual(errors, []);
  assert.ok(warnings.some((w) => w.includes('no address yet')), warnings.join(' | '));
  const withIp = validateConfig({ ...config, servers: [{ name: 'Plaque Rust', address: '1.2.3.4:28015' }] });
  assert.ok(!withIp.warnings.some((w) => w.includes('no address yet') || w.includes('/wipe')));
  assert.ok(validateConfig({ ...config, servers: [{ name: 'X', address: 'play.example.com' }] }).warnings.some((w) => w.includes('placeholder')));
  assert.ok(validateConfig({ ...config, wipe: { ...config.wipe, ping: 'all' } }).errors.some((e) => e.includes('wipe.ping')));
});

test('config validation catches common mistakes', () => {
  const bad = {
    ...config,
    brandColor: 'green',
    welcome: { ...config.welcome, trigger: 'sometimes' },
    moderation: { ...config.moderation, defaultMuteDuration: 'forever', warnThresholds: [{ warns: 0, action: 'explode' }] },
    automod: { ...config.automod, antiSpam: { enabled: true, maxMessages: 1, perSeconds: 0, action: 'mute' } },
  };
  const { errors } = validateConfig(bad);
  for (const needle of ['brandColor', 'welcome.trigger', 'defaultMuteDuration', 'warns must', 'action must', 'antiSpam']) {
    assert.ok(errors.some((e) => e.includes(needle)), `expected an error about ${needle}: ${errors.join(' | ')}`);
  }
});

test('store: writes compact JSON, keeps a backup, and recovers a damaged file from .tmp or .bak', () => {
  const dir = tmp();
  const file = path.join(dir, 'db.json');
  const s1 = createStore(file);
  s1.guild('1').roles.ru = 'A';
  s1.flush();
  assert.ok(!fs.readFileSync(file, 'utf8').includes('\n'), 'compact JSON');
  s1.guild('1').roles.ru = 'B';
  s1.flush(); // second write: the previous good file becomes db.json.bak
  assert.ok(fs.existsSync(`${file}.bak`));

  // Power loss during a save: db.json is empty, the complete copy is in db.json.tmp.
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ version: 1, meta: {}, guilds: { 1: { roles: { ru: 'FROM_TMP' } } } }));
  fs.writeFileSync(file, '');
  assert.equal(createStore(file).guild('1').roles.ru, 'FROM_TMP');

  // No usable .tmp → fall back to the backup.
  fs.writeFileSync(file, '{ broken');
  fs.rmSync(`${file}.tmp`, { force: true });
  assert.equal(createStore(file).guild('1').roles.ru, 'A');
});

test('store: flush({ onlyIfPending }) only writes when a save is waiting', () => {
  const dir = tmp();
  const file = path.join(dir, 'db.json');
  const s = createStore(file);
  s.flush({ onlyIfPending: true });
  assert.ok(!fs.existsSync(file), 'nothing pending → nothing written');
  s.guild('7').invite = 'abc';
  s.save();
  s.flush({ onlyIfPending: true });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).guilds['7'].invite, 'abc');
});

test('store: a newer db.json.tmp left by a failed rename wins over an older db.json (and is moved into place)', () => {
  const dir = tmp();
  const file = path.join(dir, 'db.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, savedAt: 1000, meta: {}, guilds: { 1: { roles: { ru: 'OLD' } } } }));
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ version: 1, savedAt: 2000, meta: {}, guilds: { 1: { roles: { ru: 'NEW' } } } }));
  assert.equal(createStore(file).guild('1').roles.ru, 'NEW');
  assert.ok(!fs.existsSync(`${file}.tmp`), 'moved into place');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).guilds['1'].roles.ru, 'NEW');

  // An OLDER leftover .tmp never replaces newer data.
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ version: 1, savedAt: 1500, meta: {}, guilds: { 1: { roles: { ru: 'STALE' } } } }));
  assert.equal(createStore(file).guild('1').roles.ru, 'NEW');
});

test('store: when the rename is refused (locked file on Windows), the content is written directly', () => {
  const dir = tmp();
  const file = path.join(dir, 'db.json');
  const s = createStore(file);
  s.guild('1').invite = 'first';
  s.flush();
  const realRename = fs.renameSync;
  fs.renameSync = () => {
    throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
  };
  try {
    s.guild('1').invite = 'second';
    s.flush();
  } finally {
    fs.renameSync = realRename;
  }
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).guilds['1'].invite, 'second');
  assert.ok(!fs.existsSync(`${file}.tmp`));
  assert.equal(createStore(file).guild('1').invite, 'second');
});
