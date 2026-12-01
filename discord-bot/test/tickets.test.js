// Tickets (src/features/tickets.js) on the fake Discord: panels, opening, claiming, /ticket, closing
// (transcript + files to the ticket log and data/transcripts, deletion), spam limits and outages.
// Mock timers drive the 5 s deletion delay, the cooldowns and Date; the CDN download and the
// transcript folder are replaced through `ticketIO`.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ButtonStyle, ChannelType, Events, MessageFlags, OverwriteType, PermissionFlagsBits as P, TextInputStyle } from 'discord.js';
import tickets, { ticketIO } from '../src/features/tickets.js';
import {
  addChannel,
  createButton,
  createChatInput,
  createFakeClient,
  createFakeGuild,
  createMember,
  createMessage,
  createModalSubmit,
  deepMerge,
  flushAsync,
  invalidForm,
  makeTestContext,
  removeChannel,
  routeInteraction,
  seedLayout,
  textOf,
} from './helpers/fake-discord.js';
import {
  emitChannelDeleteLikeDiscordJs,
  enforceCategoryLimit,
  seedCategory,
  unavailableGuild,
} from './helpers/fake-discord-addons.js';
import { enforceNonces, loseResponses } from './helpers/fake-discord-uploads.js';

const MB = 1024 * 1024;
const BASE = { staffLanguage: 'en', tickets: { enabled: true, maxOpenPerUser: 1, pingStaff: true, transcriptLimit: 500 } };
const CHANNELS = ['ru.tickets', 'en.tickets', 'staff.ticketlog', 'ru.amnesty', 'en.amnesty'];
const [command] = tickets.commands;

/**
 * A set-up server (roles, the ticket channels, the ticket log, the hidden tickets category) with the
 * tickets module initialised; mock timers for setTimeout + Date; downloads answered from `files`
 * (url → Buffer | Error; anything else: a small buffer) and transcripts written to a temp folder.
 */
async function world(t, { config = {}, guildOptions = {}, channels = CHANNELS } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const client = createFakeClient();
  const env = await makeTestContext({ t, client, config: deepMerge(BASE, config), modules: [tickets], init: true });
  const guild = createFakeGuild({ client, name: 'Plaque Rust', ...guildOptions });
  const seeded = seedLayout(env.ctx, guild, { channels, setUp: true });
  const category = seedCategory(env.ctx, guild, 'tickets');
  emitChannelDeleteLikeDiscordJs(guild); // the bot's own deletions emit channelDelete like discord.js

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tickets-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.mock.method(ticketIO, 'transcriptDir', () => dir);
  const files = new Map();
  const downloads = [];
  t.mock.method(ticketIO, 'download', async (url, options) => {
    downloads.push({ url, ...options });
    const answer = files.get(url);
    if (answer instanceof Error) throw answer;
    return answer ?? Buffer.from(`file at ${url}`);
  });
  return {
    ...env,
    guild,
    roles: seeded.roles,
    ch: seeded.channels,
    category,
    log: seeded.channels['staff.ticketlog'],
    g: env.ctx.store.guild(guild.id),
    dir,
    files,
    downloads,
  };
}

const memberOf = (w, lang, opts = {}) => createMember(w.guild, { roles: lang ? [w.roles[lang]] : [], ...opts });
const staffMember = (w, opts = {}) => createMember(w.guild, { roles: [w.roles.moderator, w.roles.en], ...opts });
const logEntries = (w) => [...w.log.messages.cache.values()];
const embedOf = (message) => message.embeds[0];
const field = (embed, name) => embed.fields.find((f) => f.name === name)?.value;
const fileData = (message, name) => message.payload.files.find((f) => f.name === name)?.attachment;
const ticketChannelOf = (w, member) => {
  const id = Object.keys(w.g.tickets.open).find((key) => w.g.tickets.open[key].userId === member.id);
  return id ? w.guild.channels.cache.get(id) : null;
};
const lastContent = (channel) => channel.messages.cache.last()?.content;

/** The member sends the ticket form of `lang`. */
async function submitForm(w, member, { lang = 'ru', subject = 'Subject', details = 'Details' } = {}) {
  const i = createModalSubmit({ guild: w.guild, member, channel: w.ch[`${lang}.tickets`], customId: `ticket:modal:${lang}`, fields: { subject, details } });
  await routeInteraction(w.ctx, i);
  return i;
}

/** The member presses the panel button of `lang` (on the posted panel, if there is one). */
async function pressOpen(w, member, lang = 'ru') {
  const channel = w.ch[`${lang}.tickets`];
  const panel = channel.messages.cache.find((m) => m.components.length && m.author?.id === w.client.user.id);
  const i = createButton({ guild: w.guild, member, channel, customId: `ticket:open:${lang}`, message: panel });
  await routeInteraction(w.ctx, i);
  return i;
}

/** Close (button on the first message of the ticket), then "Yes, close it" on the private question. */
async function pressClose(w, member, channel) {
  const i = createButton({ guild: w.guild, member, channel, customId: 'ticket:close', message: channel.messages.cache.first() });
  await routeInteraction(w.ctx, i);
  return i;
}
async function confirmClose(w, member, channel, question) {
  const i = createButton({ guild: w.guild, member, channel, customId: `ticket:confirmclose:${channel.id}`, message: question.response });
  await routeInteraction(w.ctx, i);
  return i;
}
async function closeWithButton(w, member, channel) {
  return confirmClose(w, member, channel, await pressClose(w, member, channel));
}

async function slash(w, member, channel, subcommand, options = {}) {
  const i = createChatInput({ guild: w.guild, member, channel, command, subcommand, options });
  await routeInteraction(w.ctx, i);
  return i;
}

/** Let the 5 s deletion delay (and anything else due) run. */
async function passTime(t, ms) {
  t.mock.timers.tick(ms);
  await flushAsync();
}

// ============================================================================= panels

