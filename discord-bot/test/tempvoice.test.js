// Join-to-create voice (src/features/tempvoice.js) on the fake Discord: creation in the hub's
// category, the owner's rights, deletion when empty (with the arrival grace period), the 10 s
// cooldown, races, start-up clean-up and outages. Mock timers drive the grace period, cooldown and Date.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, Events, OverwriteType, PermissionFlagsBits as P } from 'discord.js';
import tempvoice from '../src/features/tempvoice.js';
import {
  addChannel,
  createFakeClient,
  createFakeGuild,
  createMember,
  deepMerge,
  flushAsync,
  makeTestContext,
  removeChannel,
  seedLayout,
  setMemberRoles,
  setVoiceChannel,
  visibleChannels,
} from './helpers/fake-discord.js';
import {
  duplicateVoiceEvent,
  emitChannelDeleteLikeDiscordJs,
  enforceCategoryLimit,
  moveVoice,
  unavailableGuild,
} from './helpers/fake-discord-addons.js';

const BASE = { staffLanguage: 'en', tempVoice: { enabled: true, name: { ru: '🔊│{username}', en: '🔊│{username}' }, userLimit: 0 } };
const OWNER_RIGHTS = P.ManageChannels | P.MoveMembers | P.Speak | P.Stream;

/** A set-up server with both hubs and a normal voice channel per language; tempvoice initialised; mock timers. */
async function world(t, { config = {}, guildOptions = {} } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const client = createFakeClient();
  const env = await makeTestContext({ t, client, config: deepMerge(BASE, config), modules: [tempvoice], init: true });
  const guild = createFakeGuild({ client, name: 'Plaque Rust', ...guildOptions });
  const seeded = seedLayout(env.ctx, guild, { channels: ['ru.voicehub', 'en.voicehub', 'ru.chill1', 'en.chill1'], setUp: true });
  emitChannelDeleteLikeDiscordJs(guild);
  return {
    ...env,
    guild,
    roles: seeded.roles,
    hub: seeded.channels['ru.voicehub'],
    enHub: seeded.channels['en.voicehub'],
    chill: seeded.channels['ru.chill1'],
    category: seeded.categories['ru.create'],
    g: env.ctx.store.guild(guild.id),
  };
}

const ruMember = (w, opts = {}) => createMember(w.guild, { roles: [w.roles.ru], ...opts });
const tempOf = (w, member) =>
  Object.entries(w.g.tempVoice)
    .filter(([, record]) => record.ownerId === member.id)
    .map(([id]) => w.guild.channels.cache.get(id));
const where = (member) => member.voice.channelId;
const join = (w, member, channel) => moveVoice(w.client, member, channel);

async function passTime(t, ms) {
  t.mock.timers.tick(ms);
  await flushAsync();
}

test('creation: a voice channel in the hub category named after the member (literal), category permissions copied, owner rights, moved in', async (t) => {
  const w = await world(t);
  assert.deepEqual(w.ctx.plan.hubs, ['ru.voicehub', 'en.voicehub']);
  const vasya = ruMember(w, { username: 'vasya', nickname: 'Вася $& {username}' });

  const mark = w.client.calls.mark();
  await join(w, vasya, w.hub);
  const [channel] = tempOf(w, vasya);
  assert.equal(channel.type, ChannelType.GuildVoice);
  assert.equal(channel.parentId, w.category.id);
  assert.equal(channel.name, '🔊│Вася $& {username}', 'the name is inserted literally');
  assert.equal(channel.userLimit, 0);
  assert.equal(w.client.calls.find('channels.create', mark)[0].reason, 'Join-to-create: personal voice channel of vasya');
  for (const o of w.category.permissionOverwrites.cache.values()) {
    const copy = channel.permissionOverwrites.cache.get(o.id);
    assert.deepEqual([copy.allow.bitfield, copy.deny.bitfield], [o.allow.bitfield, o.deny.bitfield], 'category permissions copied');
  }
  const own = channel.permissionOverwrites.cache.get(vasya.id);
  assert.deepEqual([own.type, own.allow.bitfield, own.deny.bitfield], [OverwriteType.Member, OWNER_RIGHTS, 0n]);
  assert.ok(channel.permissionsFor(vasya).has(P.ViewChannel | P.Connect | P.ManageChannels | P.MoveMembers), 'seeing and joining come from the language role');
  assert.ok(!channel.permissionsFor(createMember(w.guild, { roles: [w.roles.en] })).has(P.ViewChannel), 'other language: hidden');
  assert.equal(where(vasya), channel.id, 'moved in');
  assert.equal(w.g.tempVoice[channel.id].ownerId, vasya.id);
  assert.deepEqual(w.logs.of('error'), []);
});

