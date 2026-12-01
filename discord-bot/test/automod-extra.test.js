// AutoMod (src/features/automod.js), continued: forwarded messages, messages of user-installed apps, ticket
// channels, spam counting across rules, localized reasons, mutes that never shorten a longer one, and how
// automod's removals appear in the server log (src/features/serverlog.js) when both modules run. Same setup
// as test/automod.test.js: the real modules and ctx on a temporary store, a fake server seeded from the real
// layout plan, messages delivered like the gateway does (client.emitAsync(Events.MessageCreate / …)).
//
// automod keeps in-memory state at module level (spam windows, handled ids, notice times, invite lookups).
// Every test gets a new client and guild (new ids), and invite codes are unique per test, so tests never share it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Collection, Events } from 'discord.js';
import automod, { removedByAutomod } from '../src/features/automod.js';
import serverlog from '../src/features/serverlog.js';
import {
  addChannel,
  createFakeClient,
  createFakeGuild,
  createMember,
  createMessage,
  createThread,
  deepMerge,
  editMessage,
  flushAsync,
  makeTestContext,
  partialMessage,
  removeMessage,
  seedLayout,
  textOf,
} from './helpers/fake-discord.js';
import { seedCategory } from './helpers/fake-discord-addons.js';
import { appMessage, appUser, forwardMessage } from './helpers/fake-discord-forwards.js';

/** The rules most tests run with (as in test/automod.test.js). */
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
const DAY = 24 * 60 * 60 * 1000;

/** Real ctx (the modules initialised on a fake client) + a fake server with the layout channels above. */
async function world(t, { config = {}, modules = [automod], events = false } = {}) {
  const env = await makeTestContext({
    t,
    client: createFakeClient({ events }),
    config: (shipped) => deepMerge(deepMerge(shipped, RULES), config),
    modules,
    init: true,
  });
  const guild = createFakeGuild({ client: env.client });
  const { roles, channels } = seedLayout(env.ctx, guild, { channels: CHANNELS, setUp: true });
  return { ...env, guild, roles, ch: channels, g: env.store.guild(guild.id) };
}

const member = (w, ...roleKeys) => createMember(w.guild, { roles: roleKeys.map((key) => w.roles[key]) });
const deliver = (w, message) => w.client.emitAsync(Events.MessageCreate, message);
const update = (w, { oldMessage, newMessage }) => w.client.emitAsync(Events.MessageUpdate, oldMessage, newMessage);

/** Somebody posts in `channel`; automod gets it like from the gateway. */
async function post(w, channel, author, content, extra = {}) {
  const message = createMessage(channel, { author, content, ...extra });
  await deliver(w, message);
  return message;
}

/** Messages the bot sent to `channel`, in order. */
const botPosts = (w, channel) =>
  w.client.calls
    .find('channel.send')
    .filter((e) => e.targetId === channel.id && !e.error)
    .map((e) => e.result);
const notices = (w, channel) => botPosts(w, channel).map((m) => m.content);
/** Server-log entries, as embed JSON. */
const serverLog = (w) => botPosts(w, w.ch['staff.serverlog']).map((m) => m.embeds[0].toJSON());
const field = (embed, name) => embed.fields?.find((f) => f.name === name)?.value;
const tag = (user) => `<@${user.id}> \`${user.tag}\``;
const timeouts = (w) => w.client.calls.find('member.edit').filter((e) => e.keys.includes('communicationDisabledUntil') && !e.error);

// ============================================================================= forwarded messages