test('panels: one per language even with two syncs at once, from the templates (placeholders, {maxFileSize}); unchanged → nothing re-posted', async (t) => {
  const w = await world(t);
  await Promise.all([tickets.sync(w.ctx, w.guild), tickets.sync(w.ctx, w.guild)]);
  const ru = [...w.ch['ru.tickets'].messages.cache.values()];
  const en = [...w.ch['en.tickets'].messages.cache.values()];
  assert.deepEqual([ru.length, en.length], [1, 1], 'one panel per language');

  const ruEmbed = embedOf(ru[0]);
  assert.equal(ruEmbed.title, '📩 Поддержка • Тикеты');
  assert.ok(ruEmbed.description.includes(`<#${w.ch['ru.amnesty'].id}>`), 'existing channel → mention');
  assert.ok(ruEmbed.description.includes('#becomemedia') && !/\{channel:/.test(ruEmbed.description), 'missing channel → #name');
  assert.ok(ruEmbed.description.includes('Файлы больше 8 МБ после закрытия тикета не сохраняются'), '{maxFileSize} (ru)');
  assert.ok(embedOf(en[0]).description.includes('Files over 8 MB are not kept once the ticket is closed'), '{maxFileSize} (en)');
  const ruButton = ru[0].components[0].components[0];
  assert.deepEqual([ruButton.customId, ruButton.label, ruButton.style], ['ticket:open:ru', 'Создать тикет', ButtonStyle.Success]);
  assert.equal(en[0].components[0].components[0].label, 'Create a ticket');
  assert.deepEqual(ru[0].pings, { users: [], roles: [], everyone: false, repliedUser: false });
  assert.ok(w.g.messages['panel:tickets:ru'] && w.g.messages['panel:tickets:en'], 'records stored');

  const mark = w.client.calls.mark();
  await tickets.sync(w.ctx, w.guild);
  assert.equal(w.client.calls.find(['channel.send', 'message.edit', 'message.delete'], mark).length, 0, 'unchanged: nothing re-posted');
});

test('panel sync: a language that fails is reported once both were tried; the other is posted; the next sync works', async (t) => {
  const w = await world(t);
  const ruChannel = w.ch['ru.tickets'];
  w.client.calls.failOn('channel.send', { code: 50013, when: (e) => e.targetId === ruChannel.id });
  await assert.rejects(tickets.sync(w.ctx, w.guild), { message: 'ticket panel (ru: Missing Permissions)' });
  assert.equal(w.ch['en.tickets'].messages.cache.size, 1, 'en panel still posted');
  assert.ok(w.g.messages['panel:tickets:en']);
  await tickets.sync(w.ctx, w.guild);
  assert.equal(ruChannel.messages.cache.size, 1, 'next sync works');
});

// ============================================================================= opening

test('opening: the button shows the form (Discord limits); sending it creates the private channel, first message, log entry', async (t) => {
  const w = await world(t);
  const player = memberOf(w, 'ru', { username: 'vasya_pupkin' });

  const button = await pressOpen(w, player);
  assert.equal(button.modal.custom_id, 'ticket:modal:ru');
  assert.ok(button.modal.title.length <= 45);
  for (const label of button.modal.components) {
    assert.ok(label.label.length <= 45 && (label.description ?? '').length <= 100);
    assert.ok(label.component.placeholder.length <= 100);
  }
  assert.deepEqual([button.modal.components[1].component.style, button.modal.components[1].component.max_length], [TextInputStyle.Paragraph, 1000]);
  const enButton = await pressOpen(w, memberOf(w, 'en'), 'en');
  for (const label of enButton.modal.components) assert.ok(label.component.placeholder.length <= 100);

  const mark = w.client.calls.mark();
  const form = await submitForm(w, player, { subject: '  Не могу   зайти\n на сервер ', details: 'Пишет [free nitro](https://evil.example) ошибку' });
  const [create] = w.client.calls.find('channels.create', mark);
  const channel = create.result;
  assert.equal(channel.name, 'ticket-0001-vasya-pupkin');
  assert.deepEqual([channel.parentId, channel.type], [w.category.id, ChannelType.GuildText]);
  assert.equal(channel.topic, `Тикет #0001 • vasya_pupkin (${player.id})`);
  const ow = channel.permissionOverwrites.cache;
  assert.equal(ow.get(w.guild.id).deny.bitfield, P.ViewChannel, '@everyone denied');
  assert.ok(ow.get(player.id).type === OverwriteType.Member && ow.get(player.id).allow.has(P.AttachFiles), 'author allowed');
  assert.ok(ow.get(w.roles.moderator.id).allow.has(P.ManageMessages), 'Moderator role + Manage Messages');
  assert.ok(ow.get(w.client.user.id).allow.has(P.ManageChannels) && ow.get(w.client.user.id).type === OverwriteType.Member, 'bot allowed');
  assert.ok(channel.permissionsFor(player).has(P.ViewChannel) && !channel.permissionsFor(memberOf(w, 'ru')).has(P.ViewChannel));

  const record = w.g.tickets.open[channel.id];
  assert.deepEqual([record.number, record.lang, record.subject, w.g.tickets.next], [1, 'ru', 'Не могу зайти на сервер', 2]);

  const intro = channel.messages.cache.first();
  assert.equal(intro.content, `<@${player.id}> <@&${w.roles.moderator.id}>`);
  assert.deepEqual(intro.pings, { users: [player.id], roles: [w.roles.moderator.id], everyone: false, repliedUser: false });
  const embed = embedOf(intro);
  assert.equal(embed.title, '🎫 Тикет #0001');
  assert.equal(embed.fields.length, 3);
  assert.ok(embed.fields[1].value.includes('\\[free nitro]'), 'masked link escaped');
  assert.ok(embed.description.includes('Файлы больше 8 МБ после закрытия тикета не сохраняются'), 'the intro says which files are kept');
  assert.deepEqual(intro.components[0].components.map((b) => b.customId), ['ticket:close', 'ticket:claim']);

  assert.ok(form.ephemeral && textOf(form).includes(`<#${channel.id}>`), 'private answer with a link');
  assert.equal(embedOf(logEntries(w).at(-1)).title, '🎫 Ticket #0001 opened', 'log entry in the staff language');
  assert.deepEqual(w.logs.of('error'), []);
});

test('opening: at the limit (tickets.maxOpenPerUser) the button answers with a link to the open ticket', async (t) => {
  const w = await world(t);
  const player = memberOf(w, 'ru');
  await submitForm(w, player);
  const channel = ticketChannelOf(w, player);
  const again = await pressOpen(w, player);
  assert.equal(again.modal, null);
  assert.ok(again.ephemeral);
  assert.equal(textOf(again), `📩 У тебя уже есть открытый тикет: <#${channel.id}>\nПродолжай там, администрация скоро ответит.`);
  const form = await submitForm(w, player); // a form opened before still checks
  assert.ok(textOf(form).startsWith('📩 У тебя уже есть открытый тикет'));
  assert.equal(Object.keys(w.g.tickets.open).length, 1);
});

// ============================================================================= claiming, /ticket add|remove

test('claiming: staff only; the "Claimed by" field is added to the first message, then replaced by the next claim', async (t) => {
  const w = await world(t);
  const player = memberOf(w, 'ru');
  await submitForm(w, player);
  const channel = ticketChannelOf(w, player);
  const intro = channel.messages.cache.first();
  const claim = async (member) => {
    const i = createButton({ guild: w.guild, member, channel, customId: 'ticket:claim', message: intro });
    await routeInteraction(w.ctx, i);
    return i;
  };

  assert.equal(textOf(await claim(player)), '❌ У вас нет прав на это действие.', 'the author cannot claim');
  const mod = staffMember(w);
  const reply = await claim(mod);
  const fields = embedOf(intro).fields;
  assert.deepEqual([fields.length, fields[3].name, fields[3].value], [4, 'Ответственный', `<@${mod.id}>`]);
  assert.equal(w.g.tickets.open[channel.id].claimedBy, mod.id);
  assert.equal(lastContent(channel), `🙋 Тикетом занимается <@${mod.id}>.`);
  assert.deepEqual(channel.messages.cache.last().pings.users, [], 'the notice pings nobody');
  assert.equal(textOf(reply), '✅ You have claimed this ticket.', "the moderator's language");
  assert.equal(textOf(await claim(mod)), 'ℹ️ You have already claimed this ticket.');

  const admin = createMember(w.guild, { admin: true });
  await claim(admin);
  assert.deepEqual([embedOf(intro).fields.length, embedOf(intro).fields[3].value], [4, `<@${admin.id}>`]);
});

test('/ticket add|remove: staff only; adds / removes a member overwrite; the added member is pinged; author, bot and outsiders refused', async (t) => {
  const w = await world(t);
  const player = memberOf(w, 'ru');
  await submitForm(w, player);
  const channel = ticketChannelOf(w, player);
  const friend = memberOf(w, 'ru');
  const mod = staffMember(w);

  assert.equal(textOf(await slash(w, memberOf(w, 'en'), channel, 'add', { user: friend })), '❌ You do not have permission to do that.');
  const add = await slash(w, mod, channel, 'add', { user: friend });
  const overwrite = channel.permissionOverwrites.cache.get(friend.id);
  assert.ok(overwrite.type === OverwriteType.Member && channel.permissionsFor(friend).has(P.ViewChannel | P.SendMessages | P.AttachFiles));
  assert.equal(lastContent(channel), `➕ <@${friend.id}> теперь участвует в тикете.`);
  assert.deepEqual(channel.messages.cache.last().pings.users, [friend.id], 'pinged so they find the ticket');
  assert.equal(textOf(add), `➕ <@${friend.id}> has been added to this ticket.`);
  assert.equal(textOf(await slash(w, mod, channel, 'add', { user: friend })), `ℹ️ <@${friend.id}> can already see this ticket.`);

  assert.equal(textOf(await slash(w, mod, channel, 'remove', { user: player })), "❌ The author of the ticket can't be removed. Close the ticket instead.");
  assert.equal(textOf(await slash(w, mod, channel, 'remove', { user: w.guild.fake.bot })), '❌ You cannot do that to me.');
  const remove = await slash(w, mod, channel, 'remove', { user: friend });
  assert.ok(!channel.permissionOverwrites.cache.has(friend.id) && !channel.permissionsFor(friend).has(P.ViewChannel));
  assert.equal(textOf(remove), `➖ <@${friend.id}> has been removed from this ticket.`);
  assert.equal(textOf(await slash(w, mod, channel, 'remove', { user: friend })), `ℹ️ <@${friend.id}> has no access of their own to this ticket.`);

  const ghost = createMember(createFakeGuild({ client: w.client }), { username: 'ghost' }); // not on this server
  assert.equal(textOf(await slash(w, mod, channel, 'add', { user: ghost.user })), '❌ That user is not on the server.');
  assert.equal(textOf(await slash(w, mod, w.ch['ru.tickets'], 'close')), '❌ This only works inside a ticket channel.');
  assert.deepEqual(w.logs.of('error'), []);
});

// ============================================================================= closing

test('closing: confirmation, transcript of the last transcriptLimit messages (pages ≤ 100, oldest first), summary, notice, DM, deletion 5 s later', async (t) => {
  const w = await world(t, { config: { tickets: { transcriptLimit: 230 } } });
  const player = memberOf(w, 'ru', { username: 'vasya_pupkin' });
  await submitForm(w, player);
  const channel = ticketChannelOf(w, player);
  for (let i = 0; i < 250; i++) {
    const attachments = i === 249 ? [{ name: 'a.png', size: 1234, url: 'https://cdn.discordapp.com/attachments/1/2/a.png?ex=1&is=2&hm=3' }] : [];
    createMessage(channel, { author: player, content: `message ${i}\nsecond line`, attachments });
  }

  assert.equal(textOf(await pressClose(w, memberOf(w, 'en'), channel)), '❌ Only the author of the ticket or the staff can close it.');
  const mod = staffMember(w, { username: 'modguy' });
  const question = await pressClose(w, mod, channel);
  assert.ok(question.ephemeral);
  assert.equal(
    textOf(question),
    '⚠️ Close this ticket? The channel will be deleted. The staff keep a copy of the conversation and of the attached files up to 8 MB; bigger files are not kept.',
  );
  assert.equal(question.response.components[0].components[0].customId, `ticket:confirmclose:${channel.id}`);

  const mark = w.client.calls.mark();
  const done = await confirmClose(w, mod, channel, question);
  assert.equal(textOf(done), '🔒 Closing the ticket…');
  assert.deepEqual(w.client.calls.find('messages.fetch', mark).map((e) => e.args[0].limit), [100, 100, 30], 'pages of at most 100');

  const [, entry, filesEntry, ...more] = logEntries(w); // [0] = "opened"
  assert.equal(more.length, 0);
  const summary = embedOf(entry);
  assert.equal(summary.title, '🔒 Ticket #0001 closed');
  assert.equal(field(summary, 'Messages'), '230+');
  assert.match(field(summary, 'Opened'), /<t:\d+:f> \(<t:\d+:R>\)/);
  assert.equal(field(summary, 'Closed by'), `<@${mod.id}> \`modguy\``);
  assert.equal(field(summary, 'Files'), 'saved: 1 · not saved: 0');
  assert.deepEqual(entry.pings, { users: [], roles: [], everyone: false, repliedUser: false });
  assert.deepEqual(entry.payload.files.map((f) => f.name), ['ticket-0001.txt'], 'the summary carries the transcript only');
  const lines = fileData(entry, 'ticket-0001.txt').toString('utf8').split('\n');
  assert.equal(lines[0], 'Ticket #0001 — Plaque Rust');
  assert.equal(lines[1], `Member: vasya_pupkin (${player.id})`);
  assert.ok(lines[5].startsWith('Messages: the last 230 only'));
  assert.match(lines[7], /^\[\d{4}-\d\d-\d\d \d\d:\d\d\] vasya_pupkin: message 20$/, 'oldest first');
  assert.equal(lines[8], '    second line', 'continuation lines indented');
  assert.ok(lines.includes('    second line [attachments: 01-a.png]'), 'the saved file named in the transcript');
  // The file follows in a message of its own (it no longer rides in the summary's message, which decides the close).
  assert.equal(filesEntry.content, '📎 Ticket #0001: files, part 2 of 2');
  assert.deepEqual(filesEntry.payload.files.map((f) => f.name), ['01-a.png']);
  assert.equal(fileData(filesEntry, '01-a.png').toString(), 'file at https://cdn.discordapp.com/attachments/1/2/a.png?ex=1&is=2&hm=3');

  assert.equal(lastContent(channel), `🔒 Тикет закрыт (<@${mod.id}>). Канал будет удалён через 5 секунд.`, 'notice in the ticket language');
  assert.equal(player.user.dms.length, 1);
  assert.ok(player.user.dms[0].content.includes('#0001') && player.user.dms[0].content.startsWith('🔒 Твой тикет'));

  await passTime(t, 4999);
  assert.ok(w.guild.channels.cache.has(channel.id), 'still there before the delay');
  await passTime(t, 1);
  assert.ok(!w.guild.channels.cache.has(channel.id) && !w.g.tickets.open[channel.id], 'deleted and forgotten');
  assert.equal(w.client.calls.find('channel.delete', mark)[0].reason, 'Ticket #0001 closed by modguy');
  assert.equal(logEntries(w).length, 3, 'opened + closed + its file: no "deleted by hand" entry for a normal close');
  assert.deepEqual(w.logs.of('error'), []);
});

test('closing: a double confirmation closes once; a confirmation from another channel is refused', async (t) => {
  const w = await world(t);
  const player = memberOf(w, 'en');
  await submitForm(w, player, { lang: 'en' });
  const channel = ticketChannelOf(w, player);
  const mod = staffMember(w);
  const question = await pressClose(w, mod, channel);

  const elsewhere = createButton({ guild: w.guild, member: mod, channel: w.ch['en.tickets'], customId: `ticket:confirmclose:${channel.id}`, message: question.response });
  await routeInteraction(w.ctx, elsewhere);
  assert.equal(textOf(elsewhere), '❌ This button belongs to another ticket.');

  const second = await pressClose(w, mod, channel);
  const before = logEntries(w).length;
  const [one, two] = [
    createButton({ guild: w.guild, member: mod, channel, customId: `ticket:confirmclose:${channel.id}`, message: question.response }),
    createButton({ guild: w.guild, member: mod, channel, customId: `ticket:confirmclose:${channel.id}`, message: second.response }),
  ];
  await Promise.all([routeInteraction(w.ctx, one), routeInteraction(w.ctx, two)]);
  assert.equal(logEntries(w).length, before + 1, 'closed once');
  assert.equal(textOf(two), '⏳ This ticket is already being closed.');
  assert.equal(textOf(await pressClose(w, mod, channel)), '⏳ This ticket is already being closed.');
  await passTime(t, 5000);
  assert.ok(!w.guild.channels.cache.has(channel.id));
});

test('a ticket channel deleted by hand is forgotten and logged; onReady forgets tickets whose channel was deleted while offline', async (t) => {
  const w = await world(t);
  const player = memberOf(w, 'en');
  await submitForm(w, player, { lang: 'en', subject: 'lost' });
  const channel = ticketChannelOf(w, player);
  removeChannel(channel);
  await w.client.emitAsync(Events.ChannelDelete, channel);
  assert.equal(w.g.tickets.open[channel.id], undefined);
  const entry = embedOf(logEntries(w).at(-1));
  assert.deepEqual([entry.title, entry.description, field(entry, 'Subject')], ['🗑️ Ticket #0001 deleted', 'The channel was deleted without closing the ticket, so there is no transcript.', 'lost']);

  w.g.tickets.open['123456789012345678'] = { userId: player.id, number: 9, lang: 'en', createdAt: Date.now(), subject: 's' };
  tickets.onReady(w.ctx, w.guild);
  assert.deepEqual(w.g.tickets.open, {});
  assert.ok(w.logs.has('forgot 1 ticket(s)', 'info'));
});

// ============================================================================= failures

test('failures: Discord refuses the channel → friendly answer, number given back; no category → notSetUp; turned off → refused, panels removed', async (t) => {
  const w = await world(t);
  await tickets.sync(w.ctx, w.guild);
  const player = memberOf(w, 'ru');
  w.client.calls.failOn('channels.create', { code: 50013 });
  const refused = await submitForm(w, player);
  assert.equal(textOf(refused), '❌ Не получилось создать канал для тикета. Пожалуйста, сообщи об этом администрации.');
  assert.equal(w.g.tickets.next, 1, 'number given back');
  assert.ok(w.logs.has('Could not create a ticket channel', 'warn'));

  const categoryId = w.g.categories.tickets;
  delete w.g.categories.tickets;
  assert.equal(textOf(await submitForm(w, player)), '⚠️ Сервер ещё не настроен. Администратору нужно выполнить `/setup`.');
  w.g.categories.tickets = categoryId;

  w.ctx.config.tickets.enabled = false;
  assert.equal(textOf(await pressOpen(w, memberOf(w, 'en'), 'en')), '🔒 Tickets are turned off right now. Please try again later.');
  assert.equal(textOf(await submitForm(w, player)), '🔒 Сейчас тикеты отключены. Попробуй позже.');
  await tickets.sync(w.ctx, w.guild);
  assert.deepEqual([w.g.messages['panel:tickets:ru'], w.ch['ru.tickets'].messages.cache.size, w.ch['en.tickets'].messages.cache.size], [undefined, 0, 0]);
  assert.deepEqual(w.logs.of('error'), []);
});

test('category full: friendly answer, one throttled notice in the ticket log, number given back; an unexpected 50035 still fails loudly', async (t) => {
  const w = await world(t, { guildOptions: { limits: { categoryChannels: 1 } } });
  const old = addChannel(w.guild, { name: 'ticket-0000-old', parent: w.category });
  const stopLimit = enforceCategoryLimit(w.client);
  for (const member of [memberOf(w, 'ru'), memberOf(w, 'ru')]) {
    const form = await submitForm(w, member);
    assert.equal(textOf(form), '😔 Сейчас открыто слишком много тикетов. Попробуй чуть позже.');
  }
  assert.deepEqual(logEntries(w).map((m) => m.content), [
    '⚠️ New tickets cannot be opened: the tickets category already has 50 channels, the most Discord allows. Please close some old tickets.',
  ]);
  assert.equal(w.g.tickets.next, 1);
  assert.deepEqual(w.logs.of('error'), []);

  stopLimit();
  removeChannel(old);
  w.client.calls.failOn('channels.create', { error: invalidForm('name', 'Must be between 1 and 100 in length.'), times: 2 });
  const odd = createModalSubmit({ guild: w.guild, member: memberOf(w, 'ru'), channel: w.ch['ru.tickets'], customId: 'ticket:modal:ru', fields: { subject: 's', details: 'd' } });
  await assert.rejects(tickets.components.ticket(w.ctx, odd), { code: 50035 });
  assert.equal(w.g.tickets.next, 1, 'number given back');
  const routed = await submitForm(w, memberOf(w, 'ru'));
  assert.equal(textOf(routed.followUps[0]), '❌ Что-то пошло не так. Попробуйте позже.', 'the router answers with the generic error');
  assert.equal(w.logs.of('error').length, 1);
});

// ============================================================================= API-1: files posted in a ticket

test('API-1: closing keeps the files: downloaded, re-posted to the ticket log after the summary (≤ 10 files and ≤ 4 MB per message) and named in the transcript; others marked "not saved"', async (t) => {
  const w = await world(t);
  const player = memberOf(w, 'en', { username: 'reporter' });
  await submitForm(w, player, { lang: 'en' });
  const channel = ticketChannelOf(w, player);
  const url = (n) => `https://cdn.discordapp.com/attachments/${channel.id}/${n}/f?ex=1&is=2&hm=3`;
  const file = (n, name, size) => {
    w.files.set(url(n), Buffer.alloc(size, n));
    return { name, size, url: url(n) };
  };
  createMessage(channel, { author: player, content: 'two screenshots', attachments: [file(1, 'image.png', 2000), file(2, 'image.png', 3000)] });
  createMessage(channel, { author: player, content: 'the video', attachments: [{ name: 'cheater.mp4', size: 9 * MB, url: url(3) }] });
  w.files.set(url(4), new Error('HTTP 404'));
  createMessage(channel, { author: player, attachments: [{ name: 'broken.png', size: 100, url: url(4) }] });
  createMessage(channel, { author: player, content: 'clips', attachments: [file(5, 'clip1.mp4', 3 * MB), file(6, 'clip2.mp4', 3 * MB), file(7, 'clip3.mp4', 3 * MB)] });
  for (let i = 8; i <= 19; i++) createMessage(channel, { author: player, attachments: [file(i, `shot-${i}.png`, 1000)] });
  createMessage(channel, { author: player, content: 'spoiler + odd name', attachments: [file(20, 'SPOILER_secret.png', 500), file(21, 'мой скрин.png', 500)] });

  const mod = staffMember(w);
  await closeWithButton(w, mod, channel);

  assert.ok(!w.downloads.some((d) => d.url === url(3)), 'the 9 MB video is not downloaded');
  assert.ok(w.downloads.every((d) => d.maxBytes === 8 * MB && d.timeoutMs > 0 && d.timeoutMs <= 30_000));
  const posted = logEntries(w).slice(1); // [0] = "opened"
  // The summary message carries the transcript only; the attachments follow in messages of ≤ 4 MB
  // (they used to share messages of up to 8 MB with it, so one slow upload kept the ticket open).
  assert.equal(posted.length, 5, 'the summary + 4 messages of files');
  assert.deepEqual(posted[0].payload.files.map((f) => f.name), ['ticket-0001.txt']);
  for (const message of posted.slice(1)) {
    const files = message.payload.files;
    assert.ok(files.length <= 10, 'at most 10 files per message');
    assert.ok(files.reduce((n, f) => n + f.attachment.length, 0) <= 4 * MB, 'at most 4 MB per message');
  }
  assert.deepEqual(posted.slice(1).map((m) => m.payload.files.length), [3, 1, 10, 5], 'greedy packing, in order');
  assert.equal(embedOf(posted[0]).title, '🔒 Ticket #0001 closed');
  assert.equal(field(embedOf(posted[0]), 'Files'), 'saved: 19 · not saved: 2');
  assert.deepEqual(posted.slice(1).map((m) => m.content), [2, 3, 4, 5].map((n) => `📎 Ticket #0001: files, part ${n} of 5`));
  const names = posted.flatMap((m) => m.payload.files.map((f) => f.name));
  assert.deepEqual(names, [
    'ticket-0001.txt', '01-image.png', '02-image.png', '05-clip1.mp4', '06-clip2.mp4',
    '07-clip3.mp4', ...[8, 9, 10, 11, 12, 13, 14, 15, 16].map((i) => `${String(i).padStart(2, '0')}-shot-${i}.png`),
    '17-shot-17.png', '18-shot-18.png', '19-shot-19.png', 'SPOILER_20-secret.png', '21-file.png',
  ]);
  assert.ok(fileData(posted[1], '05-clip1.mp4').equals(Buffer.alloc(3 * MB, 5)), 'the downloaded bytes are posted');

  const transcript = fileData(posted[0], 'ticket-0001.txt').toString('utf8');
  for (const line of [
    'reporter: two screenshots [attachments: 01-image.png, 02-image.png]',
    'reporter: the video [attachments: cheater.mp4 (not saved: too large, 9 MB)]',
    'reporter: [attachments: broken.png (not saved: download failed)]',
    'reporter: clips [attachments: 05-clip1.mp4, 06-clip2.mp4, 07-clip3.mp4]',
    'reporter: [attachments: 19-shot-19.png]',
    'reporter: spoiler + odd name [attachments: SPOILER_20-secret.png, 21-file.png (original name: мой скрин.png)]',
  ]) {
    assert.ok(transcript.includes(line), `transcript has: ${line}`);
  }
  assert.ok(!transcript.includes('cdn.discordapp.com'), 'no links that die with the channel');
  assert.ok(w.logs.has('Could not download "broken.png" from ticket #0001: HTTP 404', 'warn'));
  await passTime(t, 5000);
  assert.ok(!w.guild.channels.cache.has(channel.id), 'closed normally');
  assert.deepEqual(w.logs.of('error'), []);
});

test('API-1: a download that turns out bigger than 8 MB, and files past 50 per ticket, are named "not saved"; the staff language is used', async (t) => {
  const w = await world(t, { config: { staffLanguage: 'ru' } });
  const player = memberOf(w, 'en', { username: 'many' });
  await submitForm(w, player, { lang: 'en' });
  const channel = ticketChannelOf(w, player);
  const url = (n) => `https://cdn.discordapp.com/attachments/x/${n}/f`;
  w.files.set(url(0), Object.assign(new Error('larger than 8388608 bytes'), { tooLarge: true }));
  createMessage(channel, { author: player, attachments: [{ name: 'liar.png', size: 10, url: url(0) }] });
  for (let i = 1; i <= 51; i++) createMessage(channel, { author: player, attachments: [{ name: `p${i}.png`, size: 10, url: url(i) }] });
  await closeWithButton(w, staffMember(w), channel);

  const posted = logEntries(w).slice(1);
  const transcript = fileData(posted[0], 'ticket-0001.txt').toString('utf8');
  assert.ok(transcript.includes('many: [вложения: liar.png (не сохранён: слишком большой, > 8 МБ)]'));
  assert.ok(transcript.includes('many: [вложения: 51-p50.png]'));
  assert.ok(transcript.includes('many: [вложения: p51.png (не сохранён: в тикете слишком много файлов)]'));
  assert.equal(field(embedOf(posted[0]), 'Файлы'), 'сохранено: 50 · не сохранено: 2');
  assert.equal(posted.flatMap((m) => m.payload.files).length, 51, 'the transcript + 50 files');
  assert.equal(posted.length, 6);
  assert.equal(posted[1].content, '📎 Тикет #0001: файлы, часть 2 из 6');
});

test('API-1: the confirmation says what is kept (en/ru); with tickets.transcriptLimit 0 it says that nothing is', async (t) => {
  const w = await world(t);
  const player = memberOf(w, 'ru');
  await submitForm(w, player);
  const channel = ticketChannelOf(w, player);
  assert.equal(
    textOf(await pressClose(w, player, channel)),
    '⚠️ Закрыть тикет? Канал будет удалён. У администрации останется копия переписки и приложенных файлов размером до 8 МБ; более крупные файлы не сохраняются.',
  );
  w.ctx.config.tickets.transcriptLimit = 0;
  assert.equal(textOf(await pressClose(w, player, channel)), '⚠️ Закрыть тикет? Канал будет удалён вместе со всей перепиской.');
  assert.equal(textOf(await pressClose(w, staffMember(w), channel)), '⚠️ Close this ticket? The channel will be deleted together with the whole conversation.');
});

// ============================================================================= ROBUST-4: no copy, no deletion

// Before: a server without a ticket-log channel could never close a ticket (with transcriptLimit > 0),
// although validateLayout only warns about a layout without one. Now the local copy is the record.
for (const [how, prepare] of [
  ['the layout has none', (w) => delete w.g.channels['staff.ticketlog']],
  ['it was deleted by hand', (w) => removeChannel(w.log)],
]) {
  test(`no ticket-log channel (${how}): the ticket is closed all the same, the copy in data/transcripts is the record; files are not downloaded; one console warning`, async (t) => {
    const w = await world(t);
    const player = memberOf(w, 'ru');
    await submitForm(w, player);
    const channel = ticketChannelOf(w, player);
    createMessage(channel, { author: player, content: 'evidence', attachments: [{ name: 'proof.png', size: 100, url: 'https://cdn.discordapp.com/x/proof.png' }] });
    prepare(w);

    const mod = staffMember(w);
    const warnedBefore = w.logs.of('warn').length;
    const outcome = await closeWithButton(w, mod, channel);
    assert.equal(textOf(outcome), '🔒 Closing the ticket…');
    assert.equal(lastContent(channel), `🔒 Тикет закрыт (<@${mod.id}>). Канал будет удалён через 5 секунд.`);
    assert.equal(player.user.dms.length, 1, 'the author is told');
    await passTime(t, 5000);
    assert.ok(!w.guild.channels.cache.has(channel.id) && !w.g.tickets.open[channel.id], 'closed and forgotten');

    const [copy, ...others] = fs.readdirSync(w.dir);
    assert.equal(others.length, 0, 'one local copy');
    const text = fs.readFileSync(path.join(w.dir, copy), 'utf8');
    assert.ok(text.includes('evidence') && text.includes('[attachments: proof.png (not saved: no ticket-log channel)]'));
    assert.deepEqual(w.downloads, [], 'nothing downloaded: there is nowhere to post it');
    const warnings = w.logs.of('warn').slice(warnedBefore);
    assert.equal(warnings.length, 1, `one warning per close:\n${warnings.join('\n')}`);
    assert.ok(warnings[0].includes('was closed without a ticket log') && warnings[0].includes(path.join(w.dir, copy)));
    assert.ok(warnings[0].includes('the files posted in the ticket were not kept'));
    assert.deepEqual(w.logs.of('error'), []);
  });
}

test('no ticket-log channel and the local copy cannot be written either: the ticket is NOT closed (nothing would be left), notice in the ticket, closer told', async (t) => {
  const w = await world(t);
  const player = memberOf(w, 'ru');
  await submitForm(w, player);
  const channel = ticketChannelOf(w, player);
  createMessage(channel, { author: player, content: 'evidence' });
  removeChannel(w.log);
  const blocker = path.join(w.dir, 'blocker');
  fs.writeFileSync(blocker, '');
  ticketIO.transcriptDir.mock.mockImplementation(() => path.join(blocker, 'transcripts'));

  const mod = staffMember(w);
  const outcome = await closeWithButton(w, mod, channel);
  assert.equal(
    textOf(outcome),
    "⚠️ The ticket was not closed: I couldn't save a copy of the conversation to the ticket log. Staff: check the ticket-log channel (or run /setup), then close the ticket again.",
  );
  assert.equal(
    lastContent(channel),
    '⚠️ Тикет не закрыт: не получилось сохранить копию переписки в лог тикетов. Администрация, проверьте канал лога тикетов (или запустите /setup) и закройте тикет ещё раз.',
  );
  assert.deepEqual(channel.messages.cache.last().pings.roles, []);
  await passTime(t, 60_000);
  assert.ok(w.guild.channels.cache.has(channel.id) && w.g.tickets.open[channel.id], 'channel and record kept');
  assert.equal(player.user.dms.length, 0, 'no "closed" DM');
  assert.ok(w.logs.has('was NOT closed: there is no ticket-log channel (staff.ticketlog), and the copy of its transcript could not be saved either', 'warn'));

  // The closing flag was cleared: once there is a log channel again, the same ticket closes.
  const newLog = addChannel(w.guild, { name: 'ticket-log' });
  w.g.channels['staff.ticketlog'] = newLog.id;
  const retry = await closeWithButton(w, mod, channel);
  assert.equal(textOf(retry), '🔒 Closing the ticket…');
  assert.ok(fileData(newLog.messages.cache.last(), 'ticket-0001.txt').toString('utf8').includes('evidence'));
  await passTime(t, 5000);
  assert.ok(!w.guild.channels.cache.has(channel.id) && !w.g.tickets.open[channel.id]);
  assert.equal(player.user.dms.length, 1);
  assert.deepEqual(w.logs.of('error'), []);
});

test('ROBUST-4: a summary refused by the ticket log keeps the ticket open (nothing else is posted); /ticket close answers the same; the next close posts ONE summary', async (t) => {
  const w = await world(t);
  const player = memberOf(w, 'en');
  await submitForm(w, player, { lang: 'en' });
  const channel = ticketChannelOf(w, player);
  for (let i = 0; i < 11; i++) createMessage(channel, { author: player, attachments: [{ name: `s${i}.png`, size: 10, url: `https://cdn.discordapp.com/x/${i}` }] });
  const mod = staffMember(w);

  const stop = w.client.calls.failOn('channel.send', { code: 50013, times: Infinity, when: (e) => e.targetId === w.log.id });
  const mark = w.client.calls.mark();
  const viaCommand = await slash(w, mod, channel, 'close');
  assert.deepEqual(viaCommand.responses.map((r) => r.type), ['reply', 'editReply']);
  assert.ok(textOf(viaCommand).startsWith('⚠️ The ticket was not closed'));
  assert.ok(lastContent(channel).startsWith('⚠️ The ticket was not closed'), 'notice in the ticket (en)');
  const tried = w.client.calls.find('channel.send', mark).filter((e) => e.targetId === w.log.id);
  assert.equal(tried.length, 1, 'only the summary was tried: no files after a refused summary');
  assert.deepEqual(tried[0].args[0].files.map((f) => f.name), ['ticket-0001.txt'], 'the summary carries the transcript, no attachments');
  stop();
  await passTime(t, 5000);
  assert.ok(w.guild.channels.cache.has(channel.id) && w.g.tickets.open[channel.id], 'kept open');
  assert.equal(player.user.dms.length, 0);

  const viaButton = await closeWithButton(w, mod, channel); // Discord works again
  assert.equal(textOf(viaButton), '🔒 Closing the ticket…');
  await passTime(t, 5000);
  assert.ok(!w.guild.channels.cache.has(channel.id));
  const posted = logEntries(w).slice(1); // [0] = "opened"
  assert.deepEqual(posted.map((m) => embedOf(m)?.title ?? m.content), [
    '🔒 Ticket #0001 closed',
    '📎 Ticket #0001: files, part 2 of 3',
    '📎 Ticket #0001: files, part 3 of 3',
  ], 'one summary, then the 11 files');
  assert.ok(fileData(posted[0], 'ticket-0001.txt').toString('utf8').includes("The ticket was not closed: I couldn't save"), 'the transcript has the notice of the first attempt');
});

test('a files message refused by the ticket log does not stop the others or the close: one note names the files it carried, a console warning, ONE summary', async (t) => {
  const w = await world(t);
  const player = memberOf(w, 'en');
  await submitForm(w, player, { lang: 'en' });
  const channel = ticketChannelOf(w, player);
  const url = (n) => `https://cdn.discordapp.com/attachments/${channel.id}/${n}/clip`;
  for (let i = 1; i <= 6; i++) {
    w.files.set(url(i), Buffer.alloc(2 * MB, i));
    createMessage(channel, { author: player, attachments: [{ name: `clip_${i}.mp4`, size: 2 * MB, url: url(i) }] });
  }
  // Two 2 MB clips per message: parts 2, 3 and 4 of 4. Part 3 is refused (a timeout, a hiccup …).
  w.client.calls.failOn('channel.send', { code: 0, message: 'Upload failed', when: (e) => e.targetId === w.log.id && e.args[0]?.content === '📎 Ticket #0001: files, part 3 of 4' });
  const outcome = await closeWithButton(w, staffMember(w), channel);
  assert.equal(textOf(outcome), '🔒 Closing the ticket…', 'the close does not wait for the files');
  assert.ok(lastContent(channel).startsWith('🔒 The ticket was closed by'));

  const posted = logEntries(w).slice(1);
  assert.deepEqual(posted.map((m) => embedOf(m)?.title ?? m.content), [
    '🔒 Ticket #0001 closed',
    '📎 Ticket #0001: files, part 2 of 4',
    '📎 Ticket #0001: files, part 4 of 4',
    '⚠️ Ticket #0001: these files could not be uploaded to the ticket log: `03-clip_3.mp4`, `04-clip_4.mp4`',
  ]);
  assert.deepEqual(posted.slice(1, 3).map((m) => m.payload.files.map((f) => f.name)), [['01-clip_1.mp4', '02-clip_2.mp4'], ['05-clip_5.mp4', '06-clip_6.mp4']], 'the batch after the failed one is posted');
  assert.deepEqual(posted.at(-1).pings, { users: [], roles: [], everyone: false, repliedUser: false });
  assert.ok(w.logs.has('[tickets] Ticket #0001 in "Plaque Rust": 2 of 6 file(s) could not be uploaded to the ticket log: 03-clip_3.mp4, 04-clip_4.mp4', 'warn'));
  assert.ok(w.logs.has('Could not post to ticketlog: Upload failed', 'warn'));

  await passTime(t, 5000);
  assert.ok(!w.guild.channels.cache.has(channel.id) && !w.g.tickets.open[channel.id], 'closed');
  assert.equal(logEntries(w).filter((m) => embedOf(m)?.title === '🔒 Ticket #0001 closed').length, 1, 'one summary');
  assert.equal(player.user.dms.length, 1);
  assert.deepEqual(w.logs.of('error'), []);
});

test('the "could not upload" note: in the staff language, and cut to one message ("… и ещё N") when many files failed; the console names them all', async (t) => {
  const w = await world(t, { config: { staffLanguage: 'ru' } });
  const player = memberOf(w, 'en');
  await submitForm(w, player, { lang: 'en' });
  const channel = ticketChannelOf(w, player);
  for (let i = 1; i <= 50; i++) createMessage(channel, { author: player, attachments: [{ name: `${'x'.repeat(70)}${i}.png`, size: 10, url: `https://cdn.discordapp.com/x/${i}` }] });
  w.client.calls.failOn('channel.send', { code: 50013, times: Infinity, when: (e) => e.targetId === w.log.id && String(e.args[0]?.content).startsWith('📎') });
  await closeWithButton(w, staffMember(w), channel);

  const note = logEntries(w).at(-1).content;
  assert.ok(note.startsWith('⚠️ Тикет #0001: эти файлы не удалось загрузить в лог тикетов: `01-xxxx'), note);
  assert.ok(note.length <= 2000, `${note.length} characters`);
  const shown = note.match(/`[^`]+`/g).length;
  const [, rest] = note.match(/ … и ещё (\d+)$/) ?? [];
  assert.ok(shown > 1 && shown + Number(rest) === 50, `${shown} named + ${rest} more`);
  const warning = w.logs.of('warn').find((line) => line.includes('could not be uploaded'));
  assert.ok(warning.includes('50 of 50 file(s)') && warning.includes(`50-${'x'.repeat(60)}.png`));
  await passTime(t, 5000);
  assert.ok(!w.guild.channels.cache.has(channel.id), 'closed all the same');
});

test('ROBUST-4: with tickets.transcriptLimit 0 nothing is lost, so a missing ticket log does not stop the closing', async (t) => {
  const w = await world(t, { config: { tickets: { transcriptLimit: 0 } } });
  const player = memberOf(w, 'en');
  await submitForm(w, player, { lang: 'en' });
  const channel = ticketChannelOf(w, player);
  removeChannel(w.log);
  await closeWithButton(w, staffMember(w), channel);
  await passTime(t, 5000);
  assert.ok(!w.guild.channels.cache.has(channel.id));
  assert.ok(w.logs.has('was closed, but nothing could be posted to the ticket log', 'warn'));
  assert.deepEqual(fs.readdirSync(w.dir), [], 'no transcript, no copy');
});

// The parts used to be up to 8 MB, the first one in the message that decides the close: the very upload
// a slow connection cannot finish. Now they are ≤ 4 MB, and only the first one decides.
test('ROBUST-4: a transcript bigger than one upload is split into parts of at most 4 MB (the first with the summary), so a long ticket can still be closed', async (t) => {
  const w = await world(t, { config: { tickets: { transcriptLimit: 5000 } } });
  const player = memberOf(w, 'en', { username: 'talker' });
  await submitForm(w, player, { lang: 'en' });
  const channel = ticketChannelOf(w, player);
  const long = 'x'.repeat(1990);
  for (let i = 0; i < 5000; i++) createMessage(channel, { author: player, content: `${i} ${long}` });
  await closeWithButton(w, staffMember(w), channel);

  const posted = logEntries(w).slice(1);
  assert.deepEqual(posted.map((m) => m.payload.files.map((f) => f.name)), [['ticket-0001-part1.txt'], ['ticket-0001-part2.txt'], ['ticket-0001-part3.txt']]);
  const parts = posted.flatMap((m) => m.payload.files);
  assert.ok(parts.every((f) => f.attachment.length <= 4 * MB));
  const whole = parts.map((f) => f.attachment.toString('utf8')).join('\n');
  const [copy] = fs.readdirSync(w.dir);
  assert.equal(whole, fs.readFileSync(path.join(w.dir, copy), 'utf8'), 'the parts add up to the whole transcript');
  assert.equal(embedOf(posted[0]).title, '🔒 Ticket #0001 closed');
  assert.deepEqual(posted.slice(1).map((m) => m.content), ['📎 Ticket #0001: files, part 2 of 3', '📎 Ticket #0001: files, part 3 of 3']);
  await passTime(t, 5000);
  assert.ok(!w.guild.channels.cache.has(channel.id));
});

// ============================================================================= a slow connection

test('slow connection: the message that decides is the summary + transcript only; the files follow, ≤ 10 and ≤ 4 MB per message (a bigger file alone); every post has its own nonce', async (t) => {
  const w = await world(t);
  const player = memberOf(w, 'en');
  await submitForm(w, player, { lang: 'en' });
  const channel = ticketChannelOf(w, player);
  const url = (n) => `https://cdn.discordapp.com/attachments/${channel.id}/${n}/f`;
  const sizes = [6 * MB, 1000, 2000, 7.5 * MB, ...Array(12).fill(300_000), 8 * MB];
  sizes.forEach((size, i) => {
    w.files.set(url(i + 1), Buffer.alloc(size, i));
    createMessage(channel, { author: player, attachments: [{ name: `f${i + 1}.bin`, size, url: url(i + 1) }] });
  });
  const mark = w.client.calls.mark();
  await closeWithButton(w, staffMember(w), channel);

  const [summary, ...rest] = logEntries(w).slice(1);
  assert.equal(embedOf(summary).title, '🔒 Ticket #0001 closed');
  assert.equal(field(embedOf(summary), 'Files'), 'saved: 17 · not saved: 0');
  assert.deepEqual(summary.payload.files.map((f) => f.name), ['ticket-0001.txt'], 'no attachments in it');
  assert.ok(fileData(summary, 'ticket-0001.txt').length < 64 * 1024, 'a small upload');
  assert.deepEqual(rest.map((m) => m.payload.files.length), [1, 2, 1, 10, 2, 1]);
  for (const message of rest) {
    const bytes = message.payload.files.reduce((n, f) => n + f.attachment.length, 0);
    assert.ok(bytes <= 4 * MB || (message.payload.files.length === 1 && bytes <= 8 * MB), `${message.content}: ${bytes} bytes`);
  }
  assert.deepEqual(rest.map((m) => m.content), [2, 3, 4, 5, 6, 7].map((n) => `📎 Ticket #0001: files, part ${n} of 7`));
  assert.deepEqual(rest.flatMap((m) => m.payload.files.map((f) => f.name)), sizes.map((_, i) => `${String(i + 1).padStart(2, '0')}-f${i + 1}.bin`), 'in posting order');

  const sends = w.client.calls.find('channel.send', mark).filter((e) => e.targetId === w.log.id);
  assert.equal(sends.length, 7);
  const nonces = sends.map((e) => e.args[0].nonce);
  assert.ok(sends.every((e) => e.args[0].enforceNonce === true));
  assert.ok(nonces.every((n) => typeof n === 'string' && n.length >= 1 && n.length <= 25), nonces.join(' '));
  assert.equal(new Set(nonces).size, 7, 'one nonce per message');
  await passTime(t, 5000);
  assert.ok(!w.guild.channels.cache.has(channel.id));
  assert.deepEqual(w.logs.of('error'), []);
});

test('a summary whose upload outlived the REST timeout but reached Discord: the ticket stays open (the bot cannot know), and closing again gets that message back (enforceNonce): no second summary', async (t) => {
  const w = await world(t);
  enforceNonces(w.log);
  const player = memberOf(w, 'en');
  await submitForm(w, player, { lang: 'en' });
  const channel = ticketChannelOf(w, player);
  createMessage(channel, { author: player, content: 'evidence', attachments: [{ name: 'a.png', size: 10, url: 'https://cdn.discordapp.com/x/a.png' }] });
  const summaries = () => logEntries(w).filter((m) => embedOf(m)?.title === '🔒 Ticket #0001 closed');
  loseResponses(w.log, { when: (options) => Boolean(options.embeds?.length) }); // the summary arrives, its answer does not

  const mod = staffMember(w);
  const mark = w.client.calls.mark();
  const first = await closeWithButton(w, mod, channel);
  assert.ok(textOf(first).startsWith('⚠️ The ticket was not closed'));
  assert.ok(w.logs.has('Could not post to ticketlog: This operation was aborted', 'warn'));
  const tries = w.client.calls.find('channel.send', mark).filter((e) => e.targetId === w.log.id);
  assert.equal(tries.length, 4, 'discord.js sent it 4 times');
  assert.equal(new Set(tries.map((e) => e.args[0].nonce)).size, 1, 'with the same nonce');
  assert.equal(summaries().length, 1, 'so Discord kept one message');
  assert.ok(w.g.tickets.open[channel.id], 'still open');

  t.mock.timers.tick(60_000); // the staff close it again a minute later
  const retry = await closeWithButton(w, mod, channel);
  assert.equal(textOf(retry), '🔒 Closing the ticket…');
  await passTime(t, 5000);
  assert.ok(!w.guild.channels.cache.has(channel.id) && !w.g.tickets.open[channel.id], 'closed');
  assert.deepEqual(logEntries(w).slice(1).map((m) => embedOf(m)?.title ?? m.content), ['🔒 Ticket #0001 closed', '📎 Ticket #0001: files, part 2 of 2'], 'one summary, then the file once');
  assert.equal(player.user.dms.length, 1);
});

test('a retry whose transcript is exactly the same reuses the local copy of the failed attempt; a different transcript gets a copy of its own', async (t) => {
  const w = await world(t);
  const player = memberOf(w, 'en');
  await submitForm(w, player, { lang: 'en' });
  const channel = ticketChannelOf(w, player);
  createMessage(channel, { author: player, content: 'please keep this' });
  const mod = staffMember(w);

  // First attempt: the summary is refused, and so is the notice in the ticket: nothing changes in the channel.
  w.client.calls.failOn('channel.send', { code: 50013, times: 2, when: (e) => e.targetId === w.log.id || e.targetId === channel.id });
  assert.ok(textOf(await closeWithButton(w, mod, channel)).startsWith('⚠️ The ticket was not closed'));
  const [copy, ...others] = fs.readdirSync(w.dir);
  assert.equal(others.length, 0);
  // Second attempt, same moderator, same minute: the same text, so the same file.
  w.client.calls.failOn('channel.send', { code: 50013, when: (e) => e.targetId === w.log.id });
  assert.ok(textOf(await closeWithButton(w, mod, channel)).startsWith('⚠️ The ticket was not closed'));
  assert.deepEqual(fs.readdirSync(w.dir), [copy], 'no second copy');

  // The notice of that attempt is in the channel now: the transcript differs and is kept as well.
  assert.ok(lastContent(channel).startsWith('⚠️ The ticket was not closed'));
  assert.equal(textOf(await closeWithButton(w, mod, channel)), '🔒 Closing the ticket…');
  const copies = fs.readdirSync(w.dir).sort();
  assert.equal(copies.length, 2);
  const newest = fs.readFileSync(path.join(w.dir, copies.find((name) => name !== copy)), 'utf8');
  assert.equal(fileData(logEntries(w).at(-1), 'ticket-0001.txt').toString('utf8'), newest, 'the posted transcript is the newest copy');
  assert.ok(newest.includes('please keep this') && newest.includes('The ticket was not closed'));
  await passTime(t, 5000);
  assert.ok(!w.guild.channels.cache.has(channel.id));
});

// ============================================================================= SEC-3: local copies

test('SEC-3: every transcript is also saved in the transcripts folder, never overwriting an older copy; a failing disk only warns', async (t) => {
  const w = await world(t);
  const player = memberOf(w, 'en');
  await submitForm(w, player, { lang: 'en', subject: 'kept' });
  const channel = ticketChannelOf(w, player);
  createMessage(channel, { author: player, content: 'please keep this' });
  w.client.calls.failOn('channel.send', { code: 0, when: (e) => e.targetId === w.log.id }); // first attempt: not posted
  await closeWithButton(w, staffMember(w), channel);
  await closeWithButton(w, staffMember(w), channel); // same second: a second file
  const copies = fs.readdirSync(w.dir).sort();
  assert.equal(copies.length, 2);
  assert.match(copies[0], /^ticket-0001_\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d\.txt$/);
  assert.equal(copies[1], copies[0].replace('.txt', '_2.txt'));
  const text = fs.readFileSync(path.join(w.dir, copies[1]), 'utf8');
  assert.ok(text.startsWith('Ticket #0001 — Plaque Rust\n') && text.includes('please keep this') && text.includes('Subject: kept'));
  assert.equal(fileData(logEntries(w).at(-1), 'ticket-0001.txt').toString('utf8'), text, 'the same text as in the ticket log');
  await passTime(t, 5000);

  // A folder that cannot be created (a file is in the way): only a warning, the ticket still closes.
  const other = memberOf(w, 'en');
  await submitForm(w, other, { lang: 'en' });
  const second = ticketChannelOf(w, other);
  const blocker = path.join(w.dir, 'blocker');
  fs.writeFileSync(blocker, '');
  ticketIO.transcriptDir.mock.mockImplementation(() => path.join(blocker, 'transcripts'));
  await closeWithButton(w, staffMember(w), second);
  await passTime(t, 5000);
  assert.ok(!w.guild.channels.cache.has(second.id));
  assert.ok(w.logs.has('Could not save a copy of the transcript of ticket #0002', 'warn'));
  assert.deepEqual(w.logs.of('error'), []);
});

test('SEC-3: the transcripts folder is <data folder>/transcripts (DATA_DIR respected)', (t) => {
  const previous = process.env.DATA_DIR;
  t.after(() => {
    if (previous === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previous;
  });
  process.env.DATA_DIR = path.join(os.tmpdir(), 'bot-data');
  assert.equal(ticketIO.transcriptDir(), path.join(os.tmpdir(), 'bot-data', 'transcripts'));
});

test('API-1: the default downloader uses fetch with a timeout and refuses files bigger than allowed', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/missing')) return new Response('nope', { status: 404 });
    if (url.endsWith('/big')) return new Response('0123456789', { headers: { 'content-length': '10' } });
    if (url.endsWith('/sneaky')) return new Response('0123456789'); // no length announced
    return new Response('abc');
  });
  const data = await ticketIO.download('https://cdn.discordapp.com/a/ok', { maxBytes: 5, timeoutMs: 1000 });
  assert.deepEqual([Buffer.isBuffer(data), data.toString()], [true, 'abc']);
  assert.ok(calls[0].options.signal instanceof AbortSignal);
  await assert.rejects(ticketIO.download('https://cdn.discordapp.com/a/missing', { maxBytes: 5, timeoutMs: 1000 }), /HTTP 404/);
  await assert.rejects(ticketIO.download('https://cdn.discordapp.com/a/big', { maxBytes: 5, timeoutMs: 1000 }), (err) => err.tooLarge === true);
  await assert.rejects(ticketIO.download('https://cdn.discordapp.com/a/sneaky', { maxBytes: 5, timeoutMs: 1000 }), (err) => err.tooLarge === true);
});

