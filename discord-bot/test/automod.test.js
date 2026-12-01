// AutoMod (src/features/automod.js) against the fake Discord (test/helpers/fake-discord.js): the real module
// and ctx on a temporary store, a server seeded from the real layout plan. Messages reach automod the way the
// gateway delivers them (client.emitAsync(Events.MessageCreate / MessageUpdate)), and every effect is checked
// on the fake server: removed messages, notices, server-log entries, timeouts and cases.
//
// automod keeps in-memory state at module level (spam windows, handled ids, notice times, invite lookups).
// Every test gets a new client and guild (new ids), and invite codes are unique per test, so tests never share it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Events, MessageType, PermissionFlagsBits as P } from 'discord.js';
import automod from '../src/features/automod.js';
import {
  addInvite,
  addRole,
  createFakeGuild,
  createMember,
  createMessage,
  createThread,
  deepMerge,
  editMessage,
  flushAsync,
  makeTestContext,
  partialMessage,
  removeMember,
  removeMessage,
  seedLayout,
  snowflake,
  textOf,
} from './helpers/fake-discord.js';

/** The rules most tests run with (the shipped config has blocked words off and higher limits). */
const RULES = {
  staffLanguage: 'en',
  automod: {
    enabled: true,
    exemptChannels: ['ru.mediacontent'],
    blockedWords: { enabled: true, words: ['badword', 'плохое слово', 'c++'], action: 'delete' },
    antiInvite: { enabled: true, action: 'delete' },
    massMention: { enabled: true, maxMentions: 3, action: 'warn' },
    antiSpam: { enabled: true, maxMessages: 3, perSeconds: 5, action: 'mute', duration: '10m' },
  },
};
const NO_SPAM = { automod: { antiSpam: { enabled: false } } };
const CHANNELS = ['gate.language', 'ru.chat', 'en.chat', 'ru.mediacontent', 'staff.chat', 'staff.serverlog', 'staff.modlog'];
/** A server the bot is not in: invites to it are "foreign". */
const OTHER_GUILD = '111111111111111111';

/** Real ctx (automod initialised on the fake client) + a fake server with the layout channels above. */
async function world(t, { config = {}, rules = true, guild: guildOpts = {} } = {}) {
  const env = await makeTestContext({
    t,
    config: (shipped) => deepMerge(rules ? deepMerge(shipped, RULES) : shipped, config),
    modules: [automod],
    init: true,
  });
  const guild = createFakeGuild({ client: env.client, ...guildOpts });
  const { roles, channels } = seedLayout(env.ctx, guild, { channels: CHANNELS, setUp: true });
  return { ...env, guild, roles, ch: channels, g: env.store.guild(guild.id) };
}

const member = (w, ...roleKeys) => createMember(w.guild, { roles: roleKeys.map((key) => w.roles[key]) });

/** Somebody posts in `channel`; automod gets it like from the gateway. */
async function post(w, channel, author, content, extra = {}) {
  const message = createMessage(channel, { author, content, ...extra });
  await w.client.emitAsync(Events.MessageCreate, message);
  return message;
}

/** Messages the bot sent to `channel`, in order. */
const botPosts = (w, channel) =>
  w.client.calls
    .find('channel.send')
    .filter((e) => e.targetId === channel.id && !e.error)
    .map((e) => e.result);
const notices = (w, channel) => botPosts(w, channel).map((m) => m.content);
/** automod's server-log entries, as embed JSON. */
const serverLog = (w) => botPosts(w, w.ch['staff.serverlog']).map((m) => m.embeds[0].toJSON());
const field = (embed, name) => embed.fields?.find((f) => f.name === name)?.value;
const timeouts = (w) => w.client.calls.find('member.edit').filter((e) => e.keys.includes('communicationDisabledUntil') && !e.error);

// ============================================================================= blocked words

