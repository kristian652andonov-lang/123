// Channel content (src/features/content.js) and /refresh against the fake Discord
// (test/helpers/fake-discord.js): the real content/channels files, templates and assets, the shipped
// config (empty vk / tiktok / siteMirror links, a server without an address), a server built by the
// real /setup (invite, uploaded emojis) and a temporary store.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChannelType, PermissionFlagsBits as P } from 'discord.js';
import setup from '../src/features/setup.js';
import content, { syncChannelContent } from '../src/features/content.js';
import { COMMON, LANGS, tr } from '../src/core/i18n.js';
import { resolveAsset } from '../src/core/assets.js';
import { PATHS } from '../src/core/paths.js';
import { listChannelContent } from '../src/core/template.js';
import {
  addChannel,
  createChatInput,
  createFakeGuild,
  createMember,
  createMessage,
  deepMerge,
  makeTestContext,
  removeChannel,
  removeMessage,
  routeInteraction,
  textOf,
} from './helpers/fake-discord.js';

const NO_PINGS = { users: [], roles: [], everyone: false, repliedUser: false };
/** Channel keys of the shipped content files (content/channels/<scope>/<key>.md). */
const CONTENT_KEYS = listChannelContent().map((e) => e.channelKey).sort();
/** Posts that use {link:store}. */
const STORE_POSTS = ['en.donate', 'en.info', 'ru.donate', 'ru.info'];

// ----------------------------------------------------------------------------- helpers

/**
 * A real ctx (temp store, shipped config + `config` overrides; ctx.syncAll runs `modules`) and a fake
 * server "Plaque Rust" built by /setup (unless `setUp: false`) — before any module posted anything.
 */
async function world(t, { config, modules = [content], setUp = true } = {}) {
  const env = await makeTestContext({ t, config, modules });
  const guild = createFakeGuild({ client: env.client, name: 'Plaque Rust' });
  const w = { ...env, guild, owner: guild.fake.owner, g: env.store.guild(guild.id) };
  if (setUp) {
    const syncAll = w.ctx.syncAll;
    w.ctx.syncAll = async () => []; // the posts /setup would make at its end are left to each test
    try {
      const i = createChatInput({ guild, member: w.owner, channel: guild.fake.general, command: setup.commands[0] });
      await setup.handlers.setup(w.ctx, i);
      assert.ok(w.ctx.isSetUp(guild), `/setup finished: ${textOf(i)}`);
    } finally {
      w.ctx.syncAll = syncAll;
    }
    w.logs.clear(); // /setup's own warnings are not what these tests look at
  }
  return w;
}

const sync = (w) => syncChannelContent(w.ctx, w.guild);
const channel = (w, key) => w.ctx.channel(w.guild, key);
const messagesIn = (ch) => [...ch.messages.cache.values()];
const attachmentsOf = (message) => [...message.attachments.values()].map((a) => [a.name, a.path]);
const ops = (entries) => entries.map((e) => e.op);

/** The messages of the post of `key`, in order (from the store record). */
function postOf(w, key) {
  const rec = w.g.messages[`content:${key}`];
  assert.ok(rec, `content:${key} is recorded`);
  const ch = w.guild.channels.cache.get(rec.channelId);
  return rec.messageIds.map((id) => ch.messages.cache.get(id));
}

/** The lines of a content file that use no placeholder: they must appear in the post as they are. */
function plainLines(file) {
  return fs
    .readFileSync(file, 'utf8')
    .replace(/\r\n?/g, '\n')
    .replace(/<!--[\s\S]*?-->/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && line !== '---' && !line.includes('{'));
}

