// /wipe end to end (src/features/wipe.js) against the fake Discord (test/helpers/fake-discord.js): the real
// module and ctx on a temporary store, interactions routed like src/bot.js does (routeInteraction), on a server
// seeded from the real layout plan — and once on the server a real /setup built. Checks what members would see:
// the ephemeral preview, the posts in each wipe channel (who gets pinged), crossposting and the audit entry.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ButtonStyle, ChannelType, MessageFlags } from 'discord.js';
import wipe from '../src/features/wipe.js';
import setup from '../src/features/setup.js';
import {
  addInvite,
  createButton,
  createChatInput,
  createFakeGuild,
  createMember,
  deepMerge,
  makeTestContext,
  routeInteraction,
  seedLayout,
  setMemberRoles,
} from './helpers/fake-discord.js';

const IP = '45.10.20.30:28015';
const STORE = 'https://plaquerust.xyz/'; // config.links.store (shipped)
const CHANNELS = ['gate.language', 'ru.wipe', 'en.wipe', 'staff.commands', 'staff.serverlog'];
const NOBODY = { users: [], roles: [], everyone: false, repliedUser: false };

/**
 * Real ctx + a server seeded from the layout (wipe channels are announcement channels: Community is on),
 * the permanent invite /setup would have stored, and an admin (English) to run /wipe.
 * The shipped config has no server IP, so `wipe.serverIp` is set unless a test overrides it.
 */
async function world(t, { config = {}, setUp = true, community = true, channels = CHANNELS } = {}) {
  const env = await makeTestContext({ t, config: deepMerge({ wipe: { serverIp: IP } }, config), modules: [wipe] });
  const guild = createFakeGuild({ client: env.client, name: 'Plaque Rust' });
  const seeded = seedLayout(env.ctx, guild, { channels, setUp, community });
  const g = env.store.guild(guild.id);
  const invite = addInvite(guild, { channel: seeded.channels['gate.language'], code: 'PlaqueRust1' });
  g.invite = invite.code;
  const admin = createMember(guild, { username: 'wipe_admin', admin: true, roles: [seeded.roles.en] });
  return { ...env, guild, g, invite, admin, roles: seeded.roles, ch: seeded.channels };
}

/** /wipe as Discord delivers it (option checks from the real command), through the router of src/bot.js. */
async function runWipe(w, options, { member = w.admin, locale = 'en-US' } = {}) {
  const interaction = createChatInput({
    guild: w.guild,
    member,
    channel: w.ch['staff.commands'] ?? w.guild.fake.general,
    command: wipe.commands[0],
    options,
    locale,
  });
  await routeInteraction(w.ctx, interaction, [wipe]);
  return interaction;
}

/** The custom ids of the preview's buttons, read before anything changes the preview. */
function buttonIds(command) {
  const ids = command.response.components.flatMap((row) => row.components.map((c) => c.customId));
  return { post: ids.find((id) => id.startsWith('wipe:post:')), cancel: ids.find((id) => id.startsWith('wipe:cancel:')) };
}

/** Somebody presses a button on the (ephemeral) preview of `command`. */
async function press(w, command, customId, { member = w.admin, locale = 'en-US' } = {}) {
  const click = createButton({ guild: w.guild, member, customId, message: command.response, locale });
  await routeInteraction(w.ctx, click, [wipe]);
  return click;
}

/** Messages the bot posted in `channel`. */
const posts = (w, channel) =>
  w.client.calls
    .find('channel.send')
    .filter((e) => !e.error && e.targetId === channel.id)
    .map((e) => e.result);
/** How many messages the bot actually posted (refused attempts do not count). */
const sends = (w) => w.client.calls.find('channel.send').filter((e) => !e.error).length;
const embedOf = (message) => message.embeds[0].toJSON();
const field = (embed, name) => embed.fields?.find((f) => f.name === name)?.value;
const attachmentNames = (message) => [...message.attachments.values()].map((a) => a.name);
const types = (interaction) => interaction.responses.map((r) => r.type);

// ============================================================================= refusals

