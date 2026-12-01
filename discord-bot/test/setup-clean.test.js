// /setup and the channels that are not in config/layout.js: the warnings of a normal run, and the two-step
// clean-up (clean:true lists them with "Delete" / "Cancel" buttons; only that list is deleted, after the click).
// Real setup module + real config/layout, fake Discord (test/helpers/fake-discord.js), temporary store.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ButtonStyle,
  ChannelType,
  GuildExplicitContentFilter,
  GuildFeature,
  GuildVerificationLevel,
  MessageFlags,
  OverwriteType,
  PermissionFlagsBits as P,
} from 'discord.js';
import setup from '../src/features/setup.js';
import { LANGS } from '../src/core/i18n.js';
import { addChannel, createChatInput, createMember, flushAsync, removeChannel, setMemberRoles } from './helpers/fake-discord.js';
import { cleanAll, pressButton, reportButtons, runSetup, staffChat, visibleKeys, world } from './helpers/setup-world.js';

const NO_PINGS = { users: [], roles: [], everyone: false, repliedUser: false };
const hidden = (guild) => [{ id: guild.id, type: OverwriteType.Role, deny: P.ViewChannel }];
/** The "🗑️ …" field of the report (the clean-up list), or undefined. */
const listField = (r) => r.interaction.response.embeds[0]?.fields.find((f) => f.name.startsWith('🗑️'));
const deletes = (calls) => calls.filter((e) => e.op === 'channel.delete');
/** The English warnings of the last run, as logged in the console. */
const warningsOf = (w) => w.logs.of('warn');

// ============================================================================= clean:true lists, the button deletes

