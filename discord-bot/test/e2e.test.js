// End to end: the journey a server owner follows from README.md, on a fresh Discord server (Discord's own
// #general / 🔊 General and their two categories), on the offline fake Discord (test/helpers/fake-discord.js).
// Wired like src/bot.js: every feature module (src/features/index.js), their init() listeners on a client
// that emits gateway events, interactions through the router, ctx.syncAll over all modules, the bot's
// start-up (commands + onReady) before the first /setup. Real config/layout/content/assets, a temporary
// store, a temporary transcript folder, mock timers (setTimeout + Date) for every delay: the 60 s of
// /setup clean, the 30 s language wait, the 5 s ticket deletion, the 6 s automod notice.
//
// One server, one clock: the seven steps run in order, each on what the previous ones left behind.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ButtonStyle, ChannelType, Events, MessageFlags, PermissionFlagsBits as P } from 'discord.js';
import { MODULES } from '../src/features/index.js';
import setup from '../src/features/setup.js';
import moderation from '../src/features/moderation/index.js';
import { ticketIO } from '../src/features/tickets.js';
import wipe from '../src/features/wipe.js';
import { COOLDOWN_MS } from '../src/features/language.js';
import { resolveAsset } from '../src/core/assets.js';
import {
  createButton,
  createChatInput,
  createFakeClient,
  createFakeGuild,
  createMember,
  createMessage,
  createModalSubmit,
  flushAsync,
  makeTestContext,
  routeInteraction,
  setMemberRoles,
  textOf,
  visibleChannels,
} from './helpers/fake-discord.js';

const STORE = 'https://plaquerust.xyz/'; // config.links.store / links.site (shipped)
const IP = '45.10.20.30:28015';
const PROMO = 'PLAQUE-WIPE-50';
/** A server the bot is not in: invites to it are foreign. */
const OTHER_GUILD = '222222222222222222';
const NO_PINGS = { users: [], roles: [], everyone: false, repliedUser: false };

// ============================================================================= the world

/** Let the gateway events of the last requests reach every listener, and whatever those start finish. */
const settle = () => flushAsync(40);

/** A fresh server, the bot invited (Administrator) and started: README steps 4-6. */
async function openServer(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const client = createFakeClient({ events: true });
  const env = await makeTestContext({ t, client, modules: MODULES, init: true });
  const guild = createFakeGuild({ client, name: 'Plaque Rust' });
  // data/transcripts/ → a temporary folder (nothing is written into the repository); no CDN downloads.
  const transcripts = fs.mkdtempSync(path.join(os.tmpdir(), 'dbot-e2e-transcripts-'));
  t.after(() => fs.rmSync(transcripts, { recursive: true, force: true }));
  t.mock.method(ticketIO, 'transcriptDir', () => transcripts);
  t.mock.method(ticketIO, 'download', async (url) => Buffer.from(`file at ${url}`));

  // src/bot.js prepareGuild(): slash commands registered, then every module's onReady.
  const commands = MODULES.flatMap((m) => (m.commands ?? []).map((c) => c.toJSON()));
  await guild.commands.set(commands);
  for (const m of MODULES) await m.onReady?.(env.ctx, guild);
  await settle();
  return { ...env, clock: t.mock.timers, guild, owner: guild.fake.owner, g: env.store.guild(guild.id), transcripts, commands };
}

/** Time passes: due timers run, then what they started finishes. */
async function later(w, ms) {
  w.clock.tick(ms);
  await settle();
}

const command = (module, name) => module.commands.find((c) => c.toJSON().name === name);
const ch = (w, key) => w.ctx.channel(w.guild, key);
const roleOf = (w, key) => w.ctx.role(w.guild, key);
const messagesIn = (channel) => [...channel.messages.cache.values()];
/** The member's roles without @everyone, as sorted ids. */
const roleIds = (member) => member.roles.cache.filter((r) => r.id !== member.guild.id).map((r) => r.id).sort();
/** Layout keys (or #name) of the channels `member` can see: Discord's permission algorithm on the real overwrites. */
const seenBy = (w, member) => visibleChannels(w.guild, member).map((c) => w.ctx.channelKeyOf(w.guild, c.id) ?? `#${c.name}`).sort();
/** Layout keys of the plan channels matching `filter` (called with the key and the plan entry), sorted. */
const planKeys = (w, filter) => w.ctx.plan.channels.filter((c) => filter(c.key, c)).map((c) => c.key).sort();
const canSee = (channel, member) => channel.permissionsFor(member).has(P.ViewChannel);
const canWrite = (channel, member) => channel.permissionsFor(member).has(P.ViewChannel | P.SendMessages);
const attachmentsOf = (message) => [...message.attachments.values()].map((a) => [a.name, a.path]);
/** Bot messages sent to `channel` since `mark` (successful requests only). */
const sentTo = (w, channel, mark = 0) =>
  w.client.calls
    .find('channel.send', mark)
    .filter((e) => !e.error && e.targetId === channel.id)
    .map((e) => e.result);
const embedTitles = (messages) => messages.map((m) => m.embeds[0]?.title ?? null);