test('tempVoice.userLimit is applied (Discord allows at most 99)', async (t) => {
  const w = await world(t, { config: { tempVoice: { userLimit: 150 } } });
  const kid = ruMember(w);
  await join(w, kid, w.hub);
  assert.equal(tempOf(w, kid)[0].userLimit, 99);
});

test('GATE-3: an owner who switches language no longer sees or joins their old channel (no View/Connect of their own)', async (t) => {
  const w = await world(t);
  const alex = ruMember(w);
  await join(w, alex, w.hub);
  const [own] = tempOf(w, alex);
  const friend = ruMember(w);
  await join(w, friend, own); // keeps the channel alive
  assert.ok(visibleChannels(w.guild, alex).includes(own));

  setMemberRoles(alex, [w.roles.en]); // pressed English
  // Without View Channel Discord grants nothing else in a channel (no joining either); discord.js's
  // permissionsFor does not clear the other bits, so View Channel is what to check.
  assert.ok(!own.permissionsFor(alex).has(P.ViewChannel), 'hidden like the rest of the Russian section');
  assert.ok(!visibleChannels(w.guild, alex).includes(own));
  const overwrite = own.permissionOverwrites.cache.get(alex.id);
  assert.ok(!overwrite.allow.any(P.ViewChannel | P.Connect), 'their own overwrite grants neither');
  assert.ok(own.permissionsFor(friend).has(P.ViewChannel | P.Connect), 'Russian members still see it');

  setMemberRoles(alex, [w.roles.ru]);
  assert.ok(own.permissionsFor(alex).has(P.ViewChannel | P.Connect | P.ManageChannels), 'back to Russian: theirs again');
});

test('an empty channel is deleted — not while someone is being moved in (grace period), right after it', async (t) => {
  const w = await world(t);
  const vasya = ruMember(w);
  await join(w, vasya, w.hub);
  const [channel] = tempOf(w, vasya);
  const mark = w.client.calls.mark();
  await join(w, vasya, null);
  assert.ok(w.guild.channels.cache.has(channel.id), 'protected during the grace period');
  await passTime(t, 5000);
  assert.ok(!w.guild.channels.cache.has(channel.id));
  assert.equal(w.g.tempVoice[channel.id], undefined);
  assert.equal(w.client.calls.find('channel.delete', mark)[0].reason, 'Join-to-create: the voice channel is empty');
});

test('cooldown: at most one new channel per member every 10 s (joining meanwhile does nothing, they stay in the hub)', async (t) => {
  const w = await world(t);
  const vasya = ruMember(w);
  await join(w, vasya, w.hub);
  await join(w, vasya, null);
  await passTime(t, 5000); // channel deleted, 5 s after its creation

  const mark = w.client.calls.mark();
  await join(w, vasya, w.hub);
  assert.equal(w.client.calls.count('channels.create', mark), 0);
  assert.equal(where(vasya), w.hub.id);
  await join(w, vasya, null);
  await passTime(t, 5000); // 10 s
  await join(w, vasya, w.hub);
  assert.equal(tempOf(w, vasya).length, 1);
});

