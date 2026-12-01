// /setup repairing an existing server without undoing what staff did or stalling: channels locked with /lock,
// Discord's rename rate limit, changed emoji pictures, existing channels adopted by name, and the texts of the
// Community warning. Real setup module + real config/layout, fake Discord, temporary store.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChannelType, OverwriteType, PermissionFlagsBits as P, RateLimitError } from 'discord.js';
import { PATHS } from '../src/core/paths.js';
import { fileHash, listEmojiAssets } from '../src/core/assets.js';
import { emojiString } from '../src/core/template.js';
import { addChannel, addRole, createMember, removeChannel, textOf } from './helpers/fake-discord.js';
import { rateLimitError, runSetup, world } from './helpers/setup-world.js';

const LOCK = { SendMessages: false, SendMessagesInThreads: false, CreatePublicThreads: false, CreatePrivateThreads: false };
const UNLOCK = { SendMessages: null, SendMessagesInThreads: null, CreatePublicThreads: null, CreatePrivateThreads: null };
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const describe = (w, entries) => w.client.calls.describe(entries);
/** The English text of the staff copy of the report (config.staffLanguage is 'en'). */
const staffCopy = (r) => textOf(r.calls.find((e) => e.op === 'channel.send')?.result);

/** For this test, assets/emojis is a temporary copy the test may change (the real folder is never written to). */
function useTempEmojis(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-emojis-'));
  for (const f of fs.readdirSync(PATHS.emojis)) fs.copyFileSync(path.join(PATHS.emojis, f), path.join(dir, f));
  const original = PATHS.emojis;
  PATHS.emojis = dir;
  t.after(() => {
    PATHS.emojis = original;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

// ============================================================================= /lock

test('a channel locked with /lock stays locked through /setup — without a single request — and the report says so', async (t) => {
  const w = await world(t);
  await runSetup(w);
  const { guild, ctx, g } = w;
  const mod = ctx.role(guild, 'moderator');
  const chat = ctx.channel(guild, 'en.chat'); // the plan gives moderators no overwrite here
  const staff = ctx.channel(guild, 'staff.chat'); // here it does (view)
  // What /lock does (moderation/channels.js), and its record — /setup only relies on the record's key.
  for (const ch of [chat, staff]) {
    await ch.permissionOverwrites.edit(guild.id, LOCK);
    await ch.permissionOverwrites.edit(mod.id, { SendMessages: true });
  }
  g.meta.locks = { [chat.id]: { roles: [] }, [staff.id]: { whatever: 'shape' } };
  const member = createMember(guild, { roles: [ctx.role(guild, 'en')] });
  const moderator = createMember(guild, { roles: [mod, ctx.role(guild, 'en')] });

  const r = await runSetup(w);
  assert.deepEqual(describe(w, r.mutations), [], 'a locked channel already is what /setup wants');
  assert.ok(!chat.permissionsFor(member).has(P.SendMessages), 'members still cannot write');
  assert.ok(!chat.permissionsFor(member).has(P.CreatePublicThreads), 'nor start threads');
  assert.ok(chat.permissionsFor(member).has(P.ViewChannel), 'but still see the channel');
  assert.ok(chat.permissionsFor(moderator).has(P.SendMessages), 'moderators can write');
  assert.ok(staff.permissionsFor(moderator).has(P.SendMessages));
  assert.match(r.report, new RegExp(`🔒 Kept the /lock of #${esc(chat.name)}, #${esc(staff.name)}: members still cannot write there\\. /unlock lifts it\\.`));
  const ru = await runSetup(w, { locale: 'ru' });
  assert.match(ru.report, /🔒 Блокировка \/lock сохранена: .* — участники по-прежнему не могут там писать\. Снять её можно командой \/unlock\./);

  // A rename from the layout and a lock undone by hand (the record remains): /setup renames and locks again.
  chat.name = 'renamed-by-hand';
  await chat.permissionOverwrites.edit(guild.id, UNLOCK);
  assert.ok(chat.permissionsFor(member).has(P.SendMessages));
  const r2 = await runSetup(w);
  assert.deepEqual(describe(w, r2.mutations), ['channel.edit renamed-by-hand {name,permissionOverwrites}']);
  assert.ok(!chat.permissionsFor(member).has(P.SendMessages), 'locked again: the record says so');

  // /unlock: the record goes and the plan's overwrites come back — then /setup has nothing to do.
  for (const ch of [chat, staff]) await ch.permissionOverwrites.edit(guild.id, UNLOCK);
  await chat.permissionOverwrites.delete(mod.id);
  await staff.permissionOverwrites.edit(mod.id, { SendMessages: null });
  g.meta.locks = {};
  const r3 = await runSetup(w);
  assert.deepEqual(describe(w, r3.mutations), []);
  assert.ok(chat.permissionsFor(member).has(P.SendMessages));
  assert.doesNotMatch(r3.report, /Kept the \/lock/);
});

test('a locked channel denies writing even to a managed role the plan lets write (like /lock switches such roles to deny)', async (t) => {
  // A layout where the language role itself is allowed to write in one channel.
  const w = await world(t);
  await runSetup(w);
  const { guild, ctx, g } = w;
  const chat = ctx.channel(guild, 'ru.chat');
  const ru = ctx.role(guild, 'ru');
  const plan = ctx.plan.channels.find((c) => c.key === 'ru.chat');
  plan.overwrites.find((o) => o.target === 'ru').allow.push('SendMessages', 'CreatePublicThreads');
  await runSetup(w);
  const member = createMember(guild, { roles: [ru] });
  assert.ok(chat.permissionOverwrites.cache.get(ru.id).allow.has(P.SendMessages), 'the plan is applied');

  g.meta.locks = { [chat.id]: {} };
  const r = await runSetup(w);
  assert.deepEqual(describe(w, r.mutations), [`channel.edit ${chat.name} {permissionOverwrites}`]);
  assert.ok(!chat.permissionsFor(member).has(P.SendMessages), 'the role allow would otherwise beat the @everyone deny');
  assert.ok(chat.permissionOverwrites.cache.get(ru.id).deny.has(P.SendMessages | P.CreatePublicThreads), 'every lock permission it allowed');
  assert.ok(!chat.permissionsFor(member).has(P.CreatePublicThreads));
  assert.ok(chat.permissionsFor(createMember(guild, { roles: [ctx.role(guild, 'moderator'), ru] })).has(P.SendMessages));
});

// ============================================================================= Discord's rename rate limit

test('a rename Discord rate-limits does not stall /setup: the permissions are repaired at once, the rename waits for a later run', async (t) => {
  const w = await world(t);
  await runSetup(w);
  const { guild, ctx } = w;
  const rules = ctx.channel(guild, 'en.rules');
  const planName = rules.name;
  rules.name = 'renamed-by-hand';
  rules.permissionOverwrites._replace([...rules.permissionOverwrites.cache.values()].map((o) => ({ ...o.toJSON(), deny: 0n })));
  const member = createMember(guild, { roles: [ctx.role(guild, 'en')] });
  assert.ok(rules.permissionsFor(member).has(P.SendMessages), 'read-only lost');
  const stop = w.client.calls.failOn('channel.edit', {
    error: rateLimitError({ retryAfter: 540_000 }),
    when: (e) => e.keys.includes('name') || e.keys.includes('topic'),
    times: Infinity,
  });

  const r = await runSetup(w, { locale: 'ru' });
  const edits = r.mutations.filter((e) => e.op === 'channel.edit');
  assert.deepEqual(
    edits.map((e) => [e.keys, e.error instanceof RateLimitError]),
    [
      [['name', 'permissionOverwrites'], true],
      [['permissionOverwrites'], false],
    ],
    'one request as usual, then the same without the name',
  );
  assert.equal(rules.name, 'renamed-by-hand', 'not renamed yet');
  assert.ok(!rules.permissionsFor(member).has(P.SendMessages), 'read-only again right away');
  assert.match(
    r.report,
    /#renamed-by-hand: название или описание пока не изменено — Discord разрешает менять их у одного канала только 2 раза за 10 минут\. Запустите \/setup ещё раз через 9 мин\./,
  );
  assert.match(
    staffCopy(r),
    /#renamed-by-hand: name\/topic not changed yet — Discord allows only 2 such changes per channel every 10 minutes\. Run \/setup again in 9 min\./,
  );
  assert.match(r.report, /создано — 0, обновлено — 1/);
  assert.equal(w.g.setup.done, true, 'the run went on to the end');

  stop();
  const r2 = await runSetup(w);
  assert.deepEqual(describe(w, r2.mutations), ['channel.edit renamed-by-hand {name}']);
  assert.equal(rules.name, planName);
  assert.deepEqual(describe(w, (await runSetup(w)).mutations), []);
});

test('a rate-limited topic-only change sends nothing else; other rate-limited requests get a readable "try again" text', async (t) => {
  const w = await world(t);
  await runSetup(w);
  const { guild, ctx, g } = w;
  const chat = ctx.channel(guild, 'staff.chat');
  chat.topic = 'changed by hand';
  w.client.calls.failOn('channel.edit', { error: rateLimitError({ retryAfter: 61_000 }) });
  const r = await runSetup(w);
  assert.equal(r.mutations.filter((e) => e.op === 'channel.edit').length, 1, 'no second request: nothing else to change');
  assert.match(r.report, new RegExp(`#${esc(chat.name)}: name/topic not changed yet — .* Run /setup again in 2 min\\.`));
  assert.equal(chat.topic, 'changed by hand');

  // Any other request rejected by the rate limit (src/bot.js rejects waits > 30 s): no empty error text.
  guild.invites.cache.delete(g.invite);
  w.client.calls.failOn('invites.create', { error: rateLimitError({ retryAfter: 120_000, route: '/channels/:id/invites', method: 'POST' }) });
  w.client.calls.failOn('channels.create', { error: rateLimitError({ retryAfter: 30_500, route: '/guilds/:id/channels', method: 'POST' }) });
  removeChannel(ctx.channel(guild, 'en.chat')); // deleted by hand → created again
  const r2 = await runSetup(w, { locale: 'ru' });
  assert.match(r2.report, /Не удалось создать ссылку-приглашение: Discord временно ограничил запросы — повторите через 2 мин\./);
  assert.match(staffCopy(r2), /Could not create the invite link: Discord rate limit, try again in 2 min/);
  assert.match(staffCopy(r2), /Could not create the channel "[^"]+": Discord rate limit, try again in 1 min/);
});

// ============================================================================= emojis

test('a changed emoji picture is uploaded again — new emoji first, then the old one deleted — and posts use the new one', async (t) => {
  const files = listEmojiAssets();
  const w = await world(t);
  await runSetup(w);
  const { guild, ctx, g } = w;
  const { name, path: file } = files[0];
  for (const f of files) assert.equal(g.emojis[f.name].hash, fileHash(f.path), `${f.name}: file hash stored`);
  const oldId = g.emojis[name].id;
  g.emojis[name].hash = 'an older picture';

  const r = await runSetup(w);
  assert.deepEqual(r.mutations.map((e) => [e.op, e.op === 'emojis.create' ? e.args[0].attachment : e.targetId]), [
    ['emojis.create', file],
    ['emoji.delete', oldId],
  ]);
  const now = g.emojis[name];
  assert.notEqual(now.id, oldId);
  assert.ok(guild.emojis.cache.has(now.id) && !guild.emojis.cache.has(oldId));
  assert.equal(now.hash, fileHash(file));
  assert.match(r.report, new RegExp(`\\*\\*Emojis uploaded:\\*\\* 1\\n\\*\\*Emojis replaced \\(new picture\\):\\*\\* :${name}:`));
  assert.equal(emojiString(ctx, guild, name), `<:${name}:${now.id}>`, 'texts render the new emoji');
  const ru = await runSetup(w, { locale: 'ru' });
  assert.deepEqual(describe(w, ru.mutations), [], 'idempotent');
  assert.doesNotMatch(ru.report, /Заменены эмодзи/);

  // Stored before hashes existed: taken as it is (no upload), the hash is filled in.
  delete g.emojis[name].hash;
  const r3 = await runSetup(w);
  assert.deepEqual(describe(w, r3.mutations), []);
  assert.equal(g.emojis[name].hash, fileHash(file));
});

test('replacing an emoji fails safe: a failed upload keeps the old one (retried next run), full slots are reported, a failed delete is reported', async (t) => {
  const files = listEmojiAssets();
  const w = await world(t);
  await runSetup(w);
  const { guild, g } = w;
  const { name } = files[0];
  const oldId = g.emojis[name].id;
  g.emojis[name].hash = 'an older picture';

  w.client.calls.failOn('emojis.create', { code: 50013 });
  const r = await runSetup(w);
  assert.match(r.report, new RegExp(`Could not replace the emoji :${name}: with its new picture — Missing Permissions`));
  assert.ok(guild.emojis.cache.has(oldId), 'the old emoji stays');
  assert.deepEqual([g.emojis[name].id, g.emojis[name].hash], [oldId, 'an older picture'], 'tried again next time');

  w.client.calls.failOn('emojis.create', { code: 30008 });
  const r2 = await runSetup(w, { locale: 'ru' });
  assert.match(r2.report, new RegExp(`Закончились свободные слоты для эмодзи, поэтому не загружены: :${name}:`));
  assert.ok(guild.emojis.cache.has(oldId));

  w.client.calls.failOn('emoji.delete', { code: 50013 });
  const r3 = await runSetup(w);
  assert.ok(guild.emojis.cache.has(g.emojis[name].id) && g.emojis[name].id !== oldId, 'the new one is in use');
  assert.match(r3.report, new RegExp(`The new picture of :${name}: was uploaded, but the old emoji could not be deleted — Missing Permissions\\. Delete it in Server Settings → Emoji\\.`));
});

test('replacing the file in assets/emojis is enough: the next /setup uploads the new picture; a file over 256 KB is reported (EN + RU)', async (t) => {
  const dir = useTempEmojis(t);
  const w = await world(t);
  await runSetup(w);
  const { g } = w;
  const files = listEmojiAssets();
  const target = files[0];
  const other = files.find((f) => fileHash(f.path) !== fileHash(target.path));
  const oldId = g.emojis[target.name].id;
  fs.copyFileSync(other.path, target.path); // the owner drops a new picture in under the same name
  fs.utimesSync(target.path, new Date(), new Date(Date.now() + 60_000));
  fs.writeFileSync(path.join(dir, 'big_picture.png'), Buffer.alloc(300 * 1024, 1));

  const r = await runSetup(w, { locale: 'ru' });
  assert.deepEqual(r.mutations.map((e) => e.op), ['emojis.create', 'emoji.delete']);
  assert.notEqual(g.emojis[target.name].id, oldId);
  assert.equal(g.emojis[target.name].hash, fileHash(other.path));
  assert.match(r.report, /Эмодзи :big_picture: не загружено: файл больше 256 КБ\./);
  assert.match(staffCopy(r), /The emoji :big_picture: was not uploaded: the file is bigger than 256 KB\./);
  assert.equal(g.emojis.big_picture, undefined);
});

// ============================================================================= existing channels taken over by name

test('existing channels adopted by name keep other roles\' / members\' overwrites, and the report says once who can still see them', async (t) => {
  const w = await world(t);
  const { guild, ctx } = w;
  const plan = ctx.plan.channels.find((c) => c.key === 'ru.chat');
  const cat = ctx.plan.categories.find((c) => c.key === 'ru.communication');
  const oldRu = addRole(guild, { name: 'RU-old' });
  const vip = addRole(guild, { name: 'VIP' });
  const owners = addRole(guild, { name: 'Owners', permissions: P.Administrator });
  const fan = createMember(guild, { username: 'fan' });
  const view = (id, type = OverwriteType.Role) => ({ id, type, allow: P.ViewChannel });
  const category = addChannel(guild, {
    name: cat.name,
    type: ChannelType.GuildCategory,
    permissionOverwrites: [{ id: guild.id, type: OverwriteType.Role, deny: P.ViewChannel }, view(oldRu.id)],
  });
  const chat = addChannel(guild, {
    name: plan.name,
    parent: category,
    permissionOverwrites: [
      { id: guild.id, type: OverwriteType.Role, deny: P.ViewChannel },
      view(oldRu.id),
      view(fan.id, OverwriteType.Member),
      view(owners.id), // sees everything anyway: not worth a warning
      { id: vip.id, type: OverwriteType.Role, allow: P.SendMessages }, // does not let anyone see it
    ],
  });

  const r = await runSetup(w, { locale: 'ru' });
  assert.equal(ctx.channel(guild, 'ru.chat').id, chat.id, 'adopted by name');
  assert.equal(ctx.category(guild, 'ru.communication').id, category.id);
  assert.ok(chat.permissionOverwrites.cache.get(oldRu.id)?.allow.has(P.ViewChannel), 'kept, as before');
  const english = createMember(guild, { roles: [ctx.role(guild, 'en'), oldRu] });
  assert.ok(chat.permissionsFor(english).has(P.ViewChannel), 'exactly what the warning is about');
  const copy = staffCopy(r);
  assert.match(
    copy,
    new RegExp(
      `@RU-old still has access to 📁 ${esc(cat.name)}, #${esc(chat.name)}: these existing channels were taken over by name, and /setup keeps the permissions of roles and members it does not manage\\. If that is not intended \\(e\\.g\\. an old language role\\), remove those permissions in the channel settings — otherwise they bypass the language choice\\.`,
    ),
  );
  assert.match(copy, new RegExp(`@fan still has access to #${esc(chat.name)}:`));
  assert.doesNotMatch(copy, /@Owners|@VIP/);
  assert.match(r.report, new RegExp(`У @RU-old по-прежнему есть доступ к 📁 ${esc(cat.name)}, #${esc(chat.name)}: эти существующие каналы найдены по названию`));

  const r2 = await runSetup(w);
  assert.doesNotMatch(r2.report, /still has access/, 'said once, when the channels are taken over');
});

// ============================================================================= texts

test('Community refused: the warning says announcement channels convert later, but a forum / stage stand-in must be deleted (EN + RU)', async (t) => {
  const w = await world(t, { guild: { communityMode: 'reject' } });
  const r = await runSetup(w, { locale: 'ru' });
  assert.match(
    r.report,
    /Не удалось включить режим сообщества \(Invalid Form Body[\s\S]*?\)\. Каналы объявлений и форумы созданы как обычные текстовые каналы, трибуны — как голосовые\. Включите сообщество \(Настройки сервера → Включить сообщество\) и снова запустите \/setup: каналы объявлений станут настоящими автоматически, а форум и трибуну так не превратить — удалите эти временные каналы \(сообщения в них пропадут\) и запустите \/setup ещё раз\./,
  );
  assert.match(
    staffCopy(r),
    /Could not turn on Community mode \(Invalid Form Body[\s\S]*?\)\. Announcement and forum channels were created as text channels, stage channels as voice channels\. Turn Community on in Server Settings → Enable Community, then run \/setup again: announcement channels are converted automatically, but a forum or stage cannot be — delete those stand-ins \(their messages are lost\) and run \/setup once more\./,
  );
});
