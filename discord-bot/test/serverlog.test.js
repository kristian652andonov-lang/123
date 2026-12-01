// Server log (src/features/serverlog.js) against the fake Discord (test/helpers/fake-discord.js): the real
// module and ctx on a temporary store, a server seeded from the real layout plan. Events arrive the way
// discord.js delivers them (client.emitAsync, or the fake's own gateway events with { events: true }),
// including discord.js's partial structures for what it had not cached. Entries are read back from the
// staff.serverlog channel.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AuditLogEvent, Collection, Events, MessageType } from 'discord.js';
import serverlog from '../src/features/serverlog.js';
import {
  addAuditLogEntry,
  addBan,
  addRole,
  createFakeClient,
  createFakeGuild,
  createMember,
  createMessage,
  deepMerge,
  editMessage,
  flushAsync,
  makeTestContext,
  partialMember,
  partialMessage,
  removeBan,
  removeMember,
  removeMessage,
  seedLayout,
  setMemberNickname,
  setMemberRoles,
  setVoiceChannel,
  snowflake,
} from './helpers/fake-discord.js';

const CHANNELS = ['ru.chat', 'en.chat', 'ru.chill1', 'ru.chill2', 'staff.chat', 'staff.modlog', 'staff.serverlog', 'staff.ticketlog'];
const LOG_KEYS = ['staff.modlog', 'staff.serverlog', 'staff.ticketlog'];
const DAY = 24 * 60 * 60 * 1000;

/** Real ctx with serverlog listening on the fake client + a server seeded with the channels above. */
async function world(t, { config = {}, events = false, seed = true } = {}) {
  const client = createFakeClient({ events });
  const env = await makeTestContext({ t, client, config: deepMerge({ staffLanguage: 'en' }, config), modules: [serverlog], init: true });
  const guild = createFakeGuild({ client });
  const { roles, channels } = seed ? seedLayout(env.ctx, guild, { channels: CHANNELS, setUp: true }) : { roles: {}, channels: {} };
  return { ...env, guild, roles, ch: channels };
}

const emit = (w, event, ...args) => w.client.emitAsync(event, ...args);
/** Messages the bot posted in staff.serverlog. */
const logPosts = (w) =>
  w.client.calls
    .find('channel.send')
    .filter((e) => !e.error && e.targetId === w.ch['staff.serverlog']?.id)
    .map((e) => e.result);
/** The server-log entries so far, as embed JSON. */
const entries = (w) => logPosts(w).map((m) => m.embeds[0].toJSON());
const field = (embed, name) => embed.fields?.find((f) => f.name === name)?.value;
const tag = (user) => `<@${user.id}> \`${user.tag}\``;
const when = (ms) => `<t:${Math.floor(ms / 1000)}:R>`;

// ============================================================================= deleted messages

test('message deleted: author, channel, time sent, the text as typed (markdown shown, not rendered) and the attachments by name (no dead links); the entry pings nobody', async (t) => {
  const w = await world(t);
  const author = createMember(w.guild, { roles: [w.roles.ru] });
  const friend = createMember(w.guild, { roles: [w.roles.ru] });
  const m = createMessage(w.ch['ru.chat'], {
    author,
    content: `[free nitro](https://evil.example) **hi** <@${friend.id}>`,
    attachments: [
      { name: 'pic [1].png', url: 'https://cdn.discordapp.com/attachments/1/2/pic.png', size: 2048 },
      { name: 'my_clip*.mp4', url: 'https://cdn.discordapp.com/attachments/1/3/my_clip.mp4', size: 20_000_000 },
    ],
  });
  removeMessage(m);
  await emit(w, Events.MessageDelete, m);

  const [e, ...more] = entries(w);
  assert.equal(more.length, 0);
  assert.equal(e.title, '🗑️ Message deleted');
  assert.equal(e.color, 0xe53935);
  assert.equal(e.author.name, author.user.tag);
  assert.equal(field(e, 'Author'), tag(author.user));
  assert.equal(field(e, 'Channel'), `<#${w.ch['ru.chat'].id}>`);
  assert.equal(field(e, 'Sent'), when(m.createdTimestamp));
  assert.equal(field(e, 'Content'), `\\[free nitro](https://evil.example) \\*\\*hi\\*\\* <@${friend.id}>`, 'no disguised link, no bold');
  // Discord deletes the files with the message: their names are listed as gone, not as links that lead nowhere.
  assert.equal(field(e, 'Attachments (no longer available)'), '📎 pic [1].png\n📎 my\\_clip\\*.mp4');
  assert.ok(!JSON.stringify(e).includes('/attachments/'), 'no link to the deleted files');
  assert.equal(e.footer.text, `ID: ${author.id}`);
  assert.ok(e.timestamp);
  assert.deepEqual(logPosts(w)[0].pings, { users: [], roles: [], everyone: false, repliedUser: false });
});