/** A slash command as Discord delivers it (option checks from the real builder), routed like src/bot.js. */
async function slash(w, member, channel, builder, options = {}, { locale = 'en-US', subcommand } = {}) {
  const interaction = createChatInput({ guild: w.guild, member, channel, command: builder, options, subcommand, locale });
  await routeInteraction(w.ctx, interaction);
  await settle();
  return interaction;
}

/** `member` presses the button `customId` on `message` (in the message's channel unless `channel` is given). */
async function click(w, member, customId, { message, channel, locale = 'en-US' } = {}) {
  const interaction = createButton({ guild: w.guild, member, channel: channel ?? message?.channel, customId, message, locale });
  await routeInteraction(w.ctx, interaction);
  await settle();
  return interaction;
}

/** A new account joins the server (the gateway's guildMemberAdd). */
async function join(w, username) {
  const member = createMember(w.guild, { username });
  await w.client.emitAsync(Events.GuildMemberAdd, member);
  await settle();
  return member;
}

/**
 * `member` writes `content` (and uploads `attachments`) in `channel` — Discord lets them: checked first —
 * delivered like the gateway does.
 */
async function say(w, member, channel, content, { attachments = [] } = {}) {
  assert.ok(canWrite(channel, member), `${member.user.tag} may write in #${channel.name}`);
  if (attachments.length) assert.ok(channel.permissionsFor(member).has(P.AttachFiles), `${member.user.tag} may upload in #${channel.name}`);
  const message = createMessage(channel, { author: member, content, attachments });
  await w.client.emitAsync(Events.MessageCreate, message);
  await settle();
  return message;
}

/** The language panel message in the server-selection channel (its store record). */
function languagePanel(w) {
  const record = w.g.messages['panel:language'];
  assert.ok(record, 'the language panel was posted');
  return ch(w, 'gate.language').messages.cache.get(record.messageIds[0]);
}

/** `member` presses 🇷🇺 / 🇬🇧 on the panel. */
async function pickLanguage(w, member, lang, { locale = 'en-US' } = {}) {
  const mark = w.client.calls.mark();
  const interaction = await click(w, member, `lang:set:${lang}`, { message: languagePanel(w), locale });
  return { interaction, text: textOf(interaction), roleRequests: w.client.calls.ofKind('member', mark) };
}

/**
 * After a language step, whatever happened: the member holds exactly `lang` (an admin fixes it by hand
 * otherwise), so a failure in one step does not spill into the later ones.
 */
function keepLanguage(w, member, lang) {
  if (member && roleIds(member).join() !== roleOf(w, lang)?.id) setMemberRoles(member, [roleOf(w, lang)].filter(Boolean));
}

const doneText = (w, lang) =>
  lang === 'ru'
    ? '✅ Готово! Твой язык: 🇷🇺 **Русский**\nКаналы сервера теперь открыты, загляни сюда:\n' +
      `📕 <#${ch(w, 'ru.rules').id}> · 📣 <#${ch(w, 'ru.info').id}> · 💬 <#${ch(w, 'ru.chat').id}>`
    : '✅ Done! Your language: 🇬🇧 **English**\nThe server channels are open now. Take a look around:\n' +
      `📕 <#${ch(w, 'en.rules').id}> · 📣 <#${ch(w, 'en.info').id}> · 💬 <#${ch(w, 'en.chat').id}>`;

/** What a member of `lang` must see: the language selector and their own section, nothing else. */
const sectionOf = (w, lang) => planKeys(w, (key) => key === 'gate.language' || key.startsWith(`${lang}.`));

/** The info post of `lang` (content/channels/<lang>/info.md): its messages, in order. */
function infoPost(w, lang) {
  const record = w.g.messages[`content:${lang}.info`];
  assert.ok(record, `${lang}.info was posted`);
  assert.equal(record.channelId, ch(w, `${lang}.info`).id);
  return record.messageIds.map((id) => ch(w, `${lang}.info`).messages.cache.get(id));
}

/** The one welcome of `member` in `<lang>.welcome`: pings only them, embed from welcome.<lang>.md, backpack thumbnail. */
function assertWelcome(w, member, lang, message) {
  assert.equal(message.author.id, w.client.user.id);
  assert.equal(message.content, `<@${member.id}>`);
  assert.deepEqual(message.pings, { ...NO_PINGS, users: [member.id] }, 'only the new member is notified');
  const [embed, ...more] = message.embeds;
  assert.equal(more.length, 0);
  const plaque = `<:plaque:${w.g.emojis.plaque.id}>`;
  const first =
    lang === 'ru'
      ? `Добро пожаловать ˚₊‧\nʕ•ᴥ•ʔ ˚₊‧ Привет, <@${member.id}>! Рады видеть тебя на ${plaque} **Plaque Rust** 🏕️\n`
      : `Welcome ˚₊‧\nʕ•ᴥ•ʔ ˚₊‧ Welcome <@${member.id}> to ${plaque} **Plaque Rust**! 🏕️\n`;
  assert.ok(embed.description.startsWith(first), embed.description);
  for (const key of ['rules', 'info', 'chat', 'teammates']) {
    assert.ok(embed.description.includes(`・˚₊ <#${ch(w, `${lang}.${key}`).id}>`), `links ${lang}.${key}`);
  }
  assert.ok(!/<!--|\{\w+(:[^{}\s]+)?\}/.test(embed.description), 'no comment or placeholder left');
  assert.equal(embed.thumbnail.url, 'attachment://welcome-thumb.png', 'the backpack mascot in the corner');
  assert.equal(embed.image.url, 'attachment://welcome.png');
  assert.deepEqual(attachmentsOf(message), [
    ['welcome-thumb.png', resolveAsset('backpack', lang)],
    ['welcome.png', resolveAsset('welcome', lang)],
  ]);
  assert.ok(resolveAsset('backpack', lang)?.endsWith('backpack.png'));
  assert.equal(embed.author.name, 'Plaque Rust');
}

