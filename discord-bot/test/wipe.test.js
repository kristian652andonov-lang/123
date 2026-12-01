import test from 'node:test';
import assert from 'node:assert/strict';
import config from '../config/config.js';
import { buildWipePayload, wipeServerIp } from '../src/features/wipe.js';

function fakeCtx(overrides = {}) {
  const cfg = { ...config, ...overrides };
  return {
    config: cfg,
    store: { guild: () => ({ emojis: {} }) },
    log: { warn() {}, debug() {} },
    inviteUrl: () => 'https://discord.gg/plaque',
    channel: () => null,
    role: () => null,
    brandColor: () => 0x7df022,
  };
}
const guild = { id: 'g', name: 'Plaque Rust', memberCount: 10, emojis: { cache: new Map() }, iconURL: () => null };

test('wipe post contains the promocode, IP, store and Discord links, and pings everyone', () => {
  const p = buildWipePayload(fakeCtx(), guild, 'en', { promocode: 'WIPE50', serverIp: '1.2.3.4:28015', note: '' });
  assert.equal(p.content, '@everyone');
  assert.deepEqual(p.allowedMentions, { parse: ['everyone'] });
  const e = p.embeds[0].toJSON();
  assert.equal(e.title, '☢️ WIPE! ☢️');
  for (const needle of ['`WIPE50`', 'connect 1.2.3.4:28015', 'https://plaquerust.xyz/', 'https://discord.gg/plaque', '**Plaque Rust**']) {
    assert.ok(e.description.includes(needle), `description contains ${needle}`);
  }
  assert.ok(!e.description.includes('{note}'), 'empty note line removed');
  assert.ok(p.files.length === 1 && e.image.url === `attachment://${p.files[0].name}`, 'banner attached as the embed image');
});

test('Russian wipe post and optional note', () => {
  const p = buildWipePayload(fakeCtx(), guild, 'ru', { promocode: 'ВАЙП', serverIp: 'play.plaquerust.xyz', note: 'Новая карта: 4500' });
  const e = p.embeds[0].toJSON();
  assert.equal(e.title, '☢️ ВАЙП! ☢️');
  assert.ok(e.description.includes('Промокод') && e.description.includes('`ВАЙП`'));
  assert.ok(e.description.includes('Новая карта: 4500'));
});

test('ping modes and previews', () => {
  const none = buildWipePayload(fakeCtx({ wipe: { ...config.wipe, ping: 'none' } }), guild, 'en', { promocode: 'X', serverIp: 'ip' });
  assert.equal(none.content, undefined);
  assert.deepEqual(none.allowedMentions, { parse: [] });
  const here = buildWipePayload(fakeCtx({ wipe: { ...config.wipe, ping: 'here' } }), guild, 'en', { promocode: 'X', serverIp: 'ip' });
  assert.equal(here.content, '@here');
  const preview = buildWipePayload(fakeCtx(), guild, 'en', { promocode: 'X', serverIp: 'ip' }, { ping: false });
  assert.equal(preview.content, undefined, 'previews never ping');
});

test('server IP: command option > wipe.serverIp > first server with an address', () => {
  const ctx = fakeCtx({ wipe: { ...config.wipe, serverIp: '' }, servers: [{ name: 'a', address: '' }, { name: 'b', address: '5.6.7.8:28015' }] });
  assert.equal(wipeServerIp(ctx, ''), '5.6.7.8:28015');
  assert.equal(wipeServerIp(ctx, ' 9.9.9.9 '), '9.9.9.9');
  assert.equal(wipeServerIp(fakeCtx({ wipe: { ...config.wipe, serverIp: 'cfg.ip' } }), null), 'cfg.ip');
  assert.equal(wipeServerIp(fakeCtx({ wipe: { ...config.wipe, serverIp: '' }, servers: [] }), ''), '');
  assert.equal(wipeServerIp(ctx, '`1.1.1.1`'), '1.1.1.1', 'backticks stripped');
});
