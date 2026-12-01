// Self-test of test/helpers/fake-discord.js: the fidelity guarantees other test files rely on
// (Discord's error codes, discord.js's client-side rules, the permission algorithm, the request log).
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  Events,
  MessageFlags,
  ModalBuilder,
  OverwriteType,
  PermissionFlagsBits as P,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import { toDiscordPayload } from '../src/core/messages.js';
import { resolveAsset } from '../src/core/assets.js';
import {
  addChannel,
  addRole,
  createButton,
  createChatInput,
  createFakeClient,
  createFakeGuild,
  createMember,
  createMessage,
  createModalSubmit,
  flushAsync,
  makeTestContext,
  moveRole,
  partialMember,
  removeMessage,
  routeInteraction,
  setMemberRoles,
  visibleChannels,
} from './helpers/fake-discord.js';

const code = (c) => (err) => err.code === c;

function server(opts) {
  const guild = createFakeGuild(opts);
  const vip = addRole(guild, { name: 'VIP' });
  const alice = createMember(guild, { username: 'alice', roles: [vip] });
  return { guild, client: guild.client, vip, alice, general: guild.fake.general };
}

test('a fresh fake server looks like a new Discord server', () => {
  const { guild, client } = server();
  assert.equal(guild.members.me.user, client.user);
  assert.ok(guild.members.me.permissions.has(P.Administrator));
  assert.equal(guild.members.me.roles.botRole, guild.fake.botRole, 'managed bot role, tagged with the bot id');
  assert.equal(guild.fake.botRole.position, 2, '@everyone 0, VIP 1 (added at the bottom), bot role above');
  assert.equal(guild.ownerId, guild.fake.owner.id);
  assert.ok(guild.roles.everyone.permissions.has(P.MentionEveryone), 'Discord default @everyone permissions');
  assert.deepEqual([...guild.channels.cache.values()].map((c) => c.name), ['Text Channels', 'Voice Channels', 'general', 'General']);
  assert.equal(guild.systemChannelId, guild.fake.general.id);
});

test('permissionsFor follows discord.js: owner/admin → all, @everyone then roles (deny, allow) then member overwrite', async () => {
  const { guild, vip, alice, general } = server();
  await general.permissionOverwrites.set([
    { id: guild.id, type: OverwriteType.Role, deny: P.ViewChannel | P.SendMessages },
    { id: vip.id, type: OverwriteType.Role, allow: P.ViewChannel },
    { id: alice.id, type: OverwriteType.Member, allow: P.SendMessages },
  ]);
  const bob = createMember(guild, { username: 'bob' });
  assert.ok(general.permissionsFor(alice).has(P.ViewChannel) && general.permissionsFor(alice).has(P.SendMessages));
  assert.ok(!general.permissionsFor(bob).has(P.ViewChannel));
  assert.ok(general.permissionsFor(vip).has(P.ViewChannel), 'a role: its own + @everyone base, then overwrites');
  assert.ok(!general.permissionsFor(vip).has(P.SendMessages));
  assert.ok(general.permissionsFor(guild.fake.owner).has(P.ManageGuild), 'owner');
  assert.ok(general.permissionsFor(createMember(guild, { admin: true })).has(P.ViewChannel), 'Administrator bypasses overwrites');
  assert.deepEqual(visibleChannels(guild, bob).map((c) => c.name), ['General']);
});