test('message deleted: messages of bots, webhooks and Discord itself, the staff log channels, and messageDeletes off → nothing', async (t) => {
  const w = await world(t);
  const user = createMember(w.guild, { roles: [w.roles.en] });
  const mod = createMember(w.guild, { roles: [w.roles.moderator] });
  const otherBot = createMember(w.guild, { bot: true, username: 'MusicBot' });
  const en = w.ch['en.chat'];
  const gone = [
    createMessage(en, { author: otherBot, content: 'now playing' }),
    createMessage(en, { author: user, content: 'via webhook', webhookId: snowflake() }),
    createMessage(en, { author: user, content: '', type: MessageType.UserJoin }),
    createMessage(en, { author: user, content: '', type: MessageType.ChannelPinnedMessage }),
    ...LOG_KEYS.map((key) => createMessage(w.ch[key], { author: mod, content: 'tidying up the log' })),
  ];
  for (const m of gone) await emit(w, Events.MessageDelete, removeMessage(m));
  for (const key of LOG_KEYS) await emit(w, Events.MessageDelete, partialMessage(createMessage(w.ch[key], { author: mod, content: 'old' })));
  assert.equal(entries(w).length, 0);

  w.ctx.config.logging.messageDeletes = false; // read for every event (/refresh)
  await emit(w, Events.MessageDelete, removeMessage(createMessage(en, { author: user, content: 'bye' })));
  await emit(w, Events.MessageBulkDelete, new Collection(), en);
  assert.equal(entries(w).length, 0);
  w.ctx.config.logging.messageDeletes = true;
  await emit(w, Events.MessageDelete, removeMessage(createMessage(en, { author: user, content: 'bye' })));
  assert.equal(entries(w).length, 1);
});

test('a deleted message discord.js had not cached: only the channel and the time are known', async (t) => {
  const w = await world(t);
  const sentAt = Date.now() - 3 * DAY;
  const m = createMessage(w.ch['ru.chat'], { author: createMember(w.guild), content: 'from before the restart', createdTimestamp: sentAt });
  removeMessage(m);
  await emit(w, Events.MessageDelete, partialMessage(m));

  const [e] = entries(w);
  assert.equal(e.title, '🗑️ Message deleted');
  assert.match(e.description, /not in the bot’s memory/);
  assert.deepEqual(e.fields.map((f) => [f.name, f.value]), [['Channel', `<#${w.ch['ru.chat'].id}>`], ['Sent', when(sentAt)]]);
  assert.equal(e.author, undefined);
  assert.equal(e.footer, undefined);
});

test('bulk delete (purge): one entry with the count, the channel and the authors discord.js knows; nothing for the log channels', async (t) => {
  const w = await world(t);
  const [a, b] = [createMember(w.guild, { roles: [w.roles.ru] }), createMember(w.guild, { roles: [w.roles.ru] })];
  const ru = w.ch['ru.chat'];
  const cached = [
    createMessage(ru, { author: a, content: '1' }),
    createMessage(ru, { author: b, content: '2' }),
    createMessage(ru, { author: a, content: '3' }),
  ];
  const uncached = partialMessage(createMessage(ru, { author: b, content: '4' }));
  const deleted = new Collection([...cached, uncached].map((m) => [m.id, m]));
  await emit(w, Events.MessageBulkDelete, deleted, ru);

  const [e] = entries(w);
  assert.equal(e.title, '🗑️ 4 messages deleted');
  assert.equal(field(e, 'Channel'), `<#${ru.id}>`);
  assert.equal(field(e, 'Authors'), `<@${a.id}> × 2\n<@${b.id}> × 1`, 'most messages first; the uncached one has no known author');

  await emit(w, Events.MessageBulkDelete, deleted, w.ch['staff.modlog']);
  assert.equal(entries(w).length, 1);
});

