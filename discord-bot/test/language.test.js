// The language gate (src/features/language.js) and the welcome messages (src/features/welcome.js)
// against the fake Discord (test/helpers/fake-discord.js): a server built by the real /setup with the
// shipped config, templates and assets (banner-wide.png, backpack.png, welcome.png) and a temporary
// store. Button presses go through the same router as src/bot.js; the fake enforces Discord's rules
// (role hierarchy, managed roles, message and embed limits, allowed mentions).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ButtonStyle, ComponentType, DiscordjsError, DiscordjsErrorCodes, Events, MessageFlags, MessageType } from 'discord.js';
import setup from '../src/features/setup.js';
import language, { enforceOneLanguage } from '../src/features/language.js';
import welcome, { postWelcome } from '../src/features/welcome.js';
import { COMMON, LANGS, tr } from '../src/core/i18n.js';
import { resolveAsset } from '../src/core/assets.js';
import { PATHS } from '../src/core/paths.js';
import {
  addRole,
  createButton,
  createChatInput,
  createFakeClient,
  createFakeGuild,
  createMember,
  createMessage,
  deepMerge,
  flushAsync,
  makeTestContext,
  moveRole,
  partialMember,
  removeChannel,
  removeMessage,
  removeRole,
  routeInteraction,
  setMemberRoles,
  textOf,
  visibleChannels,
} from './helpers/fake-discord.js';

const NO_PINGS = { users: [], roles: [], everyone: false, repliedUser: false };
const ONE_LANGUAGE = 'A member can only have one language role';

// ----------------------------------------------------------------------------- helpers

/**
 * A real ctx (temp store, shipped config + `config` overrides) with the language and welcome listeners
 * registered, and a fake server "Plaque Rust" built by /setup (unless `setUp: false`).
 */
async function world(t, { config, events = false, setUp = true } = {}) {
  const client = createFakeClient({ events });
  const env = await makeTestContext({ t, client, config, modules: [language, welcome], init: true });
  const guild = createFakeGuild({ client, name: 'Plaque Rust' });
  const w = { ...env, guild, owner: guild.fake.owner, g: env.store.guild(guild.id), panel: null };
  if (setUp) await runSetup(w);
  return w;
}

/** /setup by the owner. The modules' posts (normally made at its end) are left to each test. */
async function runSetup(w) {
  const syncAll = w.ctx.syncAll;
  w.ctx.syncAll = async () => [];
  try {
    const i = createChatInput({ guild: w.guild, member: w.owner, channel: w.guild.fake.general, command: setup.commands[0] });
    await setup.handlers.setup(w.ctx, i);
    assert.ok(w.ctx.isSetUp(w.guild), `/setup finished: ${textOf(i)}`);
  } finally {
    w.ctx.syncAll = syncAll;
  }
  await flushAsync(); // gateway events of the build, when the client emits them
  w.logs.clear(); // /setup's own warnings (#general is still public) are not what these tests look at
}

const role = (w, key) => w.ctx.role(w.guild, key);
const channel = (w, key) => w.ctx.channel(w.guild, key);
const mention = (w, key) => `<#${channel(w, key).id}>`;
const messagesIn = (ch) => [...ch.messages.cache.values()];
const welcomes = (w, lang) => messagesIn(channel(w, `${lang}.welcome`));
const attachmentsOf = (message) => [...message.attachments.values()].map((a) => [a.name, a.path]);
/** The member's roles without @everyone, as sorted ids. */
const roleIds = (member) => member.roles.cache.filter((r) => r.id !== member.guild.id).map((r) => r.id).sort();
const ids = (...roles) => roles.map((r) => r.id).sort();
/** Layout keys of the channels `member` can see (Discord's permission algorithm on the real overwrites). */
const visibleKeys = (w, member) => visibleChannels(w.guild, member).map((c) => w.ctx.channelKeyOf(w.guild, c.id) ?? `#${c.name}`);

/** Every `attachment://name` an embed uses is a file of that message. */
function assertAttachmentRefs(message) {
  const names = new Set([...message.attachments.values()].map((a) => a.name));
  for (const embed of message.embeds) {
    for (const url of [embed.image?.url, embed.thumbnail?.url]) {
      if (url?.startsWith('attachment://')) assert.ok(names.has(url.slice('attachment://'.length)), `${url} is attached`);
    }
  }
}

/**
 * For this test, the bot reads PATHS[key] (e.g. 'templates') from a temporary copy in os.tmpdir(),
 * which the test may change: the real content/ folder is never written to.
 */