test('blocked word: removed, a notice in the channel language that pings only the author, a compact server-log entry, no case', async (t) => {
  const w = await world(t);
  const author = member(w, 'en');
  const m = await post(w, w.ch['ru.chat'], author, 'this is BadWord!');

  assert.equal(m.deleted, true);
  assert.equal(w.client.calls.count('message.delete'), 1);

  const [notice, ...more] = botPosts(w, w.ch['ru.chat']);
  assert.equal(more.length, 0, 'one notice');
  assert.equal(notice.content, `⛔ <@${author.id}>, ваше сообщение удалено: в нём есть запрещённое слово.`, 'Russian channel → Russian notice');
  assert.deepEqual(notice.pings, { users: [author.id], roles: [], everyone: false, repliedUser: false }, 'pings the author only');
  assert.deepEqual(notice.allowedMentions, { users: [author.id] }, 'explicitly');

  const [entry, ...extra] = serverLog(w);
  assert.equal(extra.length, 0);
  assert.equal(entry.title, '🤖 AutoMod: blocked word', 'staff language (en)');
  assert.equal(entry.description, 'this is BadWord!');
  assert.equal(field(entry, 'Member'), `<@${author.id}> \`${author.user.tag}\``);
  assert.equal(field(entry, 'Channel'), `<#${w.ch['ru.chat'].id}>`);
  assert.equal(field(entry, 'Action'), 'Message deleted');
  assert.equal(field(entry, 'Details'), 'BadWord');
  assert.equal(entry.footer.text, `ID: ${author.id}`);
  assert.deepEqual(botPosts(w, w.ch['staff.serverlog'])[0].pings, { users: [], roles: [], everyone: false, repliedUser: false }, 'the log pings nobody');

  assert.equal(w.g.cases.length, 0, "'delete' rules make no case");
  assert.equal(author.user.dms.length, 0);
  assert.equal(timeouts(w).length, 0);
});

test('blocked words: whole words only, any letter case, Russian phrases with any spacing, symbols, full-width letters', async (t) => {
  const w = await world(t, { config: NO_SPAM });
  const author = member(w, 'ru');
  const kept = [];
  for (const text of ['badwordy classbadword bad_word 1badword', 'плохоеслово и плохое словом', 'неплохое слово', 'c++11 and abc++']) {
    kept.push(await post(w, w.ch['ru.chat'], author, text));
  }
  const removed = [];
  for (const text of ['это Плохое   слово.', 'ПЛОХОЕ\nСЛОВО', 'I like C++.', 'ＢＡＤＷＯＲＤ', '(badword)', 'BADWORD!!!']) {
    removed.push(await post(w, w.ch['ru.chat'], author, text));
  }
  assert.deepEqual(kept.map((m) => m.deleted), [false, false, false, false], 'parts of other words are fine');
  assert.deepEqual(removed.map((m) => m.deleted), [true, true, true, true, true, true]);
  assert.equal(serverLog(w).length, removed.length, 'every removal is logged');
  assert.equal(notices(w, w.ch['ru.chat']).length, 1, 'but one notice per member and channel within a few seconds');
});

// ============================================================================= who is never checked

test('staff, bots, webhooks, system messages, exempt channels (and their threads), other servers and a disabled automod are never checked', async (t) => {
  const w = await world(t);
  const ru = w.ch['ru.chat'];
  const timeoutRole = addRole(w.guild, { name: 'Helper', permissions: P.ModerateMembers });
  const staff = [w.guild.fake.owner, member(w, 'moderator'), member(w, 'admin'), createMember(w.guild, { roles: [timeoutRole] })];
  const bot = createMember(w.guild, { bot: true, username: 'OtherBot' });
  const user = member(w, 'ru');
  const webhookAuthor = createMember(w.guild, { username: 'Captain Hook' }).user;
  const exempt = w.ch['ru.mediacontent'];
  const thread = createThread(exempt, { name: 'clips' });
  const mark = w.client.calls.mark();

  for (const s of staff) await post(w, ru, s, 'badword discord.gg/staffinvite1');
  await post(w, ru, bot, 'badword');
  await post(w, ru, webhookAuthor, 'badword', { webhookId: snowflake() });
  await post(w, ru, user, 'badword', { type: MessageType.ThreadCreated }); // "X started a thread: badword"
  await post(w, exempt, user, 'badword');
  await post(w, thread, user, 'badword');
  w.ctx.guildId = OTHER_GUILD; // GUILD_ID points at another server
  await post(w, ru, user, 'badword');
  w.ctx.guildId = null;
  w.ctx.config.automod.enabled = false; // read for every message (/refresh)
  await post(w, ru, user, 'badword');

  assert.deepEqual(w.client.calls.describe(w.client.calls.since(mark)), [], 'not a single request');
  w.ctx.config.automod.enabled = true;
  assert.equal((await post(w, ru, user, 'badword')).deleted, true, 'the same message from a member in a normal channel is removed');
});