// ============================================================================= edits

test('message edited: before, after and a link to the message; nothing for a link preview, an uncached old version, bots, the log channels, or messageEdits off', async (t) => {
  const w = await world(t);
  const author = createMember(w.guild, { roles: [w.roles.en] });
  const en = w.ch['en.chat'];
  const update = (u) => emit(w, Events.MessageUpdate, u.oldMessage, u.newMessage);

  const m = createMessage(en, { author, content: 'helo **world**' });
  await update(editMessage(m, { content: 'hello **world**' }));
  const [e] = entries(w);
  assert.equal(e.title, '✏️ Message edited');
  assert.equal(e.color, 0xffb300);
  assert.equal(e.description, `[Jump to message](${m.url})`);
  assert.equal(field(e, 'Author'), tag(author.user));
  assert.equal(field(e, 'Channel'), `<#${en.id}>`);
  assert.equal(field(e, 'Before'), 'helo \\*\\*world\\*\\*');
  assert.equal(field(e, 'After'), 'hello \\*\\*world\\*\\*');

  await update(editMessage(m, { embeds: [{ title: 'preview', url: 'https://example.com' }] }));
  await emit(w, Events.MessageUpdate, partialMessage(m), m);
  const fromBot = createMessage(en, { author: createMember(w.guild, { bot: true }), content: 'a' });
  await update(editMessage(fromBot, { content: 'b' }));
  const inLog = createMessage(w.ch['staff.serverlog'], { author: createMember(w.guild, { roles: [w.roles.moderator] }), content: 'a' });
  await update(editMessage(inLog, { content: 'b' }));
  w.ctx.config.logging.messageEdits = false;
  await update(editMessage(m, { content: 'hello again' }));
  assert.equal(entries(w).length, 1);
});

// ============================================================================= members

test('member joined: account age with ⚠ for accounts younger than 7 days, member count, a bot marker; joinsAndLeaves off → nothing', async (t) => {
  const w = await world(t);
  const fresh = createMember(w.guild, { createdTimestamp: Date.now() - 6 * DAY });
  await emit(w, Events.GuildMemberAdd, fresh);
  const count = w.guild.memberCount;
  const old = createMember(w.guild, { createdTimestamp: Date.now() - 8 * DAY });
  await emit(w, Events.GuildMemberAdd, old);
  const robot = createMember(w.guild, { bot: true, createdTimestamp: Date.now() - 400 * DAY });
  await emit(w, Events.GuildMemberAdd, robot);

  const [e1, e2, e3] = entries(w);
  assert.equal(e1.title, '📥 Member joined');
  assert.equal(e1.color, 0x43a047);
  assert.equal(e1.description, tag(fresh.user));
  assert.equal(field(e1, 'Account created'), `${when(fresh.user.createdTimestamp)}\n⚠️ New account: less than 7 days old`);
  assert.equal(field(e1, 'Members'), String(count));
  assert.equal(e1.thumbnail.url, fresh.user.displayAvatarURL());
  assert.equal(field(e2, 'Account created'), when(old.user.createdTimestamp), '8 days old: no warning');
  assert.equal(e3.description, `${tag(robot.user)} 🤖`);

  w.ctx.config.logging.joinsAndLeaves = false;
  await emit(w, Events.GuildMemberAdd, createMember(w.guild, { createdTimestamp: Date.now() - DAY }));
  assert.equal(entries(w).length, 3);
});