/** The info post: social links with only the links that are set, the Discord invite, the banner below. */
function assertInfoPost(w, lang) {
  const [text, banner, ...more] = infoPost(w, lang);
  assert.equal(more.length, 0, 'two messages: the text, then the banner');
  const store = lang === 'ru' ? 'Магазин' : 'Store';
  const site = lang === 'ru' ? 'Сайт' : 'Website';
  assert.match(text.content, new RegExp(`^${store}: <${STORE.replace(/[./]/g, '\\$&')}> <:store:\\d+>$`, 'm'));
  assert.match(text.content, new RegExp(`^${site}: <${STORE.replace(/[./]/g, '\\$&')}> 🌐$`, 'm'));
  assert.ok(text.content.includes(`Discord: https://discord.gg/${w.g.invite} 💬`), 'the invite /setup created, as a server card');
  // vk, tiktok and siteMirror are '' in the shipped config: their whole lines are hidden.
  for (const hidden of lang === 'ru' ? ['ВКонтакте', 'TikTok', 'зеркало'] : ['VKontakte', 'TikTok', 'mirror']) {
    assert.ok(!text.content.includes(hidden), `${hidden}: hidden (empty link)`);
  }
  assert.ok(!/\{|\}|<!--/.test(text.content), `no placeholder or comment left:\n${text.content}`);
  assert.deepEqual(text.pings, NO_PINGS);
  assert.deepEqual(attachmentsOf(banner), [['banner.png', resolveAsset('banner', lang)]]);
}

// ============================================================================= the journey