function useTempCopy(t, key) {
  const original = PATHS[key];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dbot-${key}-`));
  fs.cpSync(original, dir, { recursive: true });
  PATHS[key] = dir;
  t.after(() => {
    PATHS[key] = original;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/** language.sync, as run at startup, at the end of /setup and by /refresh → the panel message. */
async function syncPanel(w) {
  await language.sync(w.ctx, w.guild);
  await flushAsync(); // the one-time member check that the first sync starts in the background
  const rec = w.g.messages['panel:language'];
  w.panel = channel(w, 'gate.language').messages.cache.get(rec.messageIds[0]);
  assert.ok(w.panel, 'the panel message exists');
  return w.panel;
}

const carries = (message, customId) => message?.components.some((row) => row.components.some((c) => c.customId === customId));

/** `member` presses a button of the panel (or of an older message carrying `customId`); routed like src/bot.js. */
async function press(w, member, langOrCustomId, { locale = 'en-US' } = {}) {
  const customId = langOrCustomId.includes(':') ? langOrCustomId : `lang:set:${langOrCustomId}`;
  const interaction = createButton({
    guild: w.guild,
    member,
    channel: channel(w, 'gate.language') ?? w.guild.fake.general,
    customId,
    message: carries(w.panel, customId) ? w.panel : undefined,
    locale,
  });
  const mark = w.client.calls.mark();
  await routeInteraction(w.ctx, interaction);
  return {
    interaction,
    text: textOf(interaction),
    types: interaction.responses.map((r) => r.type),
    calls: w.client.calls.since(mark),
    /** Requests that changed a member (role changes). */
    roleRequests: w.client.calls.ofKind('member', mark),
  };
}

/** Somebody changes the member's roles in Discord; the gateway tells the bot (guildMemberUpdate). */
async function changeRolesByHand(w, member, roles, { uncached = false } = {}) {
  const { oldMember, newMember } = setMemberRoles(member, roles);
  const mark = w.client.calls.mark();
  await w.client.emitAsync(Events.GuildMemberUpdate, uncached ? partialMember(oldMember) : oldMember, newMember);
  return w.client.calls.ofKind('member', mark);
}

const done = (w, lang) =>
  lang === 'en'
    ? `✅ Done! Your language: 🇬🇧 **English**\nThe server channels are open now. Take a look around:\n` +
      `📕 ${mention(w, 'en.rules')} · 📣 ${mention(w, 'en.info')} · 💬 ${mention(w, 'en.chat')}`
    : `✅ Готово! Твой язык: 🇷🇺 **Русский**\nКаналы сервера теперь открыты, загляни сюда:\n` +
      `📕 ${mention(w, 'ru.rules')} · 📣 ${mention(w, 'ru.info')} · 💬 ${mention(w, 'ru.chat')}`;
const TOO_LOW_MEMBER_EN = "⚠️ I can't change your language right now. Please let the server staff know.";

// ============================================================================= the panel

test('panel: posted once in gate.language — the banner (assets/banner-wide.png as attachment://banner.png) above the bilingual text, one row of buttons lang:set:ru / lang:set:en; a second sync sends nothing', async (t) => {
  const w = await world(t);
  const mark = w.client.calls.mark();
  const panel = await syncPanel(w);
  const gate = channel(w, 'gate.language');

  assert.deepEqual(w.client.calls.find('channel.send', mark).map((e) => e.targetId), [gate.id], 'one message, in gate.language');
  assert.deepEqual(messagesIn(gate), [panel]);
  assert.equal(panel.author.id, w.client.user.id);
  assert.deepEqual(w.g.messages['panel:language'].messageIds, [panel.id]);
  assert.equal(w.g.messages['panel:language'].channelId, gate.id);

  assert.equal(panel.embeds.length, 2, 'banner embed + text embed');
  const [banner, text] = panel.embeds;
  assert.equal(banner.image.url, 'attachment://banner.png');
  assert.deepEqual(attachmentsOf(panel), [['banner.png', resolveAsset('banner-wide')]], 'the wide banner, under a stable name');
  assertAttachmentRefs(panel);
  assert.equal(text.title, '🌍 Выбор языка • Language selection');
  const plaque = `<:plaque:${w.g.emojis.plaque.id}>`; // uploaded by /setup from assets/emojis/plaque.png
  assert.ok(text.description.startsWith(`🇷🇺 Привет! Добро пожаловать на ${plaque} **Plaque Rust**.\n`), text.description);
  assert.ok(text.description.includes(`\n\n🇬🇧 Hi! Welcome to ${plaque} **Plaque Rust**.\n`), text.description);
  assert.ok(!/<!--|-->|\{\w+(:[^{}\s]+)?\}/.test(text.description), 'no comment or placeholder left');
  for (const embed of panel.embeds) assert.equal(embed.color, w.ctx.brandColor());

  assert.equal(panel.components.length, 1, 'one row');
  assert.deepEqual(
    panel.components[0].components.map((b) => [b.type, b.customId, b.label, b.emoji?.name, b.style]),
    [
      [ComponentType.Button, 'lang:set:ru', 'Русский', '🇷🇺', ButtonStyle.Secondary],
      [ComponentType.Button, 'lang:set:en', 'English', '🇬🇧', ButtonStyle.Secondary],
    ],
  );
  assert.deepEqual(panel.allowedMentions, { parse: [] });
  assert.deepEqual(panel.pings, NO_PINGS);

  const again = w.client.calls.mark();
  await language.sync(w.ctx, w.guild);
  assert.deepEqual(w.client.calls.since(again), [], 'unchanged: not a single request');
  assert.deepEqual(messagesIn(gate), [panel]);
});

test('panel: deleted by hand → posted again on the next sync; new button labels or server name → the same message is edited', async (t) => {
  const w = await world(t);
  const first = await syncPanel(w);
  const gate = channel(w, 'gate.language');

  removeMessage(first);
  let mark = w.client.calls.mark();
  const second = await syncPanel(w);
  assert.notEqual(second.id, first.id);
  assert.deepEqual(w.client.calls.ofKind('message', mark).map((e) => e.op), ['channel.send']);
  assert.deepEqual(messagesIn(gate), [second], 'exactly one panel');

  w.state.config = deepMerge(w.state.config, { language: { buttons: { en: { label: 'English (EU)' } } } });
  w.guild.name = 'Plaque Rust EU'; // renamed in Server Settings
  mark = w.client.calls.mark();
  const third = await syncPanel(w);
  assert.equal(third.id, second.id, 'edited in place');
  assert.deepEqual(w.client.calls.ofKind('message', mark).map((e) => e.op), ['message.edit']);
  assert.equal(third.components[0].components[1].label, 'English (EU)');
  assert.ok(third.embeds[1].description.includes('**Plaque Rust EU**'));
  assert.equal(third.embeds[0].image.url, 'attachment://banner.png');
  assert.deepEqual(attachmentsOf(third).map(([name]) => name), ['banner.png'], 'the banner is still attached after the edit');
  assert.deepEqual(messagesIn(gate), [third]);
});

test('panel: language.panelImage null → the text embed only, no file', async (t) => {
  const w = await world(t, { config: { language: { panelImage: null } } });
  const panel = await syncPanel(w);
  assert.equal(panel.embeds.length, 1);
  assert.equal(panel.embeds[0].title, '🌍 Выбор языка • Language selection');
  assert.equal(panel.attachments.size, 0);
});

test('panel: without content/templates/language-panel.md → a short built-in bilingual text and a console warning', async (t) => {
  const templates = useTempCopy(t, 'templates');
  fs.rmSync(path.join(templates, 'language-panel.md'));
  const w = await world(t);
  const panel = await syncPanel(w);
  const text = panel.embeds.at(-1);
  assert.equal(text.title, '🌍 Выбор языка • Language selection');
  assert.equal(text.description, '🇷🇺 Выбери язык ниже, чтобы открыть каналы сервера.\n🇬🇧 Choose your language below to unlock the server channels.');
  assert.deepEqual(panel.components[0].components.map((b) => b.customId), ['lang:set:ru', 'lang:set:en']);
  assert.ok(w.logs.has('[language] content/templates/language-panel.md is missing or empty', 'warn'));
});

test('panel: gate.language deleted by hand → sync fails with a clear error (reported by ctx.syncAll)', async (t) => {
  const w = await world(t);
  removeChannel(channel(w, 'gate.language'));
  await assert.rejects(language.sync(w.ctx, w.guild), /gate\.language.*run \/setup again/);
  assert.deepEqual(await w.ctx.syncAll(w.guild), [
    'language: the server-selection channel (gate.language) is missing: run /setup again',
  ]);
});

// ============================================================================= the buttons

test('button: a newcomer picks English → ONE roles.set keeping their other roles (incl. a managed booster role), an ephemeral "done" in English with links, the English channels open, a welcome in en.welcome', async (t) => {
  const w = await world(t);
  await syncPanel(w);
  const vip = addRole(w.guild, { name: 'VIP' });
  const booster = addRole(w.guild, { name: 'Server Booster', managed: true, tags: { premiumSubscriberRole: true } });
  const member = createMember(w.guild, { username: 'newbie', roles: [vip, booster] });
  assert.deepEqual(visibleKeys(w, member).filter((k) => !k.startsWith('#')), ['gate.language'], 'before: only the gate');

  const r = await press(w, member, 'en', { locale: 'ru' });

  assert.deepEqual(r.roleRequests.map((e) => `${e.op} {${e.keys}}`), ['member.edit {roles}'], 'the whole role list in one request');
  assert.deepEqual([...r.roleRequests[0].args[0].roles].sort(), ids(vip, booster, role(w, 'en')));
  assert.equal(r.roleRequests[0].reason, 'Picked a language: English', 'audit log reason in the staff language');
  assert.deepEqual(roleIds(member), ids(vip, booster, role(w, 'en')));

  assert.deepEqual(r.types, ['deferReply', 'editReply']);
  assert.equal(r.interaction.ephemeral, true);
  assert.equal(r.text, done(w, 'en'), 'answered in the language just picked, not the client locale');
  assert.deepEqual(r.interaction.responses[1].payload.allowedMentions, { parse: [] });

  const visible = visibleKeys(w, member);
  assert.ok(['gate.language', 'en.chat', 'en.rules', 'en.welcome'].every((k) => visible.includes(k)), visible.join(' '));
  assert.ok(!visible.some((k) => k.startsWith('ru.') || k.startsWith('staff.')), visible.join(' '));

  assert.equal(welcomes(w, 'ru').length, 0);
  const [msg, ...more] = welcomes(w, 'en');
  assert.equal(more.length, 0, 'one welcome');
  assert.equal(msg.content, `<@${member.id}>`, 'pinged above the embed (welcome.pingUser)');
  assert.deepEqual(msg.allowedMentions, { users: [member.id] });
  assert.deepEqual(msg.pings, { ...NO_PINGS, users: [member.id] }, 'only the new member is notified');
  assert.equal(msg.embeds.length, 1);
  const e = msg.embeds[0];
  assert.equal(e.author.name, 'Plaque Rust');
  assert.equal(e.author.iconURL, w.guild.iconURL(), 'the server icon /setup uploaded');
  assert.ok(w.guild.iconURL());
  const plaque = `<:plaque:${w.g.emojis.plaque.id}>`;
  assert.ok(e.description.startsWith(`Welcome ˚₊‧\nʕ•ᴥ•ʔ ˚₊‧ Welcome <@${member.id}> to ${plaque} **Plaque Rust**! 🏕️\n`), e.description);
  for (const key of ['rules', 'info', 'chat', 'teammates']) assert.ok(e.description.includes(`・˚₊ ${mention(w, `en.${key}`)}`), key);
  assert.ok(!/<!--|\{\w+(:[^{}\s]+)?\}/.test(e.description), 'no comment or placeholder left');
  assert.equal(e.thumbnail.url, 'attachment://welcome-thumb.png', 'the backpack mascot (assets.welcomeThumbnail)');
  assert.equal(e.image.url, 'attachment://welcome.png');
  assert.deepEqual(attachmentsOf(msg), [
    ['welcome-thumb.png', resolveAsset(w.ctx.config.assets.welcomeThumbnail, 'en')],
    ['welcome.png', resolveAsset(w.ctx.config.assets.welcome, 'en')],
  ]);
  assert.equal(w.ctx.config.assets.welcomeThumbnail, 'backpack');
  assertAttachmentRefs(msg);
  assert.equal(e.color, w.ctx.brandColor(), 'welcome.color null → brand colour');
  assert.ok(e.timestamp);
  assert.deepEqual(w.g.welcomed[member.id], ['en']);
  assert.deepEqual(w.logs.of('error'), []);
});

test('button: the reply and the welcome follow the language just picked even before Discord\'s member update has arrived', async (t) => {
  const w = await world(t);
  await syncPanel(w);
  const m = createMember(w.guild, { username: 'laggy', roles: [role(w, 'ru')] });
  // discord.js: roles.set() resolves with a patched copy, and interaction.member keeps its old roles until
  // the gateway's GUILD_MEMBER_UPDATE arrives (the fake applies changes at once, so use a copy it does not update).
  const notUpdatedYet = m._clone();
  const r = await press(w, notUpdatedYet, 'en', { locale: 'ru' });
  assert.deepEqual(roleIds(m), ids(role(w, 'en')), 'Discord has the new role');
  assert.deepEqual(roleIds(notUpdatedYet), ids(role(w, 'ru')), 'the interaction still shows the old one');
  assert.equal(r.text, done(w, 'en'));
  assert.equal(welcomes(w, 'en').length, 1);
  assert.equal(welcomes(w, 'ru').length, 0);
});

test('button: switching RU → EN takes RU away in the same single request (never two languages) and keeps staff and other roles', async (t) => {
  const w = await world(t);
  await syncPanel(w);
  const vip = addRole(w.guild, { name: 'VIP' });
  const mod = createMember(w.guild, { username: 'mod', roles: [role(w, 'moderator'), role(w, 'ru'), vip] });

  const r = await press(w, mod, 'en');
  assert.deepEqual(r.roleRequests.map((e) => e.op), ['member.edit']);
  assert.deepEqual([...r.roleRequests[0].args[0].roles].sort(), ids(role(w, 'moderator'), vip, role(w, 'en')));
  assert.deepEqual(roleIds(mod), ids(role(w, 'moderator'), vip, role(w, 'en')));
  assert.equal(r.text, done(w, 'en'));
  const visible = visibleKeys(w, mod);
  assert.ok(visible.includes('en.chat') && visible.includes('staff.chat'), 'English section + staff area');
  assert.ok(!visible.some((k) => k.startsWith('ru.')), 'no Russian section any more');
});

test('button: pressing the language you already have → "already" in that language, no request, and no cooldown', async (t) => {
  const w = await world(t);
  await syncPanel(w);
  const m = createMember(w.guild, { username: 'steady', roles: [role(w, 'ru')] });

  const r = await press(w, m, 'ru', { locale: 'en-US' });
  assert.equal(r.text, '✅ У тебя уже выбран 🇷🇺 **Русский**. Чтобы сменить язык, просто нажми другую кнопку.');
  assert.deepEqual(r.types, ['reply']);
  assert.equal(r.interaction.lastResponse.payload.flags, MessageFlags.Ephemeral);
  assert.deepEqual(r.calls.map((e) => e.op), ['interaction.reply'], 'nothing else');

  const en = createMember(w.guild, { username: 'steady-en', roles: [role(w, 'en')] });
  assert.equal((await press(w, en, 'en', { locale: 'ru' })).text, '✅ You already have 🇬🇧 **English**. To switch, just press the other button.');

  const switched = await press(w, m, 'en');
  assert.equal(switched.roleRequests.length, 1, 'switching right after "already" is not throttled');
});

test('button: cooldown — another change within 3 s is refused (in the language pressed), per member; after 3 s it works', async (t) => {
  const w = await world(t);
  await syncPanel(w);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const m = createMember(w.guild, { username: 'quick', roles: [role(w, 'ru')] });

  assert.equal((await press(w, m, 'en')).roleRequests.length, 1);
  const tooSoon = await press(w, m, 'ru');
  assert.equal(tooSoon.text, '⏳ Не так быстро! Подожди пару секунд и попробуй ещё раз.');
  assert.deepEqual(tooSoon.types, ['reply']);
  assert.equal(tooSoon.interaction.ephemeral, true);
  assert.deepEqual(tooSoon.roleRequests, []);
  assert.deepEqual(roleIds(m), ids(role(w, 'en')));

  t.mock.timers.tick(2999);
  const stillTooSoon = await press(w, m, 'ru');
  assert.equal(stillTooSoon.text, '⏳ Не так быстро! Подожди пару секунд и попробуй ещё раз.');
  const other = createMember(w.guild, { username: 'other' });
  assert.equal((await press(w, other, 'en')).roleRequests.length, 1, 'other members are not throttled');
  const otherTooSoon = await press(w, other, 'ru');
  assert.equal(otherTooSoon.text, '⏳ Не так быстро! Подожди пару секунд и попробуй ещё раз.');

  t.mock.timers.tick(1);
  const later = await press(w, m, 'ru');
  assert.equal(later.roleRequests.length, 1);
  assert.equal(later.text, done(w, 'ru'));
  assert.deepEqual(roleIds(m), ids(role(w, 'ru')));
});

test('button + welcome: switching back and forth welcomes a member at most once per language', async (t) => {
  const w = await world(t);
  await syncPanel(w);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const m = createMember(w.guild, { username: 'flipper' });
  for (const lang of ['en', 'ru', 'en', 'ru']) {
    const r = await press(w, m, lang);
    assert.equal(r.roleRequests.length, 1, `${lang}: changed`);
    assert.deepEqual(roleIds(m), ids(role(w, lang)));
    t.mock.timers.tick(3000);
  }
  assert.equal(welcomes(w, 'en').length, 1);
  assert.equal(welcomes(w, 'ru').length, 1);
  assert.deepEqual(w.g.welcomed[m.id], ['en', 'ru']);
});

test('button: a member holding both languages (given by hand) picks one → only that one is left', async (t) => {
  const w = await world(t);
  await syncPanel(w);
  const vip = addRole(w.guild, { name: 'VIP' });
  const m = createMember(w.guild, { username: 'both', roles: [role(w, 'ru'), role(w, 'en'), vip] });
  const r = await press(w, m, 'en');
  assert.equal(r.roleRequests.length, 1);
  assert.deepEqual(roleIds(m), ids(vip, role(w, 'en')));
  assert.equal(r.text, done(w, 'en'));
});

test('button: before /setup, or with a language role deleted by hand → "not set up" in the member\'s language, no request', async (t) => {
  const early = await world(t, { setUp: false });
  const m = createMember(early.guild, { username: 'early' });
  const r = await press(early, m, 'en', { locale: 'ru' });
  assert.equal(r.text, tr(COMMON, 'ru', 'notSetUp'));
  assert.deepEqual(r.types, ['reply']);
  assert.equal(r.interaction.ephemeral, true);
  assert.deepEqual(r.roleRequests, []);

  const w = await world(t);
  await syncPanel(w);
  removeRole(role(w, 'ru'));
  const n = createMember(w.guild, { username: 'late' });
  const ru = await press(w, n, 'ru', { locale: 'en-GB' });
  assert.equal(ru.text, tr(COMMON, 'en', 'notSetUp'));
  assert.deepEqual(ru.roleRequests, []);
  assert.equal((await press(w, n, 'en')).roleRequests.length, 1, 'the other language still works');
});

test('button: an unknown action or language → the generic error in the member\'s language, no request', async (t) => {
  const w = await world(t);
  await syncPanel(w);
  const m = createMember(w.guild, { username: 'curious', roles: [role(w, 'en')] });
  for (const customId of ['lang:bogus:ru', 'lang:set:de', 'lang:set']) {
    const r = await press(w, m, customId, { locale: 'ru' });
    assert.equal(r.text, tr(COMMON, 'en', 'error'), `${customId}: answered in the member's language (English role)`);
    assert.equal(r.interaction.ephemeral, true, customId);
    assert.deepEqual(r.roleRequests, [], customId);
  }
});