// ============================================================================= invites

test('invites to this server are fine: the /setup invite, the vanity URL, config.links.discord, and any invite Discord says leads here', async (t) => {
  const w = await world(t, { config: { ...NO_SPAM, links: { discord: 'https://dsc.gg/plaque' } }, guild: { vanityURLCode: 'plaquerust' } });
  const setupInvite = addInvite(w.guild, { channel: w.ch['gate.language'], code: 'PlaqueSetup1' });
  w.g.invite = setupInvite.code;
  addInvite(w.guild, { channel: w.ch['en.chat'], code: 'memberMade1' }); // a member's own invite: only Discord knows where it leads
  const author = member(w, 'en');
  const mark = w.client.calls.mark();

  const texts = [
    'join us https://discord.gg/PlaqueSetup1',
    'vanity: https://discord.com/invite/PlaqueRust',
    'short link dsc.gg/plaque',
    'discordapp.com/invite/memberMade1 and again discord.gg/memberMade1',
    'https://discord.gg/invite/memberMade1',
  ];
  const messages = [];
  for (const text of texts) messages.push(await post(w, w.ch['en.chat'], author, text));

  assert.deepEqual(messages.map((m) => m.deleted), texts.map(() => false));
  assert.deepEqual(w.client.calls.find('client.fetchInvite', mark).map((e) => e.target), ['memberMade1'], 'own links need no lookup; a lookup is cached');
  assert.equal(serverLog(w).length, 0);
});

test('invites to other servers are removed: a foreign server, an unknown or expired code, a group DM, a dsc.gg link', async (t) => {
  const w = await world(t, { config: NO_SPAM });
  w.client.knownInvites.set('foreignA1', OTHER_GUILD);
  w.client.knownInvites.set('groupDmA1', null); // a group-DM invite has no server
  const author = member(w, 'en');
  const bad = [];
  for (const text of ['come to discord.gg/foreignA1 !', 'discord.gg/nopeA1', 'https://dsc.gg/otherplace', 'discord.gg/groupDmA1']) {
    bad.push(await post(w, w.ch['en.chat'], author, text));
  }

  assert.deepEqual(bad.map((m) => m.deleted), [true, true, true, true]);
  assert.deepEqual(
    serverLog(w).map((e) => [e.title, field(e, 'Details')]),
    [
      ['🤖 AutoMod: invite to another server', '`discord.gg/foreignA1`'],
      ['🤖 AutoMod: invite to another server', '`discord.gg/nopeA1`'],
      ['🤖 AutoMod: invite to another server', '`dsc.gg/otherplace`'],
      ['🤖 AutoMod: invite to another server', '`discord.gg/groupDmA1`'],
    ],
  );
  assert.deepEqual(
    w.client.calls.find('client.fetchInvite').map((e) => e.target),
    ['foreignA1', 'nopeA1', 'groupDmA1'],
    'dsc.gg names are no invite codes: never looked up',
  );
  assert.deepEqual(
    notices(w, w.ch['en.chat']),
    [`⛔ <@${author.id}>, your message was removed: invites to other servers are not allowed here.`],
    'one notice per member and channel within a few seconds',
  );
});