test('clean:true lists what it would delete, grouped by category, with "Delete N channels" / "Cancel" — and deletes nothing yet', async (t) => {
  const w = await world(t);
  await runSetup(w);
  const { guild, ctx } = w;
  const communication = ctx.category(guild, 'ru.communication');
  addChannel(guild, { name: 'junk', parent: communication });
  addChannel(guild, { name: 'private-notes', permissionOverwrites: hidden(guild) });
  const archive = addChannel(guild, { name: 'ARCHIVE', type: ChannelType.GuildCategory });
  addChannel(guild, { name: 'old-chat', parent: archive });
  addChannel(guild, { name: 'EMPTY', type: ChannelType.GuildCategory });

  const r = await runSetup(w, { clean: true });
  assert.deepEqual(deletes(r.calls), [], 'nothing is deleted by the run');
  const [del, cancel, ...more] = reportButtons(r);
  assert.equal(more.length, 0);
  const token = /^setup:clean:([0-9a-f]{16})$/.exec(del.customId)?.[1];
  assert.ok(token, del.customId);
  assert.equal(cancel.customId, `setup:cancel:${token}`);
  assert.deepEqual([del.style, del.label], [ButtonStyle.Danger, 'Delete 9 channels']);
  assert.deepEqual([cancel.style, cancel.label], [ButtonStyle.Secondary, 'Cancel']);
  assert.equal(
    r.interaction.response.content,
    '🗑️ **9** channel(s) and categories below are not in `config/layout.js`. Press **Delete 9 channels** to delete them for good, ' +
      'with all their messages, or **Cancel** to keep them. Tickets and temporary voice channels are never deleted. The buttons work for 10 minutes.',
  );
  assert.ok(r.interaction.response.flags.has(MessageFlags.Ephemeral), 'only the admin sees the buttons');
  const field = listField(r);
  assert.equal(field.name, '🗑️ To delete after confirmation (9)');
  assert.equal(
    field.value,
    [
      '*no category*: #private-notes',
      `📁 **${communication.name}**: #junk`,
      '📁 **Text Channels** *(whole category)*: #general',
      '📁 **Voice Channels** *(whole category)*: 🔊 General',
      '📁 **ARCHIVE** *(whole category)*: #old-chat',
      '📁 **EMPTY** *(whole category)*',
    ].join('\n'),
  );
  assert.doesNotMatch(r.report, /New members can still see/, 'the list replaces the leftover warnings');

  // The staff copy shows the list too, without buttons.
  const copy = r.calls.find((e) => e.op === 'channel.send');
  assert.equal(copy.targetId, staffChat(w).id);
  assert.equal(copy.result.components.length, 0);
  assert.ok(copy.result.embeds[0].fields.some((f) => f.name === '🗑️ To delete after confirmation (9)'));

  const c = await pressButton(w, r);
  assert.equal(c.interaction.responses[0].type, 'update', 'answered at once (the buttons go away)');
  assert.equal(c.interaction.responses[0].payload.components.length, 0);
  assert.equal(deletes(c.calls).length, 9);
  assert.ok(deletes(c.calls).every((e) => !e.error));
  assert.equal(reportButtons(r).length, 0, 'no buttons left on the report');
  assert.match(c.content, /^🗑️ Deleted \(9\): #/);
  assert.deepEqual(visibleKeys(w, createMember(guild, {})), ['gate.language']);
});

test('"Cancel" deletes nothing and uses the buttons up; an older list stops working once a newer one exists; the buttons expire after 10 minutes', async (t) => {
  const w = await world(t);
  await runSetup(w);
  const r1 = await runSetup(w, { clean: true });
  const ids = reportButtons(r1).map((b) => b.customId);
  const cancel = await pressButton(w, r1, { action: 'cancel' });
  assert.equal(cancel.content, '✖ Clean-up cancelled — nothing was deleted.');
  assert.equal(reportButtons(r1).length, 0);
  assert.deepEqual(deletes(cancel.calls), []);
  const late = await pressButton(w, r1, { customId: ids[0] }); // e.g. a click that was already on its way
  assert.equal(late.content, '⌛ These buttons have expired. Run `/setup clean:true` again to get a fresh list.');
  assert.deepEqual(deletes(late.calls), []);

  const older = await runSetup(w, { clean: true });
  await runSetup(w, { clean: true });
  const stale = await pressButton(w, older);
  assert.match(stale.content, /^⌛ These buttons have expired/, 'only the newest list counts');
  assert.deepEqual(deletes(stale.calls), []);
  const forged = await pressButton(w, older, { customId: 'setup:clean:0000000000000000' });
  assert.match(forged.content, /^⌛/);

  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const r2 = await runSetup(w, { clean: true });
  t.mock.timers.tick(10 * 60 * 1000 - 1000);
  const inTime = await pressButton(w, r2, { action: 'cancel' });
  assert.match(inTime.content, /^✖ Clean-up cancelled/, 'still valid after 9 min 59 s');
  const r3 = await runSetup(w, { clean: true });
  t.mock.timers.tick(10 * 60 * 1000 + 1);
  const expired = await pressButton(w, r3);
  assert.match(expired.content, /^⌛ These buttons have expired/);
  assert.deepEqual(deletes(expired.calls), []);
  assert.ok(w.guild.channels.cache.has(w.guild.fake.general.id));
});

test('only the admin who ran /setup can press "Delete", and only while still an admin (the buttons survive a refusal)', async (t) => {
  const w = await world(t);
  await runSetup(w);
  const admin = createMember(w.guild, { admin: true, username: 'second-admin' });
  const adminRoles = admin.roles.cache.filter((r) => r.id !== w.guild.id).map((r) => r.id);
  const r = await runSetup(w, { member: admin, clean: true });

  const other = await pressButton(w, r, { member: w.owner });
  assert.equal(other.interaction.lastResponse.type, 'reply');
  assert.equal(other.interaction.lastResponse.payload.content, '❌ Only the admin who ran `/setup` can use these buttons.');
  assert.equal(other.interaction.lastResponse.payload.flags, MessageFlags.Ephemeral);
  assert.deepEqual(deletes(other.calls), []);

  setMemberRoles(admin, []); // lost Administrator in the meantime
  const demoted = await pressButton(w, r, { member: admin, locale: 'ru' });
  assert.equal(demoted.interaction.lastResponse.payload.content, '❌ У вас нет прав на это действие.');
  assert.deepEqual(deletes(demoted.calls), []);

  setMemberRoles(admin, adminRoles);
  const ok = await pressButton(w, r, { member: admin });
  assert.equal(deletes(ok.calls).length, 4);
});

test('"Delete" checks the list again: what became a layout channel, a ticket or a temp voice channel is kept and named; newer channels are not touched', async (t) => {
  const w = await world(t);
  await runSetup(w);
  const { guild, ctx, g } = w;
  const general = guild.fake.general;
  const ticket = addChannel(guild, { name: 'becomes-a-ticket' });
  const voice = addChannel(guild, { name: 'becomes-temp-voice', type: ChannelType.GuildVoice });
  const r = await runSetup(w, { clean: true });

  g.tickets.open[ticket.id] = { userId: '1', number: 7, lang: 'en', createdAt: Date.now(), subject: 'help' };
  g.tempVoice[voice.id] = { ownerId: '1', createdAt: Date.now() };
  // …and a /setup run in the meantime adopts #general as en.chat (the owner deleted en.chat and renamed #general).
  removeChannel(ctx.channel(guild, 'en.chat'));
  general.name = ctx.plan.channels.find((c) => c.key === 'en.chat').name;
  general.parentId = g.categories['en.communication'];
  await runSetup(w);
  assert.equal(g.channels['en.chat'], general.id);
  const newer = addChannel(guild, { name: 'made-after-the-list' });

  const c = await pressButton(w, r);
  for (const ch of [ticket, voice, general, newer]) assert.ok(guild.channels.cache.has(ch.id), `${ch.name} kept`);
  assert.deepEqual(deletes(c.calls).map((e) => e.target).sort(), ['General', 'Text Channels', 'Voice Channels']);
  assert.match(
    c.content,
    new RegExp(`Not deleted, because they are now part of the layout, a ticket or a temporary voice channel: .*#becomes-a-ticket`),
  );
  for (const name of [`#${general.name}`, '🔊 becomes-temp-voice']) assert.ok(c.content.includes(name), `${name} named as kept`);
  assert.ok(!c.content.includes('made-after-the-list'), 'never listed, never touched');
});

test('"Delete" while a /setup is running is refused without using the buttons up; /setup waits for a running clean-up too', async (t) => {
  const w = await world(t);
  await runSetup(w);
  const r = await runSetup(w, { clean: true });
  const other = createChatInput({ guild: w.guild, member: w.owner, channel: staffChat(w), command: setup.commands[0] });
  const busy = setup.handlers.setup(w.ctx, other); // holds the guard until it is done
  const refused = await pressButton(w, r);
  await busy;
  assert.equal(refused.interaction.lastResponse.type, 'reply');
  assert.equal(refused.interaction.lastResponse.payload.content, '⏳ /setup is already running in this server. Please wait until it finishes.');
  assert.deepEqual(deletes(refused.calls), []);

  let during = null;
  w.client.calls.on('channel.delete', async () => {
    during ??= await runSetup(w);
  });
  const c = await pressButton(w, r);
  assert.equal(deletes(c.calls).filter((e) => !e.error).length, 4, 'the same buttons still work');
  assert.deepEqual(during.interaction.responses.map((x) => x.type), ['reply']);
  assert.match(during.interaction.responses[0].payload.content, /already running/);
});

test('the clean-up result goes to the staff chat as well (staff language, no pings); Russian labels with the right plural', async (t) => {
  const w = await world(t);
  await runSetup(w);
  const r = await runSetup(w, { clean: true, locale: 'ru' });
  assert.deepEqual(reportButtons(r).map((b) => b.label), ['Удалить 4 канала', 'Отмена']);
  assert.match(r.interaction.response.content, /^🗑️ Каналов и категорий, которых нет в `config\/layout\.js`: \*\*4\*\* \(список ниже\)\. Нажмите \*\*Удалить 4 канала\*\*/);
  assert.equal(listField(r).name, '🗑️ Будет удалено после подтверждения (4)');
  assert.match(listField(r).value, /^📁 \*\*Text Channels\*\* \*\(вся категория\)\*: #general$/m);

  const c = await pressButton(w, r, { locale: 'ru' });
  assert.match(c.content, /^🗑️ Удалено \(4\): /);
  const post = c.calls.find((e) => e.op === 'channel.send');
  assert.equal(post.targetId, staffChat(w).id);
  assert.match(post.result.content, /^🧹 `\/setup clean:true` confirmed by owner\.\n🗑️ Deleted \(4\): /);
  assert.deepEqual(post.result.pings, NO_PINGS);

  // 1 канал, 2 канала, 5 каналов, 11 каналов, 21 канал (and "Delete 1 channel" in English).
  const labels = {};
  let made = 0;
  for (const count of [1, 2, 5, 11, 21]) {
    while (made < count) addChannel(w.guild, { name: `extra-${made++}` });
    labels[count] = reportButtons(await runSetup(w, { clean: true, locale: 'ru' }))[0].label;
  }
  assert.deepEqual(labels, { 1: 'Удалить 1 канал', 2: 'Удалить 2 канала', 5: 'Удалить 5 каналов', 11: 'Удалить 11 каналов', 21: 'Удалить 21 канал' });
  for (const ch of [...w.guild.channels.cache.values()].filter((x) => x.name.startsWith('extra-')).slice(1)) removeChannel(ch);
  assert.equal(reportButtons(await runSetup(w, { clean: true }))[0].label, 'Delete 1 channel');
});

test('clean:true with nothing to delete says so and offers no buttons', async (t) => {
  const w = await world(t);
  await runSetup(w);
  await cleanAll(w);
  const r = await runSetup(w, { clean: true });
  assert.match(r.report, /🧹 Clean-up: nothing to delete — every channel and category is in config\/layout\.js\./);
  assert.deepEqual(reportButtons(r), []);
  assert.equal(r.interaction.response.content, '');
  assert.equal(listField(r), undefined);
});

test('long lists are cut with "+N more": the report field stays within 1024 characters, the warning too', async (t) => {
  const w = await world(t);
  await runSetup(w);
  const big = addChannel(w.guild, { name: 'BIG', type: ChannelType.GuildCategory });
  for (let i = 0; i < 60; i++) addChannel(w.guild, { name: `leftover-channel-with-a-long-name-${String(i).padStart(2, '0')}`, parent: big });
  const total = 60 + 1 + 4; // + BIG + #general, General, Text Channels, Voice Channels

  const r = await runSetup(w, { clean: true });
  const { value } = listField(r);
  assert.ok(value.length <= 1024, `${value.length} characters`);
  const more = Number(/\n\+(\d+) more$/.exec(value)?.[1]);
  const shown = (value.match(/(^|: |, )(#|🔊 )/gm) ?? []).length + (value.match(/\*\(whole category\)\*/g) ?? []).length;
  assert.ok(more > 0 && shown > 3, value);
  assert.equal(shown + more, total, 'everything is either shown or counted');
  assert.equal(reportButtons(r)[0].label, `Delete ${total} channels`);

  w.logs.clear();
  await runSetup(w);
  const preview = warningsOf(w).find((m) => m.includes('are not in config/layout.js'));
  assert.match(preview, new RegExp(`${total} channel\\(s\\) and categories are not in config/layout\\.js: .* \\+\\d+ more\\. `));
  assert.ok(preview.length < 800, `${preview.length} characters`);
});

// ============================================================================= without clean: warnings only

test('without clean: warnings name what new members / language members still see, and everything clean would delete; nothing is deleted', async (t) => {
  let version = 1;
  const w = await world(t, {
    layout: (layout) => {
      if (version === 1) return layout;
      const section = layout.sections.find((s) => s.key === 'communication');
      section.channels = section.channels.filter((c) => c.key !== 'reviews');
      return layout;
    },
  });
  await runSetup(w);
  const { guild, ctx } = w;
  const reviews = LANGS.map((lang) => ctx.channel(guild, `${lang}.reviews`));
  addChannel(guild, { name: 'private-notes', permissionOverwrites: hidden(guild) });
  addChannel(guild, { name: 'ARCHIVE', type: ChannelType.GuildCategory });
  version = 2;
  await ctx.reload(); // like /refresh: 'reviews' is no longer in the layout

  w.logs.clear();
  const r = await runSetup(w);
  assert.deepEqual(deletes(r.calls), []);
  const lines = warningsOf(w);
  const find = (text) => lines.find((m) => m.includes(text));
  assert.match(
    find('New members can still see'),
    /New members can still see 2 channel\(s\) that are not in the layout: #general, 🔊 General\. Hide them from @everyone or delete them — by hand, or with `\/setup clean:true`, which deletes EVERY channel and category that is not in config\/layout\.js \(it shows the list and asks first\)\.$/,
  );
  const members = find('Members who picked a language');
  assert.match(members, /can still see 2 channel\(s\) that are not in the layout, so the bot no longer manages them: /);
  for (const ch of reviews) assert.ok(members.includes(`#${ch.name}`), `${ch.name} (removed from the layout) is named`);
  const preview = find('are not in config/layout.js');
  assert.match(preview, /8 channel\(s\) and categories are not in config\/layout\.js: .*`\/setup clean:true` would delete all of them, hidden ones too \(it shows the list and asks first\)\.$/);
  for (const name of ['#general', '🔊 General', '📁 Text Channels', '📁 Voice Channels', '#private-notes', '📁 ARCHIVE', ...reviews.map((c) => `#${c.name}`)]) {
    assert.ok(preview.includes(name), `${name} in the preview`);
  }
  // Exactly what the warning says: the removed channel is still there for its language.
  const ru = createMember(guild, { roles: [ctx.role(guild, 'ru')] });
  assert.ok(reviews[0].permissionsFor(ru).has(P.ViewChannel));
  // The Russian report says the same.
  const rr = await runSetup(w, { locale: 'ru' });
  assert.match(rr.report, /Участники, выбравшие язык \(или модераторы\), всё ещё видят каналы, которых нет в макете, — бот ими больше не управляет \(2\): /);
  assert.match(rr.report, /Каналы и категории, которых нет в config\/layout\.js \(8\): .*`\/setup clean:true` удалил бы их все, включая скрытые/);
  assert.match(rr.report, /Новые участники всё ещё видят каналы, которых нет в макете \(2\): #general, 🔊 General\. Скройте их от @everyone или удалите — вручную или через `\/setup clean:true`\. Учтите: clean удаляет ВСЕ каналы и категории/);
});

// ============================================================================= Community rules / updates channels

test('Community enabled by hand with the wizard\'s own #rules / #moderator-only: a plain /setup points Community at the layout channels, so clean can delete them', async (t) => {
  const w = await world(t, {
    guild: { features: [GuildFeature.Community], verificationLevel: GuildVerificationLevel.Low, explicitContentFilter: GuildExplicitContentFilter.AllMembers },
  });
  const { guild, ctx } = w;
  const rules = addChannel(guild, { name: 'rules' });
  const modOnly = addChannel(guild, { name: 'moderator-only', permissionOverwrites: hidden(guild) });
  guild.rulesChannelId = rules.id;
  guild.publicUpdatesChannelId = modOnly.id;

  const r = await runSetup(w);
  const repoint = r.mutations.filter((e) => e.op === 'guild.edit' && (e.keys.includes('rulesChannel') || e.keys.includes('publicUpdatesChannel')));
  assert.deepEqual(repoint.map((e) => e.keys), [['publicUpdatesChannel', 'rulesChannel']]);
  assert.equal(guild.rulesChannelId, ctx.channel(guild, `${LANGS[0]}.rules`).id);
  assert.equal(guild.publicUpdatesChannelId, ctx.channel(guild, 'staff.updates').id);
  assert.match(r.report, /New members can still see 3 channel\(s\) that are not in the layout: .*#rules/);
  assert.deepEqual(deletes(r.calls), [], 'nothing deleted without clean');

  const { c } = await cleanAll(w);
  for (const ch of [rules, modOnly]) assert.ok(!guild.channels.cache.has(ch.id), `${ch.name} deleted`);
  assert.ok(deletes(c.calls).every((e) => !e.error), 'Discord no longer needs them');
  await flushAsync();
  const r2 = await runSetup(w);
  assert.deepEqual(r2.mutations.filter((e) => e.op === 'guild.edit'), [], 'pointed once');
});

test('a layout rules channel chosen by the owner is left alone', async (t) => {
  const w = await world(t);
  await runSetup(w);
  w.guild.rulesChannelId = w.ctx.channel(w.guild, 'en.rules').id; // changed in Server Settings → Community
  const r = await runSetup(w);
  assert.deepEqual(r.mutations, []);
  assert.equal(w.guild.rulesChannelId, w.ctx.channel(w.guild, 'en.rules').id);
});