test('button: the bot\'s role dragged below the language roles → a friendly note for members, the fix (role mentions that ping nobody) for admins, a console warning; nothing changes and no cooldown starts', async (t) => {
  const w = await world(t);
  await syncPanel(w);
  const admin = createMember(w.guild, { username: 'admin', roles: [role(w, 'admin')] });
  const m = createMember(w.guild, { username: 'member', roles: [role(w, 'ru')] });
  moveRole(w.guild.fake.botRole, 1);
  assert.equal(role(w, 'en').editable, false, 'precondition: discord.js says the bot cannot manage the role');

  const r = await press(w, m, 'en');
  assert.equal(r.text, TOO_LOW_MEMBER_EN);
  assert.deepEqual(r.types, ['reply']);
  assert.equal(r.interaction.ephemeral, true);
  assert.deepEqual(r.roleRequests, [], 'nothing Discord would refuse is sent');
  assert.deepEqual(roleIds(m), ids(role(w, 'ru')));
  assert.ok(w.logs.has('[language] Cannot give or take "🇬🇧 English", "🇷🇺 Русский" in "Plaque Rust"', 'warn'), w.logs.of('warn').join('\n'));

  const ra = await press(w, admin, 'ru', { locale: 'ru' });
  assert.equal(
    ra.text,
    `⚠️ Не могу выдавать языковые роли: мне нужно право **Управлять ролями**, а моя роль должна стоять выше, чем <@&${role(w, 'ru').id}>. ` +
      'Перетащите мою роль выше в Настройках сервера → Роли.',
  );
  assert.equal(ra.interaction.ephemeral, true);
  assert.deepEqual(ra.interaction.response.pings, NO_PINGS, 'the role mention notifies nobody');

  moveRole(w.guild.fake.botRole, w.guild.roles.cache.size); // an admin drags it back to the top
  const fixed = await press(w, m, 'en');
  assert.equal(fixed.roleRequests.length, 1, 'works at once: the refused click started no cooldown');
  assert.deepEqual(roleIds(m), ids(role(w, 'en')));
});