/** /refresh by `member`, routed like src/bot.js. */
async function runRefresh(w, member, { locale = 'en-US' } = {}) {
  const interaction = createChatInput({
    guild: w.guild,
    member,
    channel: channel(w, 'staff.commands') ?? w.guild.fake.general,
    command: content.commands[0],
    locale,
  });
  const mark = w.client.calls.mark();
  const syncsBefore = w.syncAllCalls.length;
  await routeInteraction(w.ctx, interaction);
  const calls = w.client.calls.since(mark);
  return {
    interaction,
    calls,
    types: interaction.responses.map((r) => r.type),
    text: textOf(interaction),
    embed: interaction.response?.embeds[0] ?? null,
    syncs: w.syncAllCalls.length - syncsBefore,
    /** Requests other than the interaction responses. */
    work: calls.filter((e) => e.kind !== 'interaction'),
  };
}

/**
 * For this test, the bot reads PATHS[key] (e.g. 'channelContent') from a temporary copy in os.tmpdir(),
 * which the test may change: the real content/ folder is never written to.
 */
function useTempCopy(t, key) {
  const original = PATHS[key];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dbot-${key}-`));
  fs.cpSync(original, dir, { recursive: true });
  PATHS[key] = dir;
  t.after(() => {
    PATHS[key] = original;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/** Count of every state reload (ctx.reload → state.reload). */
function countReloads(w) {
  const counter = { n: 0 };
  const reload = w.state.reload;
  w.state.reload = async () => {
    counter.n++;
    return reload();
  };
  return counter;
}

// ============================================================================= sync

test('first sync: every content/channels file is posted in the channel of its key (info = text + banner, rules = 2 parts), verbatim, nobody pinged, no comment or placeholder left', async (t) => {
  const w = await world(t);
  assert.equal(CONTENT_KEYS.length, 12, 'six posts per language');
  const mark = w.client.calls.mark();
  const s = await sync(w);
  assert.deepEqual([...s.posted].sort(), CONTENT_KEYS);
  assert.deepEqual([s.edited, s.unchanged, s.removed, s.skipped, s.errors], [[], [], [], [], []]);
  const calls = w.client.calls.since(mark);
  assert.ok(calls.every((e) => e.op === 'channel.send' && !e.error), w.client.calls.describe(calls).join('\n'));

  for (const { channelKey, file } of listChannelContent()) {
    const ch = channel(w, channelKey);
    assert.ok([ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(ch.type), channelKey);
    assert.equal(w.g.messages[`content:${channelKey}`].channelId, ch.id);
    const post = postOf(w, channelKey);
    assert.deepEqual(messagesIn(ch), post, `${channelKey}: the channel holds exactly this post`);
    for (const msg of post) {
      assert.equal(msg.author.id, w.client.user.id);
      assert.deepEqual(msg.allowedMentions, { parse: [] }, `${channelKey}: posts never ping`);
      assert.deepEqual(msg.pings, NO_PINGS);
      assert.ok(!/<!--|-->|\{\w+(:[^{}\s]+)?\}/.test(msg.content), `${channelKey}: ${msg.content}`);
    }
    const text = post.map((m) => m.content).join('\n');
    for (const line of plainLines(file)) assert.ok(text.includes(line), `${channelKey} contains "${line}"`);
  }

  for (const lang of LANGS) {
    const info = postOf(w, `${lang}.info`);
    assert.equal(info.length, 2, `${lang}.info: the text, then the banner right under the invite card`);
    assert.match(info[0].content, lang === 'ru' ? /^## Социальные сети / : /^## Our social /);
    assert.equal(info[0].attachments.size, 0);
    assert.equal(info[1].content, '', 'the banner message has no text');
    assert.deepEqual(attachmentsOf(info[1]), [['banner.png', resolveAsset('banner', lang)]]);
    assert.ok(BigInt(info[0].id) < BigInt(info[1].id), 'in order');

    const rules = postOf(w, `${lang}.rules`);
    assert.equal(rules.length, 2, `${lang}.rules is split at its --- line`);
    assert.match(rules[0].content, /^## 📕 /);
    assert.match(rules[1].content, /^## 🎮 /);
    for (const key of ['amnesty', 'becomemedia', 'donate', 'verify']) assert.equal(postOf(w, `${lang}.${key}`).length, 1, `${lang}.${key}`);
  }
  assert.ok(w.logs.has('[content] "Plaque Rust": 12 posted, 0 edited, 0 removed, 0 unchanged.', 'info'));
});

test('info post with the shipped config: lines with EMPTY links (vk, tiktok, siteMirror) are hidden, the invite is a bare link (Discord shows a server card), the store emoji is the uploaded one, no server line without an address', async (t) => {
  const w = await world(t);
  const { links, servers } = w.ctx.config;
  assert.deepEqual([links.vk, links.tiktok, links.siteMirror, links.discord], ['', '', '', ''], 'precondition: the shipped config');
  assert.ok(servers.every((s) => !s.address), 'precondition: no server address yet');
  await sync(w);

  const store = `<:store:${w.g.emojis.store.id}>`; // assets/emojis/store.png, uploaded by /setup
  const invite = `https://discord.gg/${w.g.invite}`; // the permanent invite /setup created
  assert.equal(
    postOf(w, 'en.info')[0].content,
    [
      '## Our social 🟢',
      `Store: <https://plaquerust.xyz/> ${store}`,
      `Discord: ${invite} 💬`,
      'Website: <https://plaquerust.xyz/> 🌐',
      '',
      '## How to connect? 🖥️',
    ].join('\n'),
  );
  assert.equal(
    postOf(w, 'ru.info')[0].content,
    [
      '## Социальные сети 🟢',
      `Магазин: <https://plaquerust.xyz/> ${store}`,
      `Discord: ${invite} 💬`,
      'Сайт: <https://plaquerust.xyz/> 🌐',
      '',
      '## Как подключиться? 🖥️',
    ].join('\n'),
  );
});