test('forwarded messages: the forwarded text and embeds are checked for blocked words and invites (a forward has no text of its own); the log shows what was forwarded', async (t) => {
  const w = await world(t, { config: NO_SPAM });
  w.client.knownInvites.set('foreignFw1', OTHER_GUILD);
  w.client.knownInvites.set('foreignFw2', OTHER_GUILD);
  const en = w.ch['en.chat'];
  const author = member(w, 'en');

  // From another server (the Forward button): only the snapshot carries the text.
  const fromElsewhere = forwardMessage(en, { author, from: { content: 'free skins at discord.gg/foreignFw1' } });
  assert.equal(fromElsewhere.content, '', 'Discord leaves the text of a forward empty');
  await deliver(w, fromElsewhere);
  assert.equal(fromElsewhere.deleted, true);
  const [entry] = serverLog(w);
  assert.equal(entry.title, '🤖 AutoMod: invite to another server');
  assert.equal(entry.description, '↪️ Forwarded message\nfree skins at discord.gg/foreignFw1', 'staff see what was forwarded');
  assert.equal(field(entry, 'Details'), '`discord.gg/foreignFw1`');
  assert.equal(field(entry, 'Member'), tag(author.user));
  assert.deepEqual(notices(w, en), [`⛔ <@${author.id}>, your message was removed: invites to other servers are not allowed here.`]);

  // Another bot's embed with an invite, forwarded from a channel of this server: the embed counts too.
  const partnerBot = createMember(w.guild, { bot: true, username: 'PartnerBot' });
  const botPost = createMessage(w.ch['ru.chat'], { author: partnerBot, embeds: [{ title: 'Partners', description: 'Join discord.gg/foreignFw2 today' }] });
  const embedForward = forwardMessage(en, { author: member(w, 'en'), from: botPost });
  await deliver(w, embedForward);
  assert.equal(embedForward.deleted, true);
  assert.equal(botPost.deleted, false, 'the original (a bot of this server) is not touched');

  // A blocked word.
  const wordForward = forwardMessage(en, { author: member(w, 'en'), from: { content: 'what a BADWORD' } });
  await deliver(w, wordForward);
  assert.equal(wordForward.deleted, true);
  assert.deepEqual([serverLog(w)[2].title, field(serverLog(w)[2], 'Details')], ['🤖 AutoMod: blocked word', 'BADWORD']);

  // Harmless forwards, and the forward of a moderator, stay.
  const harmless = forwardMessage(en, { author: member(w, 'en'), from: { content: 'gg wp', embeds: [{ title: 'Rust patch notes' }] } });
  const byModerator = forwardMessage(en, { author: member(w, 'moderator'), from: { content: 'discord.gg/foreignFw1' } });
  for (const m of [harmless, byModerator]) await deliver(w, m);
  assert.deepEqual([harmless.deleted, byModerator.deleted], [false, false]);
  assert.equal(serverLog(w).length, 3);
});

// ============================================================================= user-installed apps

test("a user-installed app's message is its user's: checked, removed, the member punished and named in the notice and the log; the server's own apps, staff using an app, and this bot are left alone", async (t) => {
  const w = await world(t, { config: deepMerge(NO_SPAM, { automod: { antiInvite: { action: 'mute', duration: '1h' } } }) });
  w.client.knownInvites.set('foreignAp1', OTHER_GUILD);
  const en = w.ch['en.chat'];
  const user = member(w, 'ru');
  const app = appUser(w.client, { username: 'EchoApp' });

  const echoed = appMessage(en, { app, user, content: 'discord.gg/foreignAp1' });
  assert.equal(echoed.author.bot, true, 'posted by the app, not by the member');
  await deliver(w, echoed);
  assert.equal(echoed.deleted, true);
  assert.ok(Math.abs(user.communicationDisabledUntilTimestamp - (Date.now() + 3_600_000)) < 5000, 'the member who used the app is muted');
  assert.deepEqual(w.g.cases.map((c) => [c.type, c.targetId, c.reason]), [['mute', user.id, 'AutoMod: invite to another server']]);
  const [notice] = botPosts(w, en);
  assert.equal(notice.content, `⛔ <@${user.id}>, your message was removed: invites to other servers are not allowed here. You have been muted for 1h.`);
  assert.deepEqual(notice.pings, { users: [user.id], roles: [], everyone: false, repliedUser: false }, 'pings the member, not the app');
  const [entry] = serverLog(w);
  assert.equal(entry.description, `🧩 Sent with the app ${tag(app)}\ndiscord.gg/foreignAp1`);
  assert.equal(field(entry, 'Member'), tag(user.user));
  assert.equal(entry.author.name, user.user.tag);
  assert.equal(entry.footer.text, `ID: ${user.id}`);

  // Left alone: an app this server installed, a moderator using a user-installed app, this bot's own messages.
  const mark = w.client.calls.mark();
  const serverApp = appMessage(en, { app, user: member(w, 'en'), content: 'discord.gg/foreignAp1', guildInstalled: true });
  const staffApp = appMessage(en, { app, user: member(w, 'moderator'), content: 'discord.gg/foreignAp1' });
  const own = createMessage(en, { author: w.client.user, content: 'discord.gg/foreignAp1' });
  for (const m of [serverApp, staffApp, own]) await deliver(w, m);
  assert.deepEqual([serverApp.deleted, staffApp.deleted, own.deleted], [false, false, false]);
  assert.deepEqual(w.client.calls.describe(w.client.calls.since(mark)), [], 'not a single request');
});