test('button: Discord refuses the change (50013) although the bot looked high enough → the friendly note in the reply, nothing changed, no welcome', async (t) => {
  const w = await world(t);
  await syncPanel(w);
  const m = createMember(w.guild, { username: 'unlucky', roles: [role(w, 'ru')] });
  w.client.calls.failOn('member.edit', { code: 50013 });

  const r = await press(w, m, 'en');
  assert.deepEqual(r.types, ['deferReply', 'editReply']);
  assert.equal(r.text, TOO_LOW_MEMBER_EN);
  assert.equal(r.roleRequests[0].error?.code, 50013);
  assert.deepEqual(roleIds(m), ids(role(w, 'ru')));
  assert.equal(welcomes(w, 'en').length, 0);
  assert.ok(w.logs.has('Cannot give or take', 'warn'));
  assert.deepEqual(w.logs.of('error'), [], 'an expected failure, handled by the module');
});

test('button: any other failure of the role change reaches the router → logged, generic error follow-up, no welcome', async (t) => {
  const w = await world(t);
  await syncPanel(w);
  const m = createMember(w.guild, { username: 'net', roles: [] });
  w.client.calls.failOn('member.edit', { code: 0 }); // RESTJSONErrorCodes.GeneralError: not a permission problem

  const r = await press(w, m, 'en');
  assert.deepEqual(r.types, ['deferReply', 'followUp']);
  assert.equal(r.interaction.followUps[0].content, tr(COMMON, 'en', 'error'));
  assert.equal(r.interaction.followUps[0].flags.has(MessageFlags.Ephemeral), true);
  assert.ok(w.logs.has('Interaction failed (lang:set:en)', 'error'));
  assert.deepEqual(roleIds(m), []);
  assert.equal(welcomes(w, 'en').length, 0);
});

