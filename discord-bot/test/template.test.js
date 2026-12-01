import test from 'node:test';
import assert from 'node:assert/strict';
import { render, toPayloads, parseEmbedTemplate, emojiString, fillVars } from '../src/core/template.js';

function fakeCtx(overrides = {}) {
  const channels = { 'ru.rules': { id: '111' }, 'en.rules': { id: '222' }, 'gate.language': { id: '333' } };
  const roles = { moderator: { id: '444' } };
  const emojis = { store: { id: '555', animated: false } };
  return {
    config: {
      links: { store: 'https://store.test/' },
      servers: [{ name: 'Main X2', address: 'main.test' }, { name: 'PvE', address: 'pve.test' }],
      serverLine: '{name} | connect {address} {emoji:signal}',
      emojiFallbacks: { signal: '📶', vk: '💙' },
      assets: {},
      ...overrides.config,
    },
    store: { guild: () => ({ emojis }) },
    log: { warn() {} },
    inviteUrl: () => 'https://discord.gg/abc',
    channel: (guild, key) => channels[key] ?? null,
    role: (guild, key) => roles[key] ?? null,
  };
}
const guild = { id: 'g', name: 'TestRust', memberCount: 1234, emojis: { cache: new Map([['555', {}]]) } };

test('render replaces every placeholder kind', () => {
  const ctx = fakeCtx();
  const out = render(
    ctx,
    guild,
    '{server} {memberCount} {invite} {link:store} {channel:rules} {channel:language} {channel:en.rules} {role:moderator} {emoji:store} {emoji:vk} {user}',
    { lang: 'ru', vars: { user: '<@9>' } },
  );
  assert.equal(out, 'TestRust 1234 https://discord.gg/abc https://store.test/ <#111> <#333> <#222> <@&444> <:store:555> 💙 <@9>');
});

test('render resolves {servers} including nested emoji placeholders', () => {
  const out = render(fakeCtx(), guild, '{servers}', { lang: 'en' });
  assert.equal(out, 'Main X2 | connect main.test 📶\nPvE | connect pve.test 📶');
});

test('unknown placeholders and missing links stay visible', () => {
  const out = render(fakeCtx(), guild, '{link:nope} {whatever} {channel:missing}', { lang: 'en' });
  assert.equal(out, '{link:nope} {whatever} #missing');
});

test('uploaded emoji that was deleted from the server falls back', () => {
  const g2 = { ...guild, emojis: { cache: new Map() } };
  assert.equal(emojiString(fakeCtx({ config: { emojiFallbacks: { store: '🛒' } } }), g2, 'store'), '🛒');
});

test('toPayloads splits on --- lines and long text, drops missing attachments', () => {
  const ctx = fakeCtx();
  const long = 'y'.repeat(2500);
  const payloads = toPayloads(ctx, `first\n---\n${long}\n---\n{attach:does-not-exist}\n---\n`, 'en');
  assert.equal(payloads[0].content, 'first');
  assert.ok(payloads.slice(1).every((p) => (p.content ?? '').length <= 2000));
  assert.equal(payloads.length, 3, 'first + two pieces of the long block; the empty attachment block is skipped');
});

test('parseEmbedTemplate takes "# Title" as the embed title', () => {
  assert.deepEqual(parseEmbedTemplate('# Hello\nbody\nmore'), { title: 'Hello', description: 'body\nmore' });
  assert.deepEqual(parseEmbedTemplate('no title'), { title: null, description: 'no title' });
  assert.equal(parseEmbedTemplate(`# ${'t'.repeat(300)}`).title.length, 256);
});

test('lines using an EMPTY link are hidden; unknown link keys stay visible', () => {
  const ctx = fakeCtx({ config: { links: { store: 'https://plaquerust.xyz/', vk: '' } } });
  const out = render(ctx, guild, 'Store: {link:store}\nVK: {link:vk}\nTypo: {link:vkk}\nend', { lang: 'en' });
  assert.equal(out, 'Store: https://plaquerust.xyz/\nTypo: {link:vkk}\nend');
});

test('{servers} skips servers without an address', () => {
  const ctx = fakeCtx({ config: { servers: [{ name: 'A', address: '' }, { name: 'B', address: '1.2.3.4:28015' }] } });
  assert.equal(render(ctx, guild, '{servers}', { lang: 'en' }), 'B | connect 1.2.3.4:28015 📶');
});

test('fillVars: one pass (no placeholder injection) and empty values drop their line', () => {
  const out = fillVars('Code: {promocode}\n{note}\nIP: {ip}\nkeep {other}', {
    promocode: '{invite}{note}',
    note: '',
    ip: '1.2.3.4',
  });
  assert.equal(out, 'Code: {invite}{note}\nIP: 1.2.3.4\nkeep {other}');
});