// ============================================================================= SEC-8: ticket spam

test('SEC-8: after opening a ticket a member waits 5 minutes before the next one (Discord timestamp); staff do not', async (t) => {
  const w = await world(t, { config: { tickets: { maxOpenPerUser: 3 } } });
  const player = memberOf(w, 'ru');
  const openedAt = Date.now();
  await submitForm(w, player);
  t.mock.timers.tick(60_000);

  const again = await pressOpen(w, player);
  assert.equal(again.modal, null);
  assert.equal(textOf(again), `⏳ Подожди немного: новый тикет можно будет создать <t:${Math.floor((openedAt + 5 * 60_000) / 1000)}:R>.`);
  assert.ok(textOf(await submitForm(w, player)).startsWith('⏳ Подожди немного'), 'a form opened earlier is refused too');
  assert.equal(Object.keys(w.g.tickets.open).length, 1);
  const enPlayer = memberOf(w, 'en');
  await submitForm(w, enPlayer, { lang: 'en' });
  assert.match(textOf(await pressOpen(w, enPlayer, 'en')), /^⏳ Please wait a little: you can open a new ticket <t:\d+:R>\.$/);

  t.mock.timers.tick(4 * 60_000 - 1);
  assert.equal((await pressOpen(w, player)).modal, null, 'still waiting 1 ms before the end');
  t.mock.timers.tick(1);
  assert.equal((await pressOpen(w, player)).modal?.custom_id, 'ticket:modal:ru', 'after 5 minutes: the form');

  const mod = staffMember(w);
  await submitForm(w, mod, { lang: 'en' });
  await submitForm(w, mod, { lang: 'en' });
  assert.equal(Object.values(w.g.tickets.open).filter((r) => r.userId === mod.id).length, 2, 'staff: no cooldown');
});