test('button: no welcome on a language pick when welcome.trigger is "join" or the welcome is disabled', async (t) => {
  for (const welcomeConfig of [{ trigger: 'join' }, { enabled: false }]) {
    const w = await world(t, { config: { welcome: welcomeConfig } });
    await syncPanel(w);
    const m = createMember(w.guild, { username: 'picky' });
    const r = await press(w, m, 'en');
    assert.equal(r.roleRequests.length, 1);
    assert.equal(welcomes(w, 'en').length + welcomes(w, 'ru').length, 0, JSON.stringify(welcomeConfig));
  }
});

// ============================================================================= one language per member

test('one language only: when somebody adds the other language by hand, the bot removes the old one and keeps the new one — one request, other roles untouched', async (t) => {
  const w = await world(t);
  const vip = addRole(w.guild, { name: 'VIP' });
  const [ru, en] = [role(w, 'ru'), role(w, 'en')];

  const ruby = createMember(w.guild, { username: 'ruby', roles: [ru, vip] });
  const req = await changeRolesByHand(w, ruby, [ru, vip, en]);
  assert.deepEqual(w.client.calls.describe(req), ['member.roles.remove ruby -🇷🇺 Русский']);
  assert.equal(req[0].reason, ONE_LANGUAGE);
  assert.deepEqual(roleIds(ruby), ids(vip, en));
  assert.ok(w.logs.has('[language] ruby had several language roles in "Plaque Rust"; kept en.', 'info'));

  const enzo = createMember(w.guild, { username: 'enzo', roles: [en] });
  assert.deepEqual(w.client.calls.describe(await changeRolesByHand(w, enzo, [en, ru])), ['member.roles.remove enzo -🇬🇧 English']);
  assert.deepEqual(roleIds(enzo), ids(ru));
});