test('{servers}: only the servers that have an address are listed, one serverLine each, in both languages', async (t) => {
  const w = await world(t, {
    config: {
      servers: [
        { name: 'Plaque Rust', address: '' },
        { name: 'Plaque Rust #2 Monthly', address: '203.0.113.7:28015' },
        { name: 'Plaque Rust #3 Build', address: 'build.plaquerust.xyz:28016' },
      ],
    },
  });
  await sync(w);
  for (const lang of LANGS) {
    const lines = postOf(w, `${lang}.info`)[0].content.split('\n');
    const heading = lines.findIndex((line) => line.startsWith('## ') && line.endsWith('🖥️'));
    assert.ok(heading > 0, lang);
    assert.deepEqual(lines.slice(heading + 1), [
      'Plaque Rust #2 Monthly | connect 203.0.113.7:28015 📶',
      'Plaque Rust #3 Build | connect build.plaquerust.xyz:28016 📶',
    ]);
  }
});

test('second sync is a no-op: everything unchanged, not a single request', async (t) => {
  const w = await world(t);
  await sync(w);
  const mark = w.client.calls.mark();
  const s = await sync(w);
  assert.deepEqual([...s.unchanged].sort(), CONTENT_KEYS);
  assert.deepEqual([s.posted, s.edited, s.removed, s.skipped, s.errors], [[], [], [], [], []]);
  await content.sync(w.ctx, w.guild); // what ctx.syncAll runs (startup, /setup, /refresh)
  assert.deepEqual(w.client.calls.since(mark), []);
});

