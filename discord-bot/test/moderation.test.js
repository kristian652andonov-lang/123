// Moderation (src/features/moderation) on the REAL discord.js with an in-memory Discord
// (test/helpers/fake-rest.js): real Client / Guild / interactions built from raw payloads, only
// client.rest.request replaced. Each test gets its own server (own ids) and a temporary store.
// Ported from the moderation agent's integration harness, adapted to the current code, plus the
// review fixes: SEC-3 / SEC-13 (/purge), SEC-4 / SEC-15 (/lock, /unlock), SEC-6 (/delwarn,
// /clearwarns), SEC-11 (/say), SEC-17 (temporary bans), TEXT-6 / TEXT-9 (Russian texts), and how the
// commands use actions.js (extend-only threshold mutes, DM after the timeout).
import test from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, PermissionFlagsBits, SnowflakeUtil, Status } from 'discord.js';
import moderation from '../src/features/moderation/index.js';
import { runTempbanCheck } from '../src/features/moderation/bans.js';
import { S } from '../src/features/moderation/strings.js';
import { createRestWorld, settle } from './helpers/fake-rest.js';

const DAY = 24 * 60 * 60 * 1000;
const LOCK = ['SendMessages', 'SendMessagesInThreads', 'CreatePublicThreads', 'CreatePrivateThreads'];
const TICKET_MEMBER = ['ViewChannel', 'SendMessages', 'ReadMessageHistory', 'AttachFiles', 'EmbedLinks'];

const world = (t, options = {}) => createRestWorld({ t, modules: [moderation], ...options });
const lastCase = (w) => w.g.cases.at(-1);
const casesOf = (w, type) => w.g.cases.filter((c) => c.type === type);
const route = (...parts) => new RegExp(`${parts.join('')}$`);
const userRaw = (w, key) => ({ id: w.id(key), username: key, discriminator: '0', global_name: null, avatar: null });
/** A user id nobody in the world has. */
const strangerId = () => String(SnowflakeUtil.generate());
/** The channel's overwrites plus one more (by hand, as an admin in the channel settings). */
function addOverwrite(w, channel, overwrite) {
  const current = [...w.channel(channel).permissionOverwrites.cache.values()].map((o) => ({
    id: o.id,
    member: o.type === 1,
    allow: o.allow.toArray(),
    deny: o.deny.toArray(),
  }));
  w.setOverwrites(channel, [...current, overwrite]);
}

// ============================================================================= permissions