test('SEC-8: a ticket being closed still counts toward maxOpenPerUser until its channel is deleted', async (t) => {
  const w = await world(t);
  const player = memberOf(w, 'ru');
  await submitForm(w, player);
  const channel = ticketChannelOf(w, player);
  t.mock.timers.tick(5 * 60_000); // past the cooldown
  await closeWithButton(w, staffMember(w), channel);

  const during = await pressOpen(w, player);
  assert.equal(during.modal, null);
  assert.equal(textOf(during), '⏳ Твой прошлый тикет ещё закрывается. Попробуй снова через несколько секунд.');
  assert.equal(textOf(await submitForm(w, player)), '⏳ Твой прошлый тикет ещё закрывается. Попробуй снова через несколько секунд.');
  await passTime(t, 5000);
  assert.equal((await pressOpen(w, player)).modal?.custom_id, 'ticket:modal:ru', 'once deleted: allowed');
});

test('SEC-8: the Moderator role is pinged at most once per member every 10 minutes (the member always is)', async (t) => {
  const w = await world(t, { config: { tickets: { maxOpenPerUser: 5 } } });
  const player = memberOf(w, 'en');
  const other = memberOf(w, 'en');
  const intros = () => Object.entries(w.g.tickets.open)
    .sort(([, a], [, b]) => a.number - b.number)
    .map(([id]) => w.guild.channels.cache.get(id).messages.cache.first());
  const roleId = w.roles.moderator.id;

  await submitForm(w, player, { lang: 'en' }); // #1: ping
  t.mock.timers.tick(5 * 60_000);
  await submitForm(w, player, { lang: 'en' }); // #2: 5 min later, no ping
  await submitForm(w, other, { lang: 'en' }); // #3: another member, ping
  t.mock.timers.tick(5 * 60_000);
  await submitForm(w, player, { lang: 'en' }); // #4: 10 min after #1, ping again
  const [one, two, three, four] = intros();
  assert.deepEqual(one.pings.roles, [roleId]);
  assert.deepEqual([two.content, two.pings.roles, two.pings.users], [`<@${player.id}>`, [], [player.id]]);
  assert.deepEqual(three.pings.roles, [roleId]);
  assert.deepEqual(four.pings.roles, [roleId]);
});