test('a changed setting edits the affected posts in place (same messages, nothing new), a link that is no longer empty shows its line, the banner stays attached, other posts untouched', async (t) => {
  const w = await world(t);
  await sync(w);
  const before = Object.fromEntries(CONTENT_KEYS.map((key) => [key, postOf(w, key).map((m) => m.id)]));

  w.state.config = deepMerge(w.state.config, { links: { store: 'https://shop.plaquerust.xyz/', vk: 'https://vk.com/plaquerust' } });
  const mark = w.client.calls.mark();
  const s = await sync(w);
  assert.deepEqual([...s.edited].sort(), STORE_POSTS);
  assert.deepEqual([...s.unchanged].sort(), CONTENT_KEYS.filter((key) => !STORE_POSTS.includes(key)));
  assert.deepEqual([s.posted, s.removed, s.errors], [[], [], []]);

  const requests = w.client.calls.ofKind('message', mark);
  assert.ok(requests.every((e) => e.op === 'message.edit'), w.client.calls.describe(requests).join('\n'));
  const changed = new Set(STORE_POSTS.flatMap((key) => before[key]));
  assert.ok(requests.every((e) => changed.has(e.targetId)), 'only messages of the changed posts are edited');
  for (const key of STORE_POSTS) assert.ok(requests.some((e) => e.targetId === before[key][0]), `${key} edited`);
  for (const key of CONTENT_KEYS) assert.deepEqual(postOf(w, key).map((m) => m.id), before[key], `${key}: same messages`);

  const [enInfo, enBanner] = postOf(w, 'en.info');
  assert.ok(enInfo.content.includes('Store: <https://shop.plaquerust.xyz/>'), enInfo.content);
  assert.ok(enInfo.content.includes('\nVKontakte: <https://vk.com/plaquerust> 💙\n'), enInfo.content);
  assert.ok(postOf(w, 'ru.info')[0].content.includes('\nВКонтакте: <https://vk.com/plaquerust> 💙\n'));
  assert.ok(!enInfo.content.includes('TikTok'), 'still empty → still hidden');
  assert.ok(postOf(w, 'ru.donate')[0].content.includes('<https://shop.plaquerust.xyz/>'));
  assert.ok(enInfo.editedTimestamp, 'edited, not re-posted');
  assert.deepEqual(attachmentsOf(enBanner), [['banner.png', resolveAsset('banner', 'en')]], 'the banner is still attached');
  assert.equal(enBanner.content, '');
});

test('a post message deleted by hand is posted again on the next sync — the whole post, in order, without leftovers; other posts untouched', async (t) => {
  const w = await world(t);
  await sync(w);
  const [text, banner] = postOf(w, 'ru.info');
  removeMessage(banner);

  const mark = w.client.calls.mark();
  const s = await sync(w);
  assert.deepEqual(s.posted, ['ru.info']);
  assert.deepEqual([...s.unchanged].sort(), CONTENT_KEYS.filter((key) => key !== 'ru.info'));
  const requests = w.client.calls.ofKind('message', mark);
  assert.deepEqual(ops(requests), ['message.delete', 'channel.send', 'channel.send']);
  assert.equal(requests[0].targetId, text.id, 'the surviving half is replaced, so the order stays right');
  assert.equal(text.deleted, true);

  const now = postOf(w, 'ru.info');
  assert.deepEqual(messagesIn(channel(w, 'ru.info')), now, 'exactly the new post');
  assert.equal(now[0].content, text.content);
  assert.deepEqual(attachmentsOf(now[1]).map(([name]) => name), ['banner.png']);
  assert.deepEqual(w.g.messages['content:ru.info'].messageIds, now.map((m) => m.id));
});

test('posts of content files that were removed are deleted and their records dropped; other modules\' records are left alone', async (t) => {
  const w = await world(t);
  await sync(w);
  const chat = channel(w, 'ru.chat');
  // Posted by an older version of the bot from a file that no longer exists:
  const old = createMessage(chat, { author: w.client.user, content: 'An old post whose file was deleted' });
  w.g.messages['content:ru.oldpost'] = { channelId: chat.id, messageIds: [old.id], hash: 'x' };
  // …and one whose channel is gone too:
  w.g.messages['content:en.gonechannel'] = { channelId: '100000000000000002', messageIds: ['100000000000000003'], hash: 'x' };
  const panel = { channelId: channel(w, 'gate.language').id, messageIds: ['100000000000000004'], hash: 'x' };
  w.g.messages['panel:language'] = panel;

  const mark = w.client.calls.mark();
  const s = await sync(w);
  assert.deepEqual([...s.removed].sort(), ['en.gonechannel', 'ru.oldpost']);
  assert.deepEqual([...s.unchanged].sort(), CONTENT_KEYS);
  assert.deepEqual(w.client.calls.ofKind('message', mark).map((e) => [e.op, e.targetId]), [['message.delete', old.id]]);
  assert.equal(old.deleted, true);
  assert.equal(w.g.messages['content:ru.oldpost'], undefined);
  assert.equal(w.g.messages['content:en.gonechannel'], undefined);
  assert.deepEqual(w.g.messages['panel:language'], panel, 'not a content record: untouched');

  const again = w.client.calls.mark();
  assert.deepEqual((await sync(w)).removed, []);
  assert.deepEqual(w.client.calls.since(again), []);
});