test('a double join makes one channel; a long name is cut at 100 characters without splitting a character; bots get nothing', async (t) => {
  const w = await world(t, { config: { tempVoice: { name: { ru: `🔊│{username}│${'ж'.repeat(80)}` } } } });
  const kolya = ruMember(w, { nickname: 'abcdefghijklmno😀xyz' });
  await duplicateVoiceEvent(w.client, kolya, w.hub);
  const channels = tempOf(w, kolya);
  assert.equal(channels.length, 1);
  const { name } = channels[0];
  assert.equal(name.length, 99); // 3 + 15 (the emoji would not fit) + 1 + 80
  assert.ok(name.startsWith('🔊│abcdefghijklmno│') && name.isWellFormed());

  const bot = ruMember(w, { bot: true });
  const mark = w.client.calls.mark();
  await join(w, bot, w.hub);
  assert.equal(w.client.calls.count('channels.create', mark), 0);
});

test('an owner who leaves while others stay is moved back into the same channel when re-joining the hub', async (t) => {
  const w = await world(t);
  const [kolya, petya] = [ruMember(w), ruMember(w)];
  await join(w, kolya, w.hub);
  const [own] = tempOf(w, kolya);
  await passTime(t, 5000);
  await join(w, petya, own);
  await join(w, kolya, w.chill);
  assert.ok(w.guild.channels.cache.has(own.id), 'kept while Petya is inside');

  const mark = w.client.calls.mark();
  await join(w, kolya, w.hub);
  assert.equal(where(kolya), own.id);
  assert.equal(w.client.calls.count('channels.create', mark), 0);

  // Race: the last other member leaves while the owner is being moved back in.
  await passTime(t, 5000);
  await join(w, kolya, w.chill);
  w.client.calls.on('member.edit', () => join(w, petya, null), { when: (e) => e.targetId === kolya.id, times: 1 });
  await join(w, kolya, w.hub);
  assert.ok(w.guild.channels.cache.has(own.id) && where(kolya) === own.id, 'not deleted under the arriving owner');
  await passTime(t, 5000);
  assert.ok(w.guild.channels.cache.has(own.id), 'checked again after the grace period: the owner is inside');

  // The owner goes from their (now otherwise empty) channel into the hub: the old one goes, a fresh one comes.
  await passTime(t, 10_000);
  await join(w, kolya, w.hub);
  assert.ok(!w.guild.channels.cache.has(own.id));
  const [fresh] = tempOf(w, kolya);
  assert.ok(fresh && fresh.id !== own.id && where(kolya) === fresh.id);
  assert.deepEqual(w.logs.of('error'), []);
});

test('a member who moves on while their channel is being created is not pulled back; the unused channel is deleted', async (t) => {
  const w = await world(t);
  const petya = ruMember(w);
  w.client.calls.on('channels.create', () => join(w, petya, w.chill), { times: 1 });
  const mark = w.client.calls.mark();
  await join(w, petya, w.hub);
  const created = w.client.calls.find('channels.create', mark)[0].result;
  assert.equal(where(petya), w.chill.id);
  assert.deepEqual(tempOf(w, petya), []);
  assert.ok(!w.guild.channels.cache.has(created.id));
  assert.equal(w.client.calls.count('member.edit', mark), 0, 'no move');
});

test('turned off (tempVoice.enabled false): no new channels, but empty ones are still cleaned up', async (t) => {
  const w = await world(t);
  const vasya = ruMember(w);
  await join(w, vasya, w.hub);
  const [channel] = tempOf(w, vasya);
  await passTime(t, 5000);
  w.ctx.config.tempVoice.enabled = false;
  await join(w, vasya, null);
  assert.ok(!w.guild.channels.cache.has(channel.id), 'cleaned up');
  const other = ruMember(w);
  const mark = w.client.calls.mark();
  await join(w, other, w.hub);
  assert.equal(w.client.calls.count('channels.create', mark), 0);
});