test('SEC-8: /ticket close — the author confirms first (like the button), the staff close at once', async (t) => {
  const w = await world(t);
  const player = memberOf(w, 'ru');
  await submitForm(w, player);
  const channel = ticketChannelOf(w, player);

  const asked = await slash(w, player, channel, 'close');
  assert.ok(asked.ephemeral);
  assert.ok(textOf(asked).startsWith('⚠️ Закрыть тикет?'));
  assert.equal(asked.response.components[0].components[0].customId, `ticket:confirmclose:${channel.id}`);
  assert.equal(logEntries(w).length, 1, 'nothing closed yet');
  const confirmed = await confirmClose(w, player, channel, asked);
  assert.equal(textOf(confirmed), '🔒 Закрываю тикет…');
  assert.equal(player.user.dms.length, 0, 'no DM to the author who closed it');
  await passTime(t, 5000);
  assert.ok(!w.guild.channels.cache.has(channel.id));

  const other = memberOf(w, 'en');
  await submitForm(w, other, { lang: 'en', details: '   ' });
  const second = ticketChannelOf(w, other);
  assert.equal(w.g.tickets.open[second.id].number, 2, 'numbers go on after a closed ticket');
  assert.equal(field(embedOf(second.messages.cache.first()), 'Details'), '—', 'empty details → —');
  const mod = staffMember(w);
  const direct = await slash(w, mod, second, 'close');
  assert.deepEqual(direct.responses.map((r) => r.type), ['reply']);
  assert.equal(textOf(direct), '🔒 Closing the ticket…');
  assert.equal(textOf(await slash(w, mod, second, 'close')), '⏳ This ticket is already being closed.');
  assert.equal(textOf(await slash(w, other, second, 'close')), '⏳ This ticket is already being closed.');
  await passTime(t, 5000);
  assert.ok(!w.guild.channels.cache.has(second.id));
  assert.equal(other.user.dms.length, 1, 'closed by staff: DM');
});