test('a content file deleted from content/channels → its post is deleted on the next sync; a file emptied down to a comment → its post is deleted too', async (t) => {
  const dir = useTempCopy(t, 'channelContent');
  const w = await world(t);
  await sync(w);
  const gone = [...postOf(w, 'ru.donate'), ...postOf(w, 'en.verify')];
  fs.rmSync(path.join(dir, 'ru', 'donate.md'));
  fs.writeFileSync(path.join(dir, 'en', 'verify.md'), '<!-- Nothing to post here for now. -->\n');

  const mark = w.client.calls.mark();
  const s = await sync(w);
  assert.deepEqual([...s.removed].sort(), ['en.verify', 'ru.donate']);
  assert.deepEqual(
    w.client.calls.ofKind('message', mark).map((e) => `${e.op} ${e.targetId}`).sort(),
    gone.map((m) => `message.delete ${m.id}`).sort(),
  );
  assert.ok(gone.every((m) => m.deleted));
  assert.equal(w.g.messages['content:ru.donate'], undefined);
  assert.equal(w.g.messages['content:en.verify'], undefined);
  assert.deepEqual(messagesIn(channel(w, 'ru.donate')), []);
  assert.deepEqual(messagesIn(channel(w, 'en.verify')), []);

  const again = w.client.calls.mark();
  const next = await sync(w);
  assert.deepEqual(next.removed, []);
  assert.ok(next.unchanged.includes('en.verify'), 'an empty file without a post is simply unchanged');
  assert.deepEqual(w.client.calls.since(again), []);
});

test('an {attach:} image that does not exist: the post goes out without it and the console says so; once the setting points at a real image the post is replaced', async (t) => {
  const w = await world(t, { config: { assets: { banner: 'no-such-banner' } } });
  await sync(w);
  for (const lang of LANGS) {
    const info = postOf(w, `${lang}.info`);
    assert.equal(info.length, 1, `${lang}.info: no empty banner message`);
    assert.equal(info[0].attachments.size, 0);
  }
  assert.ok(w.logs.has('{attach:banner}: no such image in assets/ — skipped.', 'warn'), w.logs.of('warn').join('\n'));

  w.state.config = deepMerge(w.state.config, { assets: { banner: 'banner' } });
  const s = await sync(w);
  assert.deepEqual([...s.posted].sort(), ['en.info', 'ru.info']);
  for (const lang of LANGS) {
    const info = postOf(w, `${lang}.info`);
    assert.equal(info.length, 2);
    assert.deepEqual(attachmentsOf(info[1]), [['banner.png', resolveAsset('banner', lang)]]);
    assert.deepEqual(messagesIn(channel(w, `${lang}.info`)), info, 'the text-only post was replaced, not duplicated');
  }
});