test("an app's answer filled in by an edit (it was \"thinking\" first) is checked when its text or embeds change; a member's link preview loading is still no edit", async (t) => {
  const w = await world(t, { config: NO_SPAM });
  w.client.knownInvites.set('foreignAp2', OTHER_GUILD);
  const en = w.ch['en.chat'];

  const thinking = appMessage(en, { user: member(w, 'en') });
  await deliver(w, thinking);
  assert.equal(thinking.deleted, false, 'nothing to find yet');
  await update(w, editMessage(thinking, { content: 'here you go: discord.gg/foreignAp2' }));
  assert.equal(thinking.deleted, true);

  const embedAnswer = appMessage(en, { user: member(w, 'en') });
  await deliver(w, embedAnswer);
  await update(w, editMessage(embedAnswer, { embeds: [{ title: 'Invite', description: 'Join discord.gg/foreignAp2' }] }));
  assert.equal(embedAnswer.deleted, true, 'an answer that is only an embed counts');

  const own = await post(w, en, member(w, 'en'), 'look at https://example.com');
  await update(w, editMessage(own, { embeds: [{ title: 'Example', description: 'the page mentions discord.gg/foreignAp2' }] }));
  assert.equal(own.deleted, false, "the preview Discord made of a member's link is not the member's text");
  assert.deepEqual(serverLog(w).map((e) => e.title), ['🤖 AutoMod: invite to another server', '🤖 AutoMod: invite to another server']);
});

test('app messages count toward the spam limit of the member who used the app, not of the app: members sharing one app are not one spammer', async (t) => {
  const w = await world(t); // antiSpam: more than 3 in 5 s → 10 min mute
  const en = w.ch['en.chat'];
  const app = appUser(w.client, { username: 'DiceApp' });
  const [a, b] = [member(w, 'en'), member(w, 'en')];
  const t0 = Date.now();
  const rolls = [];
  for (let i = 0; i < 3; i++) {
    for (const user of [a, b]) rolls.push(appMessage(en, { app, user, content: `🎲 ${i}`, createdTimestamp: t0 + rolls.length * 100 }));
  }
  for (const m of rolls) await deliver(w, m);
  assert.ok(rolls.every((m) => !m.deleted), 'six rolls of the app, but three per member: nobody is over the limit');

  const fourth = appMessage(en, { app, user: a, content: '🎲 3', createdTimestamp: t0 + 700 });
  await deliver(w, fourth);
  assert.equal(fourth.deleted, true);
  assert.deepEqual(timeouts(w).map((e) => e.targetId), [a.id], 'only the member who went over the limit is muted');
  assert.deepEqual(
    rolls.map((m) => m.deleted),
    rolls.map((m) => m.interactionMetadata.user.id === a.id),
    "a's burst is removed, b's rolls stay",
  );
});