test('Discord rejects what it would reject, with the same numeric codes', async () => {
  const { guild, alice, general } = server();
  await assert.rejects(general.send({ content: '   ' }), code(50006));
  await assert.rejects(general.send('x'.repeat(2001)), code(50035));
  await assert.rejects(general.send({ content: 'x', allowedMentions: { parse: ['users'], users: [alice.id] } }), code(50035));
  await assert.rejects(guild.channels.create({ name: 'news', type: ChannelType.GuildAnnouncement }), code(50035), 'Community only');
  const high = addRole(guild, { name: 'High', position: 99 });
  await assert.rejects(alice.roles.add(high), code(50013), 'role above the bot');
  await assert.rejects(high.edit({ name: 'x' }), code(50013));
  await assert.rejects(guild.fake.owner.kick(), code(50013));
  await assert.rejects(alice.timeout(29 * 24 * 3600_000), code(50035));
  await assert.rejects(createMember(guild, { admin: true }).timeout(60_000), code(50013));
  await assert.rejects(guild.bans.remove('123456789012345678'), code(10026));
  await assert.rejects(general.messages.fetch('123456789012345678'), code(10008));
  const theirs = createMessage(general, { author: alice, content: 'hi' });
  await assert.rejects(theirs.edit('x'), code(50005));
  const old = createMessage(general, { author: alice, content: 'old', createdTimestamp: Date.now() - 20 * 864e5 });
  await assert.rejects(general.bulkDelete([theirs.id, old.id]), code(50034));
  assert.equal((await general.bulkDelete([theirs.id, old.id], true)).size, 1, 'filterOld drops the old one');
  alice.user.dmsOpen = false;
  await assert.rejects(alice.send('hi'), code(50007));
  guild.features.push('COMMUNITY');
  guild.rulesChannelId = general.id;
  await assert.rejects(general.delete(), code(50074));
});

test('discord.js client-side rules are kept: no send() on a category, no {path,name} files, interaction reply states', async () => {
  const { guild, alice, general } = server();
  assert.equal(guild.fake.textCategory.send, undefined);
  assert.equal(guild.fake.generalVoice.setType, undefined);
  const logo = resolveAsset('logo');
  await assert.rejects(general.send({ files: [{ path: logo, name: 'logo.png' }] }), code('ReqResourceType'));
  const sent = await general.send(toDiscordPayload({ content: 'x', files: [{ path: logo, name: 'logo.png' }] }));
  assert.equal(sent.attachments.first().name, 'logo.png');

  const admin = createMember(guild, { admin: true });
  const cmd = new SlashCommandBuilder().setName('warn').setDescription('d')
    .addUserOption((o) => o.setName('user').setDescription('u').setRequired(true))
    .addStringOption((o) => o.setName('reason').setDescription('r').setMaxLength(10));
  assert.throws(() => createChatInput({ guild, member: admin, channel: general, command: cmd }), /required option "user"/);
  assert.throws(() => createChatInput({ guild, member: admin, channel: general, command: cmd, options: { user: alice, x: 1 } }), /no option "x"/);
  const i = createChatInput({ guild, member: admin, channel: general, command: cmd, options: { user: alice } });
  assert.equal(i.options.getMember('user'), alice);
  assert.equal(i.options.getUser('user'), alice.user);
  assert.equal(i.options.getString('reason'), null);
  assert.throws(() => i.options.getString('nope', true), code('CommandInteractionOptionNotFound'));
  await assert.rejects(i.editReply('x'), code('InteractionNotReplied'));
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  await assert.rejects(i.reply('x'), code('InteractionAlreadyReplied'));
  await i.editReply({ content: 'done' });
  assert.equal(i.response.content, 'done');
  assert.ok(i.response.flags.has(MessageFlags.Ephemeral) && !i.response.flags.has(MessageFlags.Loading));
  assert.deepEqual(i.responses.map((r) => r.type), ['deferReply', 'editReply']);

  const panel = await general.send({
    embeds: [new EmbedBuilder().setDescription('panel')],
    components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('t:open').setLabel('Open').setStyle(ButtonStyle.Primary))],
  });
  const click = createButton({ guild, member: alice, channel: general, customId: 't:open', message: panel });
  await click.showModal(new ModalBuilder().setCustomId('t:modal').setTitle('Ticket').addComponents(
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('subject').setLabel('Subject').setStyle(TextInputStyle.Short)),
  ));
  assert.equal(click.modal.custom_id, 't:modal');
  await assert.rejects(click.update({ content: 'x' }), code('InteractionAlreadyReplied'));
  const submit = createModalSubmit({ guild, member: alice, channel: general, customId: 't:modal', fields: { subject: 'help' } });
  assert.equal(submit.fields.getTextInputValue('subject'), 'help');
  assert.equal(submit.showModal, undefined, 'a modal cannot answer with a modal');
  const again = createButton({ guild, member: alice, channel: general, customId: 't:open', message: panel });
  await again.update({ content: 'closed', components: [] });
  assert.equal(panel.content, 'closed');
});