test('a content file whose channel is missing or not a text channel is skipped with ONE console warning per channel (not one per sync), and posted once the channel is back', async (t) => {
  const w = await world(t);
  await sync(w);
  removeChannel(channel(w, 'ru.verify')); // deleted by hand
  const forum = addChannel(w.guild, { name: 'verify-tag', type: ChannelType.GuildForum });
  const enVerify = w.g.channels['en.verify'];
  w.g.channels['en.verify'] = forum.id; // e.g. the layout turned it into a forum

  await sync(w);
  const s = await sync(w);
  assert.deepEqual(
    [...s.skipped].sort((a, b) => a.key.localeCompare(b.key)),
    [
      { key: 'en.verify', reason: 'type' },
      { key: 'ru.verify', reason: 'missing' },
    ],
  );
  assert.equal(s.unchanged.length, CONTENT_KEYS.length - 2);
  const warnings = w.logs.of('warn');
  assert.equal(warnings.length, 2, warnings.join('\n'));
  assert.ok(
    warnings.includes(
      `[content] ${path.join('content', 'channels', 'ru', 'verify.md')} is not posted in "Plaque Rust": there is no channel "ru.verify" (add it to config/layout.js and run /setup).`,
    ),
    warnings.join('\n'),
  );
  assert.ok(warnings.some((x) => x.includes('channel "en.verify" is not a text or announcement channel')), warnings.join('\n'));

  const back = addChannel(w.guild, { name: 'verify-tag', type: ChannelType.GuildText }); // /setup re-created it
  w.g.channels['ru.verify'] = back.id;
  w.g.channels['en.verify'] = enVerify;
  const after = await sync(w);
  assert.deepEqual(after.posted, ['ru.verify']);
  assert.deepEqual(after.skipped, []);
  assert.deepEqual(messagesIn(back), postOf(w, 'ru.verify'));

  removeChannel(back); // gone again later → reported again (once)
  await sync(w);
  await sync(w);
  assert.equal(w.logs.of('warn').filter((x) => x.includes('there is no channel "ru.verify"')).length, 2);
});

test('one failing file does not stop the others; content.sync() then throws the joined failures so that ctx.syncAll reports them', async (t) => {
  const w = await world(t);
  await sync(w);
  const amnesty = channel(w, 'ru.amnesty');
  removeMessage(postOf(w, 'ru.amnesty')[0]); // needs a new post…
  w.client.calls.failOn('channel.send', { code: 50013, when: (e) => e.targetId === amnesty.id, times: Infinity }); // …that Discord refuses

  await assert.rejects(content.sync(w.ctx, w.guild), { message: 'ru.amnesty: Missing Permissions' });
  const s = await sync(w);
  assert.deepEqual(s.errors, [{ key: 'ru.amnesty', message: 'Missing Permissions' }]);
  assert.deepEqual([...s.unchanged].sort(), CONTENT_KEYS.filter((key) => key !== 'ru.amnesty'), 'every other file still processed');
  assert.ok(w.logs.has('[content] Could not sync ru.amnesty in "Plaque Rust":', 'error'));
  assert.deepEqual(await w.ctx.syncAll(w.guild), ['content: ru.amnesty: Missing Permissions']);
});

test('overlapping syncs of one server run one after another: nothing is posted twice', async (t) => {
  const w = await world(t);
  // Every send takes a moment, so two runs side by side would both find the posts missing.
  w.client.calls.on('channel.send', () => new Promise((resolve) => setImmediate(resolve)));
  const mark = w.client.calls.mark();
  const [a, b] = await Promise.all([sync(w), sync(w)]);
  assert.deepEqual([...a.posted].sort(), CONTENT_KEYS);
  assert.deepEqual([...b.unchanged].sort(), CONTENT_KEYS, 'the second run waited for the first');
  let total = 0;
  for (const key of CONTENT_KEYS) {
    assert.deepEqual(messagesIn(channel(w, key)), postOf(w, key), `${key}: no duplicates`);
    total += postOf(w, key).length;
  }
  assert.equal(w.client.calls.count('channel.send', mark), total);
});

// ============================================================================= /refresh