// ============================================================================= ticket channels

test('ticket channels are never checked (open tickets, any channel in the tickets category, their threads), and nothing there counts toward spam', async (t) => {
  const w = await world(t);
  w.client.knownInvites.set('foreignTk1', OTHER_GUILD);
  const reporter = member(w, 'en');
  const tickets = seedCategory(w.ctx, w.guild, 'tickets');
  const record = (number) => ({ userId: reporter.id, number, lang: 'en', createdAt: Date.now(), subject: 'DM ads' });
  const ticket = addChannel(w.guild, { name: 'ticket-0001-reporter', parent: tickets });
  w.g.tickets.open[ticket.id] = record(1);
  const closing = addChannel(w.guild, { name: 'ticket-0002-reporter', parent: tickets }); // its record is already gone
  const dragged = addChannel(w.guild, { name: 'ticket-0003-reporter' }); // an open ticket moved out of the category
  w.g.tickets.open[dragged.id] = record(3);
  const thread = createThread(ticket, { name: 'evidence' });
  const mark = w.client.calls.mark();

  const evidence = [];
  for (const channel of [ticket, closing, dragged, thread]) {
    evidence.push(await post(w, channel, reporter, 'he DMs me discord.gg/foreignTk1 and a badword'));
  }
  assert.deepEqual(evidence.map((m) => m.deleted), [false, false, false, false], 'the evidence stays');
  assert.deepEqual(w.client.calls.describe(w.client.calls.since(mark)), [], 'not a single request');

  // Elsewhere it is removed as usual, and it is the member's first counted message (the four above were
  // within 5 s: counted, they would make this one the fifth, a spam burst).
  const m = await post(w, w.ch['en.chat'], reporter, 'he DMs me discord.gg/foreignTk1');
  assert.equal(m.deleted, true);
  assert.deepEqual(serverLog(w).map((e) => e.title), ['🤖 AutoMod: invite to another server']);
  assert.equal(timeouts(w).length, 0);
});

// ============================================================================= spam across rules

test('every new message counts toward spam, whichever rule removed it: an invite flood ends in the spam mute, and removed messages are not deleted twice', async (t) => {
  const w = await world(t); // antiInvite: delete; antiSpam: more than 3 in 5 s → 10 min mute
  w.client.knownInvites.set('foreignSp1', OTHER_GUILD);
  const raider = member(w, 'en');
  const en = w.ch['en.chat'];
  const t0 = Date.now();
  const flood = [0, 100, 200, 300].map((dt, i) => createMessage(en, { author: raider, content: `join discord.gg/foreignSp1 #${i}`, createdTimestamp: t0 + dt }));
  for (const m of flood) await deliver(w, m);

  assert.deepEqual(flood.map((m) => m.deleted), [true, true, true, true]);
  assert.deepEqual(w.client.calls.find('message.delete').map((e) => e.targetId), flood.map((m) => m.id), 'each message deleted once');
  assert.equal(w.client.calls.count('channel.bulkDelete'), 0, 'the three already removed are not in a bulk delete');
  const [timeout, ...again] = timeouts(w);
  assert.equal(again.length, 0, 'one mute');
  assert.equal(timeout.targetId, raider.id);
  assert.deepEqual(w.g.cases.map((c) => [c.type, c.targetId, c.durationMs, c.reason]), [['mute', raider.id, 600_000, 'AutoMod: spam']]);
  const invite = ['🤖 AutoMod: invite to another server', 'Message deleted', '`discord.gg/foreignSp1`'];
  assert.deepEqual(
    serverLog(w).map((e) => [e.title, field(e, 'Action'), field(e, 'Details')]),
    [invite, invite, invite, ['🤖 AutoMod: spam', 'Message deleted\nMuted for 10m (case #1)', '4 messages in 5 s']],
  );

  // Already on its way before the mute: removed quietly, whatever it contains.
  const late = createMessage(en, { author: raider, content: 'discord.gg/foreignSp1', createdTimestamp: t0 + 1000 });
  await deliver(w, late);
  assert.equal(late.deleted, true);
  assert.equal(serverLog(w).length, 4);
  assert.equal(timeouts(w).length, 1);
});