test('/wipe by someone who is not an admin (a moderator, a member) is refused in their language; nothing is prepared', async (t) => {
  const w = await world(t);
  const mod = createMember(w.guild, { roles: [w.roles.moderator, w.roles.ru] });
  const member = createMember(w.guild, { roles: [w.roles.en] });

  const byMod = await runWipe(w, { promocode: 'WIPE50' }, { member: mod });
  assert.deepEqual(types(byMod), ['reply']);
  assert.equal(byMod.response.content, '❌ У вас нет прав на это действие.');
  assert.ok(byMod.response.flags.has(MessageFlags.Ephemeral));
  const byMember = await runWipe(w, { promocode: 'WIPE50' }, { member });
  assert.equal(byMember.response.content, '❌ You do not have permission to do that.');
  assert.equal(sends(w), 0);
  assert.equal(wipe.commands[0].toJSON().default_member_permissions, '8', 'hidden from non-admins by default (Administrator)');
});

test('/wipe before /setup → "not set up"; set up but without wipe channels → "run /setup first"', async (t) => {
  const early = await world(t, { setUp: false });
  const i = await runWipe(early, { promocode: 'WIPE50' });
  assert.deepEqual(types(i), ['reply']);
  assert.equal(i.response.content, '⚠️ The server has not been set up yet. An admin needs to run `/setup` first.');
  assert.ok(i.response.flags.has(MessageFlags.Ephemeral));

  const noWipe = await world(t, { channels: ['gate.language', 'staff.commands', 'staff.serverlog'] });
  const j = await runWipe(noWipe, { promocode: 'WIPE50' });
  assert.equal(j.response.content, '⚠️ There is no wipe channel yet. Run `/setup` first.');
  assert.equal(sends(early) + sends(noWipe), 0);
});

