// Self-test of the toolkit section "bans, audit log, partials, seeded servers" (test/helpers/fake-discord.js):
// the discord.js shapes and Discord behaviour that automod / serverlog / wipe-flow tests rely on.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AuditLogEvent, ChannelType, Events, GuildFeature, PermissionFlagsBits as P } from 'discord.js';
import {
  addBan,
  addInvite,
  createFakeClient,
  createFakeGuild,
  createMember,
  createMessage,
  editMessage,
  FakeGuildBan,
  flushAsync,
  makeTestContext,
  partialMessage,
  removeBan,
  removeMember,
  removeMessage,
  seedLayout,
  setMemberNickname,
  visibleChannels,
} from './helpers/fake-discord.js';

const code = (c) => (err) => err.code === c;

test('partialMessage: what discord.js emits for an uncached message (Message#partial semantics); fetch() asks "Discord"', async () => {
  const guild = createFakeGuild();
  const alice = createMember(guild, { username: 'alice' });
  const full = createMessage(guild.fake.general, { author: alice, content: 'hello <@123456789012345678>' });
  assert.equal(full.partial, false);

  const partial = partialMessage(full);
  assert.equal(partial.partial, true);
  assert.deepEqual([partial.id, partial.channelId, partial.guildId], [full.id, full.channelId, full.guildId]);
  assert.equal(partial.createdTimestamp, full.createdTimestamp, 'known from the id');
  assert.deepEqual([partial.content, partial.author, partial.member, partial.type, partial.system], [null, null, null, null, null]);
  assert.deepEqual([partial.embeds.length, partial.attachments.size, partial.mentions.users.size], [0, 0, 0]);
  assert.equal(partial.inGuild(), true);
  assert.equal(await partial.fetch(), full, 'the message itself is still on Discord');
  assert.equal(full.content, 'hello <@123456789012345678>', 'the original is untouched');

  removeMessage(full);
  await assert.rejects(partial.fetch(), code(10008));
});

test('editMessage: the author edits in Discord → { oldMessage, newMessage } like messageUpdate; an embed-only update keeps the text', () => {
  const guild = createFakeGuild();
  const bob = createMember(guild, { username: 'bob' });
  const m = createMessage(guild.fake.general, { author: bob, content: 'helo' });
  const mark = guild.client.calls.mark();

  const { oldMessage, newMessage } = editMessage(m, { content: `hello <@${bob.id}>` });
  assert.equal(newMessage, m, 'the cached message is updated');
  assert.equal(oldMessage.content, 'helo');
  assert.equal(oldMessage.mentions.users.size, 0);
  assert.equal(newMessage.mentions.users.first(), bob.user, 'mentions read again from the text');
  assert.ok(newMessage.editedTimestamp);
  assert.equal(oldMessage.editedTimestamp, null);

  const preview = editMessage(m, { embeds: [{ title: 'Example' }] });
  assert.equal(preview.oldMessage.content, preview.newMessage.content);
  assert.equal(preview.newMessage.embeds[0].title, 'Example');
  assert.equal(guild.client.calls.since(mark).length, 0, 'no request');
});

test("the bot's bans, unbans and kicks: Discord writes audit-log entries naming the bot; ban events carry no reason (partial GuildBan)", async () => {
  const client = createFakeClient({ events: true });
  const guild = createFakeGuild({ client });
  const [carol, dave] = [createMember(guild, { username: 'carol' }), createMember(guild, { username: 'dave' })];
  const events = [];
  client.on(Events.GuildBanAdd, (ban) => events.push(['add', ban]));
  client.on(Events.GuildBanRemove, (ban) => events.push(['remove', ban]));

  await guild.bans.create(carol, { reason: 'bot: spam' });
  await guild.members.kick(dave, 'bot: rule 3');
  await guild.bans.remove(carol.id, 'bot: appeal');
  await flushAsync();

  assert.deepEqual(events.map(([kind, ban]) => [kind, ban instanceof FakeGuildBan, ban.user.id, ban.partial, ban.reason]), [
    ['add', true, carol.id, true, undefined],
    ['remove', true, carol.id, true, undefined],
  ]);
  const { entries } = await guild.fetchAuditLogs();
  assert.deepEqual(
    [...entries.values()].map((e) => [e.action, e.actionType, e.targetType, e.targetId, e.executorId, e.reason]).sort((a, b) => a[0] - b[0]),
    [
      [AuditLogEvent.MemberKick, 'Delete', 'User', dave.id, client.user.id, 'bot: rule 3'],
      [AuditLogEvent.MemberBanAdd, 'Delete', 'User', carol.id, client.user.id, 'bot: spam'],
      [AuditLogEvent.MemberBanRemove, 'Create', 'User', carol.id, client.user.id, 'bot: appeal'],
    ],
  );
  const bansOnly = await guild.fetchAuditLogs({ type: AuditLogEvent.MemberBanAdd });
  assert.deepEqual([...bansOnly.entries.values()].map((e) => e.targetId), [carol.id]);
  assert.ok([...entries.values()].every((e) => e.createdAt instanceof Date && e.executor === client.user));
});