test('/refresh: admin-only by default, and refused at runtime for non-admins (ephemeral, in their language) — nothing reloaded, synced or sent', async (t) => {
  const w = await world(t);
  const json = content.commands[0].toJSON();
  assert.equal(json.name, 'refresh');
  assert.equal(json.default_member_permissions, String(P.Administrator));
  assert.ok(json.description.length <= 100 && json.description_localizations.ru.length <= 100);

  const reloads = countReloads(w);
  const moderator = createMember(w.guild, { username: 'mod', roles: [w.ctx.role(w.guild, 'moderator'), w.ctx.role(w.guild, 'ru')] });
  const r = await runRefresh(w, moderator, { locale: 'en-US' });
  assert.deepEqual(r.types, ['reply']);
  assert.equal(r.interaction.ephemeral, true);
  assert.equal(r.text, tr(COMMON, 'ru', 'noPermission'), 'in the language the moderator picked');
  assert.equal(reloads.n, 0);
  assert.equal(r.syncs, 0);
  assert.deepEqual(r.work, []);
});

test('/refresh by an admin: re-reads config/config.js, updates the posts and reports what changed (ephemeral embed)', async (t) => {
  const w = await world(t);
  // The bot was started with an older store link; config.js on disk has the current one.
  w.state.config = deepMerge(w.state.config, { links: { store: 'https://old-shop.plaquerust.xyz/' } });
  await sync(w);
  assert.ok(postOf(w, 'en.info')[0].content.includes('<https://old-shop.plaquerust.xyz/>'));

  const reloads = countReloads(w);
  const admin = createMember(w.guild, { username: 'boss', roles: [w.ctx.role(w.guild, 'admin')] });
  const r = await runRefresh(w, admin);
  assert.deepEqual(r.types, ['deferReply', 'editReply']);
  assert.equal(r.interaction.ephemeral, true);
  assert.equal(reloads.n, 1);
  assert.equal(r.syncs, 1);
  assert.equal(w.ctx.config.links.store, 'https://plaquerust.xyz/', 'settings re-read from disk');
  assert.ok(postOf(w, 'en.info')[0].content.includes('Store: <https://plaquerust.xyz/>'));
  assert.ok(postOf(w, 'ru.donate')[0].content.includes('<https://plaquerust.xyz/>'));

  const e = r.embed;
  assert.ok(e, r.text);
  assert.equal(e.title, '🔄 Refresh complete');
  assert.equal(e.description, 'Settings were reloaded, and every bot post and panel was checked and updated where needed.');
  assert.equal(e.color, w.ctx.brandColor());
  assert.deepEqual(e.fields.map((f) => f.name), ['📄 Channel posts (content/channels)', 'Changes']);
  assert.equal(
    e.fields[0].value,
    `🆕 New: **0** · ✏️ Updated: **4** · ✅ Unchanged: **${CONTENT_KEYS.length - 4}** · 🗑️ Removed: **0** · ⏭️ Skipped: **0**`,
  );
  assert.deepEqual(e.fields[1].value.split('\n').sort(), STORE_POSTS.map((key) => `✏️ <#${channel(w, key).id}>`).sort());
  assert.equal(e.footer.text, 'Changes to channels and roles (config/layout.js) are applied with /setup.');
  assert.ok(e.timestamp);
  assert.deepEqual(r.interaction.response.pings, NO_PINGS);

  const again = await runRefresh(w, w.owner);
  assert.equal(again.embed.fields[0].value, `🆕 New: **0** · ✏️ Updated: **0** · ✅ Unchanged: **${CONTENT_KEYS.length}** · 🗑️ Removed: **0** · ⏭️ Skipped: **0**`);
  assert.deepEqual(again.embed.fields.map((f) => f.name), ['📄 Channel posts (content/channels)'], 'no changes listed');
  assert.deepEqual(again.work.filter((e) => e.kind === 'message'), [], 'nothing re-sent');
});