test('invite lookups: a failed lookup removes the message and is asked again after a minute; simultaneous lookups share one request; > 5 codes = advertising', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const w = await world(t, { config: NO_SPAM });
  addInvite(w.guild, { channel: w.ch['en.chat'], code: 'flakyB1' }); // really leads here …
  const lookups = () => w.client.calls.find('client.fetchInvite').map((e) => e.target);
  const stop = w.client.calls.failOn('client.fetchInvite', { error: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
  const author = member(w, 'en');

  assert.equal((await post(w, w.ch['en.chat'], author, 'discord.gg/flakyB1')).deleted, true, '… but Discord could not be asked: fail closed');
  stop();
  t.mock.timers.tick(30_000);
  assert.equal((await post(w, w.ch['en.chat'], author, 'discord.gg/flakyB1')).deleted, true, 'within the retry delay the failure is remembered');
  assert.deepEqual(lookups(), ['flakyB1']);
  t.mock.timers.tick(31_000);
  assert.equal((await post(w, w.ch['en.chat'], author, 'discord.gg/flakyB1')).deleted, false, 'asked again after a minute: it leads here');
  assert.deepEqual(lookups(), ['flakyB1', 'flakyB1']);

  // Two messages with the same new code at the same moment: one request.
  w.client.knownInvites.set('sharedB1', OTHER_GUILD);
  const [a, b] = [createMessage(w.ch['en.chat'], { author, content: 'discord.gg/sharedB1' }), createMessage(w.ch['en.chat'], { author: member(w, 'en'), content: 'discord.gg/sharedB1 !' })];
  await Promise.all([w.client.emitAsync(Events.MessageCreate, a), w.client.emitAsync(Events.MessageCreate, b)]);
  assert.deepEqual([a.deleted, b.deleted], [true, true]);
  assert.equal(lookups().filter((c) => c === 'sharedB1').length, 1);

  // Seven codes (all leading here, never asked before): only five are looked up, the message counts as advertising.
  const codes = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7'].map((c) => `many${c}`);
  for (const code of codes) addInvite(w.guild, { code });
  const before = lookups().length;
  const spam = await post(w, w.ch['en.chat'], member(w, 'en'), codes.map((c) => `discord.gg/${c}`).join(' '));
  assert.equal(spam.deleted, true);
  assert.equal(lookups().length - before, 5);
});

// ============================================================================= mass mentions

test('mass mention: more than maxMentions different members + roles → removed, a warning by the bot (case, DM), and the notice says so; a reply ping is not counted', async (t) => {
  const w = await world(t);
  const author = member(w, 'en');
  const [a, b, c, d] = [member(w, 'en'), member(w, 'en'), member(w, 'ru'), member(w, 'en')];
  const en = w.ch['en.chat'];

  // A reply to d that pings d: d is listed in the mentions, but only a, b and c are written in the text.
  const original = createMessage(en, { author: d, content: 'anyone up for a raid?' });
  const reply = await post(w, en, author, `yes! <@${a.id}> <@${b.id}> <@${c.id}>`, {
    type: MessageType.Reply,
    reference: { messageId: original.id, channelId: en.id, guildId: w.guild.id, authorId: d.id },
    mentions: { users: [a.user, b.user, c.user, d.user], repliedUser: d.user },
  });
  const same = await post(w, en, author, `<@${a.id}> <@${a.id}> <@${a.id}> <@${a.id}> <@${a.id}>`);
  assert.equal(reply.deleted, false, '3 mentions (the reply ping does not count)');
  assert.equal(same.deleted, false, 'the same member five times is one mention');

  const m = await post(w, en, author, `<@${a.id}> <@${b.id}> <@&${w.roles.ru.id}> <@${c.id}>`);
  assert.equal(m.deleted, true, '3 members + 1 role > 3');
  assert.deepEqual(
    w.g.cases.map((x) => [x.type, x.targetId, x.moderatorId, x.reason]),
    [['warn', author.id, w.client.user.id, 'AutoMod: mass mention']],
  );
  assert.equal(author.user.dms.length, 1, 'the member is told by DM');
  assert.deepEqual(notices(w, en), [`⛔ <@${author.id}>, your message was removed: too many mentions in one message. You have received a warning.`]);
  const [entry] = serverLog(w);
  assert.equal(entry.title, '🤖 AutoMod: mass mention');
  assert.equal(field(entry, 'Action'), 'Message deleted\nWarning given (case #1)');
  assert.equal(field(entry, 'Details'), '4 mentions');
  assert.equal(botPosts(w, w.ch['staff.modlog']).length, 1, 'the case is in the mod-log');
});

// ============================================================================= spam

test('spam: a burst over maxMessages in perSeconds is removed (one bulk delete per channel), the member is muted for the rule duration, one notice, one log entry', async (t) => {
  const w = await world(t);
  const author = member(w, 'ru');
  const [ru, en] = [w.ch['ru.chat'], w.ch['en.chat']];
  const t0 = Date.now();
  const burst = [
    createMessage(ru, { author, content: 'a', createdTimestamp: t0 }),
    createMessage(en, { author, content: 'b', createdTimestamp: t0 + 100 }),
    createMessage(ru, { author, content: 'c', createdTimestamp: t0 + 200 }),
    createMessage(ru, { author, content: 'd', createdTimestamp: t0 + 300 }),
  ];
  for (const m of burst) await w.client.emitAsync(Events.MessageCreate, m);

  assert.deepEqual(burst.map((m) => m.deleted), [true, true, true, true], 'the whole burst is gone');
  assert.deepEqual(
    w.client.calls.find('channel.bulkDelete').map((e) => [e.targetId, e.args[0]]),
    [[ru.id, [burst[0].id, burst[2].id, burst[3].id]]],
    'one bulk delete for the three in ru.chat',
  );
  assert.deepEqual(w.client.calls.find('message.delete').map((e) => e.targetId), [burst[1].id], 'a single message is deleted on its own');

  const [timeout, ...again] = timeouts(w);
  assert.equal(again.length, 0, 'one mute');
  assert.equal(timeout.targetId, author.id);
  // Staff records (audit log, case, mod-log) are in config.staffLanguage (en); only the DM is in the member's language (ru).
  assert.match(timeout.reason, /AutoMod: spam/, 'audit log: staff language');
  assert.ok(author.isCommunicationDisabled());
  assert.ok(Math.abs(author.communicationDisabledUntilTimestamp - (Date.now() + 10 * 60_000)) < 5000, 'muted for 10 minutes');
  assert.deepEqual(
    w.g.cases.map((c) => [c.type, c.targetId, c.moderatorId, c.durationMs, c.reason]),
    [['mute', author.id, w.client.user.id, 600_000, 'AutoMod: spam']],
  );
  assert.equal(author.user.dms.length, 1);
  assert.match(textOf(author.user.dms[0]), /Автомодерация: спам/, 'the DM: the member’s language');

  assert.deepEqual(notices(w, ru), [`⛔ <@${author.id}>, пожалуйста, не спамьте: ваши сообщения удалены. Вам выдан мут на 10 мин.`]);
  assert.deepEqual(notices(w, en), []);
  const [entry, ...more] = serverLog(w);
  assert.equal(more.length, 0);
  assert.equal(entry.title, '🤖 AutoMod: spam');
  assert.equal(field(entry, 'Action'), '4 messages deleted\nMuted for 10m (case #1)');
  assert.equal(field(entry, 'Details'), '4 messages in 5 s');

  // Already on its way before the mute: removed quietly (no second mute, notice or log entry).
  const late = createMessage(ru, { author, content: 'e', createdTimestamp: t0 + 1000 });
  await w.client.emitAsync(Events.MessageCreate, late);
  assert.equal(late.deleted, true);
  assert.equal(timeouts(w).length, 1);
  assert.equal(serverLog(w).length, 1);
  assert.equal(notices(w, ru).length, 1);
  // After the quiet period a new window starts.
  const later = createMessage(ru, { author, content: 'f', createdTimestamp: t0 + 6000 });
  await w.client.emitAsync(Events.MessageCreate, later);
  assert.equal(later.deleted, false);
});

test('spam: messages spread over more than perSeconds never make a burst', async (t) => {
  const w = await world(t);
  const author = member(w, 'en');
  const t0 = Date.now();
  const messages = [0, 2000, 4000, 6000, 8000, 10_000].map((dt) => createMessage(w.ch['en.chat'], { author, content: 'gg', createdTimestamp: t0 + dt }));
  for (const m of messages) await w.client.emitAsync(Events.MessageCreate, m);
  assert.ok(messages.every((m) => !m.deleted));
  assert.equal(timeouts(w).length, 0);
});

test('the shipped settings: invites and spam (more than 6 messages in 5 s → 10 min mute) are on, blocked words are off', async (t) => {
  const w = await world(t, { rules: false });
  const author = member(w, 'en');
  w.client.knownInvites.set('shippedC1', OTHER_GUILD);
  assert.equal((await post(w, w.ch['en.chat'], member(w, 'en'), 'badword')).deleted, false);
  assert.equal((await post(w, w.ch['en.chat'], member(w, 'en'), 'discord.gg/shippedC1')).deleted, true);
  const t0 = Date.now();
  const burst = Array.from({ length: 7 }, (_, i) => createMessage(w.ch['en.chat'], { author, content: `${i}`, createdTimestamp: t0 + i * 100 }));
  for (const m of burst.slice(0, 6)) await w.client.emitAsync(Events.MessageCreate, m);
  assert.equal(timeouts(w).length, 0, 'six are fine');
  await w.client.emitAsync(Events.MessageCreate, burst[6]);
  assert.ok(burst.every((m) => m.deleted));
  assert.equal(timeouts(w).length, 1);
  assert.equal(w.g.cases.at(-1).durationMs, 10 * 60_000);
});

// ============================================================================= one action per message

test('one action per message: the first matching rule decides, and a message delivered twice is acted on once', async (t) => {
  const w = await world(t);
  w.client.knownInvites.set('foreignD1', OTHER_GUILD);
  const others = [member(w, 'en'), member(w, 'en'), member(w, 'en'), member(w, 'en')];
  const author = member(w, 'en');
  const en = w.ch['en.chat'];
  const mark = w.client.calls.mark();

  // A blocked word, a foreign invite and four mentions: blockedWords comes first and decides.
  const m = await post(w, en, author, `badword discord.gg/foreignD1 ${others.map((o) => `<@${o.id}>`).join(' ')}`);
  assert.equal(m.deleted, true);
  assert.equal(w.client.calls.count('message.delete', mark), 1);
  assert.equal(w.client.calls.count('client.fetchInvite', mark), 0, 'later rules are not even checked');
  assert.equal(w.g.cases.length, 0, 'no mass-mention warning');
  assert.deepEqual(serverLog(w).map((e) => e.title), ['🤖 AutoMod: blocked word']);

  // The gateway delivers the same message twice, at the same time.
  const twice = createMessage(en, { author: others[0], content: 'discord.gg/foreignD1' });
  await Promise.all([w.client.emitAsync(Events.MessageCreate, twice), w.client.emitAsync(Events.MessageCreate, twice)]);
  assert.equal(w.client.calls.find('message.delete', mark).filter((e) => e.targetId === twice.id).length, 1);
  assert.equal(serverLog(w).length, 2);

  // A late update for it (the invite preview loaded; discord.js had not cached the old version): not acted on again.
  await w.client.emitAsync(Events.MessageUpdate, partialMessage(twice), twice);
  assert.equal(w.client.calls.find('message.delete', mark).filter((e) => e.targetId === twice.id).length, 1);
  assert.equal(serverLog(w).length, 2);
});

// ============================================================================= edits

test('edits are checked again for blocked words and invites (not for mentions); a link preview loading changes nothing', async (t) => {
  const w = await world(t);
  w.client.knownInvites.set('foreignE1', OTHER_GUILD);
  const [a, b, c, d] = [member(w, 'en'), member(w, 'en'), member(w, 'en'), member(w, 'en')];
  const author = member(w, 'en');
  const en = w.ch['en.chat'];
  const update = (u) => w.client.emitAsync(Events.MessageUpdate, u.oldMessage, u.newMessage);

  // Posted while automod was off; the link preview loads after it was switched on: the text did not
  // change, so this is no edit and the message is not checked again.
  w.ctx.config.automod.enabled = false;
  const m = await post(w, en, author, 'badword https://example.com');
  w.ctx.config.automod.enabled = true;
  const mark = w.client.calls.mark();
  await update(editMessage(m, { embeds: [{ title: 'Example Domain', url: 'https://example.com' }] }));
  assert.equal(m.deleted, false);
  assert.deepEqual(w.client.calls.since(mark), [], 'same text: nothing to check');

  await update(editMessage(m, { content: 'gg join discord.gg/foreignE1' }));
  assert.equal(m.deleted, true);
  assert.deepEqual(serverLog(w).map((e) => [e.title, e.description]), [['🤖 AutoMod: invite to another server', 'gg join discord.gg/foreignE1']]);

  const m2 = await post(w, en, a, 'hello');
  await update(editMessage(m2, { content: 'hello badword' }));
  assert.equal(m2.deleted, true);

  const m3 = await post(w, en, b, 'x');
  await update(editMessage(m3, { content: `<@${a.id}> <@${b.id}> <@${c.id}> <@${d.id}>` }));
  assert.equal(m3.deleted, false, 'mentions added by an edit are not punished');
  assert.equal(w.g.cases.length, 0);
});

test('edits of messages discord.js had not cached: the new text is checked, a partial message is fetched first, one deleted meanwhile is ignored', async (t) => {
  const w = await world(t);
  w.client.knownInvites.set('foreignF1', OTHER_GUILD);
  const en = w.ch['en.chat'];

  // Old version unknown, new version complete.
  const m = createMessage(en, { author: member(w, 'en'), content: 'now with badword' });
  await w.client.emitAsync(Events.MessageUpdate, partialMessage(m), m);
  assert.equal(m.deleted, true);

  // Both partial: automod fetches the message (Discord has it) and checks that.
  const m2 = createMessage(en, { author: member(w, 'en'), content: 'discord.gg/foreignF1' });
  const mark = w.client.calls.mark();
  await w.client.emitAsync(Events.MessageUpdate, partialMessage(m2), partialMessage(m2));
  assert.deepEqual(w.client.calls.since(mark).map((e) => e.op).slice(0, 2), ['messages.fetch', 'client.fetchInvite']);
  assert.equal(m2.deleted, true);

  // Deleted before automod could fetch it: Unknown Message → nothing, and no error.
  const m3 = createMessage(en, { author: member(w, 'en'), content: 'badword' });
  removeMessage(m3);
  await w.client.emitAsync(Events.MessageUpdate, partialMessage(m3), partialMessage(m3));
  assert.deepEqual(w.logs.of('error'), []);
  assert.equal(serverLog(w).length, 2);
});

// ============================================================================= authors, mutes and notices

test('an author who already left: the message is still removed, nobody is punished', async (t) => {
  const w = await world(t, { config: { automod: { blockedWords: { action: 'mute', duration: '1h' } } } });
  const gone = member(w, 'en');
  removeMember(gone);
  const m = await post(w, w.ch['en.chat'], gone.user, 'badword');
  assert.equal(m.deleted, true);
  assert.equal(w.client.calls.count('members.fetch'), 1, 'not cached: asked Discord (Unknown Member)');
  assert.equal(timeouts(w).length, 0);
  assert.equal(w.g.cases.length, 0);
  assert.deepEqual(notices(w, w.ch['en.chat']), [`⛔ <@${gone.id}>, your message was removed because it contains a blocked word.`]);
  assert.equal(field(serverLog(w)[0], 'Action'), 'Message deleted');
});

test("mute rules: the rule's duration; a member the bot cannot mute (role above it) or a refused timeout → removed only, logged", async (t) => {
  const w = await world(t, { config: { automod: { blockedWords: { action: 'mute', duration: '1h' } } } });

  const low = member(w, 'en');
  await post(w, w.ch['en.chat'], low, 'badword');
  assert.ok(Math.abs(low.communicationDisabledUntilTimestamp - (Date.now() + 3_600_000)) < 5000, 'muted for 1 hour');
  assert.deepEqual(notices(w, w.ch['en.chat']), [`⛔ <@${low.id}>, your message was removed because it contains a blocked word. You have been muted for 1h.`]);
  assert.equal(field(serverLog(w)[0], 'Action'), 'Message deleted\nMuted for 1h (case #1)');

  const veteran = addRole(w.guild, { name: 'Veteran', position: 99 }); // above the bot's role
  const high = createMember(w.guild, { roles: [veteran, w.roles.ru] });
  const m = await post(w, w.ch['ru.chat'], high, 'badword');
  assert.equal(m.deleted, true);
  assert.equal(timeouts(w).length, 1, 'no timeout request for a member the bot cannot mute');
  assert.ok(w.logs.has(`[automod] Cannot mute ${high.user.tag}`, 'warn'));
  assert.deepEqual(notices(w, w.ch['ru.chat']), [`⛔ <@${high.id}>, ваше сообщение удалено: в нём есть запрещённое слово.`], 'no mute mentioned');
  assert.equal(field(serverLog(w)[1], 'Action'), 'Message deleted');

  w.client.calls.failOn('member.edit', { code: 50013 });
  const other = member(w, 'en');
  const m2 = await post(w, w.ch['en.chat'], other, 'badword');
  assert.equal(m2.deleted, true);
  assert.ok(w.logs.has(`[automod] Could not mute ${other.user.tag}`, 'warn'));
  assert.equal(field(serverLog(w)[2], 'Action'), 'Message deleted');
  assert.equal(w.g.cases.length, 1, 'only the real mute is a case');
});

test('when the author cannot be looked up (not a missing member), the message is left alone and the error logged', async (t) => {
  const w = await world(t);
  const stranger = member(w, 'en');
  removeMember(stranger); // not cached any more → automod has to ask Discord
  w.client.calls.failOn('members.fetch', { error: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
  const m = await post(w, w.ch['en.chat'], stranger.user, 'badword');
  assert.equal(m.deleted, false, 'it might be staff: do nothing');
  assert.ok(w.logs.has('[automod] Could not check a message', 'error'));
  assert.equal(serverLog(w).length, 0);
});

test("notices: in the channel's language (a thread: its parent's), elsewhere the member's; a failed delete is logged", async (t) => {
  const w = await world(t, { config: NO_SPAM });
  const ruMember = member(w, 'ru');
  const general = w.guild.fake.general; // a channel outside the layout

  await post(w, general, ruMember, 'badword');
  assert.deepEqual(notices(w, general), [`⛔ <@${ruMember.id}>, ваше сообщение удалено: в нём есть запрещённое слово.`]);
  const nobody = createMember(w.guild); // no language picked yet
  await post(w, general, nobody, 'badword');
  assert.equal(notices(w, general)[1], `⛔ <@${nobody.id}>, your message was removed because it contains a blocked word.`);

  const thread = createThread(w.ch['en.chat'], { name: 'trade' });
  await post(w, thread, ruMember, 'badword');
  assert.deepEqual(notices(w, thread), [`⛔ <@${ruMember.id}>, your message was removed because it contains a blocked word.`]);

  w.client.calls.failOn('message.delete', { code: 50013 });
  const stays = await post(w, w.ch['en.chat'], member(w, 'en'), 'badword');
  assert.equal(stays.deleted, false);
  assert.ok(w.logs.has('[automod] Could not delete a message', 'warn'));
  w.client.calls.failOn('message.delete', { code: 10008 }); // someone was faster: nothing to report
  w.logs.clear();
  await post(w, w.ch['en.chat'], member(w, 'en'), 'badword');
  assert.ok(!w.logs.has('Could not delete', 'warn'));
});

test('a notice removes itself after 6 s; until then a member gets no second notice in that channel', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const w = await world(t);
  const author = member(w, 'en');
  const en = w.ch['en.chat'];

  await post(w, en, author, 'badword');
  const [notice] = botPosts(w, en);
  t.mock.timers.tick(3000);
  await post(w, en, author, 'badword again');
  assert.equal(botPosts(w, en).length, 1, 'removed and logged, but no second notice yet');
  assert.equal(serverLog(w).length, 2);
  await flushAsync();
  assert.equal(notice.deleted, false);

  t.mock.timers.tick(3000);
  await flushAsync();
  assert.equal(notice.deleted, true, 'gone after 6 s');
  await post(w, en, author, 'and badword once more');
  assert.equal(botPosts(w, en).length, 2, 'a new notice');
});