test('a channel created without overwrites is synced with its category (Discord), with overwrites it is not', async () => {
  const { guild, alice } = server();
  const hidden = await guild.channels.create({
    name: 'HIDDEN',
    type: ChannelType.GuildCategory,
    permissionOverwrites: [{ id: guild.id, type: OverwriteType.Role, deny: P.ViewChannel }],
  });
  const synced = await guild.channels.create({ name: 'inside', parent: hidden });
  assert.ok(!synced.permissionsFor(alice).has(P.ViewChannel));
  assert.equal(synced.permissionsLocked, true);
  const own = await guild.channels.create({ name: 'own', parent: hidden, permissionOverwrites: [] });
  assert.ok(own.permissionsFor(alice).has(P.ViewChannel), 'explicit (even empty) overwrites are used as given');
  assert.ok(!addChannel(guild, { name: 'by-hand', parent: hidden }).permissionsFor(alice).has(P.ViewChannel));
});

test('the request log: kinds, mutations since a mark, injected failures', async () => {
  const { guild, client, general } = server();
  const mark = client.calls.mark();
  await guild.channels.fetch();
  await general.send('hello');
  await general.setName('renamed');
  assert.deepEqual(client.calls.since(mark).map((e) => [e.op, e.kind]), [
    ['channels.fetch', 'read'],
    ['channel.send', 'message'],
    ['channel.edit', 'structure'],
  ]);
  assert.deepEqual(client.calls.describe(client.calls.mutations(mark)), ['channel.edit general {name}']);
  const stop = client.calls.failOn('channels.create', { code: 30013, when: (e) => e.target === 'full', times: Infinity });
  await assert.rejects(guild.channels.create({ name: 'full' }), code(30013));
  assert.ok(await guild.channels.create({ name: 'fine' }));
  stop();
  assert.ok(await guild.channels.create({ name: 'full' }));
});

test('events: emitted only with { events: true }, after the request; emitAsync awaits listeners and surfaces throws', async () => {
  const client = createFakeClient({ events: true });
  const { guild } = server({ client });
  const seen = [];
  client.on(Events.ChannelDelete, (c) => seen.push(c.name));
  await addChannel(guild, { name: 'tmp' }).delete();
  assert.deepEqual(seen, [], 'not synchronously');
  await flushAsync();
  assert.deepEqual(seen, ['tmp']);
  client.on(Events.MessageCreate, async () => {
    throw new Error('listener boom');
  });
  await assert.rejects(client.emitAsync(Events.MessageCreate, {}), /listener boom/);
  const quiet = server().client;
  quiet.on(Events.ChannelDelete, () => assert.fail('no events without { events: true }'));
  await quiet.guilds.cache.first().fake.general.delete();
  await flushAsync();
});