// ============================================================================= reasons and mutes

test("reasons: the case, the mod-log, the audit log and the server log in config.staffLanguage; the member's DM in the member's language", async (t) => {
  const w = await world(t, {
    config: deepMerge(NO_SPAM, { staffLanguage: 'ru', automod: { blockedWords: { action: 'warn' }, antiInvite: { action: 'mute', duration: '5m' } } }),
  });
  w.client.knownInvites.set('foreignRs1', OTHER_GUILD);
  const author = member(w, 'en');

  await post(w, w.ch['en.chat'], author, 'badword');
  await post(w, w.ch['en.chat'], author, 'discord.gg/foreignRs1');
  assert.deepEqual(w.g.cases.map((c) => [c.type, c.reason]), [
    ['warn', 'Автомодерация: запрещённое слово'],
    ['mute', 'Автомодерация: приглашение на другой сервер'],
  ]);
  assert.match(timeouts(w)[0].reason, /Автомодерация: приглашение на другой сервер/, 'audit log');
  const modlog = botPosts(w, w.ch['staff.modlog']).map(textOf);
  assert.match(modlog[0], /Автомодерация: запрещённое слово/);
  assert.match(modlog[1], /Автомодерация: приглашение на другой сервер/);
  assert.deepEqual(serverLog(w).map((e) => e.title), ['🤖 Автомодерация: запрещённое слово', '🤖 Автомодерация: приглашение на другой сервер']);

  const dms = author.user.dms.map(textOf);
  assert.equal(dms.length, 2);
  assert.match(dms[0], /AutoMod: blocked word/);
  assert.match(dms[1], /AutoMod: invite to another server/);
  assert.ok(dms.every((text) => !text.includes('Автомодерация')), 'the member reads English');
});

test('a mute rule never shortens a longer mute: the message is still removed and the log says until when the mute runs (no new case, no DM); a shorter one is extended', async (t) => {
  const w = await world(t, { config: deepMerge(NO_SPAM, { automod: { blockedWords: { action: 'mute', duration: '1h' } } }) });
  const en = w.ch['en.chat'];

  // Staff muted them for 7 days a moment ago; this message was already on its way.
  const muted = member(w, 'en');
  const until = Date.now() + 7 * DAY;
  muted.communicationDisabledUntilTimestamp = until;
  const m = await post(w, en, muted, 'badword');
  assert.equal(m.deleted, true);
  assert.equal(timeouts(w).length, 0, 'the 7-day mute is not replaced by a 1-hour one');
  assert.equal(muted.communicationDisabledUntilTimestamp, until);
  assert.equal(w.g.cases.length, 0);
  assert.equal(muted.user.dms.length, 0);
  assert.deepEqual(notices(w, en), [`⛔ <@${muted.id}>, your message was removed because it contains a blocked word.`], 'no mute mentioned');
  assert.equal(field(serverLog(w)[0], 'Action'), `Message deleted\nAlready muted until <t:${Math.floor(until / 1000)}:f>`);

  // Five minutes left: the rule's hour is longer, so the mute is extended.
  const briefly = member(w, 'en');
  briefly.communicationDisabledUntilTimestamp = Date.now() + 5 * 60_000;
  await post(w, en, briefly, 'badword');
  assert.equal(timeouts(w).length, 1);
  assert.ok(Math.abs(briefly.communicationDisabledUntilTimestamp - (Date.now() + 3_600_000)) < 5000);
  assert.equal(field(serverLog(w)[1], 'Action'), 'Message deleted\nMuted for 1h (case #1)');
});

// ============================================================================= with the server log