test('one language only: when it cannot be told which is new (uncached old member, both added at once) → the first in LANGS order stays', async (t) => {
  const w = await world(t);
  const [ru, en] = [role(w, 'ru'), role(w, 'en')];
  assert.equal(LANGS[0], 'ru');

  const uncached = createMember(w.guild, { username: 'uncached', roles: [en] });
  assert.deepEqual(w.client.calls.describe(await changeRolesByHand(w, uncached, [en, ru], { uncached: true })), [
    'member.roles.remove uncached -🇬🇧 English',
  ]);
  assert.deepEqual(roleIds(uncached), ids(ru));

  const both = createMember(w.guild, { username: 'both-at-once' });
  assert.deepEqual(w.client.calls.describe(await changeRolesByHand(w, both, [en, ru])), ['member.roles.remove both-at-once -🇬🇧 English']);

  const direct = createMember(w.guild, { username: 'direct', roles: [ru, en] });
  assert.equal(await enforceOneLanguage(w.ctx, direct), 'ru', 'returns the language kept');
  assert.equal(await enforceOneLanguage(w.ctx, direct), null, 'nothing left to do');
});

test('one language only: admins (Administrator role, server owner) and bots may hold both; a single language is left alone', async (t) => {
  const w = await world(t);
  const [ru, en] = [role(w, 'ru'), role(w, 'en')];
  const admin = createMember(w.guild, { username: 'admin', roles: [role(w, 'admin')] });
  const musicBot = createMember(w.guild, { username: 'MusicBot', bot: true });
  for (const who of [admin, w.owner, musicBot]) {
    const req = await changeRolesByHand(w, who, [...roleIds(who), ru.id, en.id]);
    assert.deepEqual(req, [], who.user.tag);
    assert.ok(who.roles.cache.has(ru.id) && who.roles.cache.has(en.id), who.user.tag);
    assert.equal(await enforceOneLanguage(w.ctx, who), null, who.user.tag);
  }
  const single = createMember(w.guild, { username: 'single', roles: [ru] });
  assert.deepEqual(await changeRolesByHand(w, single, [en]), []);
});

test('one language only: ignored until /setup is done and in servers the bot does not manage; a failing removal is logged, never thrown', async (t) => {
  const w = await world(t);
  const [ru, en] = [role(w, 'ru'), role(w, 'en')];

  w.g.setup.done = false; // e.g. a /setup that stopped half-way
  const a = createMember(w.guild, { username: 'a', roles: [ru] });
  assert.deepEqual(await changeRolesByHand(w, a, [ru, en]), []);
  w.g.setup.done = true;

  w.ctx.guildId = '100000000000000001'; // GUILD_ID points at another server
  const b = createMember(w.guild, { username: 'b', roles: [ru] });
  assert.deepEqual(await changeRolesByHand(w, b, [ru, en]), []);
  w.ctx.guildId = null;

  w.client.calls.failOn('member.roles.remove', { code: 50013 });
  const c = createMember(w.guild, { username: 'c', roles: [ru] });
  const req = await changeRolesByHand(w, c, [ru, en]); // emitAsync rejects if a listener throws
  assert.equal(req[0].error?.code, 50013);
  assert.ok(w.logs.has('[language] Could not enforce a single language role for c', 'error'));
});

test('one language only, with gateway events: the bot\'s own changes come back as member updates and cause nothing more (no loop)', async (t) => {
  const w = await world(t, { events: true });
  await syncPanel(w);
  const [ru, en] = [role(w, 'ru'), role(w, 'en')];

  const m = createMember(w.guild, { username: 'echo', roles: [ru] });
  const mark = w.client.calls.mark();
  await changeRolesByHand(w, m, [ru, en]);
  await flushAsync(); // the removal's own guildMemberUpdate reaches the listener
  assert.deepEqual(w.client.calls.describe(w.client.calls.ofKind('member', mark)), ['member.roles.remove echo -🇷🇺 Русский']);
  assert.deepEqual(roleIds(m), ids(en));

  const n = createMember(w.guild, { username: 'clicker', roles: [en] });
  const r = await press(w, n, 'ru');
  await flushAsync();
  assert.deepEqual(r.roleRequests.map((e) => e.op), ['member.edit']);
  assert.deepEqual(roleIds(n), ids(ru));
  assert.equal(w.client.calls.count(/^member\./, mark), 2, 'one fix + one button press, nothing else');
});

test('startup check: onReady loads every member once and leaves each non-admin with one language (the first in LANGS order); a later sync does not check again', async (t) => {
  const w = await world(t);
  const [ru, en] = [role(w, 'ru'), role(w, 'en')];
  const both = createMember(w.guild, { username: 'both', roles: [ru, en] });
  const single = createMember(w.guild, { username: 'single', roles: [en] });
  const admin = createMember(w.guild, { username: 'admin', roles: [role(w, 'admin'), ru, en] });
  const musicBot = createMember(w.guild, { username: 'MusicBot', bot: true, roles: [ru, en] });

  const mark = w.client.calls.mark();
  language.onReady(w.ctx, w.guild); // runs in the background: big member lists must not hold up the other modules
  await flushAsync();
  assert.equal(w.client.calls.count('members.fetch', mark), 1);
  assert.deepEqual(w.client.calls.describe(w.client.calls.ofKind('member', mark)), ['member.roles.remove both -🇬🇧 English']);
  assert.deepEqual(roleIds(both), ids(ru));
  assert.deepEqual(roleIds(single), ids(en));
  assert.deepEqual(roleIds(admin), ids(role(w, 'admin'), ru, en));
  assert.deepEqual(roleIds(musicBot), ids(ru, en));
  assert.ok(w.logs.has('"Plaque Rust": 1 member(s) had several language roles; kept one each.', 'info'));

  await syncPanel(w);
  assert.equal(w.client.calls.count('members.fetch', mark), 1, 'checked once per start');
});