test('makeTestContext: real ctx on the shipped settings, overrides, temp store, syncAll like bot.js, router like bot.js', async (t) => {
  const failing = { name: 'broken', sync: async () => { throw new Error('nope'); }, handlers: { boom: async () => { throw new Error('boom'); } } };
  const order = [];
  const env = await makeTestContext({
    t,
    config: { staffLanguage: 'ru', links: { discord: 'https://discord.gg/x' } },
    modules: [{ name: 'a', sync: async () => order.push('a') }, failing],
  });
  assert.equal(env.ctx.config.staffLanguage, 'ru');
  assert.equal(env.ctx.config.links.store, 'https://plaquerust.xyz/', 'other settings untouched');
  assert.ok(env.ctx.plan.channels.some((c) => c.key === 'gate.language'));
  assert.ok(env.dir.startsWith(os.tmpdir()), 'store in os.tmpdir()');
  const guild = createFakeGuild({ client: env.client });
  assert.equal(env.ctx.isManagedGuild(guild), true);
  assert.deepEqual(await env.ctx.syncAll(guild), ['broken: nope']);
  assert.deepEqual(order, ['a']);
  assert.ok(env.logs.has('[broken] sync failed', 'error'));

  const i = createChatInput({ guild, member: guild.fake.owner, channel: guild.fake.general, commandName: 'boom' });
  await routeInteraction(env.ctx, i);
  assert.equal(i.response.content, '❌ Something went wrong. Please try again later.');
  assert.equal(i.lastResponse.payload.flags, MessageFlags.Ephemeral);
});

test('by hand: setMemberRoles / partialMember give guildMemberUpdate arguments like discord.js; moveRole changes what the bot may manage; removeMessage', async () => {
  const client = createFakeClient({ events: true });
  const { guild, vip, alice, general } = server({ client });
  const gold = addRole(guild, { name: 'Gold' });
  const mark = client.calls.mark();

  const { oldMember, newMember } = setMemberRoles(alice, [vip, gold.id, guild.id, '1']);
  assert.equal(newMember, alice, 'the cached member');
  assert.deepEqual([...oldMember.roles.cache.keys()].sort(), [guild.id, vip.id].sort());
  assert.deepEqual([...alice.roles.cache.keys()].sort(), [guild.id, vip.id, gold.id].sort(), '@everyone and unknown ids ignored');
  assert.equal(oldMember.partial, false);

  const uncached = partialMember(alice);
  assert.equal(uncached.partial, true, 'GuildMember#partial: no join date');
  assert.equal(uncached.joinedAt, null);
  assert.deepEqual([...uncached.roles.cache.keys()], [guild.id], 'no roles known');
  assert.equal(alice.partial, false, 'the member itself is untouched');
  assert.equal(alice.roles.cache.size, 3);
  assert.equal(createMember(guild, {}).partial, false);

  assert.equal(gold.editable, true);
  moveRole(guild.fake.botRole, 1);
  assert.ok(guild.fake.botRole.position < gold.position && guild.fake.botRole.position < vip.position);
  assert.equal(gold.editable, false, 'Role#editable: the bot is below it now');
  await assert.rejects(alice.roles.remove(gold), code(50013));
  moveRole(guild.fake.botRole, guild.roles.cache.size);
  assert.equal(guild.roles.highest, guild.fake.botRole);
  await alice.roles.remove(gold);
  assert.deepEqual(
    [...guild.roles.cache.values()].filter((r) => r.id !== guild.id).map((r) => r.rawPosition).sort((a, b) => a - b),
    [...Array(guild.roles.cache.size - 1).keys()].map((i) => i + 1),
    'positions stay dense',
  );

  const deleted = [];
  client.on(Events.MessageDelete, (m) => deleted.push(m.id));
  const msg = createMessage(general, { author: alice, content: 'oops' });
  const before = client.calls.mark();
  removeMessage(msg);
  assert.deepEqual(client.calls.since(before), [], 'no request');
  assert.equal(msg.deleted, true);
  await flushAsync();
  assert.deepEqual(deleted, [msg.id]);
  await assert.rejects(general.messages.fetch(msg.id), code(10008));
  assert.deepEqual(client.calls.describe(client.calls.since(mark)), [
    'member.roles.remove alice -Gold ✗ 50013',
    'member.roles.remove alice -Gold',
    'messages.fetch general ✗ 10008',
  ]);
});