test('removedByAutomod(): true for a message automod deleted, for two minutes; false for one Discord refused to delete (still there) and for any other message', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const w = await world(t, { config: NO_SPAM });
  const en = w.ch['en.chat'];

  const removed = await post(w, en, member(w, 'en'), 'badword');
  const other = await post(w, en, member(w, 'en'), 'hello');
  assert.equal(removed.deleted, true);
  assert.deepEqual([removedByAutomod(removed.id), removedByAutomod(other.id)], [true, false]);
  t.mock.timers.tick(2 * 60_000 + 1);
  assert.equal(removedByAutomod(removed.id), false, 'forgotten after two minutes');

  w.client.calls.failOn('message.delete', { code: 50013 }); // Missing Permissions
  const kept = await post(w, en, member(w, 'en'), 'badword');
  assert.equal(kept.deleted, false);
  assert.equal(removedByAutomod(kept.id), false, 'if staff delete it later, the server log reports that');
});

test('the server log reports each removal once (automod’s entry, no "message deleted" for what automod removed: single messages, a spam burst, the quiet period); other deletions are still logged', async (t) => {
  const w = await world(t, { modules: [automod, serverlog], events: true }); // the fake sends the delete events itself
  w.client.knownInvites.set('foreignSl1', OTHER_GUILD);
  const en = w.ch['en.chat'];
  const spammer = member(w, 'en');
  const titles = () => serverLog(w).map((e) => e.title);
  const t0 = Date.now();

  const invite = createMessage(en, { author: spammer, content: 'discord.gg/foreignSl1', createdTimestamp: t0 });
  await deliver(w, invite);
  await flushAsync();
  assert.equal(invite.deleted, true);
  assert.deepEqual(titles(), ['🤖 AutoMod: invite to another server']);

  // Three more within 5 s: with the invite they make a burst. The invite is gone already: three are left to remove.
  const burst = [100, 200, 300].map((dt, i) => createMessage(en, { author: spammer, content: `buy gold ${i}`, createdTimestamp: t0 + dt }));
  for (const m of burst) await deliver(w, m);
  await flushAsync();
  assert.ok(burst.every((m) => m.deleted));
  assert.deepEqual(w.client.calls.find('channel.bulkDelete').map((e) => e.args[0]), [burst.map((m) => m.id)]);
  assert.deepEqual(titles(), ['🤖 AutoMod: invite to another server', '🤖 AutoMod: spam']);
  assert.equal(field(serverLog(w)[1], 'Action'), '3 messages deleted\nMuted for 10m (case #1)');
  assert.equal(field(serverLog(w)[1], 'Details'), '4 messages in 5 s');

  const late = createMessage(en, { author: spammer, content: 'still here', createdTimestamp: t0 + 1000 });
  await deliver(w, late);
  await flushAsync();
  assert.equal(late.deleted, true);
  assert.equal(serverLog(w).length, 2, 'removed quietly: no entry at all');

  // What automod did not remove is logged as before.
  const chatter = member(w, 'en');
  removeMessage(createMessage(en, { author: chatter, content: 'oops, wrong channel' })); // deleted in Discord
  await flushAsync();
  assert.deepEqual(titles().slice(2), ['🗑️ Message deleted']);
  assert.equal(field(serverLog(w)[2], 'Content'), 'oops, wrong channel');
  const purged = [1, 2].map((i) => createMessage(en, { author: chatter, content: `msg ${i}` }));
  const purge = new Collection([[invite.id, partialMessage(invite)], ...purged.map((m) => [m.id, m])]);
  await w.client.emitAsync(Events.MessageBulkDelete, purge, en);
  assert.equal(serverLog(w)[3].title, '🗑️ 2 messages deleted', 'the message automod had removed is not counted');
  assert.equal(field(serverLog(w)[3], 'Authors'), `<@${chatter.id}> × 2`);
  assert.deepEqual(w.logs.of('error'), []);
});