test('staff commands check the permission and the role hierarchy before doing anything', async (t) => {
  const w = await world(t);
  const refused = async (interaction, re) => {
    const r = await w.run(interaction);
    assert.match(r.text, re);
    assert.equal(r.ephemeral, true);
    assert.equal(r.error, null);
  };
  await refused(w.command('ban', { user: 'target' }, { as: 'plain' }), /You do not have permission/);
  await refused(w.command('ban', { user: 'owner' }), /server owner/);
  await refused(w.command('ban', { user: 'mod' }), /yourself/);
  await refused(w.command('ban', { user: 'admin' }), /same or a higher role/);
  await refused(w.command('ban', { user: 'mod2' }), /same or a higher role/);
  await refused(w.command('ban', { user: 'bot' }), /to me/);
  await refused(w.command('mute', { user: 'target', duration: '29d' }), /at most 28 days/);
  await refused(w.command('mute', { user: 'target', duration: 'banana' }), /not a duration/);
  await refused(w.command('kick', { user: 'outsider' }), /not on this server/);
  assert.ok(!w.discord.calls.some((c) => /\/bans\/|\/members\//.test(c.route)), 'nothing reached Discord');
  assert.equal(w.g.cases.length, 0);
});

test('replies use the member\'s language role, else the Discord client language', async (t) => {
  const w = await world(t);
  let r = await w.run(w.command('ban', { user: 'owner' }, { as: 'modRu' }));
  assert.match(r.text, /владельцу сервера/);
  r = await w.run(w.command('warnings', { user: 'owner' }, { as: 'admin', locale: 'ru' }));
  assert.match(r.text, /нет активных предупреждений/);
});

// ============================================================================= bans

test('/ban: audit reason, deleted messages and a mod-log case; no second ban; /unban by name, id or mention', async (t) => {
  const w = await world(t);
  const target = w.id('target');
  let r = await w.run(w.command('ban', { user: 'target', reason: 'spam', delete_messages: 3600 }));
  assert.equal(r.error, null);
  const put = r.find('PUT', route('/bans/', target));
  assert.equal(put.body.delete_message_seconds, 3600);
  assert.equal(put.reason, 'mod: spam');
  assert.match(r.text, /has been banned\. Case #1/);
  assert.match(r.text, /from the last hour/);
  assert.equal(r.ephemeral, true);
  assert.deepEqual([lastCase(w).type, lastCase(w).reason, lastCase(w).targetId], ['ban', 'spam', target]);
  assert.ok(w.discord.bans.has(target));
  assert.equal(w.member('target'), null, 'Discord removed the banned member');
  // DM before the ban (afterwards there is no shared server left), in the member's language
  const dmAt = r.calls.findIndex((c) => c.route === '/users/@me/channels');
  assert.ok(dmAt >= 0 && dmAt < r.calls.indexOf(put));
  assert.match(JSON.stringify(w.discord.dms.get(target)[0].embeds), /забанены/);
  const modlog = w.messagesIn('staff.modlog');
  assert.equal(modlog.length, 1);
  assert.match(JSON.stringify(modlog[0].embeds), /Case #1/);

  r = await w.run(w.command('ban', { user: 'target' }));
  assert.match(r.text, /is already banned\./);
  r = await w.run(w.command('softban', { user: 'target' }));
  assert.match(r.text, /already banned/);

  r = await w.run(w.autocomplete('unban', 'targ'));
  assert.deepEqual(r.choices, [{ name: `target_user (${target})`, value: target }]);
  r = await w.run(w.autocomplete('unban', 'zzz'));
  assert.deepEqual(r.choices, []);
  r = await w.run(w.autocomplete('unban', '', { as: 'plain' }));
  assert.deepEqual(r.choices, [], 'only those who may unban see the ban list');

  r = await w.run(w.command('unban', { user: 'TARGET_USER', reason: 'appeal' }));
  assert.match(r.text, /has been unbanned/);
  assert.ok(!w.discord.bans.has(target));
  assert.deepEqual([lastCase(w).type, lastCase(w).targetId, lastCase(w).reason], ['unban', target, 'appeal']);
  r = await w.run(w.command('unban', { user: target }));
  assert.match(r.text, /not banned/);
  r = await w.run(w.command('unban', { user: 'nobody here' }));
  assert.match(r.text, /No banned user matches/);

  // A ban made a moment ago shows up in the autocomplete (the cached list is dropped), unban by mention.
  await w.run(w.autocomplete('unban', ''));
  await w.run(w.command('ban', { user: 'outsider' }));
  r = await w.run(w.autocomplete('unban', 'outs'));
  assert.ok(r.choices.some((c) => c.value === w.id('outsider')));
  r = await w.run(w.command('unban', { user: `<@${w.id('outsider')}>` }));
  assert.match(r.text, /has been unbanned/);

  // Someone else lifted the ban a moment ago.
  w.seedBan('outsider');
  w.discord.failNext({ method: 'DELETE', route: route('/bans/', w.id('outsider')), code: 10026 });
  r = await w.run(w.command('unban', { user: w.id('outsider') }));
  assert.match(r.text, /not banned/);
  assert.equal(r.error, null);

  assert.equal(w.messagesIn('staff.modlog').length, w.g.cases.length, 'every case is posted to the mod-log');
});

test('/softban bans and unbans at once (one day of messages by default); a stuck ban is reported as a ban case', async (t) => {
  const w = await world(t);
  const plain = w.id('plain');
  let r = await w.run(w.command('softban', { user: 'plain', reason: 'raid' }));
  const put = r.find('PUT', route('/bans/', plain));
  assert.equal(put.body.delete_message_seconds, 86400);
  assert.ok(r.find('DELETE', route('/bans/', plain)));
  assert.ok(!w.discord.bans.has(plain));
  assert.match(r.text, /softbanned: kicked, and their messages from the last 24 hours/);
  assert.equal(lastCase(w).type, 'softban');
  assert.ok(r.calls.findIndex((c) => c.route === '/users/@me/channels') < r.calls.indexOf(put), 'DM before the ban');

  w.discord.failNext({ method: 'DELETE', route: route('/bans/', plain), code: 50013 });
  r = await w.run(w.command('softban', { user: 'plain', delete_messages: 0 }));
  assert.match(r.text, /could not lift the ban again/);
  assert.ok(w.discord.bans.has(plain));
  assert.equal(lastCase(w).type, 'ban');
  assert.ok(w.logs.has(/the ban could not be lifted again/, 'error'));
});

// ============================================================================= temporary bans

test('a temporary ban is lifted when it runs out: by the bot, with an unban case', async (t) => {
  const w = await world(t);
  const outsider = w.id('outsider');
  let r = await w.run(w.command('ban', { user: 'outsider', duration: '7d' }));
  assert.match(r.text, /banned for \*\*7d\*\*/);
  assert.equal(lastCase(w).type, 'tempban');
  assert.equal(w.g.tempbans[outsider].caseId, lastCase(w).id);
  r = await w.run(w.command('ban', { user: 'outsider' }));
  assert.match(r.text, /temporary ban, ends <t:\d+:R>/);
  r = await w.run(w.command('ban', { user: 'outsider', duration: '400d' }));
  assert.match(r.text, /at most 365 days/);

  w.g.tempbans[outsider].until = Date.now() - 1000;
  await runTempbanCheck(w.ctx);
  assert.ok(!w.discord.bans.has(outsider));
  assert.equal(w.g.tempbans[outsider], undefined);
  const c = lastCase(w);
  assert.equal(c.type, 'unban');
  assert.equal(c.moderatorId, w.id('bot'));
  assert.match(c.reason, /^Temporary ban expired \(case #\d+\)$/);

  // A bare number is minutes; a manual /unban forgets the temporary ban.
  r = await w.run(w.command('ban', { user: 'outsider', duration: '90' }));
  assert.match(r.text, /for \*\*1h 30m\*\*/);
  await w.run(w.command('unban', { user: outsider }));
  assert.equal(w.g.tempbans[outsider], undefined);

  // When the audit log cannot be read, the ban is lifted as scheduled.
  await w.run(w.command('ban', { user: 'outsider', duration: '1d' }));
  w.g.tempbans[outsider].until = Date.now() - 1;
  w.discord.failNext({ method: 'GET', route: /\/audit-logs$/, code: 50013 });
  await runTempbanCheck(w.ctx);
  assert.ok(!w.discord.bans.has(outsider));
  assert.equal(lastCase(w).type, 'unban');
});

test('the temporary-ban check: stale entries, unbans by hand, no overlap, waits for the client', async (t) => {
  const w = await world(t);
  // Expired, but the ban was already lifted by hand: forgotten without a case.
  const ghost = strangerId();
  w.g.tempbans[ghost] = { until: Date.now() - 1, caseId: 99 };
  await runTempbanCheck(w.ctx);
  assert.equal(w.g.tempbans[ghost], undefined);
  assert.equal(w.g.cases.length, 0);

  // An unban in Discord (guildBanRemove) forgets the entry.
  w.seedBan('ruPlain');
  w.g.tempbans[w.id('ruPlain')] = { until: Date.now() + DAY, caseId: 5 };
  w.unbanByHand('ruPlain');
  await settle();
  assert.equal(w.g.tempbans[w.id('ruPlain')], undefined);

  const p1 = runTempbanCheck(w.ctx);
  const p2 = runTempbanCheck(w.ctx);
  assert.equal(p1, p2, 'checks never overlap');
  await p1;

  w.client.ws.status = Status.Idle;
  const waiting = strangerId();
  w.g.tempbans[waiting] = { until: Date.now() - 1, caseId: 1 };
  await runTempbanCheck(w.ctx);
  assert.ok(w.g.tempbans[waiting], 'nothing is lifted before the client is ready');
  w.client.ws.status = Status.Ready;
});

test('SEC-17: a ban made by someone else drops the temporary-ban entry; the bot\'s own ban keeps it', async (t) => {
  const w = await world(t);
  const target = w.id('target');
  await w.run(w.command('ban', { user: 'target', duration: '7d', reason: 'spam' }));
  assert.ok(w.g.tempbans[target], 'the event of the bot\'s own ban did not drop the entry');
  // The same event arriving late, after banUser() wrote the entry: the audit log says the bot banned.
  w.dispatch('GUILD_BAN_ADD', { guild_id: w.guild.id, user: userRaw(w, 'target') });
  await settle();
  assert.ok(w.g.tempbans[target]);

  // The bot missed an unban (offline); an admin then bans the user for good.
  w.unbanByHand('target', { event: false });
  w.banByHand('target', { by: 'admin', reason: 'for good' });
  await settle();
  assert.equal(w.g.tempbans[target], undefined);
  assert.ok(w.logs.has(/was banned again by admin_guy/, 'info'));
  // Nothing left to lift: the permanent ban stays.
  await runTempbanCheck(w.ctx);
  assert.ok(w.discord.bans.has(target));
  assert.deepEqual(w.g.cases.map((c) => c.type), ['tempban']);
});

test('SEC-17: when the audit log does not say who banned, the entry is kept', async (t) => {
  const w = await world(t);
  const id = w.id('ruPlain');
  w.seedBan('ruPlain');
  w.g.tempbans[id] = { until: Date.now() + DAY, caseId: 3 };
  w.unbanByHand('ruPlain', { event: false });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  w.banByHand('ruPlain', { by: 'admin', audit: false });
  await settle(); // first look at the audit log: nothing yet, so it waits 1.5 s and looks again
  t.mock.timers.tick(1500);
  await settle();
  assert.equal(w.discord.calls.filter((c) => /\/audit-logs$/.test(c.route)).length, 2);
  assert.ok(w.g.tempbans[id]);
});

test('SEC-17: at start-up, temporary bans of users who are no longer banned are forgotten', async (t) => {
  const w = await world(t);
  const kept = w.id('target');
  const gone = w.id('ruPlain');
  w.seedBan('target');
  w.g.tempbans[kept] = { until: Date.now() + DAY, caseId: 1 };
  await runTempbanCheck(w.ctx);
  // Unbanned while the bot was offline: nobody told the bot.
  w.g.tempbans[gone] = { until: Date.now() + DAY, caseId: 2 };
  await runTempbanCheck(w.ctx);
  assert.ok(w.g.tempbans[gone], 'not every 30-second check asks Discord about every ban');
  moderation.onReady(w.ctx, w.guild);
  await runTempbanCheck(w.ctx); // joins the check onReady started
  assert.equal(w.g.tempbans[gone], undefined);
  assert.ok(w.g.tempbans[kept]);
  assert.ok(w.logs.has(/is no longer banned/, 'info'));
  assert.equal(w.g.cases.length, 0);
});

test('SEC-17: an expired temporary ban never lifts a newer ban that someone else made', async (t) => {
  const w = await world(t);
  const target = w.id('target');
  await w.run(w.command('ban', { user: 'target', duration: '7d', reason: 'spam' }));
  // While the bot was offline an admin lifted the ban and later banned the user for good (both events missed).
  w.unbanByHand('target', { event: false });
  w.banByHand('target', { by: 'admin', reason: 'for good', event: false });
  assert.ok(w.g.tempbans[target]);
  w.g.tempbans[target].until = Date.now() - 1;
  const mark = w.discord.calls.length;
  await runTempbanCheck(w.ctx);
  assert.ok(w.discord.bans.has(target), 'the permanent ban stays');
  assert.ok(!w.discord.calls.slice(mark).some((c) => c.method === 'DELETE' && /\/bans\//.test(c.route)));
  assert.equal(w.g.tempbans[target], undefined);
  assert.deepEqual(w.g.cases.map((c) => c.type), ['tempban'], 'no unban case');
  assert.ok(w.logs.has(/latest ban was made by admin_guy, not by the bot/, 'info'));
});

// ============================================================================= mute, kick, nick

test('/mute times out first and DMs afterwards; /unmute; a refused timeout sends no DM', async (t) => {
  const w = await world(t);
  const target = w.id('target');
  let r = await w.run(w.command('mute', { user: 'target', reason: 'flood' }));
  const patchAt = r.calls.findIndex((c) => c.method === 'PATCH' && route('/members/', target).test(c.route));
  const dmAt = r.calls.findIndex((c) => c.route === '/users/@me/channels');
  assert.ok(patchAt >= 0 && dmAt > patchAt, 'the DM goes out after the timeout succeeded');
  assert.ok(r.calls[patchAt].body.communication_disabled_until);
  assert.equal(r.calls[patchAt].reason, 'mod: flood');
  assert.match(r.text, /muted for \*\*1h\*\*/);
  assert.equal(lastCase(w).type, 'mute');
  assert.equal(lastCase(w).durationMs, 3_600_000);
  assert.ok(w.member('target').isCommunicationDisabled());
  assert.match(JSON.stringify(w.discord.dms.get(target)[0].embeds), /Вам выдан \*\*мут\*\*/);

  r = await w.run(w.command('unmute', { user: 'target' }));
  assert.equal(r.find('PATCH', route('/members/', target)).body.communication_disabled_until, null);
  assert.match(r.text, /unmuted/);
  r = await w.run(w.command('unmute', { user: 'target' }));
  assert.match(r.text, /is not muted/);

  const dms = w.discord.dms.get(target).length;
  w.discord.failNext({ method: 'PATCH', route: route('/members/', target), code: 50035 });
  r = await w.run(w.command('mute', { user: 'target', duration: '28d' }));
  assert.match(r.text, /did not accept this mute length/);
  assert.equal(w.discord.dms.get(target).length, dms, 'no "you were muted" DM for a mute that failed');
});

test('/kick DMs before kicking; /nick sets (escaped in the reply), refuses the same nickname and resets', async (t) => {
  const w = await world(t);
  let r = await w.run(w.command('kick', { user: 'plain', reason: 'bye' }));
  const del = r.find('DELETE', route('/members/', w.id('plain')));
  assert.equal(del.reason, 'mod: bye');
  assert.ok(r.calls.findIndex((c) => c.route === '/users/@me/channels') < r.calls.indexOf(del));
  assert.match(r.text, /has been kicked/);
  assert.equal(w.member('plain'), null);
  assert.equal(lastCase(w).type, 'kick');

  r = await w.run(w.command('nick', { user: 'target', nickname: '  Neo_*  ' }));
  assert.equal(r.find('PATCH', route('/members/', w.id('target'))).body.nick, 'Neo_*');
  assert.match(r.text, /now \*\*Neo\\_\\\*\*\*/);
  assert.equal(lastCase(w).details, '(none) → `Neo_*`');
  r = await w.run(w.command('nick', { user: 'target', nickname: 'Neo_*' }));
  assert.match(r.text, /already has that nickname/);
  r = await w.run(w.command('nick', { user: 'target' }));
  assert.equal(r.find('PATCH', route('/members/', w.id('target'))).body.nick, null);
  assert.match(r.text, /has been reset/);
});

// ============================================================================= warnings

test('warnings: thresholds, /warnings, /delwarn, /clearwarns, /case and /modlogs', async (t) => {
  const w = await world(t);
  let r = await w.run(w.command('warn', { user: 'target', reason: 'one' }));
  assert.match(r.text, /Active warnings: \*\*1\*\*/);
  await w.run(w.command('warn', { user: 'target', reason: 'two' }));
  r = await w.run(w.command('warn', { user: 'target', reason: 'three' }));
  assert.match(r.text, /Active warnings: \*\*3\*\*/);
  assert.match(r.text, /Automatic punishment: \*\*Mute \(1h\)\*\*/);
  const autoMute = lastCase(w);
  assert.deepEqual([autoMute.type, autoMute.moderatorId], ['mute', w.id('bot')]);
  // Staff records in the staff language, the DM in the member's language (target speaks Russian).
  assert.equal(autoMute.reason, 'Automatic punishment: 3 active warnings');
  assert.match(JSON.stringify(w.discord.dms.get(w.id('target')).at(-1).embeds), /Автоматическое наказание: активных предупреждений — 3/);

  r = await w.run(w.command('warnings', { user: 'target' }));
  assert.equal(r.embeds[0].title, 'Active warnings: target_user (3)');
  assert.match(r.embeds[0].description, /three/);

  const warnIds = casesOf(w, 'warn').map((c) => c.id);
  r = await w.run(w.command('delwarn', { case_id: warnIds[0] }));
  assert.match(r.text, new RegExp(`Warning #${warnIds[0]} of .* removed\\. Active warnings: \\*\\*2\\*\\*`));
  assert.equal(lastCase(w).type, 'unwarn');
  assert.match(lastCase(w).details, /Removed warning #\d+ \(reason: one\)/);
  r = await w.run(w.command('delwarn', { case_id: warnIds[0] }));
  assert.match(r.text, /already been removed/);
  r = await w.run(w.command('delwarn', { case_id: autoMute.id }));
  assert.match(r.text, new RegExp(`no warning with case number #${autoMute.id}`));

  r = await w.run(w.command('clearwarns', { user: 'target' }));
  assert.match(r.text, /Removed 2 warnings of/);
  assert.equal(lastCase(w).type, 'clearwarns');
  assert.match(lastCase(w).details, /^Removed 2 warnings: #\d+, #\d+$/);
  r = await w.run(w.command('clearwarns', { user: 'target' }));
  assert.match(r.text, /no active warnings/);

  r = await w.run(w.command('case', { id: warnIds[0] }));
  assert.equal(r.embeds[0].footer.text, 'This warning has been removed.');
  r = await w.run(w.command('case', { id: 9999 }));
  assert.match(r.text, /no case #9999/);
  r = await w.run(w.command('modlogs', { user: 'target' }));
  assert.match(r.embeds[0].description, /\*\(removed\)\*/);
  assert.match(r.embeds[0].footer.text, /cases in total/);
  r = await w.run(w.command('modlogs', { user: 'owner' }));
  assert.match(r.text, /no moderation cases/);
  assert.equal(w.messagesIn('staff.modlog').length, w.g.cases.length, 'every case is posted to the mod-log');
});

test('a warn threshold never shortens a longer mute (automatic mutes only extend)', async (t) => {
  const w = await world(t);
  await w.run(w.command('warn', { user: 'target', reason: 'one' }));
  await w.run(w.command('warn', { user: 'target', reason: 'two' }));
  await w.run(w.command('mute', { user: 'target', duration: '7d', reason: 'harassment' }));
  const until = w.member('target').communicationDisabledUntilTimestamp;
  const r = await w.run(w.command('warn', { user: 'target', reason: 'harassment' }));
  assert.equal(r.error, null);
  assert.match(r.text, /Active warnings: \*\*3\*\*/);
  assert.doesNotMatch(r.text, /Automatic punishment/);
  assert.equal(casesOf(w, 'mute').length, 1);
  assert.equal(w.member('target').communicationDisabledUntilTimestamp, until);
});

test('two /warn at the same moment: each sees its own count, so the threshold fires exactly once', async (t) => {
  const w = await world(t);
  await w.run(w.command('warn', { user: 'target', reason: 'one' }));
  await w.run(w.command('warn', { user: 'target', reason: 'two' }));
  const both = await Promise.all([
    w.run(w.command('warn', { user: 'target', reason: 'three' }, { as: 'mod' })),
    w.run(w.command('warn', { user: 'target', reason: 'four' }, { as: 'mod2' })),
  ]);
  const counts = both.map((r) => Number(r.text.match(/Active warnings: \*\*(\d+)\*\*/)[1])).sort();
  assert.deepEqual(counts, [3, 4]);
  assert.equal(both.filter((r) => /Automatic punishment: \*\*Mute \(1h\)\*\*/.test(r.text)).length, 1);
  assert.equal(casesOf(w, 'mute').length, 1);
});

test('SEC-6: /clearwarns and /delwarn follow the /warn rules: not your own warnings, not an equal or higher role', async (t) => {
  const w = await world(t);
  await w.run(w.command('warn', { user: 'mod', reason: 'abusing mutes' }, { as: 'admin' }));
  await w.run(w.command('warn', { user: 'mod', reason: 'again' }, { as: 'admin' }));
  await w.run(w.command('warn', { user: 'mod2', reason: 'late' }, { as: 'admin' }));
  await w.run(w.command('warn', { user: 'admin', reason: 'rude' }, { as: 'owner' }));
  const warningOf = (key) => casesOf(w, 'warn').find((c) => c.targetId === w.id(key) && c.active).id;
  const refused = async (interaction, re) => {
    const r = await w.run(interaction);
    assert.match(r.text, re);
    assert.equal(r.ephemeral, true);
  };
  await refused(w.command('clearwarns', { user: 'mod' }, { as: 'mod' }), /yourself/);
  await refused(w.command('delwarn', { case_id: warningOf('mod') }, { as: 'mod' }), /yourself/);
  await refused(w.command('clearwarns', { user: 'mod2' }, { as: 'mod' }), /same or a higher role/);
  await refused(w.command('delwarn', { case_id: warningOf('mod2') }, { as: 'mod' }), /same or a higher role/);
  await refused(w.command('clearwarns', { user: 'admin' }, { as: 'mod' }), /same or a higher role/);
  await refused(w.command('delwarn', { case_id: warningOf('admin') }, { as: 'mod' }), /same or a higher role/);
  assert.equal(casesOf(w, 'warn').filter((c) => c.active).length, 4, 'every warning is still active');
  assert.equal(casesOf(w, 'unwarn').length + casesOf(w, 'clearwarns').length, 0);

  // Higher staff may: the admin clears the moderators' warnings.
  let r = await w.run(w.command('clearwarns', { user: 'mod' }, { as: 'admin' }));
  assert.match(r.text, /Removed 2 warnings/);
  r = await w.run(w.command('delwarn', { case_id: warningOf('mod2') }, { as: 'admin' }));
  assert.match(r.text, /removed\. Active warnings: \*\*0\*\*/);

  // A member who left can still have a warning removed (Discord: Unknown Member).
  await w.run(w.command('warn', { user: 'ruPlain', reason: 'spam' }));
  const left = warningOf('ruPlain');
  w.leave('ruPlain');
  r = await w.run(w.command('delwarn', { case_id: left }));
  const lookup = r.find('GET', route('/members/', w.id('ruPlain')));
  assert.ok(lookup, 'the member was looked up');
  assert.equal(r.answers[0].kind, 'defer');
  assert.ok(r.calls.findIndex((c) => /\/callback$/.test(c.route)) < r.calls.indexOf(lookup), '"thinking…" before asking Discord');
  assert.match(r.text, /removed/);
});

// ============================================================================= purge

test('/purge deletes recent messages (user and text filters), keeps pinned ones, skips ones too old to bulk-delete', async (t) => {
  const w = await world(t);
  for (let i = 0; i < 5; i++) w.addMessage('ru.chat', { author: 'target', content: `spam ${i}`, ageMs: 60_000 - i });
  w.addMessage('ru.chat', { author: 'ruPlain', content: 'hello', ageMs: 50_000 });
  w.addMessage('ru.chat', { author: 'ruPlain', content: 'pinned', ageMs: 40_000, pinned: true });
  w.addMessage('ru.chat', { author: 'target', content: 'old spam', ageMs: 20 * DAY });
  const at = { as: 'owner', channel: 'ru.chat' };

  let r = await w.run(w.command('purge', { amount: 100, user: 'target' }, at));
  assert.equal(r.find('POST', /\/bulk-delete$/).body.messages.length, 5);
  assert.match(r.text, /Deleted 5 messages/);
  assert.match(r.text, /1 message is older than 14 days/);
  assert.deepEqual(
    [lastCase(w).type, lastCase(w).targetId, lastCase(w).channelId],
    ['purge', w.id('target'), w.id('ru.chat')],
  );
  r = await w.run(w.command('purge', { amount: 3 }, at));
  assert.match(r.text, /1 pinned message was kept/);
  r = await w.run(w.command('purge', { amount: 10, contains: 'nothing-matches' }, at));
  assert.match(r.text, /No messages to delete/);
});

test('SEC-13: /purge never deletes the bot\'s persistent posts (language panel, info posts)', async (t) => {
  const w = await world(t);
  const panel = w.addMessage('gate.language', { author: 'bot', content: 'Choose your language', ageMs: 120_000 });
  w.g.messages['panel:language'] = { channelId: w.id('gate.language'), messageIds: [panel.id], hash: 'h' };
  const other = w.addMessage('gate.language', { author: 'bot', content: 'an old notice', ageMs: 90_000 });
  const spam = w.addMessage('gate.language', { author: 'ruPlain', content: 'hi', ageMs: 60_000 });

  // A moderator tidying up the language selector (moderators may manage messages there).
  let r = await w.run(w.command('purge', { amount: 10 }, { as: 'mod', channel: 'gate.language' }));
  assert.deepEqual(new Set(r.find('POST', /\/bulk-delete$/).body.messages), new Set([other.id, spam.id]));
  assert.match(r.text, /Deleted 2 messages/);
  assert.match(r.text, /1 bot post \(a panel or an info post\) was kept\./);
  assert.deepEqual(w.messagesIn('gate.language').map((m) => m.id), [panel.id]);
  assert.match(lastCase(w).details, /^Deleted 2 messages$/);

  // Only the bot's messages: the panel is still kept.
  const notice = w.addMessage('gate.language', { author: 'bot', content: 'notice', ageMs: 30_000 });
  r = await w.run(w.command('purge', { amount: 10, user: 'bot' }, { as: 'mod', channel: 'gate.language' }));
  assert.equal(r.find('DELETE', route('/messages/', notice.id)).method, 'DELETE');
  assert.deepEqual(w.messagesIn('gate.language').map((m) => m.id), [panel.id]);

  // Russian
  const info = w.addMessage('ru.chat', { author: 'bot', content: 'info', ageMs: 30_000 });
  w.g.messages['content:ru.chat'] = { channelId: w.id('ru.chat'), messageIds: [info.id], hash: 'h' };
  r = await w.run(w.command('purge', { amount: 5 }, { as: 'modRu', channel: 'ru.chat' }));
  assert.match(r.text, /Посты бота \(панели и инфо-посты\) не тронуты: 1 сообщение\./);
  assert.ok(w.messagesIn('ru.chat').some((m) => m.id === info.id));
});

test('SEC-3: /purge refuses the log channels, for admins too; moderators may not manage messages there at all', async (t) => {
  const w = await world(t);
  for (const key of ['staff.modlog', 'staff.serverlog', 'staff.ticketlog']) {
    w.addMessage(key, { author: 'bot', content: 'a log entry' });
    const r = await w.run(w.command('purge', { amount: 50 }, { as: 'owner', channel: key }));
    assert.match(r.text, /can't be used in the log channels/);
    assert.equal(r.ephemeral, true);
    assert.ok(!r.calls.some((c) => /\/messages/.test(c.route)), 'no message was even fetched');
    assert.equal(w.messagesIn(key).length, 1);
  }
  let r = await w.run(w.command('purge', { amount: 5 }, { as: 'admin', channel: 'staff.modlog', locale: 'ru' }));
  assert.match(r.text, /В каналах логов .* нельзя использовать \/purge/);
  // The layout denies moderators Manage Messages in read-only staff channels (Discord's channel permissions).
  r = await w.run(w.command('purge', { amount: 5 }, { as: 'mod', channel: 'staff.modlog' }));
  assert.match(r.text, /You do not have permission/);
  // A thread inside the mod-log is part of it.
  const thread = w.addChannel('discussion', {
    type: ChannelType.PublicThread,
    parent: 'staff.modlog',
    extra: {
      owner_id: w.id('owner'),
      member_count: 1,
      message_count: 0,
      thread_metadata: { archived: false, auto_archive_duration: 1440, archive_timestamp: new Date().toISOString(), locked: false },
    },
  });
  r = await w.run(w.command('purge', { amount: 5 }, { as: 'owner', channel: thread.id }));
  assert.match(r.text, /can't be used in the log channels/);
  assert.equal(w.g.cases.length, 0);
});

// ============================================================================= slowmode

test('/slowmode: staff set it in channels they can see', async (t) => {
  const w = await world(t);
  let r = await w.run(w.command('slowmode', { seconds: 10 }, { as: 'owner', channel: 'en.chat' }));
  assert.equal(r.find('PATCH', route('/channels/', w.id('en.chat'))).body.rate_limit_per_user, 10);
  assert.match(r.text, /one message every \*\*10s\*\*/);
  assert.equal(lastCase(w).details, 'Slowmode: off → 10s');
  assert.equal(w.channel('en.chat').rateLimitPerUser, 10);
  r = await w.run(w.command('slowmode', { seconds: 10 }, { as: 'owner', channel: 'en.chat' }));
  assert.match(r.text, /already has that slowmode/);
  r = await w.run(w.command('slowmode', { seconds: 0 }, { as: 'mod', channel: 'en.chat' }));
  assert.match(r.text, /Slowmode in .* is off/);
  r = await w.run(w.command('slowmode', { seconds: 5, channel: 'ru.chat' }, { as: 'mod', channel: 'en.chat' }));
  assert.match(r.text, /You do not have permission/, 'a channel the moderator cannot see');
  r = await w.run(w.command('slowmode', { seconds: 5 }, { as: 'plain', channel: 'en.chat' }));
  assert.match(r.text, /You do not have permission/);
});

// ============================================================================= lock / unlock

test('/lock and /unlock in a layout channel: roles that may write are switched and restored exactly', async (t) => {
  const w = await world(t);
  addOverwrite(w, 'ru.chat', { id: 'vip', allow: ['SendMessages'] });
  const vip = w.id('vip');
  const before = w.overwrites('ru.chat');
  assert.ok(w.can('target', 'ru.chat', 'SendMessages'));

  let r = await w.run(w.command('lock', { reason: 'raid' }, { as: 'owner', channel: 'ru.chat' }));
  assert.equal(r.error, null);
  assert.match(r.text, /is locked/);
  assert.equal(lastCase(w).type, 'lock');
  const everyone = w.overwrite('ru.chat', 'everyone');
  for (const name of [...LOCK, 'ViewChannel']) assert.ok(everyone.deny.includes(name), name);
  assert.deepEqual(w.overwrite('ru.chat', 'vip'), { allow: [], deny: ['SendMessages'] });
  assert.ok(w.overwrite('ru.chat', 'moderator').allow.includes('SendMessages'));
  assert.deepEqual(w.g.meta.locks[w.id('ru.chat')], {
    everyone: Object.fromEntries(LOCK.map((p) => [p, null])),
    moderator: { SendMessages: null },
    moderatorWrites: true,
    roles: { [vip]: ['SendMessages'] },
    members: {},
  });
  assert.equal(w.can('target', 'ru.chat', 'SendMessages'), false);
  assert.ok(w.can('modRu', 'ru.chat', 'SendMessages'), 'moderators can still talk');
  const notice = w.messagesIn('ru.chat').at(-1).embeds[0].description;
  assert.match(notice, /Канал временно закрыт модераторами\.\nПричина: raid/);
  assert.doesNotMatch(notice, /locked by the moderators/, 'a Russian channel gets the Russian notice only');

  r = await w.run(w.command('lock', {}, { as: 'owner', channel: 'ru.chat' }));
  assert.match(r.text, /already locked/);
  r = await w.run(w.command('unlock', {}, { as: 'modRu', channel: 'ru.chat' }));
  assert.match(r.text, /снова открыт/);
  assert.equal(w.g.meta.locks[w.id('ru.chat')], undefined);
  assert.equal(w.overwrites('ru.chat'), before);
  assert.ok(w.can('target', 'ru.chat', 'SendMessages'));
  r = await w.run(w.command('unlock', {}, { as: 'owner', channel: 'ru.chat' }));
  assert.match(r.text, /is not locked/);

  // A lock that failed half-way (Discord refused the @everyone change) can be finished and undone.
  w.discord.failNext({ method: 'PUT', route: route('/channels/', w.id('ru.chat'), '/permissions/', w.guild.id), code: 50013 });
  r = await w.run(w.command('lock', {}, { as: 'owner', channel: 'ru.chat' }));
  assert.match(r.text, /don't have permission/);
  assert.deepEqual(w.g.meta.locks[w.id('ru.chat')].roles, { [vip]: ['SendMessages'] });
  r = await w.run(w.command('lock', {}, { as: 'owner', channel: 'ru.chat' }));
  assert.match(r.text, /is locked/);
  r = await w.run(w.command('unlock', {}, { as: 'owner', channel: 'ru.chat' }));
  assert.equal(w.overwrites('ru.chat'), before);
});

test('/lock notices: bilingual outside the layout, English in English channels; empty overwrites are removed', async (t) => {
  const w = await world(t);
  let r = await w.run(w.command('lock', { channel: 'general' }, { as: 'owner' }));
  assert.match(r.text, /is locked/);
  const notice = w.messagesIn('general').at(-1).embeds[0].description;
  assert.match(notice, /Канал временно закрыт/);
  assert.match(notice, /locked by the moderators/);
  r = await w.run(w.command('unlock', { channel: 'general' }, { as: 'owner' }));
  assert.match(r.text, /is unlocked/);
  assert.equal(w.channel('general').permissionOverwrites.cache.size, 0, 'no empty overwrites are left behind');

  r = await w.run(w.command('lock', {}, { as: 'mod', channel: 'en.chat' }));
  assert.match(r.text, /is locked/, 'moderators may lock channels they can see');
  const en = w.messagesIn('en.chat').at(-1).embeds[0].description;
  assert.match(en, /locked by the moderators/);
  assert.doesNotMatch(en, /Канал/);
  await w.run(w.command('unlock', {}, { as: 'mod', channel: 'en.chat' }));

  // channelDelete forgets the lock of a deleted channel
  const temp = w.addChannel('temp');
  await w.run(w.command('lock', { channel: temp.id }, { as: 'owner' }));
  assert.ok(w.g.meta.locks[temp.id]);
  w.dispatch('CHANNEL_DELETE', { id: temp.id, type: ChannelType.GuildText, guild_id: w.guild.id, name: 'temp' });
  assert.equal(w.g.meta.locks[temp.id], undefined);
});

test('SEC-4: /lock refuses channels that are read-only by design, so moderators never get to write there', async (t) => {
  const w = await world(t);
  const readonly = ['gate.language', 'ru.rules', 'ru.wipe', 'staff.announcements', 'staff.modlog', 'staff.serverlog', 'staff.ticketlog'];
  for (const key of readonly) {
    const before = w.overwrites(key);
    const r = await w.run(w.command('lock', { channel: key }, { as: 'owner' }));
    assert.match(r.text, /read-only by design .*nothing to lock/, key);
    assert.equal(w.overwrites(key), before, key);
    assert.equal(w.g.meta.locks?.[w.id(key)], undefined, key);
    for (const moderator of ['mod', 'modRu']) assert.equal(w.can(moderator, key, 'SendMessages'), false, `${moderator} in ${key}`);
    const u = await w.run(w.command('unlock', { channel: key }, { as: 'owner' }));
    assert.match(u.text, /read-only by design .*nothing to unlock/, key);
  }
  const r = await w.run(w.command('lock', { channel: 'ru.rules' }, { as: 'modRu', channel: 'ru.chat' }));
  assert.match(r.text, /задуман только для чтения .*закрывать нечего/);
  assert.equal(w.g.cases.length, 0);
});

test('SEC-4: outside the layout, /unlock restores exactly what /lock changed', async (t) => {
  const w = await world(t);
  // Set up by hand: @everyone may send (explicit allow) but not create threads; VIP may also post in threads;
  // the Moderator role has an overwrite of its own.
  const odd = w.addChannel('odd', {
    overwrites: [
      { id: 'everyone', allow: ['SendMessages'], deny: ['CreatePublicThreads'] },
      { id: 'vip', allow: ['SendMessages', 'SendMessagesInThreads'] },
      { id: 'moderator', deny: ['AttachFiles'] },
    ],
  });
  const before = w.overwrites(odd.id);
  let r = await w.run(w.command('lock', { channel: odd.id, reason: 'raid' }, { as: 'owner' }));
  assert.match(r.text, /is locked/);
  const record = w.g.meta.locks[odd.id];
  assert.deepEqual(record.everyone, {
    SendMessages: true,
    SendMessagesInThreads: null,
    CreatePublicThreads: false,
    CreatePrivateThreads: null,
  });
  assert.deepEqual(record.moderator, { SendMessages: null });
  assert.deepEqual(record.roles, { [w.id('vip')]: ['SendMessages', 'SendMessagesInThreads'] });
  for (const person of ['target', 'plain']) assert.equal(w.can(person, odd.id, 'SendMessages'), false, person);
  assert.equal(w.can('target', odd.id, 'SendMessagesInThreads'), false);
  assert.ok(w.can('mod', odd.id, 'SendMessages'));

  r = await w.run(w.command('unlock', { channel: odd.id }, { as: 'mod' }));
  assert.match(r.text, /is unlocked/);
  assert.equal(w.overwrites(odd.id), before);
});

test('SEC-4: moderators get no allow where they could not write; channels closed by hand are left alone', async (t) => {
  const w = await world(t);
  // Read-only by hand (nobody may write at all): nothing to lock, nothing to unlock.
  const events = w.addChannel('events', { overwrites: [{ id: 'everyone', deny: LOCK }] });
  const eventsBefore = w.overwrites(events.id);
  let r = await w.run(w.command('lock', { channel: events.id }, { as: 'mod' }));
  assert.match(r.text, /already can't write .*nothing to lock/);
  r = await w.run(w.command('unlock', { channel: events.id }, { as: 'mod' }));
  assert.match(r.text, /was not locked with \/lock/);
  assert.equal(w.overwrites(events.id), eventsBefore);
  assert.equal(w.g.meta.locks?.[events.id], undefined);

  // Members may only write in threads (Send denied by hand): /lock closes the threads too, but gives
  // moderators no right they did not have.
  const news = w.addChannel('news', { overwrites: [{ id: 'everyone', deny: ['SendMessages'] }] });
  const newsBefore = w.overwrites(news.id);
  assert.equal(w.can('mod', news.id, 'SendMessages'), false);
  r = await w.run(w.command('lock', { channel: news.id }, { as: 'owner' }));
  assert.match(r.text, /is locked/);
  assert.equal(w.g.meta.locks[news.id].moderatorWrites, false);
  assert.equal(w.overwrite(news.id, 'moderator'), null);
  assert.equal(w.can('mod', news.id, 'SendMessages'), false);
  assert.equal(w.can('plain', news.id, 'SendMessagesInThreads'), false);
  r = await w.run(w.command('unlock', { channel: news.id }, { as: 'owner' }));
  assert.equal(w.overwrites(news.id), newsBefore);

  // Closed by an admin in the channel settings (not with /lock): /unlock changes nothing.
  const closed = w.addChannel('closed', {
    overwrites: [
      { id: 'everyone', deny: ['SendMessages'] },
      { id: 'vip', allow: ['SendMessages'] },
    ],
  });
  const closedBefore = w.overwrites(closed.id);
  const mark = w.discord.calls.length;
  r = await w.run(w.command('unlock', { channel: closed.id }, { as: 'mod', locale: 'ru' }));
  assert.match(r.text, /was not locked with \/lock/, 'the moderator has the en role: English');
  assert.ok(!w.discord.calls.slice(mark).some((c) => /\/permissions\//.test(c.route)));
  assert.equal(w.overwrites(closed.id), closedBefore);
  r = await w.run(w.command('unlock', { channel: closed.id }, { as: 'owner', locale: 'ru' }));
  assert.match(r.text, /закрыт не командой \/lock/);

  // Only staff can see staff-chat: nothing to lock. But rights split over two roles (ru may see, VIP may
  // send) still make a writer, so that channel can be locked.
  r = await w.run(w.command('lock', {}, { as: 'mod', channel: 'staff.chat' }));
  assert.match(r.text, /already can't write/);
  const split = w.addChannel('split', {
    overwrites: [
      { id: 'everyone', deny: ['ViewChannel', 'SendMessages'] },
      { id: 'ru', allow: ['ViewChannel'] },
      { id: 'vip', allow: ['SendMessages'] },
    ],
  });
  assert.ok(w.can('target', split.id, 'SendMessages') && w.can('target', split.id, 'ViewChannel'));
  r = await w.run(w.command('lock', { channel: split.id }, { as: 'owner' }));
  assert.match(r.text, /is locked/);
  assert.equal(w.can('target', split.id, 'SendMessages'), false);
});

test('/unlock still understands lock records written by the previous version', async (t) => {
  const w = await world(t);
  // What the previous /lock left in #general: @everyone denied, VIP switched to deny, Moderator allowed.
  w.setOverwrites('general', [
    { id: 'everyone', deny: LOCK },
    { id: 'vip', deny: ['SendMessages'] },
    { id: 'moderator', allow: ['SendMessages'] },
  ]);
  w.g.meta.locks = { [w.id('general')]: { roles: [w.id('vip')] } };
  const r = await w.run(w.command('unlock', { channel: 'general' }, { as: 'owner' }));
  assert.match(r.text, /is unlocked/);
  assert.equal(w.overwrite('general', 'everyone'), null);
  assert.deepEqual(w.overwrite('general', 'vip'), { allow: ['SendMessages'], deny: [] });
  assert.equal(w.overwrite('general', 'moderator'), null);
});

test('SEC-15: /lock also stops members whose own overwrite allows writing (ticket authors, added users)', async (t) => {
  const w = await world(t);
  const ticket = w.addChannel('ticket-0001-target', {
    overwrites: [
      { id: 'everyone', deny: ['ViewChannel'] },
      { id: 'target', member: true, allow: TICKET_MEMBER },
      { id: 'ruPlain', member: true, allow: TICKET_MEMBER },
      { id: 'mod2', member: true, allow: TICKET_MEMBER }, // staff keep their rights
      { id: 'bot', member: true, allow: [...TICKET_MEMBER, 'ManageChannels', 'ManageMessages'] },
      { id: 'moderator', allow: [...TICKET_MEMBER, 'ManageMessages'] },
    ],
  });
  const before = w.overwrites(ticket.id);
  const botBefore = w.overwrite(ticket.id, 'bot');
  assert.ok(w.can('target', ticket.id, 'SendMessages'));

  let r = await w.run(w.command('lock', { reason: 'insults' }, { as: 'mod', channel: ticket.id }));
  assert.match(r.text, /members can no longer write there/);
  assert.equal(w.can('target', ticket.id, 'SendMessages'), false);
  assert.equal(w.can('ruPlain', ticket.id, 'SendMessages'), false);
  assert.ok(w.can('mod', ticket.id, 'SendMessages'));
  assert.ok(w.can('mod2', ticket.id, 'SendMessages'));
  assert.deepEqual(w.overwrite(ticket.id, 'bot'), botBefore);
  assert.deepEqual(w.g.meta.locks[ticket.id].members, {
    [w.id('target')]: ['SendMessages'],
    [w.id('ruPlain')]: ['SendMessages'],
  });

  // ruPlain is removed from the ticket during the lock: /unlock leaves them out.
  const ruPlain = w.id('ruPlain');
  w.setOverwrites(
    ticket.id,
    [...w.channel(ticket.id).permissionOverwrites.cache.values()]
      .filter((o) => o.id !== ruPlain)
      .map((o) => ({ id: o.id, member: o.type === 1, allow: o.allow.toArray(), deny: o.deny.toArray() })),
  );
  r = await w.run(w.command('unlock', {}, { as: 'mod', channel: ticket.id }));
  assert.match(r.text, /is unlocked/);
  assert.ok(!r.calls.some((c) => c.route.endsWith(`/permissions/${ruPlain}`)));
  const expected = before
    .split(' ')
    .filter((entry) => !entry.startsWith(`${ruPlain}:`))
    .join(' ');
  assert.equal(w.overwrites(ticket.id), expected);
  assert.ok(w.can('target', ticket.id, 'SendMessages'));
});

// ============================================================================= say

test('SEC-11: /say is for admins only; it posts as the bot without pinging anyone', async (t) => {
  const w = await world(t);
  const say = moderation.commands.find((c) => c.name === 'say').toJSON();
  assert.equal(say.default_member_permissions, String(PermissionFlagsBits.Administrator));

  let r = await w.run(w.command('say', { message: 'Hello\\nWorld @everyone' }, { as: 'owner' }));
  const sent = r.find('POST', route('/channels/', w.id('staff.chat'), '/messages'));
  assert.equal(sent.body.content, 'Hello\nWorld @everyone');
  assert.deepEqual(sent.body.allowed_mentions, { parse: [] });
  assert.equal(r.ephemeral, true);
  assert.match(r.text, /Posted in/);
  r = await w.run(w.command('say', { message: 'Rules updated', channel: 'ru.rules' }, { as: 'admin' }));
  assert.match(r.text, /Posted in/);

  // Manage Server is not enough, and moderators may not either.
  for (const person of ['manager', 'mod']) {
    const mark = w.messagesIn('ru.wipe').length;
    r = await w.run(w.command('say', { message: 'WIPE! connect 6.6.6.6', channel: 'ru.wipe' }, { as: person }));
    assert.match(r.text, /You do not have permission/, person);
    assert.equal(w.messagesIn('ru.wipe').length, mark, person);
  }
  r = await w.run(w.command('say', { message: '\\n' }, { as: 'owner' }));
  assert.match(r.text, /message is empty/);
});

// ============================================================================= info

test('/userinfo and /serverinfo: private, staff-only fields for staff, Russian "not on this server"', async (t) => {
  const w = await world(t);
  let r = await w.run(w.command('userinfo', { user: 'target' }, { as: 'plain' }));
  let ui = r.embeds[0];
  assert.equal(r.ephemeral, true);
  assert.ok(!ui.fields.some((f) => /warnings|cases/i.test(f.name)), 'members do not see moderation counts');
  assert.ok(ui.fields.some((f) => f.name === 'Language' && /Русский/.test(f.value)));
  r = await w.run(w.command('userinfo', { user: 'target' }, { as: 'mod' }));
  assert.ok(r.embeds[0].fields.some((f) => f.name === 'Active warnings'));
  r = await w.run(w.command('userinfo', { user: 'outsider' }, { as: 'mod' }));
  assert.equal(r.embeds[0].description, 'Not on this server.');
  r = await w.run(w.command('userinfo', { user: 'outsider' }, { as: 'modRu' }));
  assert.equal(r.embeds[0].description, 'Нет на этом сервере.');
  r = await w.run(w.command('userinfo', {}, { as: 'plain', locale: 'ru' }));
  ui = r.embeds[0];
  assert.ok(ui.fields.some((f) => f.name === 'Language' && /English/.test(f.value)), 'the picked language beats the client');
  r = await w.run(w.command('serverinfo', {}, { as: 'plain' }));
  assert.equal(r.embeds[0].title, 'Test Server');
  assert.ok(r.embeds[0].fields.some((f) => f.name === 'Languages'));
  assert.equal(r.ephemeral, true);
});

// ============================================================================= public responses

test('with publicResponses, results are public, refusals stay private, Discord\'s refusals become a friendly reply', async (t) => {
  const w = await world(t, { config: { moderation: { publicResponses: true } } });
  const target = w.id('target');
  let r = await w.run(w.command('kick', { user: 'plain', reason: 'bye' }));
  assert.equal(r.ephemeral, false);
  assert.match(r.text, /has been kicked/);
  assert.deepEqual(r.find('PATCH', /\/messages\/(@|%40)original$/).body.allowed_mentions, { parse: [] });

  // The public "thinking…" message becomes a private refusal.
  w.seedBan('target');
  r = await w.run(w.command('ban', { user: 'target' }));
  assert.ok(r.find('DELETE', /\/messages\/(@|%40)original$/));
  assert.equal(r.ephemeral, true);
  assert.match(r.text, /already banned/);
  w.discord.bans.delete(target);

  w.discord.failNext({ method: 'PUT', route: route('/bans/', target), code: 50013 });
  r = await w.run(w.command('ban', { user: 'target' }));
  assert.match(r.text, /don't have permission/);
  assert.equal(r.error, null);
  assert.equal(r.ephemeral, true);

  // An unexpected error goes to the router, after the public "thinking…" message was removed.
  w.discord.failNext({ method: 'PUT', route: route('/bans/', target), code: 0 });
  r = await w.run(w.command('ban', { user: 'target' }));
  assert.ok(r.error);
  assert.ok(r.find('DELETE', /\/messages\/(@|%40)original$/));
  assert.match(r.text, /Something went wrong/);
  assert.equal(r.ephemeral, true);
});

// ============================================================================= texts

test('TEXT-6: the Russian delete_messages descriptions speak of one user; every Russian description fits', () => {
  const option = (command, name) =>
    moderation.commands
      .find((c) => c.name === command)
      .toJSON()
      .options.find((o) => o.name === name);
  assert.equal(option('ban', 'delete_messages').description_localizations.ru, 'Также удалить сообщения пользователя за этот период');
  assert.equal(
    option('softban', 'delete_messages').description_localizations.ru,
    'Удалить сообщения пользователя за этот период (по умолчанию — 24 часа)',
  );
  for (const command of moderation.commands.map((c) => c.toJSON())) {
    for (const item of [command, ...(command.options ?? [])]) {
      const ru = item.description_localizations?.ru;
      assert.ok(ru, `${command.name}/${item.name} has a Russian description`);
      assert.ok(ru.length <= 100, `${command.name}/${item.name}`);
      assert.doesNotMatch(ru, /их сообщения/, `${command.name}/${item.name}`);
    }
  }
});

test('every moderation text exists in English and Russian', () => {
  assert.deepEqual(Object.keys(S.ru).sort(), Object.keys(S.en).sort());
  for (const key of ['purgeLogChannel', 'purgeKept', 'lockReadonly', 'lockNothing', 'notLockedByBot']) {
    assert.ok(S.en[key] && S.ru[key], key);
  }
});