test('the owner journey from README.md on a fresh server: build, clean up, languages, tickets, /wipe, moderation, /setup again', async (t) => {
  const w = await openServer(t);
  const { guild, owner, ctx } = w;
  const people = {};

  await t.test('1. /setup clean:true in #general lists Discord\'s 4 default channels; Delete removes them (#general a minute later); a newcomer sees only the language selector: wide banner + two buttons', async () => {
    const { general, textCategory, voiceCategory, generalVoice } = guild.fake;
    // README "Commands": every command of the table is registered when the bot starts (guild commands).
    assert.deepEqual(
      w.commands.map((c) => c.name).sort(),
      ['ban', 'case', 'clearwarns', 'delwarn', 'kick', 'lock', 'modlogs', 'mute', 'nick', 'purge', 'refresh', 'say', 'serverinfo', 'setup', 'slowmode', 'softban', 'ticket', 'unban', 'unlock', 'unmute', 'userinfo', 'warn', 'warnings', 'wipe'],
    );
    const before = visibleChannels(guild, createMember(guild, { username: 'early_bird' }));
    assert.deepEqual(before.map((c) => c.name).sort(), ['General', 'general'], 'a fresh server: everyone sees #general / General');

    const run = await slash(w, owner, general, setup.commands[0], { clean: true });
    assert.ok(ctx.isSetUp(guild), `/setup finished: ${textOf(run)}`);
    const report = run.response;
    assert.ok(report.flags.has(MessageFlags.Ephemeral), 'only the owner sees the report');
    assert.equal(report.embeds[0].title, '✅ Server setup complete', textOf(run));
    const list = report.embeds[0].fields.find((f) => f.name.startsWith('🗑️'));
    assert.equal(list.name, '🗑️ To delete after confirmation (4)');
    assert.equal(list.value, '📁 **Text Channels** *(whole category)*: #general\n📁 **Voice Channels** *(whole category)*: 🔊 General');
    const buttons = report.components.flatMap((row) => row.components);
    assert.deepEqual(
      buttons.map((b) => [b.label, b.style]),
      [
        ['Delete 4 channels', ButtonStyle.Danger],
        ['Cancel', ButtonStyle.Secondary],
      ],
    );
    for (const c of [general, textCategory, voiceCategory, generalVoice]) assert.ok(guild.channels.cache.has(c.id), `${c.name}: nothing deleted before the click`);
    const staffCopy = messagesIn(ch(w, 'staff.chat')).at(-1);
    assert.equal(staffCopy.embeds[0].fields.find((f) => f.name.startsWith('🗑️'))?.value, list.value, 'the staff chat gets the list…');
    assert.equal(staffCopy.components.length, 0, '…without buttons');

    const mark = w.client.calls.mark();
    const del = await click(w, owner, buttons[0].customId, { message: report });
    assert.equal(del.responses[0].type, 'update', 'answered at once');
    assert.deepEqual(
      w.client.calls.find('channel.delete', mark).map((e) => [e.target, Boolean(e.error)]),
      [
        ['General', false],
        ['Text Channels', false],
        ['Voice Channels', false],
      ],
      'the voice channel, then the categories; the channel of the click waits',
    );
    assert.match(report.content, /^🗑️ Deleted \(3\): /);
    assert.ok(report.content.includes('🕐 This channel is not part of the layout and will be deleted in 1 minute.'), report.content);
    assert.equal(report.components.length, 0, 'the buttons are gone');
    assert.match(messagesIn(ch(w, 'staff.chat')).at(-1).content, /^🧹 `\/setup clean:true` confirmed by owner\.\n🗑️ Deleted \(3\): /);

    await later(w, 59_000);
    assert.ok(guild.channels.cache.has(general.id), '#general: still there after 59 s');
    await later(w, 1_000);
    assert.ok(!guild.channels.cache.has(general.id), '#general: deleted a minute after the click');
    assert.equal(w.client.calls.find('channel.delete', mark).filter((e) => !e.error).length, 4);
    assert.ok(!w.logs.has(/could not delete/i), w.logs.of('warn').join('\n'));
    // Exactly what the layout says is left, nothing else.
    const unmanaged = [...guild.channels.cache.values()].filter((c) => !ctx.channelKeyOf(guild, c.id) && !Object.values(w.g.categories).includes(c.id));
    assert.deepEqual(unmanaged.map((c) => c.name), []);

    assert.deepEqual(seenBy(w, owner), planKeys(w, () => true), 'the owner sees every channel of the layout, both languages and admin-only ones');

    const newcomer = await join(w, 'newcomer');
    assert.deepEqual(seenBy(w, newcomer), ['gate.language'], 'a newcomer sees ONLY the language selector');
    const gate = ch(w, 'gate.language');
    const perms = gate.permissionsFor(newcomer);
    assert.ok(perms.has(P.ViewChannel | P.ReadMessageHistory), 'can read the panel');
    assert.ok(!perms.has(P.SendMessages) && !perms.has(P.AddReactions), 'cannot write or react there');

    const panel = languagePanel(w);
    assert.deepEqual(messagesIn(gate), [panel], 'the panel is the only message there');
    assert.equal(panel.embeds.length, 2, 'banner + text');
    assert.equal(panel.embeds[0].image.url, 'attachment://banner.png');
    assert.deepEqual(attachmentsOf(panel), [['banner.png', resolveAsset('banner-wide')]], 'the WIDE banner (language.panelImage)');
    assert.equal(panel.embeds[1].title, '🌍 Выбор языка • Language selection');
    assert.deepEqual(
      panel.components.map((row) => row.components.map((b) => [b.customId, b.emoji?.name, b.label])),
      [
        [
          ['lang:set:ru', '🇷🇺', 'Русский'],
          ['lang:set:en', '🇬🇧', 'English'],
        ],
      ],
      'one row, two buttons',
    );
    assert.deepEqual(panel.pings, NO_PINGS);
  });

  await t.test('2. a newcomer presses 🇷🇺: exactly the RU role, only the RU section, ONE welcome in ru.welcome with the backpack; the RU info post has the store link and hides the empty links', async (st) => {
    const ru = await join(w, 'vasya_ru');
    people.ru = ru;
    st.after(() => keepLanguage(w, ru, 'ru'));
    const r = await pickLanguage(w, ru, 'ru', { locale: 'en-US' });
    assert.deepEqual(roleIds(ru), [roleOf(w, 'ru').id], 'exactly the RU role');
    assert.deepEqual(r.roleRequests.map((e) => e.op), ['member.edit'], 'one request');
    assert.equal(r.interaction.ephemeral, true);
    assert.equal(r.text, doneText(w, 'ru'), 'in Russian, whatever the Discord client language');

    assert.deepEqual(seenBy(w, ru), sectionOf(w, 'ru'), 'the selector + the whole RU section, nothing else');
    const welcomes = messagesIn(ch(w, 'ru.welcome'));
    assert.equal(welcomes.length, 1, 'ONE welcome');
    assertWelcome(w, ru, 'ru', welcomes[0]);
    assert.equal(messagesIn(ch(w, 'en.welcome')).length, 0);

    assert.ok(canSee(ch(w, 'ru.info'), ru) && ch(w, 'ru.info').permissionsFor(ru).has(P.ReadMessageHistory));
    assertInfoPost(w, 'ru');
  });

  await t.test('3. an EN member: the same in English; neither ever sees the other section; switching within 30 s is refused, after 30 s it switches cleanly (and back)', async (st) => {
    const en = await join(w, 'john_en');
    people.en = en;
    st.after(() => keepLanguage(w, en, 'en'));
    const r = await pickLanguage(w, en, 'en', { locale: 'ru' });
    assert.deepEqual(roleIds(en), [roleOf(w, 'en').id], 'exactly the EN role');
    assert.equal(r.text, doneText(w, 'en'), 'in English, whatever the Discord client language');
    assert.deepEqual(seenBy(w, en), sectionOf(w, 'en'));
    const enWelcomes = messagesIn(ch(w, 'en.welcome'));
    assert.equal(enWelcomes.length, 1);
    assertWelcome(w, en, 'en', enWelcomes[0]);
    assert.equal(messagesIn(ch(w, 'ru.welcome')).length, 1, 'no welcome for the EN member in Russian');
    assertInfoPost(w, 'en');

    const { ru } = people;
    for (const c of guild.channels.cache.values()) {
      const key = ctx.channelKeyOf(guild, c.id) ?? Object.entries(w.g.categories).find(([, id]) => id === c.id)?.[0] ?? '';
      if (key.startsWith('ru.')) assert.ok(!canSee(c, en), `EN member cannot see ${key}`);
      if (key.startsWith('en.')) assert.ok(!canSee(c, ru), `RU member cannot see ${key}`);
    }

    const tooSoon = await pickLanguage(w, en, 'ru');
    assert.equal(tooSoon.text, '⏳ Не так быстро! Сменить язык снова можно через 30 сек.', 'refused, in the language pressed');
    assert.equal(tooSoon.interaction.ephemeral, true);
    assert.deepEqual(tooSoon.roleRequests, []);
    assert.deepEqual(roleIds(en), [roleOf(w, 'en').id]);

    await later(w, COOLDOWN_MS - 1000);
    assert.match((await pickLanguage(w, en, 'ru')).text, /через 1 сек\.$/);
    await later(w, 1000);
    const switched = await pickLanguage(w, en, 'ru');
    assert.equal(switched.text, doneText(w, 'ru'));
    assert.deepEqual(switched.roleRequests.map((e) => e.op), ['member.edit'], 'one request: never two languages at once');
    assert.deepEqual(roleIds(en), [roleOf(w, 'ru').id], 'the RU role only');
    assert.deepEqual(seenBy(w, en), sectionOf(w, 'ru'), 'the RU section only');
    assert.equal(messagesIn(ch(w, 'ru.welcome')).length, 2, 'welcomed in Russian once');
    assertWelcome(w, en, 'ru', messagesIn(ch(w, 'ru.welcome'))[1]);

    await later(w, COOLDOWN_MS);
    const back = await pickLanguage(w, en, 'en');
    assert.equal(back.text, doneText(w, 'en'));
    assert.deepEqual(roleIds(en), [roleOf(w, 'en').id]);
    assert.deepEqual(seenBy(w, en), sectionOf(w, 'en'));
    assert.equal(messagesIn(ch(w, 'en.welcome')).length, 1, 'not welcomed twice in English');
    assert.deepEqual(w.g.welcomed[en.id], ['en', 'ru']);

    const serverLog = messagesIn(ch(w, 'staff.serverlog')).map((m) => [m.embeds[0]?.title, m.embeds[0]?.description]);
    for (const m of [ru, en]) {
      assert.ok(serverLog.some(([title, text]) => title === '📥 Member joined' && text === `<@${m.id}> \`${m.user.tag}\``), `${m.user.tag}: join logged`);
    }
    assert.deepEqual(
      serverLog.filter(([title]) => title !== '📥 Member joined'),
      [],
      'the language picks and switches are not logged ("👤 Member updated" never appears)',
    );
  });

  await t.test('4. the RU member opens a ticket (panel → form) → a private channel for them + the moderators, not for an EN member; staff closes it → transcript in staff.ticketlog', async () => {
    const { ru, en } = people;
    // README step 7.4: the owner gives a staff member the Moderator role; like everyone they picked a language.
    const mod = createMember(guild, { username: 'mod_ru', roles: [roleOf(w, 'moderator'), roleOf(w, 'ru')] });
    const otherRu = createMember(guild, { username: 'petya_ru', roles: [roleOf(w, 'ru')] });
    people.mod = mod;
    assert.deepEqual(
      seenBy(w, mod),
      planKeys(w, (key, c) => key === 'gate.language' || key.startsWith('ru.') || (key.startsWith('staff.') && !c.adminOnly)),
      'a moderator: their language section + the staff area, not the other language, not the admin-only channels',
    );

    const ticketsChannel = ch(w, 'ru.tickets');
    const panel = messagesIn(ticketsChannel).find((m) => m.author.id === w.client.user.id && m.components.length);
    assert.ok(panel, 'the ticket panel is in ru.tickets');
    assert.ok(canSee(ticketsChannel, ru) && !canWrite(ticketsChannel, ru), 'members read the panel but cannot write there');
    assert.equal(panel.embeds[0].title, '📩 Поддержка • Тикеты');
    const open = await click(w, ru, 'ticket:open:ru', { message: panel });
    assert.equal(open.modal?.custom_id, 'ticket:modal:ru', 'the form');

    const form = createModalSubmit({
      guild,
      member: ru,
      channel: ticketsChannel,
      customId: 'ticket:modal:ru',
      fields: { subject: 'Не могу зайти на сервер', details: 'Пишет «Disconnected» сразу после загрузки.' },
      message: panel,
    });
    await routeInteraction(ctx, form);
    await settle();
    const [ticketId, ...others] = Object.keys(w.g.tickets.open);
    assert.equal(others.length, 0, 'one ticket');
    const ticket = guild.channels.cache.get(ticketId);
    assert.equal(ticket.name, 'ticket-0001-vasya-ru');
    assert.equal(ticket.parentId, ctx.category(guild, 'tickets').id);
    assert.equal(textOf(form), `✅ Тикет создан: <#${ticket.id}>\nАдминистрация ответит тебе там.`);
    assert.ok(form.ephemeral, 'a private link to the ticket');
    assert.ok(canWrite(ticket, ru), 'the author can see and write');
    assert.ok(canWrite(ticket, mod), 'the moderators too');
    assert.ok(!canSee(ticket, en), 'an EN member cannot see it');
    assert.ok(!canSee(ticket, otherRu), 'nor another RU member');
    assert.ok(!canSee(ticket, createMember(guild, { username: 'visitor' })), 'nor a newcomer');
    const intro = messagesIn(ticket)[0];
    assert.equal(intro.content, `<@${ru.id}> <@&${roleOf(w, 'moderator').id}>`);
    assert.deepEqual(intro.pings, { ...NO_PINGS, users: [ru.id], roles: [roleOf(w, 'moderator').id] }, 'the author and the moderators are notified');
    assert.deepEqual(embedTitles(messagesIn(ch(w, 'staff.ticketlog'))), ['🎫 Ticket #0001 opened']);

    const screenshot = { name: 'error screen.png', size: 245_760, url: 'https://cdn.discordapp.com/attachments/e2e/error%20screen.png' };
    await say(w, ru, ticket, 'Привет! После загрузки сразу вылетает.', { attachments: [screenshot] });
    await say(w, mod, ticket, 'Сейчас посмотрим, попробуй перезапустить Steam.');

    const close = await click(w, mod, 'ticket:close', { message: intro, channel: ticket });
    const confirmId = close.response.components[0].components[0].customId;
    assert.equal(confirmId, `ticket:confirmclose:${ticket.id}`);
    await click(w, mod, confirmId, { message: close.response, channel: ticket });

    const log = messagesIn(ch(w, 'staff.ticketlog'));
    assert.deepEqual(embedTitles(log), ['🎫 Ticket #0001 opened', '🔒 Ticket #0001 closed', null], 'in the staff language');
    const [, closed, files] = log;
    assert.deepEqual([...closed.attachments.values()].map((a) => a.name), ['ticket-0001.txt'], 'the summary with the transcript');
    assert.equal(files.content, '📎 Ticket #0001: files, part 2 of 2', 'then the screenshot, in a message of its own');
    assert.deepEqual([...files.attachments.values()].map((a) => a.name), ['01-error_screen.png']);
    assert.equal(files.payload.files[0].attachment.toString(), `file at ${screenshot.url}`, 'the file itself, downloaded before the channel goes');
    const transcript = closed.payload.files.find((f) => f.name === 'ticket-0001.txt').attachment.toString('utf8');
    assert.match(transcript, /^Ticket #0001 — Plaque Rust\nMember: vasya_ru \(\d+\)\nSubject: Не могу зайти на сервер\n/);
    assert.match(transcript, /\] vasya_ru: Привет! После загрузки сразу вылетает\. \[attachments: 01-error_screen\.png \(original name: error screen\.png\)\]\n/);
    assert.match(transcript, /\] mod_ru: Сейчас посмотрим, попробуй перезапустить Steam\.\n/);
    assert.match(transcript, /Closed: .* by mod_ru \(\d+\)/);
    const copies = fs.readdirSync(w.transcripts);
    assert.equal(copies.length, 1, 'a copy in data/transcripts/');
    assert.equal(fs.readFileSync(path.join(w.transcripts, copies[0]), 'utf8'), transcript);

    assert.ok(guild.channels.cache.has(ticket.id), 'the channel stays a few seconds, with a notice');
    await later(w, 5000);
    assert.ok(!guild.channels.cache.has(ticket.id), 'deleted 5 s later');
    assert.deepEqual(w.g.tickets.open, {});
    assert.equal(embedTitles(messagesIn(ch(w, 'staff.ticketlog'))).length, 3, 'the deletion is not logged as a ticket deleted by hand');
    const dm = ru.user.dms.at(-1);
    assert.match(dm.content, /^🔒 Твой тикет #0001 на сервере \*\*Plaque Rust\*\* закрыт\./, 'the author is told, in Russian');

    // README: "A member can open a new ticket at most every 5 minutes."
    const tooSoon = await click(w, ru, 'ticket:open:ru', { message: panel });
    assert.equal(tooSoon.modal, null, 'no form yet');
    assert.match(textOf(tooSoon), /^⏳ Подожди немного: новый тикет можно будет создать <t:\d+:R>\.$/);
    assert.ok(tooSoon.ephemeral);
    await later(w, 5 * 60 * 1000);
    const again = await click(w, ru, 'ticket:open:ru', { message: panel });
    assert.equal(again.modal?.custom_id, 'ticket:modal:ru', 'five minutes after opening the last one: the form again');
  });

  await t.test('5. the admin runs /wipe promocode + server_ip → preview → Post → one announcement in ru.wipe and one in en.wipe pinging @everyone, with promocode, IP, store and Discord links; members cannot write there', async () => {
    const staffCommands = ch(w, 'staff.commands');
    const mark = w.client.calls.mark();
    const run = await slash(w, owner, staffCommands, wipe.commands[0], { promocode: PROMO, server_ip: IP });
    assert.deepEqual(run.responses.map((r) => r.type), ['deferReply', 'editReply']);
    const preview = run.response;
    assert.ok(preview.flags.has(MessageFlags.Ephemeral));
    assert.deepEqual(preview.pings, NO_PINGS, 'the preview pings nobody');
    assert.deepEqual(sentTo(w, ch(w, 'ru.wipe'), mark).concat(sentTo(w, ch(w, 'en.wipe'), mark)), [], 'nothing posted before Post');
    const [post, cancel] = preview.components[0].components;
    assert.deepEqual([post.label, cancel.label], ['Post', 'Cancel']);

    await click(w, owner, post.customId, { message: preview });
    assert.match(preview.content, /^✅ Wipe announcement posted:\n/);
    for (const lang of ['ru', 'en']) {
      const channel = ch(w, `${lang}.wipe`);
      const [announcement, ...more] = messagesIn(channel);
      assert.equal(more.length, 0, `one announcement in ${lang}.wipe`);
      assert.equal(channel.type, ChannelType.GuildAnnouncement);
      assert.equal(announcement.content, '@everyone');
      assert.equal(announcement.pings.everyone, true, 'pings everyone who can see the channel');
      const embed = announcement.embeds[0];
      assert.equal(embed.title, lang === 'ru' ? '☢️ ВАЙП! ☢️' : '☢️ WIPE! ☢️');
      for (const needle of [`\`${PROMO}\``, `\`connect ${IP}\``, STORE, `https://discord.gg/${w.g.invite}`]) {
        assert.ok(embed.description.includes(needle), `${lang}: ${needle}`);
      }
      assert.ok(!/\{\w+\}/.test(embed.description), 'no placeholder left');
      assert.equal(embed.image.url, 'attachment://wipe.png');
      assert.ok(announcement.flags.has(MessageFlags.Crossposted), 'published to following servers');
    }
    const { ru, en, mod } = people;
    assert.ok(canSee(ch(w, 'ru.wipe'), ru) && !canSee(ch(w, 'en.wipe'), ru), 'each member sees their own wipe channel');
    for (const [member, key] of [
      [ru, 'ru.wipe'],
      [en, 'en.wipe'],
      [mod, 'ru.wipe'],
    ]) {
      const perms = ch(w, key).permissionsFor(member);
      assert.ok(perms.has(P.ViewChannel) && !perms.has(P.SendMessages), `${member.user.tag} cannot write in ${key}`);
      assert.ok(!perms.has(P.SendMessagesInThreads) && !perms.has(P.CreatePublicThreads), `${member.user.tag}: no threads in ${key} either`);
    }
    assert.deepEqual(embedTitles(sentTo(w, ch(w, 'staff.serverlog'), mark)), ['☢️ Wipe announcement posted'], 'the audit entry');
  });

  await t.test('6. a moderator warns the RU member 3 times → the 3rd mutes automatically (case reasons in staffLanguage, DMs in Russian); automod deletes a foreign invite from the EN member', async () => {
    const { ru, en, mod } = people;
    const staffCommands = ch(w, 'staff.commands');
    assert.ok(canWrite(staffCommands, mod), 'moderators use the staff-commands channel');
    const warn = command(moderation, 'warn');
    const dmsBefore = ru.user.dms.length;
    const modlogMark = w.client.calls.mark();

    const replies = [];
    for (const reason of ['Спам в чате', 'Оскорбления', 'Флуд']) {
      replies.push(textOf(await slash(w, mod, staffCommands, warn, { user: ru, reason })));
    }
    assert.match(replies[0], /^⚠️ Участнику <@\d+> `vasya_ru` выдано предупреждение\. Случай #1\nАктивных предупреждений: \*\*1\*\*$/, 'the moderator picked Russian');
    assert.match(replies[2], /Активных предупреждений: \*\*3\*\*\n🤖 Автоматическое наказание: \*\*Мут \(1 ч\)\*\*\. Случай #4$/);

    const cases = w.g.cases.map((c) => [c.id, c.type, c.reason, c.targetId]);
    assert.deepEqual(cases, [
      [1, 'warn', 'Спам в чате', ru.id],
      [2, 'warn', 'Оскорбления', ru.id],
      [3, 'warn', 'Флуд', ru.id],
      [4, 'mute', 'Automatic punishment: 3 active warnings', ru.id],
    ]);
    assert.equal(w.g.cases[3].moderatorId, w.client.user.id, 'the automatic mute is the bot\'s');
    assert.equal(ru.communicationDisabledUntilTimestamp, Date.now() + 60 * 60 * 1000, 'muted for 1 hour (warnThresholds)');
    assert.ok(ru.isCommunicationDisabled());
    const modlog = sentTo(w, ch(w, 'staff.modlog'), modlogMark);
    assert.deepEqual(embedTitles(modlog), ['Warning | Case #1', 'Warning | Case #2', 'Warning | Case #3', 'Mute | Case #4'], 'mod-log in the staff language');
    assert.equal(modlog[3].embeds[0].fields.find((f) => f.name === 'Reason').value, 'Automatic punishment: 3 active warnings');
    const audit = w.client.calls.find('member.edit', modlogMark).find((e) => e.keys.includes('communicationDisabledUntil'));
    assert.match(audit.reason, /: Automatic punishment: 3 active warnings$/, 'audit log in the staff language');

    const dms = ru.user.dms.slice(dmsBefore).map((m) => m.embeds[0].description);
    assert.equal(dms.length, 4, '3 warnings + the mute');
    assert.match(dms[0], /^Вы получили \*\*предупреждение\*\* на сервере \*\*Plaque Rust\*\*\.\n\*\*Причина:\*\* Спам в чате\n\*\*Активных предупреждений:\*\* 1$/);
    assert.match(dms[3], /^Вам выдан \*\*мут\*\* на сервере \*\*Plaque Rust\*\* на \*\*1 ч\*\*\.\n\*\*Причина:\*\* Автоматическое наказание: активных предупреждений — 3$/);

    // Automod: the EN member advertises another server in the English chat.
    w.client.knownInvites.set('rustraidersE2E', OTHER_GUILD);
    const chat = ch(w, 'en.chat');
    const ownInvite = await say(w, en, chat, `invite your friends: https://discord.gg/${w.g.invite}`);
    assert.equal(ownInvite.deleted, false, 'an invite to this server is fine');
    const logMark = w.client.calls.mark();
    const ad = await say(w, en, chat, 'best server ever → discord.gg/rustraidersE2E join now');
    assert.equal(ad.deleted, true, 'the foreign invite is deleted');
    const [notice, ...moreNotices] = sentTo(w, chat, logMark);
    assert.equal(moreNotices.length, 0);
    assert.equal(notice.content, `⛔ <@${en.id}>, your message was removed: invites to other servers are not allowed here.`);
    assert.deepEqual(notice.pings, { ...NO_PINGS, users: [en.id] });
    const [entry] = sentTo(w, ch(w, 'staff.serverlog'), logMark).map((m) => m.embeds[0]);
    assert.equal(entry?.title, '🤖 AutoMod: invite to another server');
    assert.equal(entry.fields.find((f) => f.name === 'Details').value, '`discord.gg/rustraidersE2E`');
    assert.equal(w.g.cases.length, 4, "'delete' makes no case");
    await later(w, 6000);
    assert.equal(notice.deleted, true, 'the notice goes away by itself');
    assert.deepEqual(
      sentTo(w, ch(w, 'staff.serverlog'), logMark).filter((m) => /deleted/i.test(m.embeds[0]?.title ?? '')).map((m) => m.embeds[0].title),
      [],
      'the removal is reported once (automod\'s entry), not again as a deleted message',
    );
  });

  await t.test('7. /setup again: zero structural changes, no bot post re-sent, and a /lock\'ed chat stays locked', async () => {
    const { ru, mod } = people;
    const chat = ch(w, 'ru.chat');
    const lock = await slash(w, mod, chat, command(moderation, 'lock'), {});
    assert.ok(Object.hasOwn(w.g.meta.locks ?? {}, chat.id), textOf(lock));
    assert.ok(!chat.permissionsFor(ru).has(P.SendMessages), 'locked for members');
    assert.ok(canWrite(chat, mod), 'moderators still write');

    const mark = w.client.calls.mark();
    const run = await slash(w, owner, ch(w, 'staff.commands'), setup.commands[0]);
    assert.deepEqual(w.client.calls.describe(w.client.calls.mutations(mark)), [], 'no structural request at all');
    const report = run.response.embeds[0];
    assert.equal(report.title, '✅ Server setup complete', textOf(run));
    assert.ok(report.description.startsWith('**Roles:** 0 created · 0 updated\n**Categories and channels:** 0 created · 0 updated · 0 deleted\n'), report.description);
    assert.ok(report.description.includes('🔒 Kept the /lock of'), report.description);
    const posts = w.client.calls.ofKind('message', mark).map((e) => `${e.op} ${e.target}`);
    assert.deepEqual(posts, [`channel.send ${ch(w, 'staff.chat').name}`], 'only the report copy for the staff; panels and info posts untouched');

    assert.ok(!chat.permissionsFor(ru).has(P.SendMessages), 'still locked after /setup');
    assert.ok(canWrite(chat, mod));
    assert.deepEqual(seenBy(w, ru), sectionOf(w, 'ru'), 'and the language gate is unchanged');
    assert.deepEqual(seenBy(w, await join(w, 'latecomer')), ['gate.language'], 'a new member still sees only the selector');

    const again = await slash(w, owner, ch(w, 'staff.commands'), setup.commands[0], { clean: true });
    assert.ok(textOf(again).includes('🧹 Clean-up: nothing to delete — every channel and category is in config/layout.js.'), textOf(again));
    assert.deepEqual(again.response.components, [], 'no Delete button');
    assert.deepEqual(w.client.calls.describe(w.client.calls.mutations(mark)), []);
    assert.deepEqual(w.logs.of('error'), [], 'no error anywhere on the journey');
    assert.deepEqual(w.logs.of('warn'), [], 'not even a warning');
  });
});