test('member left: their roles (highest first, no @everyone) and join time; an uncached member: unknown; no roles: none', async (t) => {
  const w = await world(t);
  const joinedAt = Date.now() - 30 * DAY;
  const helper = createMember(w.guild, { roles: [w.roles.ru, w.roles.moderator], joinedTimestamp: joinedAt });
  removeMember(helper);
  await emit(w, Events.GuildMemberRemove, helper);
  const ghost = createMember(w.guild);
  removeMember(ghost);
  await emit(w, Events.GuildMemberRemove, partialMember(ghost)); // joined before the bot cached anyone
  const plain = createMember(w.guild);
  removeMember(plain);
  await emit(w, Events.GuildMemberRemove, plain);

  const [e1, e2, e3] = entries(w);
  assert.equal(e1.title, '📤 Member left');
  assert.equal(e1.color, 0xef6c00);
  assert.equal(e1.description, tag(helper.user));
  assert.equal(field(e1, 'Roles'), `<@&${w.roles.moderator.id}> <@&${w.roles.ru.id}>`);
  assert.equal(field(e1, 'Joined'), when(joinedAt));
  assert.equal(field(e1, 'Members'), String(w.guild.memberCount));
  assert.equal(field(e2, 'Roles'), 'Unknown');
  assert.equal(field(e2, 'Joined'), 'Unknown');
  assert.equal(field(e3, 'Roles'), 'None');
});

test('member updated: nickname and roles added/removed in one entry (language roles left out); nothing for an uncached old member, other changes, or memberUpdates off', async (t) => {
  const w = await world(t);
  const vip = addRole(w.guild, { name: 'VIP' });
  const m = createMember(w.guild, { roles: [w.roles.en, vip] });
  const { oldMember } = setMemberNickname(m, 'Cool_*Nick*');
  setMemberRoles(m, [w.roles.ru, w.roles.moderator]); // the same update: new nickname and roles (and a language switch)
  await emit(w, Events.GuildMemberUpdate, oldMember, m);

  const [e] = entries(w);
  assert.equal(e.title, '👤 Member updated');
  assert.equal(e.color, 0x1e88e5);
  assert.equal(e.description, tag(m.user));
  assert.equal(field(e, 'Nickname'), '*(none)* → Cool\\_\\*Nick\\*');
  assert.equal(field(e, 'Roles added'), `<@&${w.roles.moderator.id}>`, 'without the new language role');
  assert.equal(field(e, 'Roles removed'), `<@&${vip.id}>`, 'without the old language role');

  const reset = setMemberNickname(m, null);
  await emit(w, Events.GuildMemberUpdate, reset.oldMember, reset.newMember);
  assert.equal(field(entries(w)[1], 'Nickname'), 'Cool\\_\\*Nick\\* → *(none)*');
  assert.equal(field(entries(w)[1], 'Roles added'), undefined);

  await emit(w, Events.GuildMemberUpdate, partialMember(m), m);
  const same = setMemberRoles(m, [...m.roles.cache.values()]); // e.g. an avatar or timeout change
  await emit(w, Events.GuildMemberUpdate, same.oldMember, same.newMember);
  w.ctx.config.logging.memberUpdates = false;
  const nick = setMemberNickname(m, 'quiet');
  await emit(w, Events.GuildMemberUpdate, nick.oldMember, nick.newMember);
  assert.equal(entries(w).length, 2);
});

// ============================================================================= bans