test('no server IP anywhere (the shipped settings) → the admin is told where to set it, before anything is prepared; the server_ip option works', async (t) => {
  const w = await world(t, { config: { wipe: { serverIp: '' } } });
  assert.ok(w.ctx.config.servers.every((s) => !s.address), 'shipped: no server address');
  const i = await runWipe(w, { promocode: 'WIPE50' });
  assert.deepEqual(types(i), ['reply'], 'no deferral');
  assert.ok(i.response.flags.has(MessageFlags.Ephemeral));
  assert.match(i.response.content, /^⚠️ No server IP is set\. Add it in `config\/config\.js` \(`wipe\.serverIp`/);
  assert.match(i.response.content, /`server_ip` option of `\/wipe`/);

  const j = await runWipe(w, { promocode: 'WIPE50', server_ip: '9.9.9.9:28015' });
  assert.deepEqual(types(j), ['deferReply', 'editReply']);
  assert.ok(embedOf(j.response).description.includes('connect 9.9.9.9:28015'));
});

test('a promocode with a backtick, or with nothing but spaces, is refused', async (t) => {
  const w = await world(t);
  for (const promocode of ['WIPE`50', '   ']) {
    const i = await runWipe(w, { promocode });
    assert.deepEqual(types(i), ['reply'], promocode);
    assert.equal(i.response.content, '❌ The promocode can only be one line without backticks.');
    assert.ok(i.response.flags.has(MessageFlags.Ephemeral));
  }
  assert.equal(sends(w), 0);
});

// ============================================================================= the preview

test('a valid /wipe: deferred (ephemeral), then an ephemeral preview that pings nobody: the post with the banner, and Post / Cancel buttons', async (t) => {
  const w = await world(t);
  const i = await runWipe(w, { promocode: 'WIPE50', note: 'New map: 4500' });

  assert.deepEqual(types(i), ['deferReply', 'editReply']);
  assert.equal(i.responses[0].payload.flags, MessageFlags.Ephemeral, 'deferred as ephemeral');
  const preview = i.response;
  assert.ok(preview.flags.has(MessageFlags.Ephemeral));
  assert.ok(!preview.flags.has(MessageFlags.Loading));
  assert.equal(
    preview.content,
    `👀 **Preview** — this is how the announcement will look.\nIt will be posted in <#${w.ch['ru.wipe'].id}>, <#${w.ch['en.wipe'].id}> and will ping **@everyone** who can see those channels.\nPress **Post** to publish it, or **Cancel**.`,
  );
  assert.deepEqual(preview.pings, NOBODY, 'the preview itself pings nobody');
  assert.deepEqual(preview.allowedMentions, { parse: [] }, 'explicitly (its text names @everyone)');

  const embed = embedOf(preview);
  assert.equal(embed.title, '☢️ WIPE! ☢️', "the admin's language");
  for (const needle of ['**Plaque Rust**', 'New map: 4500', '`WIPE50`', `connect ${IP}`, STORE, `https://discord.gg/${w.invite.code}`]) {
    assert.ok(embed.description.includes(needle), `preview shows ${needle}`);
  }
  assert.equal(embed.image.url, 'attachment://wipe.png');
  assert.deepEqual(attachmentNames(preview), ['wipe.png'], 'the banner is attached');

  const buttons = preview.components.flatMap((row) => row.components);
  assert.deepEqual(buttons.map((b) => [b.label, b.style]), [['Post', ButtonStyle.Success], ['Cancel', ButtonStyle.Secondary]]);
  assert.ok(buttons.every((b) => b.customId.startsWith('wipe:') && b.customId.length <= 100));
  const { post, cancel } = buttonIds(i);
  assert.match(post, /^wipe:post:[0-9a-f]+$/);
  assert.equal(cancel, post.replace('wipe:post:', 'wipe:cancel:'), 'both buttons belong to the same preview');
  assert.equal(sends(w), 0, 'nothing posted yet');
});

test('Cancel: the preview says so and loses the post and the buttons; nothing is posted, and the buttons are dead afterwards', async (t) => {
  const w = await world(t);
  const i = await runWipe(w, { promocode: 'WIPE50' });
  const ids = buttonIds(i);

  const cancel = await press(w, i, ids.cancel);
  assert.deepEqual(types(cancel), ['update']);
  assert.equal(i.response.content, '✖ Cancelled — nothing was posted.');
  assert.deepEqual([i.response.embeds.length, i.response.components.length, i.response.attachments.size], [0, 0, 0]);

  const late = await press(w, i, ids.post);
  assert.deepEqual(types(late), ['update']);
  assert.equal(i.response.content, '⌛ This preview has expired. Run `/wipe` again.');
  assert.equal(sends(w), 0);
});

// ============================================================================= posting

test('Post: exactly one announcement per wipe channel, each in its language, pinging @everyone, with the banner, crossposted; the preview lists them; an audit entry in the server log', async (t) => {
  const w = await world(t);
  const i = await runWipe(w, { promocode: 'WIPE50' });
  const click = await press(w, i, buttonIds(i).post);
  assert.deepEqual(types(click), ['update', 'editReply']);

  const [ruChannel, enChannel] = [w.ch['ru.wipe'], w.ch['en.wipe']];
  assert.equal(ruChannel.type, ChannelType.GuildAnnouncement);
  const ruPosts = posts(w, ruChannel);
  const enPosts = posts(w, enChannel);
  assert.equal(ruPosts.length, 1);
  assert.equal(enPosts.length, 1);
  for (const [message, title, label] of [
    [ruPosts[0], '☢️ ВАЙП! ☢️', 'Промокод'],
    [enPosts[0], '☢️ WIPE! ☢️', 'Promocode'],
  ]) {
    assert.equal(message.content, '@everyone');
    assert.deepEqual(message.allowedMentions, { parse: ['everyone'] });
    assert.deepEqual(message.pings, { users: [], roles: [], everyone: true, repliedUser: false }, 'everyone is notified');
    const embed = embedOf(message);
    assert.equal(embed.title, title);
    for (const needle of [label, '`WIPE50`', `connect ${IP}`, STORE, `https://discord.gg/${w.invite.code}`]) {
      assert.ok(embed.description.includes(needle), `${title}: ${needle}`);
    }
    assert.equal(embed.image.url, 'attachment://wipe.png');
    assert.deepEqual(attachmentNames(message), ['wipe.png']);
    assert.equal(embed.author.name, 'Plaque Rust');
    assert.ok(message.flags.has(MessageFlags.Crossposted), 'published to following servers');
  }
  assert.deepEqual(w.client.calls.find('message.crosspost').map((e) => e.targetId), [ruPosts[0].id, enPosts[0].id]);

  assert.equal(
    i.response.content,
    `✅ Wipe announcement posted:\n• <#${ruChannel.id}> — ${ruPosts[0].url}\n• <#${enChannel.id}> — ${enPosts[0].url}`,
  );
  assert.deepEqual([i.response.embeds.length, i.response.components.length, i.response.attachments.size], [0, 0, 0]);
  assert.deepEqual(i.response.pings, NOBODY);

  const [audit, ...more] = posts(w, w.ch['staff.serverlog']);
  assert.equal(more.length, 0);
  const entry = embedOf(audit);
  assert.equal(entry.title, '☢️ Wipe announcement posted');
  assert.deepEqual(entry.fields.map((f) => [f.name, f.value]), [
    ['Posted by', `<@${w.admin.id}> \`wipe_admin\``],
    ['Promocode', '`WIPE50`'],
    ['Server IP', `\`${IP}\``],
    ['Channels', `<#${ruChannel.id}> <#${enChannel.id}>`],
  ]);
  assert.deepEqual(audit.pings, NOBODY);
  assert.equal(sends(w), 3);
});

test('pressing Post twice — one click after the other, or both at once — posts only once', async (t) => {
  const w = await world(t);
  const i = await runWipe(w, { promocode: 'WIPE50' });
  const { post } = buttonIds(i);
  await press(w, i, post);
  const again = await press(w, i, post);
  assert.deepEqual(types(again), ['update']);
  assert.equal(again.lastResponse.payload.content, '⌛ This preview has expired. Run `/wipe` again.');
  assert.equal(posts(w, w.ch['ru.wipe']).length + posts(w, w.ch['en.wipe']).length, 2);

  const j = await runWipe(w, { promocode: 'WIPE60' });
  const id = buttonIds(j).post;
  const clicks = [
    createButton({ guild: w.guild, member: w.admin, customId: id, message: j.response }),
    createButton({ guild: w.guild, member: w.admin, customId: id, message: j.response }),
  ];
  await Promise.all(clicks.map((c) => routeInteraction(w.ctx, c, [wipe])));
  assert.equal(posts(w, w.ch['ru.wipe']).length + posts(w, w.ch['en.wipe']).length, 4, 'one more post per channel');
  assert.deepEqual(
    clicks.map((c) => c.responses[0].payload.content).sort(),
    ['⌛ This preview has expired. Run `/wipe` again.', '⏳ Posting the wipe announcement…'],
  );
  assert.equal(posts(w, w.ch['staff.serverlog']).length, 2);
});

test('only the admin who ran /wipe can press its buttons: anybody else (even another admin) is refused, and the preview still works', async (t) => {
  const w = await world(t);
  const i = await runWipe(w, { promocode: 'WIPE50' });
  const ids = buttonIds(i);
  const otherAdmin = createMember(w.guild, { admin: true, roles: [w.roles.ru] });
  const member = createMember(w.guild, { roles: [w.roles.en] });

  for (const [who, text] of [
    [otherAdmin, '❌ Эти кнопки может нажать только администратор, который выполнил `/wipe`.'],
    [member, '❌ Only the admin who ran `/wipe` can use these buttons.'],
  ]) {
    for (const id of [ids.post, ids.cancel]) {
      const click = await press(w, i, id, { member: who });
      assert.deepEqual(types(click), ['reply']);
      assert.equal(click.response.content, text);
      assert.ok(click.response.flags.has(MessageFlags.Ephemeral));
    }
  }
  assert.equal(sends(w), 0);
  assert.match(i.response.content, /^👀 \*\*Preview\*\*/, 'the preview is untouched');

  await press(w, i, ids.post);
  assert.equal(posts(w, w.ch['ru.wipe']).length + posts(w, w.ch['en.wipe']).length, 2);
});

test("a preview's button pressed in another server the bot manages does nothing there", async (t) => {
  const w = await world(t);
  const i = await runWipe(w, { promocode: 'WIPE50' });
  const other = createFakeGuild({ client: w.client, name: 'Second Server' }); // no GUILD_ID: the bot serves both
  const seeded = seedLayout(w.ctx, other, { channels: CHANNELS, setUp: true });
  const sameAdmin = createMember(other, { user: w.admin.user, admin: true });
  const click = createButton({ guild: other, member: sameAdmin, channel: seeded.channels['staff.commands'], customId: buttonIds(i).post });
  await routeInteraction(w.ctx, click, [wipe]);
  assert.deepEqual(types(click), ['update']);
  assert.equal(click.response.content, '⌛ This preview has expired. Run `/wipe` again.');
  assert.equal(sends(w), 0, 'nothing posted in either server');
});

test('an admin who lost Administrator before pressing Post is refused, and nothing is posted', async (t) => {
  const w = await world(t);
  const i = await runWipe(w, { promocode: 'WIPE50' });
  setMemberRoles(w.admin, [w.roles.en]);
  const click = await press(w, i, buttonIds(i).post);
  assert.deepEqual(types(click), ['reply']);
  assert.equal(click.response.content, '❌ You do not have permission to do that.');
  assert.equal(sends(w), 0);
});

test('wipe.ping: "none" → no mention at all; "here" → @here', async (t) => {
  const none = await world(t, { config: { wipe: { ping: 'none' } } });
  const i = await runWipe(none, { promocode: 'WIPE50' });
  assert.ok(!i.response.content.includes('@'), 'the preview announces no ping');
  await press(none, i, buttonIds(i).post);
  for (const key of ['ru.wipe', 'en.wipe']) {
    const [m] = posts(none, none.ch[key]);
    assert.equal(m.content, '', `${key}: no text, just the embed`);
    assert.deepEqual(m.allowedMentions, { parse: [] });
    assert.deepEqual(m.pings, NOBODY);
    assert.ok(embedOf(m).description.includes('`WIPE50`'));
  }

  const here = await world(t, { config: { wipe: { ping: 'here' } } });
  const j = await runWipe(here, { promocode: 'WIPE50' });
  assert.ok(j.response.content.includes('will ping **@here**'));
  assert.deepEqual(j.response.pings, NOBODY);
  await press(here, j, buttonIds(j).post);
  const [m] = posts(here, here.ch['en.wipe']);
  assert.equal(m.content, '@here');
  assert.deepEqual(m.allowedMentions, { parse: ['everyone'] });
  assert.equal(m.pings.everyone, true);
});

test('a Russian admin gets a Russian preview and buttons; each channel still gets its own language', async (t) => {
  const w = await world(t);
  const ruAdmin = createMember(w.guild, { admin: true, roles: [w.roles.ru], username: 'админ' });
  const i = await runWipe(w, { promocode: 'ВАЙП2024' }, { member: ruAdmin });
  assert.match(i.response.content, /^👀 \*\*Предпросмотр\*\*/);
  assert.equal(embedOf(i.response).title, '☢️ ВАЙП! ☢️');
  assert.deepEqual(i.response.components.flatMap((r) => r.components.map((b) => b.label)), ['Опубликовать', 'Отмена']);

  await press(w, i, buttonIds(i).post, { member: ruAdmin });
  assert.match(i.response.content, /^✅ Объявление о вайпе опубликовано:/);
  assert.equal(embedOf(posts(w, w.ch['ru.wipe'])[0]).title, '☢️ ВАЙП! ☢️');
  assert.equal(embedOf(posts(w, w.ch['en.wipe'])[0]).title, '☢️ WIPE! ☢️');

  const byLocale = await runWipe(w, { promocode: 'X' }, { member: createMember(w.guild, { admin: true }), locale: 'ru' });
  assert.match(byLocale.response.content, /^👀 \*\*Предпросмотр\*\*/, 'no language role: the Discord client language');
});

test('what the admin types is shown as typed: placeholders in the promocode or note are not filled in', async (t) => {
  const w = await world(t);
  const i = await runWipe(w, { promocode: '{discord}{store}', note: 'Bonus for {server} {promocode}' });
  await press(w, i, buttonIds(i).post);
  const description = embedOf(posts(w, w.ch['en.wipe'])[0]).description;
  assert.ok(description.includes('`{discord}{store}`'));
  assert.ok(description.includes('Bonus for {server} {promocode}'));
  assert.equal(field(embedOf(posts(w, w.ch['staff.serverlog'])[0]), 'Promocode'), '`{discord}{store}`');
});

test('server IP: the server_ip option, else config.wipe.serverIp, else the first server with an address', async (t) => {
  const w = await world(t, {
    config: { wipe: { serverIp: '1.1.1.1:28015' }, servers: [{ name: 'A', address: '' }, { name: 'B', address: '2.2.2.2:28015' }] },
  });
  const ipOf = (i) => embedOf(i.response).description.match(/connect (\S+)`/)[1];
  assert.equal(ipOf(await runWipe(w, { promocode: 'X', server_ip: ' 9.9.9.9:28015 ' })), '9.9.9.9:28015');
  assert.equal(ipOf(await runWipe(w, { promocode: 'X' })), '1.1.1.1:28015');
  w.ctx.config.wipe.serverIp = ''; // read for every command (/refresh)
  const i = await runWipe(w, { promocode: 'X' });
  assert.equal(ipOf(i), '2.2.2.2:28015');
  await press(w, i, buttonIds(i).post);
  assert.equal(field(embedOf(posts(w, w.ch['staff.serverlog'])[0]), 'Server IP'), '`2.2.2.2:28015`');
});

test('a wipe channel the bot cannot post in: the other language is still posted, the admin sees the failure, the audit lists only what was posted', async (t) => {
  const w = await world(t);
  w.client.calls.failOn('channel.send', { code: 50013, when: (e) => e.targetId === w.ch['ru.wipe'].id });
  const i = await runWipe(w, { promocode: 'WIPE50' });
  await press(w, i, buttonIds(i).post);

  const [en] = posts(w, w.ch['en.wipe']);
  assert.equal(posts(w, w.ch['ru.wipe']).length, 0);
  assert.equal(i.response.content, `⚠️ The wipe announcement was posted only in some channels:\n• <#${w.ch['ru.wipe'].id}> — ❌ failed: Missing Permissions\n• <#${w.ch['en.wipe'].id}> — ${en.url}`);
  assert.equal(field(embedOf(posts(w, w.ch['staff.serverlog'])[0]), 'Channels'), `<#${w.ch['en.wipe'].id}>`);
  assert.ok(w.logs.has('Wipe announcement in', 'warn'));
});

test('when nothing could be posted (every wipe channel refused, or none is left), the admin is not told it was posted', async (t) => {
  const w = await world(t);
  w.client.calls.failOn('channel.send', { code: 50013, times: Infinity, when: (e) => e.targetId === w.ch['ru.wipe'].id || e.targetId === w.ch['en.wipe'].id });
  const i = await runWipe(w, { promocode: 'WIPE50' });
  await press(w, i, buttonIds(i).post);
  assert.equal(sends(w), 0, 'nothing was posted (and no audit entry)');
  assert.doesNotMatch(i.response.content, /^✅/, 'every channel refused: no success message');

  const gone = await world(t);
  const j = await runWipe(gone, { promocode: 'WIPE50' });
  const channels = [gone.ch['ru.wipe'], gone.ch['en.wipe']];
  for (const channel of channels) await channel.delete(); // removed by an admin while the preview was open
  await press(gone, j, buttonIds(j).post);
  assert.equal(sends(gone), 0);
  assert.doesNotMatch(j.response.content, /^✅/, 'no wipe channel left: no success message');
});

test('links: no store link → the preview warns and the post has no store lines; config.links.discord replaces the /setup invite; no Discord link at all → no Discord line', async (t) => {
  const w = await world(t, { config: { links: { store: '' } } });
  const i = await runWipe(w, { promocode: 'WIPE50' });
  assert.ok(i.response.content.endsWith('\n⚠️ `links.store` is empty in the config, so the post has no store link.'));
  await press(w, i, buttonIds(i).post);
  const description = embedOf(posts(w, w.ch['en.wipe'])[0]).description;
  assert.ok(!description.includes('Store') && !description.includes('Redeem it on our website'), 'both store lines are gone');
  assert.ok(description.includes('`WIPE50`'));

  const vanity = await world(t, { config: { links: { discord: 'https://discord.gg/plaquerust' } } });
  const j = await runWipe(vanity, { promocode: 'WIPE50' });
  assert.ok(embedOf(j.response).description.includes('💬 **Discord:** https://discord.gg/plaquerust'));
  assert.ok(!embedOf(j.response).description.includes(vanity.invite.code));

  const none = await world(t);
  none.g.invite = null;
  const k = await runWipe(none, { promocode: 'WIPE50' });
  assert.ok(!embedOf(k.response).description.includes('Discord:'), 'the line without a value is dropped');
});

test('wipe.image null → the post has no banner', async (t) => {
  const w = await world(t, { config: { wipe: { image: null } } });
  const i = await runWipe(w, { promocode: 'WIPE50' });
  assert.equal(embedOf(i.response).image, undefined);
  await press(w, i, buttonIds(i).post);
  const [m] = posts(w, w.ch['ru.wipe']);
  assert.equal(m.attachments.size, 0);
  assert.equal(embedOf(m).image, undefined);
  assert.equal(m.content, '@everyone');
});

test('wipe channels that are plain text channels (no Community) are posted in but not crossposted', async (t) => {
  const w = await world(t, { community: false });
  assert.equal(w.ch['ru.wipe'].type, ChannelType.GuildText);
  const i = await runWipe(w, { promocode: 'WIPE50' });
  await press(w, i, buttonIds(i).post);
  assert.equal(posts(w, w.ch['ru.wipe']).length + posts(w, w.ch['en.wipe']).length, 2);
  assert.equal(w.client.calls.count('message.crosspost'), 0);
});

test('a preview older than 10 minutes cannot be posted', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const w = await world(t);
  const i = await runWipe(w, { promocode: 'WIPE50' });
  t.mock.timers.tick(10 * 60_000 + 1);
  const click = await press(w, i, buttonIds(i).post);
  assert.deepEqual(types(click), ['update']);
  assert.equal(i.response.content, '⌛ This preview has expired. Run `/wipe` again.');
  assert.equal(sends(w), 0);
});

test('after a real /setup: /wipe posts in the announcement channels /setup made, with the invite it created', async (t) => {
  const env = await makeTestContext({ t, config: { wipe: { serverIp: IP } }, modules: [wipe] });
  const guild = createFakeGuild({ client: env.client, name: 'Plaque Rust' });
  const owner = guild.fake.owner;
  const run = createChatInput({ guild, member: owner, channel: guild.fake.general, command: setup.commands[0] });
  await routeInteraction(env.ctx, run, [setup, wipe]);
  assert.ok(env.ctx.isSetUp(guild), '/setup finished');
  const g = env.store.guild(guild.id);
  assert.ok(g.invite, '/setup stored its invite');

  const w = { ...env, guild, admin: owner, ch: { 'staff.commands': env.ctx.channel(guild, 'staff.commands') } };
  const i = await runWipe(w, { promocode: 'FRESH' });
  const mark = env.client.calls.mark();
  await press(w, i, buttonIds(i).post);

  for (const key of ['ru.wipe', 'en.wipe']) {
    const channel = env.ctx.channel(guild, key);
    assert.equal(channel.type, ChannelType.GuildAnnouncement, `${key}: Community is on`);
    const [m, ...more] = posts(w, channel);
    assert.equal(more.length, 0);
    assert.equal(m.content, '@everyone');
    assert.ok(embedOf(m).description.includes(`https://discord.gg/${g.invite}`));
    assert.ok(m.flags.has(MessageFlags.Crossposted));
  }
  assert.equal(env.client.calls.count('message.crosspost', mark), 2);
  assert.equal(posts(w, env.ctx.channel(guild, 'staff.serverlog')).length, 1);
});
