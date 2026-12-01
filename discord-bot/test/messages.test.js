// syncMessages against an in-memory fake channel: unchanged / edited / reposted / removed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RESTJSONErrorCodes } from 'discord.js';
import { syncMessages, payloadHash } from '../src/core/messages.js';
import { createStore } from '../src/core/store.js';

function fakeChannel(id = 'c1') {
  let seq = 0;
  const messages = new Map();
  const calls = { send: 0, edit: 0, delete: 0 };
  const makeMsg = (payload) => {
    const msg = {
      id: `${id}:m${++seq}`, // unique across channels, like real Discord ids
      payload,
      async edit(p) {
        calls.edit++;
        msg.payload = p;
        return msg;
      },
      async delete() {
        calls.delete++;
        messages.delete(msg.id);
      },
    };
    return msg;
  };
  const channel = {
    id,
    isTextBased: () => true,
    calls,
    messages: {
      cache: messages,
      async fetch(mid) {
        if (!messages.has(mid)) {
          const err = new Error('Unknown Message');
          err.code = RESTJSONErrorCodes.UnknownMessage;
          throw err;
        }
        return messages.get(mid);
      },
      async delete(mid) {
        messages.delete(mid);
      },
    },
    async send(p) {
      calls.send++;
      const m = makeMsg(p);
      messages.set(m.id, m);
      return m;
    },
  };
  return channel;
}

function setup(channelId = 'c1') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbot-msg-'));
  const store = createStore(path.join(dir, 'db.json'));
  const channel = fakeChannel(channelId);
  const guild = { id: 'g1', channels: { cache: new Map([[channel.id, channel]]) } };
  return { ctx: { store, log: console }, guild, channel };
}

test('first sync posts, identical sync is a no-op', async () => {
  const { ctx, guild, channel } = setup();
  const payloads = [{ content: 'hello' }, { content: 'world' }];
  assert.equal((await syncMessages(ctx, guild, 'k', channel, payloads)).status, 'posted');
  assert.equal(channel.calls.send, 2);
  assert.equal((await syncMessages(ctx, guild, 'k', channel, payloads)).status, 'unchanged');
  assert.equal(channel.calls.send, 2);
  assert.equal(channel.calls.edit, 0);
});

test('changed content with the same message count is edited in place', async () => {
  const { ctx, guild, channel } = setup();
  await syncMessages(ctx, guild, 'k', channel, [{ content: 'a' }]);
  const before = ctx.store.guild('g1').messages.k.messageIds[0];
  const r = await syncMessages(ctx, guild, 'k', channel, [{ content: 'b' }]);
  assert.equal(r.status, 'edited');
  assert.equal(ctx.store.guild('g1').messages.k.messageIds[0], before);
  assert.equal(channel.messages.cache.get(before).payload.content, 'b');
  assert.deepEqual(channel.messages.cache.get(before).payload.attachments, []);
});

test('a manually deleted message triggers a clean repost', async () => {
  const { ctx, guild, channel } = setup();
  await syncMessages(ctx, guild, 'k', channel, [{ content: 'a' }, { content: 'b' }]);
  const [first] = ctx.store.guild('g1').messages.k.messageIds;
  channel.messages.cache.delete(first);
  const r = await syncMessages(ctx, guild, 'k', channel, [{ content: 'a' }, { content: 'b' }]);
  assert.equal(r.status, 'posted');
  assert.equal(channel.messages.cache.size, 2, 'old survivor deleted, two fresh messages');
});

test('changing the number of messages reposts; empty payload removes', async () => {
  const { ctx, guild, channel } = setup();
  await syncMessages(ctx, guild, 'k', channel, [{ content: 'a' }]);
  assert.equal((await syncMessages(ctx, guild, 'k', channel, [{ content: 'a' }, { content: 'b' }])).status, 'posted');
  assert.equal(channel.messages.cache.size, 2);
  assert.equal((await syncMessages(ctx, guild, 'k', channel, [])).status, 'removed');
  assert.equal(channel.messages.cache.size, 0);
  assert.equal(ctx.store.guild('g1').messages.k, undefined);
});

test('non-404 fetch errors abort instead of double-posting', async () => {
  const { ctx, guild, channel } = setup();
  await syncMessages(ctx, guild, 'k', channel, [{ content: 'a' }]);
  channel.messages.fetch = async () => {
    const err = new Error('Service unavailable');
    err.code = 0;
    throw err;
  };
  await assert.rejects(syncMessages(ctx, guild, 'k', channel, [{ content: 'b' }]));
  assert.equal(channel.calls.send, 1);
});

test('payload hash reacts to attached file bytes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbot-hash-'));
  const f = path.join(dir, 'a.png');
  fs.writeFileSync(f, 'one');
  const h1 = payloadHash([{ content: 'x', files: [{ path: f, name: 'a.png' }] }]);
  fs.writeFileSync(f, 'two!');
  const h2 = payloadHash([{ content: 'x', files: [{ path: f, name: 'a.png' }] }]);
  assert.notEqual(h1, h2);
});

test('a repost that fails part-way records what was posted, so the next sync cleans it up (no orphans)', async () => {
  const { ctx, guild, channel } = setup();
  const original = channel.send.bind(channel);
  let calls = 0;
  channel.send = async (p) => {
    calls++;
    if (calls === 2) throw Object.assign(new Error('Request entity too large'), { code: 40005 });
    return original(p);
  };
  await assert.rejects(syncMessages(ctx, guild, 'k', channel, [{ content: 'text' }, { content: 'banner' }]));
  const rec = ctx.store.guild('g1').messages.k;
  assert.equal(rec.messageIds.length, 1, 'the first part is recorded');
  assert.ok(rec.hash.startsWith('partial:'));

  channel.send = original; // the problem is fixed
  await syncMessages(ctx, guild, 'k', channel, [{ content: 'text' }, { content: 'banner' }]);
  assert.equal(channel.messages.cache.size, 2, 'the half-posted part was replaced, nothing duplicated');
});

test('deletions made by syncMessages itself are marked (the auto-repost in bot.js ignores them); others are not', async () => {
  const { deletedBySync } = await import('../src/core/messages.js');
  const { ctx, guild, channel } = setup('c-own-deletions');
  await syncMessages(ctx, guild, 'k', channel, [{ content: 'a' }]);
  const [oldId] = ctx.store.guild('g1').messages.k.messageIds;
  await syncMessages(ctx, guild, 'k', channel, [{ content: 'a' }, { content: 'b' }]); // count changed → repost
  assert.equal(deletedBySync(oldId), true, 'the replaced message was deleted by the bot');
  const [keep] = ctx.store.guild('g1').messages.k.messageIds;
  assert.equal(deletedBySync(keep), false, 'a current message is not marked');
  assert.equal(deletedBySync('someone-else-deleted-this'), false);
});