test('bans: one made by the bot is skipped (it is a mod-log case); one made in Discord by a moderator is logged with who and why, and so is the unban', async (t) => {
  const w = await world(t, { events: true }); // the fake sends the gateway events itself
  const mod = createMember(w.guild, { roles: [w.roles.moderator] });
  const titles = () => entries(w).map((e) => e.title);

  const spammer = createMember(w.guild, { roles: [w.roles.en] });
  await w.guild.bans.create(spammer, { reason: 'Plaque Bot: spam' }); // like /ban: Discord's audit entry names the bot
  await flushAsync();
  assert.deepEqual(titles(), ['📤 Member left'], 'the ban itself is not in the server log');

  const raider = createMember(w.guild, { roles: [w.roles.ru] });
  addBan(w.guild, raider, { executor: mod, reason: 'raiding' });
  await flushAsync();
  assert.deepEqual(titles(), ['📤 Member left', '📤 Member left', '🔨 Member banned']);
  const banned = entries(w)[2];
  assert.equal(banned.color, 0x8e0000);
  assert.equal(banned.description, tag(raider.user));
  assert.equal(field(banned, 'By'), tag(mod.user));
  assert.equal(field(banned, 'Reason'), 'raiding', 'the reason comes from the audit log (the event has none)');

  removeBan(w.guild, raider, { executor: mod, reason: 'appeal accepted' });
  await w.guild.bans.remove(spammer.id, 'Plaque Bot: tempban over'); // the bot's own unban: skipped
  await flushAsync();
  assert.deepEqual(titles().slice(3), ['🔓 Member unbanned']);
  const unbanned = entries(w)[3];
  assert.equal(unbanned.color, 0x43a047);
  assert.equal(field(unbanned, 'By'), tag(mod.user));
  assert.equal(field(unbanned, 'Reason'), 'appeal accepted');
  assert.equal(w.client.calls.count('guild.fetchAuditLogs'), 4);
});

test('bans: an older audit entry of the bot about the same user does not hide a new manual ban; an unreadable audit log → "Unknown" + a warning', async (t) => {
  const w = await world(t);
  const mod = createMember(w.guild, { roles: [w.roles.moderator] });
  const victim = createMember(w.guild);
  addAuditLogEntry(w.guild, { action: AuditLogEvent.MemberBanAdd, target: victim, executor: w.client.user, reason: 'old', createdTimestamp: Date.now() - 60_000 });
  const ban = addBan(w.guild, victim, { executor: mod, reason: 'ban evasion' });
  await emit(w, Events.GuildBanAdd, ban);
  assert.equal(field(entries(w)[0], 'By'), tag(mod.user));

  w.client.calls.failOn('guild.fetchAuditLogs', { code: 50013 }); // no View Audit Log permission
  const other = createMember(w.guild);
  await emit(w, Events.GuildBanAdd, addBan(w.guild, other, { executor: mod, reason: 'x' }));
  const e = entries(w)[1];
  assert.equal(e.title, '🔨 Member banned');
  assert.equal(field(e, 'By'), 'Unknown');
  assert.equal(field(e, 'Reason'), 'No reason given');
  assert.ok(w.logs.has('needs View Audit Log', 'warn'));
});

test('bans: an audit entry Discord writes a moment after the event is found on a second look 1.5 s later; none at all → "Unknown"', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = await world(t);
  const mod = createMember(w.guild, { roles: [w.roles.moderator] });
  const lookups = () => w.client.calls.count('guild.fetchAuditLogs');

  const late = createMember(w.guild);
  const pending = emit(w, Events.GuildBanAdd, addBan(w.guild, late, { executor: mod, reason: 'late entry', audit: false }));
  await flushAsync();
  assert.equal(lookups(), 1);
  assert.equal(entries(w).length, 0, 'still waiting');
  addAuditLogEntry(w.guild, { action: AuditLogEvent.MemberBanAdd, target: late, executor: mod, reason: 'late entry' });
  t.mock.timers.tick(1500);
  await pending;
  assert.equal(lookups(), 2);
  assert.deepEqual([field(entries(w)[0], 'By'), field(entries(w)[0], 'Reason')], [tag(mod.user), 'late entry']);

  const never = createMember(w.guild);
  // An entry about the same user from a minute ago (an earlier ban by the bot, since lifted) is not this ban.
  addAuditLogEntry(w.guild, { action: AuditLogEvent.MemberBanAdd, target: never, executor: w.client.user, createdTimestamp: Date.now() - 60_000 });
  const pending2 = emit(w, Events.GuildBanAdd, addBan(w.guild, never, { audit: false }));
  await flushAsync();
  t.mock.timers.tick(1500);
  await pending2;
  assert.equal(lookups(), 4, 'two looks, then it gives up');
  assert.equal(field(entries(w)[1], 'By'), 'Unknown');
});