// ============================================================================= ROBUST-1: outages

test('ROBUST-1: while Discord has not sent the server (unavailable), onReady and sync keep every ticket and panel record; once it is there, deleted ones are cleaned', async (t) => {
  const w = await world(t);
  await tickets.sync(w.ctx, w.guild);
  const player = memberOf(w, 'ru');
  await submitForm(w, player);
  const channel = ticketChannelOf(w, player);
  const before = structuredClone({ open: w.g.tickets.open, messages: w.g.messages });

  const stub = unavailableGuild(w.guild);
  const mark = w.client.calls.mark();
  tickets.onReady(w.ctx, stub);
  await tickets.sync(w.ctx, stub);
  assert.deepEqual({ open: w.g.tickets.open, messages: w.g.messages }, before, 'nothing forgotten');
  assert.equal(w.client.calls.since(mark).length, 0, 'nothing sent');
  assert.ok(!w.logs.has('is missing (run /setup)'), 'no false "missing" warning');

  w.ctx.config.tickets.enabled = false; // even a sync that would remove the panels keeps them
  await tickets.sync(w.ctx, stub);
  assert.deepEqual(w.g.messages, before.messages);
  w.ctx.config.tickets.enabled = true;

  // The server arrives: the ticket channel really was deleted meanwhile.
  removeChannel(channel);
  tickets.onReady(w.ctx, w.guild);
  assert.deepEqual(w.g.tickets.open, {});
  await tickets.sync(w.ctx, w.guild);
  assert.deepEqual(Object.keys(w.g.messages).sort(), ['panel:tickets:en', 'panel:tickets:ru']);
  assert.equal(w.ch['ru.tickets'].messages.cache.size, 1, 'no second panel');
});

test('the shipped module: /ticket is guild-only with Russian descriptions; no deprecated ephemeral option is used', async (t) => {
  const json = command.toJSON();
  assert.equal(json.name, 'ticket');
  assert.deepEqual(json.contexts, [0]);
  assert.ok(json.description_localizations.ru);
  for (const sub of json.options) assert.ok(sub.description_localizations.ru && sub.description.length <= 100);

  const w = await world(t);
  const player = memberOf(w, 'en');
  const open = await pressOpen(w, player, 'en');
  const form = await submitForm(w, player, { lang: 'en' });
  const question = await pressClose(w, player, ticketChannelOf(w, player));
  for (const i of [open, form, question]) assert.deepEqual(i.deprecations, []);
  assert.equal(question.responses[0].payload.flags, MessageFlags.Ephemeral);
});
