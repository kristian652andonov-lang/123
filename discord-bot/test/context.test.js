import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../src/core/store.js';
import { createContext } from '../src/core/context.js';

function makeCtx(guildIdEnv) {
  const previous = process.env.GUILD_ID;
  if (guildIdEnv === undefined) delete process.env.GUILD_ID;
  else process.env.GUILD_ID = guildIdEnv;
  const store = createStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dbot-ctx-')), 'db.json'));
  const log = { info() {}, warn() {}, error() {}, debug() {} };
  const ctx = createContext({ client: {}, store, log, state: { config: {}, layout: {}, reload: async () => [] } });
  if (previous === undefined) delete process.env.GUILD_ID;
  else process.env.GUILD_ID = previous;
  return ctx;
}

test('without GUILD_ID the first set-up server becomes the home server; other servers are ignored', () => {
  const ctx = makeCtx(undefined);
  const home = { id: '111', name: 'Plaque Rust' };
  const other = { id: '222', name: 'Copycat' };
  assert.ok(ctx.isManagedGuild(home) && ctx.isManagedGuild(other), 'before any setup, every server may run /setup');
  ctx.pinHomeGuild(home);
  assert.ok(ctx.isManagedGuild(home));
  assert.ok(!ctx.isManagedGuild(other), 'a copy of the bot in another server does nothing');
  ctx.pinHomeGuild(other);
  assert.ok(!ctx.isManagedGuild(other), 'the home server never changes once pinned');
});

test('GUILD_ID always wins and nothing is pinned', () => {
  const ctx = makeCtx('999');
  ctx.pinHomeGuild({ id: '111', name: 'x' });
  assert.ok(ctx.isManagedGuild({ id: '999' }));
  assert.ok(!ctx.isManagedGuild({ id: '111' }));
  assert.equal(ctx.store.data.meta.homeGuildId, undefined);
});