// ============================================================================= voice

test('voice (logging.voice): joins, moves and leaves; mute/deafen and the default (voice off) → nothing', async (t) => {
  const w = await world(t, { config: { logging: { voice: true } } });
  const m = createMember(w.guild, { roles: [w.roles.ru] });
  const [one, two] = [w.ch['ru.chill1'], w.ch['ru.chill2']];
  const move = async (channel) => {
    const { oldState, newState } = setVoiceChannel(m, channel);
    await emit(w, Events.VoiceStateUpdate, oldState, newState);
  };
  await move(one);
  await move(two);
  const muted = m.voice._clone();
  muted.selfMute = true; // same channel: not logged
  await emit(w, Events.VoiceStateUpdate, m.voice._clone(), muted);
  await move(null);

  const [join, switched, left, ...more] = entries(w);
  assert.equal(more.length, 0);
  assert.deepEqual([join.title, field(join, 'Channel'), join.color], ['🔊 Joined a voice channel', `<#${one.id}>`, 0x90a4ae]);
  assert.deepEqual([switched.title, field(switched, 'From'), field(switched, 'To')], ['🔀 Switched voice channels', `<#${one.id}>`, `<#${two.id}>`]);
  assert.deepEqual([left.title, field(left, 'Channel')], ['🔇 Left a voice channel', `<#${two.id}>`]);
  assert.equal(join.description, tag(m.user));

  const quiet = await world(t); // shipped setting: voice: false
  const q = createMember(quiet.guild);
  const { oldState, newState } = setVoiceChannel(q, quiet.ch['ru.chill1']);
  await emit(quiet, Events.VoiceStateUpdate, oldState, newState);
  assert.equal(entries(quiet).length, 0);
});

// ============================================================================= language, guards, errors

test('entries are in config.staffLanguage; long text is cut to fit the field', async (t) => {
  const w = await world(t, { config: { staffLanguage: 'ru' } });
  const m = createMessage(w.ch['ru.chat'], { author: createMember(w.guild), content: 'ы'.repeat(3000) });
  await emit(w, Events.MessageDelete, removeMessage(m));
  const [e] = entries(w);
  assert.equal(e.title, '🗑️ Сообщение удалено');
  assert.deepEqual(e.fields.map((f) => f.name), ['Автор', 'Канал', 'Отправлено', 'Текст']);
  assert.equal(field(e, 'Текст').length, 1024);
  assert.ok(field(e, 'Текст').endsWith('…'));
});

test('before /setup (no server-log channel) nothing is posted and the audit log is not read; other servers are not logged', async (t) => {
  const w = await world(t, { seed: false });
  const user = createMember(w.guild);
  await emit(w, Events.MessageDelete, removeMessage(createMessage(w.guild.fake.general, { author: user, content: 'x' })));
  await emit(w, Events.GuildMemberAdd, createMember(w.guild));
  await emit(w, Events.GuildBanAdd, addBan(w.guild, createMember(w.guild), { executor: user }));
  assert.equal(w.client.calls.count('channel.send'), 0);
  assert.equal(w.client.calls.count('guild.fetchAuditLogs'), 0);
  assert.deepEqual(w.logs.of('error'), []);

  const managed = await world(t);
  managed.ctx.guildId = '111111111111111111'; // GUILD_ID = another server
  await emit(managed, Events.GuildMemberAdd, createMember(managed.guild));
  assert.equal(entries(managed).length, 0);
});

test('a handler that fails is logged, never thrown', async (t) => {
  const w = await world(t);
  const m = createMember(w.guild);
  m.user.displayAvatarURL = () => {
    throw new Error('avatar boom');
  };
  await emit(w, Events.GuildMemberAdd, m); // resolves
  assert.ok(w.logs.has('[serverlog] Could not log guildMemberAdd', 'error'));
  assert.equal(entries(w).length, 0);
});