test('/refresh: settings that do not load → the error (code block, syntax hint or file:line) and nothing synced', async (t) => {
  const w = await world(t);
  await sync(w);

  w.state.reload = async () => {
    throw new SyntaxError("Unexpected identifier 'vk'");
  };
  const r = await runRefresh(w, w.owner, { locale: 'ru' });
  assert.deepEqual(r.types, ['deferReply', 'editReply']);
  assert.equal(r.interaction.ephemeral, true);
  assert.match(r.text, /^❌ Не удалось перечитать настройки, поэтому ничего не изменилось/);
  assert.ok(r.text.includes("\n```\nUnexpected identifier 'vk'\n```\n"), r.text);
  assert.match(r.text, /node --check config\/config\.js/);
  assert.equal(r.syncs, 0);
  assert.deepEqual(r.work, []);

  const runtime = new ReferenceError('MyServer is not defined');
  runtime.stack =
    'ReferenceError: MyServer is not defined\n' +
    '    at file:///C:/Users/Admin/Desktop/bot/config/layout.js?v=1712-3:12:9\n' +
    '    at ModuleJob.run (node:internal/modules/esm/module_job:343:25)';
  w.state.reload = async () => {
    throw runtime;
  };
  const r2 = await runRefresh(w, w.owner);
  assert.match(r2.text, /^❌ Could not reload the settings/);
  assert.ok(r2.text.includes('\n```\nMyServer is not defined\n    at config/layout.js:12:9\n```'), r2.text);
  assert.ok(!r2.text.includes('node --check'), 'the location is known: no syntax hint');

  w.state.reload = async () => {
    throw new Error(`Invalid settings:\n  - ${'x'.repeat(5000)} \`\`\` end`);
  };
  const r3 = await runRefresh(w, w.owner);
  const edit = r3.calls.find((e) => e.op === 'interaction.editReply');
  assert.ok(edit && !edit.error, `accepted by Discord (≤ 2000 characters): ${edit?.error?.message}`);
  assert.equal((r3.text.match(/```/g) ?? []).length, 2, 'the code block is not broken by backticks in the error');
});

test('/refresh before /setup: the settings are reloaded, then "run /setup first"', async (t) => {
  const w = await world(t, { setUp: false });
  const reloads = countReloads(w);
  const r = await runRefresh(w, w.owner);
  assert.deepEqual(r.types, ['deferReply', 'editReply']);
  assert.equal(r.text, `✅ Settings reloaded.\n${tr(COMMON, 'en', 'notSetUp')}`);
  assert.equal(reloads.n, 1);
  assert.equal(r.syncs, 0);
});

test('/refresh summary in the admin\'s language: skipped posts and every module\'s errors, each listed once, within Discord\'s embed limits', async (t) => {
  const panels = {
    name: 'panels',
    async sync() {
      throw new Error('Missing Access');
    },
  };
  const w = await world(t, { modules: [content, panels] });
  await sync(w);
  removeChannel(channel(w, 'ru.becomemedia'));
  removeMessage(postOf(w, 'en.donate')[0]);
  const donate = channel(w, 'en.donate');
  w.client.calls.failOn('channel.send', { code: 40005, when: (e) => e.targetId === donate.id, times: Infinity });

  const r = await runRefresh(w, w.owner, { locale: 'ru' });
  const edit = r.calls.find((e) => e.op === 'interaction.editReply');
  assert.ok(edit && !edit.error, `the summary is accepted by Discord: ${edit?.error?.message}`);
  const e = r.embed;
  assert.equal(e.title, '⚠️ Обновление завершено с ошибками');
  assert.equal(e.color, 0xe53935);
  assert.deepEqual(e.fields.map((f) => f.name), ['📄 Посты в каналах (content/channels)', 'Пропущено', 'Ошибки (подробности в консоли бота)']);
  assert.equal(
    e.fields[0].value,
    `🆕 Новых: **0** · ✏️ Изменено: **0** · ✅ Без изменений: **${CONTENT_KEYS.length - 2}** · 🗑️ Удалено: **0** · ⏭️ Пропущено: **1**`,
  );
  assert.equal(e.fields[1].value, '`ru.becomemedia`: такого канала нет: добавьте его в config/layout.js и выполните /setup');
  assert.deepEqual(e.fields[2].value.split('\n'), ['• `en.donate`: Request entity too large', '• panels: Missing Access']);
  assert.equal(e.footer.text, 'Изменения каналов и ролей (config/layout.js) применяются командой /setup.');
});