test('start-up: empty leftovers deleted, occupied ones kept, missing ones forgotten; channelDelete drops the record; DMs ignored', async (t) => {
  const w = await world(t);
  const leftover = (name) => addChannel(w.guild, { name, type: ChannelType.GuildVoice, parent: w.category });
  const [empty, busy, occupied] = [leftover('old'), leftover('busy'), leftover('occupied')];
  for (const ch of [empty, busy, occupied]) w.g.tempVoice[ch.id] = { ownerId: '111111111111111111', createdAt: 1 };
  w.g.tempVoice['222222222222222222'] = { ownerId: '111111111111111111', createdAt: 1 };
  const [someone, other] = [ruMember(w), ruMember(w)];
  setVoiceChannel(someone, busy);
  setVoiceChannel(other, occupied);

  await tempvoice.onReady(w.ctx, w.guild);
  assert.ok(!w.guild.channels.cache.has(empty.id) && !w.g.tempVoice[empty.id], 'empty leftover deleted');
  assert.ok(w.guild.channels.cache.has(busy.id) && w.g.tempVoice[busy.id], 'occupied leftover kept');
  assert.equal(w.g.tempVoice['222222222222222222'], undefined, 'missing channel forgotten');
  assert.ok(w.logs.has('cleaned up 2 temporary voice channel(s) from before the restart', 'info'));

  removeChannel(occupied); // deleted by hand while someone is inside
  await w.client.emitAsync(Events.ChannelDelete, occupied);
  assert.equal(w.g.tempVoice[occupied.id], undefined);
  await w.client.emitAsync(Events.ChannelDelete, { id: '333333333333333333', isDMBased: () => true });
  assert.deepEqual(w.logs.of('error'), []);
});

test('a deletion Discord refuses keeps the channel on record; it is retried when the next member leaves', async (t) => {
  const w = await world(t);
  const vasya = ruMember(w);
  await join(w, vasya, w.hub);
  const [channel] = tempOf(w, vasya);
  await passTime(t, 5000);
  w.client.calls.failOn('channel.delete', { code: 50013, when: (e) => e.targetId === channel.id });
  await join(w, vasya, null);
  assert.ok(w.guild.channels.cache.has(channel.id) && w.g.tempVoice[channel.id], 'back on record');
  assert.ok(w.logs.has('Could not delete the voice channel', 'warn'));

  const other = ruMember(w);
  await join(w, other, channel);
  await join(w, other, null);
  assert.ok(!w.guild.channels.cache.has(channel.id) && !w.g.tempVoice[channel.id], 'retried');
  assert.deepEqual(w.logs.of('error'), []);
});

test('a full category (50 channels) is a warning, not an error', async (t) => {
  const w = await world(t, { guildOptions: { limits: { categoryChannels: 1 } } });
  enforceCategoryLimit(w.client);
  const member = ruMember(w);
  await join(w, member, w.hub);
  assert.deepEqual(w.g.tempVoice, {});
  assert.equal(where(member), w.hub.id);
  assert.deepEqual(w.logs.of('error'), []);
  assert.ok(w.logs.has('Maximum number of channels in category', 'warn'));
});

test('ROBUST-1: while Discord has not sent the server (unavailable), onReady keeps every record; once it is there, leftovers are cleaned', async (t) => {
  const w = await world(t);
  const empty = addChannel(w.guild, { name: 'old', type: ChannelType.GuildVoice, parent: w.category });
  const live = addChannel(w.guild, { name: 'live', type: ChannelType.GuildVoice, parent: w.category });
  w.g.tempVoice[empty.id] = { ownerId: '111111111111111111', createdAt: 1 };
  w.g.tempVoice[live.id] = { ownerId: '111111111111111112', createdAt: 1 };
  setVoiceChannel(ruMember(w), live);
  const before = structuredClone(w.g.tempVoice);

  const mark = w.client.calls.mark();
  await tempvoice.onReady(w.ctx, unavailableGuild(w.guild));
  assert.deepEqual(w.g.tempVoice, before, 'nothing forgotten');
  assert.equal(w.client.calls.since(mark).length, 0, 'nothing deleted');

  await tempvoice.onReady(w.ctx, w.guild);
  assert.deepEqual(Object.keys(w.g.tempVoice), [live.id]);
  assert.ok(!w.guild.channels.cache.has(empty.id));
});