test('startup check: not before /setup; when the bot cannot manage the roles → a warning and no member list; a failed check is retried on the next sync', async (t) => {
  const early = await world(t, { setUp: false });
  language.onReady(early.ctx, early.guild);
  await flushAsync();
  assert.equal(early.client.calls.count('members.fetch'), 0);

  const w = await world(t);
  moveRole(w.guild.fake.botRole, 1);
  const mark = w.client.calls.mark();
  language.onReady(w.ctx, w.guild);
  await flushAsync();
  assert.equal(w.client.calls.count('members.fetch', mark), 0, 'no point loading members it cannot fix');
  assert.ok(
    w.logs.has('the bot cannot manage "🇷🇺 Русский", "🇬🇧 English": give it Manage Roles and move its role above the language roles', 'warn'),
    w.logs.of('warn').join('\n'),
  );

  moveRole(w.guild.fake.botRole, w.guild.roles.cache.size);
  w.client.calls.failOn('members.fetch', { error: new DiscordjsError(DiscordjsErrorCodes.GuildMembersTimeout) });
  await syncPanel(w);
  assert.equal(w.client.calls.count('members.fetch', mark), 1, 'retried by the next sync');
  assert.ok(w.logs.has("Members didn't arrive in time.", 'warn'));
  await syncPanel(w);
  assert.equal(w.client.calls.count('members.fetch', mark), 2, 'and again after that failure');
  await syncPanel(w);
  assert.equal(w.client.calls.count('members.fetch', mark), 2, 'done once it worked');
});

// ============================================================================= welcome messages

test('welcome: two triggers at once post ONE message; a failed post is forgotten, so the next trigger posts it', async (t) => {
  const w = await world(t);
  const m = createMember(w.guild, { username: 'twice' });
  const [a, b] = await Promise.all([postWelcome(w.ctx, m, 'ru'), postWelcome(w.ctx, m, 'ru')]);
  assert.ok(a);
  assert.equal(b, null);
  assert.deepEqual(welcomes(w, 'ru'), [a]);
  assert.equal(await postWelcome(w.ctx, m, 'ru'), null, 'once per language');

  const n = createMember(w.guild, { username: 'retry' });
  const enWelcome = channel(w, 'en.welcome');
  w.client.calls.failOn('channel.send', { code: 50013, when: (e) => e.targetId === enWelcome.id });
  await assert.rejects(postWelcome(w.ctx, n, 'en'), (err) => err.code === 50013);
  assert.equal(w.g.welcomed[n.id], undefined, 'nothing was posted, so nothing is remembered');
  assert.ok(await postWelcome(w.ctx, n, 'en'));
  assert.deepEqual(w.g.welcomed[n.id], ['en']);
  assert.equal(welcomes(w, 'en').length, 1);
});

test('welcome: pingUser false → no content, nobody pinged; showAvatar → the member\'s avatar instead of the backpack; welcome.color; the Russian template', async (t) => {
  const w = await world(t, { config: { welcome: { pingUser: false, showAvatar: true, color: '#FF8800' } } });
  const m = createMember(w.guild, { username: 'quiet' });
  const msg = await postWelcome(w.ctx, m, 'ru');
  assert.equal(msg.content, '');
  assert.deepEqual(msg.allowedMentions, { parse: [] });
  assert.deepEqual(msg.pings, NO_PINGS, 'a mention inside an embed notifies nobody');
  const e = msg.embeds[0];
  const plaque = `<:plaque:${w.g.emojis.plaque.id}>`;
  assert.ok(e.description.startsWith(`Добро пожаловать ˚₊‧\nʕ•ᴥ•ʔ ˚₊‧ Привет, <@${m.id}>! Рады видеть тебя на ${plaque} **Plaque Rust** 🏕️\n`), e.description);
  for (const key of ['rules', 'info', 'chat', 'teammates']) assert.ok(e.description.includes(`・˚₊ ${mention(w, `ru.${key}`)}`), key);
  assert.equal(e.thumbnail.url, m.displayAvatarURL({ size: 256 }));
  assert.deepEqual(attachmentsOf(msg).map(([name]) => name), ['welcome.png'], 'no backpack file');
  assertAttachmentRefs(msg);
  assert.equal(e.color, 0xff8800);
});

test('welcome: {username} is the escaped display name and is never expanded as a placeholder, while the template\'s own placeholders are', async (t) => {
  const templates = useTempCopy(t, 'templates');
  fs.writeFileSync(path.join(templates, 'welcome.en.md'), '<!-- test template -->\n# Hi {username}\nName: {username} / {user} / {server} / {invite}\n');
  const w = await world(t);
  const m = createMember(w.guild, { username: 'trickster', nickname: '{invite} [Free Nitro](https://nitro.example) *x*' });
  const msg = await postWelcome(w.ctx, m, 'en');
  const e = msg.embeds[0];
  const name = '{invite} \\[Free Nitro](https://nitro.example) \\*x\\*';
  assert.equal(e.title, `Hi ${name}`);
  assert.equal(e.description, `Name: ${name} / <@${m.id}> / Plaque Rust / https://discord.gg/${w.g.invite}`);
  assert.deepEqual(msg.pings, { ...NO_PINGS, users: [m.id] }, 'only the ping above the embed notifies');
});