test('addBan / removeBan: a moderator in Discord (no request); the member leaves, the audit entry names the moderator; bans.fetch has the reason', async () => {
  const guild = createFakeGuild();
  const mod = createMember(guild, { username: 'mod' });
  const eve = createMember(guild, { username: 'eve' });
  const count = guild.memberCount;
  const mark = guild.client.calls.mark();

  const ban = addBan(guild, eve, { executor: mod, reason: 'raiding' });
  assert.ok(ban.partial && ban.user === eve.user && ban.guild === guild);
  assert.equal(guild.members.cache.has(eve.id), false);
  assert.equal(guild.memberCount, count - 1);
  assert.deepEqual(guild.client.calls.since(mark), [], 'no request recorded');
  const fetched = await guild.bans.fetch(eve.id);
  assert.deepEqual([fetched.partial, fetched.reason], [false, 'raiding']);
  const [entry] = guild.fake.auditLog;
  assert.deepEqual([entry.action, entry.executorId, entry.executor, entry.target, entry.reason], [AuditLogEvent.MemberBanAdd, mod.id, mod.user, eve.user, 'raiding']);
  assert.ok(Date.now() - entry.createdTimestamp < 1000);

  removeBan(guild, eve, { executor: mod, audit: false });
  await assert.rejects(guild.bans.fetch(eve.id), code(10026));
  assert.equal(guild.fake.auditLog.length, 1, 'audit: false = Discord has not written the entry (yet)');
});

test('removeMember / setMemberNickname: changes made in Discord, as discord.js reports them', () => {
  const guild = createFakeGuild();
  const frank = createMember(guild, { username: 'frank', nickname: 'Franky' });
  const { oldMember, newMember } = setMemberNickname(frank, 'Frank the Tank');
  assert.deepEqual([oldMember.nickname, newMember.nickname, newMember === frank], ['Franky', 'Frank the Tank', true]);
  assert.equal(setMemberNickname(frank, '').newMember.nickname, null);
  const count = guild.memberCount;
  assert.equal(removeMember(frank), frank);
  assert.equal(guild.members.cache.has(frank.id), false);
  assert.equal(guild.memberCount, count - 1);
});

test('addInvite: an invite somebody made resolves to this server; seedLayout: a set-up server from the real plan without /setup', async (t) => {
  const env = await makeTestContext({ t });
  const guild = createFakeGuild({ client: env.client });
  const invite = addInvite(guild, { code: 'abcDEF12' });
  assert.equal((await env.client.fetchInvite('https://discord.gg/abcDEF12')).guild, guild);
  assert.equal(invite.maxAge, 0);

  const mark = env.client.calls.mark();
  const { roles, channels } = seedLayout(env.ctx, guild, { channels: ['gate.language', 'ru.chat', 'en.chat', 'ru.wipe', 'staff.serverlog'], setUp: true });
  assert.deepEqual(env.client.calls.since(mark), [], 'by hand: no request');
  assert.ok(env.ctx.isSetUp(guild));
  const order = ['admin', 'moderator', 'ru', 'en'].map((key) => env.ctx.role(guild, key));
  assert.deepEqual(order, ['admin', 'moderator', 'ru', 'en'].map((key) => roles[key]));
  for (let i = 1; i < order.length; i++) assert.ok(order[i - 1].position > order[i].position, 'admin > moderator > ru > en');
  assert.ok(guild.members.me.roles.highest.position > order[0].position, 'all below the bot');
  assert.ok(order[0].permissions.has(P.Administrator) && order[1].permissions.has(P.ModerateMembers));

  for (const [key, ch] of Object.entries(channels)) {
    const def = env.ctx.plan.channels.find((c) => c.key === key);
    assert.equal(env.ctx.channel(guild, key), ch);
    assert.equal(env.ctx.channelKeyOf(guild, ch.id), key);
    assert.equal(ch.name, def.name);
    assert.equal(ch.parentId, env.ctx.category(guild, def.categoryKey).id);
  }
  assert.equal(channels['ru.wipe'].type, ChannelType.GuildAnnouncement);
  assert.ok(guild.features.includes(GuildFeature.Community));
  const ruMember = createMember(guild, { roles: [roles.ru] });
  const keys = (who) => visibleChannels(guild, who).map((c) => env.ctx.channelKeyOf(guild, c.id)).filter(Boolean).sort();
  assert.deepEqual(keys(ruMember), ['gate.language', 'ru.chat', 'ru.wipe'], 'the plan overwrites apply');
  assert.deepEqual(keys(createMember(guild)), ['gate.language']);

  const plain = createFakeGuild({ client: env.client });
  const fallback = seedLayout(env.ctx, plain, { channels: ['ru.wipe'], community: false });
  assert.equal(fallback.channels['ru.wipe'].type, ChannelType.GuildText, "/setup's fallback without Community");
  assert.equal(plain.features.includes(GuildFeature.Community), false);
  assert.equal(env.ctx.isSetUp(plain), false);
  assert.equal(seedLayout(env.ctx, plain, { channels: ['ru.wipe'] }).channels['ru.wipe'], fallback.channels['ru.wipe'], 'existing keys are kept');
});