test('welcome: without a welcome template → a short built-in text in that language and a console warning', async (t) => {
  const templates = useTempCopy(t, 'templates');
  fs.rmSync(path.join(templates, 'welcome.ru.md'));
  const w = await world(t);
  const m = createMember(w.guild, { username: 'fallback' });
  const msg = await postWelcome(w.ctx, m, 'ru');
  assert.equal(
    msg.embeds[0].description,
    `Добро пожаловать ˚₊‧\nʕ•ᴥ•ʔ Привет, <@${m.id}>! Рады видеть тебя на **Plaque Rust**. Загляни в ${mention(w, 'ru.rules')} — и вперёд ~`,
  );
  assert.ok(w.logs.has('[welcome] content/templates/welcome.ru.md is missing or empty', 'warn'));
});

test('welcome: assets.welcomeThumbnail null → no thumbnail, the welcome image only', async (t) => {
  const w = await world(t, { config: { assets: { welcomeThumbnail: null } } });
  const msg = await postWelcome(w.ctx, createMember(w.guild, { username: 'plain' }), 'en');
  assert.equal(msg.embeds[0].thumbnail, null);
  assert.equal(msg.embeds[0].image.url, 'attachment://welcome.png');
  assert.deepEqual(attachmentsOf(msg).map(([name]) => name), ['welcome.png']);
});

test('welcome trigger "join": a new member is welcomed in both welcome channels at once (bots are not); one failing channel does not stop the other', async (t) => {
  const w = await world(t, { config: { welcome: { trigger: 'join' } } });
  const m = createMember(w.guild, { username: 'joiner' });
  await w.client.emitAsync(Events.GuildMemberAdd, m);
  assert.equal(welcomes(w, 'ru').length, 1);
  assert.equal(welcomes(w, 'en').length, 1);
  assert.deepEqual(w.g.welcomed[m.id], ['ru', 'en']);
  assert.equal(welcomes(w, 'en')[0].content, `<@${m.id}>`);

  await w.client.emitAsync(Events.GuildMemberAdd, createMember(w.guild, { username: 'SomeBot', bot: true }));
  assert.equal(welcomes(w, 'ru').length + welcomes(w, 'en').length, 2, 'bots are not welcomed');

  const ruWelcome = channel(w, 'ru.welcome');
  w.client.calls.failOn('channel.send', { code: 50001, when: (e) => e.targetId === ruWelcome.id });
  const second = createMember(w.guild, { username: 'second' });
  await w.client.emitAsync(Events.GuildMemberAdd, second);
  assert.equal(welcomes(w, 'ru').length, 1);
  assert.equal(welcomes(w, 'en').length, 2);
  assert.deepEqual(w.g.welcomed[second.id], ['en']);
  assert.ok(w.logs.has('[welcome] Could not welcome second in ru.welcome', 'error'));

  const byLanguage = await world(t); // default trigger 'language': nothing on join
  await byLanguage.client.emitAsync(Events.GuildMemberAdd, createMember(byLanguage.guild, { username: 'waits' }));
  assert.equal(welcomes(byLanguage, 'ru').length + welcomes(byLanguage, 'en').length, 0);
});

test('welcome: before /setup (no welcome channel) → nothing posted, nothing remembered', async (t) => {
  const w = await world(t, { setUp: false });
  const m = createMember(w.guild, { username: 'early' });
  const mark = w.client.calls.mark();
  assert.equal(await postWelcome(w.ctx, m, 'ru'), null);
  assert.equal(w.g.welcomed[m.id], undefined);
  assert.deepEqual(w.client.calls.since(mark), []);
});

test('Discord\'s own "joined the server" messages are deleted — only those, only with welcome.deleteJoinMessages, only in managed servers', async (t) => {
  const w = await world(t);
  const system = w.guild.systemChannel ?? w.guild.fake.general;
  const joiner = createMember(w.guild, { username: 'joiner' });
  const joined = () => createMessage(system, { author: joiner, type: MessageType.UserJoin });

  const join = joined();
  const hello = createMessage(system, { author: joiner, content: 'hi all' });
  const mark = w.client.calls.mark();
  await w.client.emitAsync(Events.MessageCreate, join);
  await w.client.emitAsync(Events.MessageCreate, hello);
  assert.equal(join.deleted, true);
  assert.equal(system.messages.cache.has(join.id), false);
  assert.equal(hello.deleted, false, 'normal messages stay');
  assert.deepEqual(w.client.calls.since(mark).map((e) => [e.op, e.targetId]), [['message.delete', join.id]]);

  w.ctx.guildId = '100000000000000001'; // GUILD_ID points at another server
  const elsewhere = joined();
  await w.client.emitAsync(Events.MessageCreate, elsewhere);
  assert.equal(elsewhere.deleted, false);
  w.ctx.guildId = null;

  w.state.config = deepMerge(w.state.config, { welcome: { deleteJoinMessages: false } });
  const kept = joined();
  await w.client.emitAsync(Events.MessageCreate, kept);
  assert.equal(kept.deleted, false);
  assert.deepEqual(w.logs.of('warn'), []);
});

test('"joined the server" messages: already deleted → silent; Discord refuses → a console warning, never an exception', async (t) => {
  const w = await world(t);
  const system = w.guild.systemChannel ?? w.guild.fake.general;
  const joiner = createMember(w.guild, { username: 'joiner' });

  const gone = createMessage(system, { author: joiner, type: MessageType.UserJoin });
  removeMessage(gone); // a moderator was quicker
  await w.client.emitAsync(Events.MessageCreate, gone);
  assert.deepEqual(w.logs.of('warn'), []);

  w.client.calls.failOn('message.delete', { code: 50013 });
  const refused = createMessage(system, { author: joiner, type: MessageType.UserJoin });
  await w.client.emitAsync(Events.MessageCreate, refused);
  assert.equal(refused.deleted, false);
  assert.ok(w.logs.has('[welcome] Could not delete a "joined the server" message: Missing Permissions', 'warn'));
});
