// /setup against the fake Discord (test/helpers/fake-discord.js): the real setup module, the real
// config/layout, a temporary store. Every scenario checks the server Discord would end up with
// (permissionsFor = Discord's overwrite algorithm) and the requests that were sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ApplicationCommandOptionType,
  ChannelType,
  GuildDefaultMessageNotifications,
  GuildExplicitContentFilter,
  GuildFeature,
  GuildSystemChannelFlags,
  GuildVerificationLevel,
  InteractionContextType,
  MessageFlags,
  OverwriteType,
  PermissionFlagsBits as P,
} from 'discord.js';
import setup from '../src/features/setup.js';
import content from '../src/features/content.js';
import language from '../src/features/language.js';
import { LANGS } from '../src/core/i18n.js';
import { fileHash, listEmojiAssets, resolveAsset } from '../src/core/assets.js';
import { parseColor } from '../src/core/util.js';
import {
  DEFAULT_EVERYONE_PERMISSIONS,
  addChannel,
  addEmoji,
  addRole,
  createChatInput,
  createFakeGuild,
  createMember,
  createMessage,
  createThread,
  flushAsync,
  makeTestContext,
  removeChannel,
  removeRole,
  textOf,
  visibleChannels,
} from './helpers/fake-discord.js';
import { cleanAll, pressButton, reportButtons } from './helpers/setup-world.js';

const DISCORD_TYPE = {
  text: ChannelType.GuildText,
  announcement: ChannelType.GuildAnnouncement,
  forum: ChannelType.GuildForum,
  voice: ChannelType.GuildVoice,
  stage: ChannelType.GuildStageVoice,
};
const FALLBACK = { announcement: 'text', forum: 'text', stage: 'voice' };
const TEXT_GROUP = new Set([ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum]);
const VOICE_GROUP = new Set([ChannelType.GuildVoice, ChannelType.GuildStageVoice]);
const bits = (names) => names.reduce((acc, name) => acc | P[name], 0n);
const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// ----------------------------------------------------------------------------- helpers

/** A real ctx (temp store, shipped config/layout) + a fresh fake server (owner, bot, #general …). */
async function world(t, { config, layout, guild = {}, syncAll, modules } = {}) {
  const env = await makeTestContext({ t, config, layout, syncAll, modules });
  const fakeGuild = createFakeGuild({ client: env.client, ...guild });
  return { ...env, guild: fakeGuild, owner: fakeGuild.fake.owner, g: env.store.guild(fakeGuild.id) };
}

const staffChat = (w) => w.ctx.channel(w.guild, 'staff.chat');

/** Run /setup the way Discord delivers it (default: by the owner, from staff.chat once it exists, else #general). */
async function runSetup(w, { member = w.owner, channel, clean, locale = 'en-US' } = {}) {
  const where = channel ?? staffChat(w) ?? w.guild.fake.general;
  const interaction = createChatInput({
    guild: w.guild,
    member,
    channel: where,
    command: setup.commands[0],
    options: clean === undefined ? {} : { clean },
    locale,
  });
  const mark = w.client.calls.mark();
  await setup.handlers.setup(w.ctx, interaction);
  return {
    interaction,
    channel: where,
    calls: w.client.calls.since(mark),
    mutations: w.client.calls.mutations(mark),
    report: textOf(interaction),
  };
}

const describe = (w, entries) => w.client.calls.describe(entries);

/** Layout keys (or #name for channels outside the layout) of the channels `who` can see. */
function visibleKeys(w, who) {
  return visibleChannels(w.guild, who)
    .map((c) => w.ctx.channelKeyOf(w.guild, c.id) ?? `#${c.name}`)
    .sort();
}

const planKeys = (w, pred) => w.ctx.plan.channels.filter(pred).map((c) => c.key).sort();

/** The plan's overwrites with real ids, as Discord stores them. */
function planOverwrites(w, list) {
  const ids = { everyone: w.guild.id, ...w.g.roles };
  return list
    .map((o) => ({ id: ids[o.target], type: OverwriteType.Role, allow: bits(o.allow), deny: bits(o.deny) }))
    .sort(byId);
}

function overwritesOf(channel) {
  return [...channel.permissionOverwrites.cache.values()]
    .map((o) => ({ id: o.id, type: o.type, allow: o.allow.bitfield, deny: o.deny.bitfield }))
    .sort(byId);
}

const byRawPosition = (a, b) => a.rawPosition - b.rawPosition || (BigInt(a.id) < BigInt(b.id) ? -1 : 1);

/** Every stored layout category/channel id still exists. */
function assertLayoutIntact(w) {
  for (const cat of w.ctx.plan.categories) assert.ok(w.ctx.category(w.guild, cat.key), `category ${cat.key} exists`);
  for (const ch of w.ctx.plan.channels) assert.ok(w.ctx.channel(w.guild, ch.key), `channel ${ch.key} exists`);
}

// ============================================================================= fresh server

test('fresh server: the four roles are created once, as planned, ordered admin > moderator > ru/en below the bot', async (t) => {
  const w = await world(t);
  const r = await runSetup(w);
  const plan = w.ctx.plan.roles;

  const creates = r.calls.filter((e) => e.op === 'roles.create');
  assert.deepEqual(creates.map((e) => e.args[0].name), plan.map((def) => def.name));
  for (const def of plan) {
    const role = w.ctx.role(w.guild, def.key);
    assert.ok(role, `role ${def.key} stored`);
    assert.equal(role.name, def.name);
    assert.equal(role.permissions.bitfield, bits(def.permissions), `${def.key} permissions`);
    assert.equal(role.colors.primaryColor, parseColor(def.color) ?? 0, `${def.key} colour`);
    assert.equal(role.hoist, def.hoist, `${def.key} hoist`);
    assert.equal(role.mentionable, def.mentionable, `${def.key} mentionable`);
  }
  const pos = (key) => w.ctx.role(w.guild, key).position;
  const bot = w.guild.members.me.roles.highest.position;
  assert.ok(bot > pos('admin') && pos('admin') > pos('moderator'), 'bot > admin > moderator');
  for (const lang of LANGS) assert.ok(pos('moderator') > pos(lang), `moderator > ${lang}`);

  const everyone = w.guild.roles.everyone.permissions;
  assert.ok(!everyone.has(P.MentionEveryone, false), '@everyone can no longer ping everyone');
  assert.equal(everyone.bitfield, DEFAULT_EVERYONE_PERMISSIONS & ~P.MentionEveryone, 'nothing else of @everyone changed');
});

test('fresh server: every plan category and channel is created exactly once, with its type, parent, name, topic and overwrites', async (t) => {
  const w = await world(t);
  const r = await runSetup(w);
  const { plan } = w.ctx;

  const creates = r.calls.filter((e) => e.op === 'channels.create');
  assert.ok(creates.every((e) => !e.error), describe(w, creates.filter((e) => e.error)).join('\n'));
  assert.equal(creates.length, plan.categories.length + plan.channels.length, 'one request per category/channel');
  const createdIds = creates.map((e) => e.result.id).sort();
  const storedIds = [...Object.values(w.g.categories), ...Object.values(w.g.channels)].sort();
  assert.deepEqual(createdIds, storedIds, 'everything created was stored under its key, nothing twice');

  for (const cat of plan.categories) {
    const ch = w.ctx.category(w.guild, cat.key);
    assert.equal(ch.type, ChannelType.GuildCategory, cat.key);
    assert.equal(ch.name, cat.name, cat.key);
    assert.deepEqual(overwritesOf(ch), planOverwrites(w, cat.overwrites), `${cat.key} overwrites`);
  }
  for (const def of plan.channels) {
    const ch = w.ctx.channel(w.guild, def.key);
    assert.equal(ch.type, DISCORD_TYPE[def.type], `${def.key} type (Community is on)`);
    assert.equal(ch.parentId, w.g.categories[def.categoryKey], `${def.key} parent`);
    assert.equal(ch.name, def.name, `${def.key} name`);
    if (def.topic) assert.equal(ch.topic, def.topic, `${def.key} topic`);
    assert.deepEqual(overwritesOf(ch), planOverwrites(w, def.overwrites), `${def.key} overwrites`);
  }
  // Safety: overwrites are part of the create request itself, so a half-finished run never exposes a channel.
  for (const e of creates) {
    const key = w.ctx.channelKeyOf(w.guild, e.result.id);
    const def = key ? plan.channels.find((c) => c.key === key) : plan.categories.find((c) => w.g.categories[c.key] === e.result.id);
    assert.deepEqual(
      e.args[0].permissionOverwrites.map((o) => ({ id: o.id, type: o.type, allow: o.allow, deny: o.deny })).sort(byId),
      planOverwrites(w, def.overwrites),
      `create request of ${def.key} carries the overwrites`,
    );
  }
});

test('fresh server: Community is turned on (rules + updates channels, its requirements) before the announcement/forum/stage channels', async (t) => {
  const w = await world(t);
  const r = await runSetup(w);
  const { guild, ctx } = w;

  assert.ok(guild.features.includes(GuildFeature.Community));
  assert.equal(guild.rulesChannelId, ctx.channel(guild, `${LANGS[0]}.rules`).id, 'rules channel = first language rules');
  assert.equal(guild.publicUpdatesChannelId, ctx.channel(guild, 'staff.updates').id);
  assert.ok(guild.verificationLevel >= GuildVerificationLevel.Low);
  assert.equal(guild.explicitContentFilter, GuildExplicitContentFilter.AllMembers);
  assert.equal(w.g.setup.community, true);
  for (const lang of LANGS) {
    assert.equal(ctx.channel(guild, `${lang}.announcements`).type, ChannelType.GuildAnnouncement);
    assert.equal(ctx.channel(guild, `${lang}.wipe`).type, ChannelType.GuildAnnouncement);
    assert.equal(ctx.channel(guild, `${lang}.ideas`).type, ChannelType.GuildForum);
    assert.equal(ctx.channel(guild, `${lang}.stage`).type, ChannelType.GuildStageVoice);
  }
  const requests = r.calls.filter((e) => e.op === 'guild.edit' && e.keys.includes('features'));
  const [community] = requests;
  const communityTypes = [ChannelType.GuildAnnouncement, ChannelType.GuildForum, ChannelType.GuildStageVoice];
  const firstCommunityType = r.calls.find((e) => e.op === 'channels.create' && communityTypes.includes(e.args[0].type));
  assert.equal(requests.length, 1, 'Community requested once');
  assert.ok(!community.error, 'and accepted');
  assert.ok(community.seq < firstCommunityType.seq, 'Community before the channels that need it');
  assert.match(r.report, /\*\*Community mode:\*\* on/);
});

test('fresh server: channels are sorted like the layout (categories first, then each category in plan order)', async (t) => {
  const w = await world(t);
  await runSetup(w);
  const { plan } = w.ctx;
  const categories = [...w.guild.channels.cache.values()].filter((c) => c.type === ChannelType.GuildCategory).sort(byRawPosition);
  assert.deepEqual(
    categories.slice(0, plan.categories.length).map((c) => c.id),
    plan.categories.map((cat) => w.g.categories[cat.key]),
    'layout categories on top, in plan order',
  );
  assert.deepEqual(categories.map((c) => c.position), categories.map((_, i) => i), 'no ties');
  for (const cat of plan.categories) {
    const parentId = w.g.categories[cat.key];
    for (const group of [TEXT_GROUP, VOICE_GROUP]) {
      const actual = [...w.guild.channels.cache.values()]
        .filter((c) => c.parentId === parentId && group.has(c.type))
        .sort(byRawPosition)
        .map((c) => c.id);
      const wanted = cat.channels.map((def) => w.ctx.channel(w.guild, def.key)).filter((c) => group.has(c.type)).map((c) => c.id);
      assert.deepEqual(actual, wanted, `order inside ${cat.key}`);
    }
  }
});

test('fresh server: join messages suppressed, notifications = mentions, icon, permanent invite, emojis from assets/emojis', async (t) => {
  const w = await world(t);
  const r = await runSetup(w);
  const { guild, ctx, g } = w;

  const flags = guild.systemChannelFlags;
  assert.ok(flags.has(GuildSystemChannelFlags.SuppressJoinNotifications), 'join messages suppressed');
  assert.ok(flags.has(GuildSystemChannelFlags.SuppressJoinNotificationReplies), 'join sticker replies suppressed');
  assert.equal(guild.defaultMessageNotifications, GuildDefaultMessageNotifications.OnlyMentions);

  const logo = resolveAsset(ctx.config.assets.logo);
  assert.ok(logo, 'the real logo exists in assets/');
  const icon = r.calls.filter((e) => e.op === 'guild.edit' && e.keys.includes('icon'));
  assert.equal(icon.length, 1);
  assert.equal(icon[0].args[0].icon, logo);
  assert.equal(g.meta.iconHash, fileHash(logo));
  assert.ok(guild.icon);

  const gate = ctx.channel(guild, 'gate.language');
  const invite = guild.invites.cache.get(g.invite);
  assert.ok(invite, 'invite stored');
  assert.equal(invite.channelId, gate.id);
  assert.equal(invite.maxAge, 0, 'permanent');
  assert.equal(invite.maxUses, 0, 'unlimited');
  assert.equal(invite.inviterId, w.client.user.id);
  assert.equal(ctx.inviteUrl(guild), `https://discord.gg/${g.invite}`);
  assert.ok(r.report.includes(`https://discord.gg/${g.invite}`), 'the invite is in the report');

  const files = listEmojiAssets();
  assert.ok(files.length >= 2, 'the real Plaque Rust emojis are in assets/emojis');
  const uploads = r.calls.filter((e) => e.op === 'emojis.create');
  assert.deepEqual(uploads.map((e) => e.args[0].name).sort(), files.map((f) => f.name).sort());
  assert.deepEqual(uploads.map((e) => e.args[0].attachment).sort(), files.map((f) => f.path).sort());
  for (const f of files) {
    assert.ok(guild.emojis.cache.has(g.emojis[f.name]?.id), `:${f.name}: uploaded and stored`);
    assert.equal(g.emojis[f.name].animated, false);
  }
  assert.match(r.report, new RegExp(`\\*\\*Emojis uploaded:\\*\\* ${files.length}`));
});

test('fresh server: ephemeral report in the admin\'s language, a copy in staff.chat in the staff language, then setup is done', async (t) => {
  const w = await world(t);
  const r = await runSetup(w, { locale: 'ru' });
  const i = r.interaction;

  assert.equal(i.responses[0].type, 'deferReply');
  assert.ok(i.responses[0].payload.flags & MessageFlags.Ephemeral, 'deferred ephemerally');
  assert.equal(i.deprecations.length, 0, 'no deprecated `ephemeral: true`');
  assert.equal(i.lastResponse.type, 'editReply');
  assert.ok(i.response.flags.has(MessageFlags.Ephemeral), 'the report is only shown to the admin');
  const embed = i.response.embeds[0];
  assert.equal(embed.title, '⚠️ Настройка завершена с предупреждениями', 'warnings: #general and General are visible');
  assert.match(embed.description, /\*\*Роли:\*\* создано — 4, обновлено — 1/);
  const created = w.ctx.plan.categories.length + w.ctx.plan.channels.length;
  assert.match(embed.description, new RegExp(`создано — ${created}, обновлено — 0, удалено — 0`));
  assert.match(r.report, /Новые участники всё ещё видят каналы, которых нет в макете \(2\): #general, 🔊 General/);
  assert.ok(r.report.includes(`<#${w.ctx.channel(w.guild, 'gate.language').id}>`), 'next steps point at the language channel');

  const copies = r.calls.filter((e) => e.op === 'channel.send');
  assert.equal(copies.length, 1);
  assert.equal(copies[0].targetId, staffChat(w).id);
  const copy = copies[0].result;
  assert.equal(copy.embeds[0].title, '⚠️ Server setup finished with warnings', 'staff copy in config.staffLanguage (en)');
  assert.deepEqual(copy.pings, { users: [], roles: [], everyone: false, repliedUser: false }, 'the copy pings nobody');

  assert.equal(w.g.setup.done, true);
  assert.equal(typeof w.g.setup.at, 'number');
  assert.deepEqual(w.syncAllCalls, [w.guild.id], 'every module re-posts its messages once');
});

test('a second /setup run sends ZERO structural requests (only the report)', async (t) => {
  const w = await world(t);
  await runSetup(w);
  const r = await runSetup(w);
  assert.deepEqual(describe(w, r.mutations), [], 'nothing created, edited, moved or deleted');
  assert.deepEqual(
    r.calls.filter((e) => e.kind === 'message').map((e) => `${e.op} ${e.target}`),
    [`channel.send ${staffChat(w).name}`],
    'only the staff copy of the report',
  );
  assert.match(r.report, /\*\*Roles:\*\* 0 created · 0 updated/);
  assert.match(r.report, /\*\*Categories and channels:\*\* 0 created · 0 updated · 0 deleted/);
  assert.match(r.report, /\*\*Emojis uploaded:\*\* 0/);
});

test('/setup then the modules\' sync (content + language): posts once, and a second /setup re-posts nothing', async (t) => {
  const w = await world(t, { modules: [content, language] });
  await runSetup(w, { clean: true });
  await flushAsync();
  const gate = w.ctx.channel(w.guild, 'gate.language');
  assert.ok(w.g.messages['panel:language'], 'language panel posted');
  assert.equal(w.g.messages['panel:language'].channelId, gate.id);
  for (const lang of LANGS) assert.ok(w.g.messages[`content:${lang}.info`], `${lang} info post`);
  const r = await runSetup(w);
  await flushAsync();
  assert.deepEqual(
    r.calls.filter((e) => e.kind === 'message').map((e) => `${e.op} ${e.target}`),
    [`channel.send ${staffChat(w).name}`],
    'panels and posts unchanged',
  );
  assert.deepEqual(w.logs.of('error'), []);
});

// ============================================================================= who sees what

test('with clean:true + "Delete" a newcomer ends up seeing ONLY gate.language (read-only); #general goes a minute later', async (t) => {
  const w = await world(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const newcomer = createMember(w.guild, { username: 'newcomer' });
  const general = w.guild.fake.general;
  const r = await runSetup(w, { channel: general, clean: true });
  assert.ok(!r.calls.some((e) => e.op === 'channel.delete'), 'the run itself deletes nothing: it asks first');
  const c = await pressButton(w, r); // pressed in #general, where /setup ran

  const deleted = c.calls.filter((e) => e.op === 'channel.delete');
  assert.deepEqual(deleted.map((e) => e.target).sort(), ['General', 'Text Channels', 'Voice Channels'].sort());
  const firstCategory = deleted.findIndex((e) => e.target.endsWith('Channels'));
  assert.ok(deleted.slice(firstCategory).every((e) => e.target.endsWith('Channels')), 'channels first, then their categories');
  assert.ok(w.guild.channels.cache.has(general.id), 'the channel the button was pressed in survives for now');
  assert.match(c.content, /will be deleted in 1 minute/);
  assert.deepEqual(visibleKeys(w, newcomer), ['#general', 'gate.language']);

  t.mock.timers.tick(60_000);
  await flushAsync();
  assert.ok(!w.guild.channels.cache.has(general.id), '#general deleted after a minute');
  assert.deepEqual(visibleKeys(w, newcomer), ['gate.language'], 'a newcomer sees only the language channel');
  assert.deepEqual(visibleKeys(w, w.guild.roles.everyone), ['gate.language']);

  const perms = w.ctx.channel(w.guild, 'gate.language').permissionsFor(newcomer);
  assert.ok(perms.has(P.ReadMessageHistory));
  for (const flag of [P.SendMessages, P.AddReactions, P.CreatePublicThreads, P.CreatePrivateThreads, P.SendMessagesInThreads]) {
    assert.ok(!perms.has(flag), `newcomer cannot use ${flag} in the language channel`);
  }
});

test('language members see the gate + exactly their own language; moderators also staff + logs but not adminOnly; admins all', async (t) => {
  const w = await world(t);
  await runSetup(w);
  await cleanAll(w); // from staff.chat: only layout channels remain
  const { guild, ctx } = w;
  const role = (key) => ctx.role(guild, key);
  const members = {
    ru: createMember(guild, { roles: [role('ru')] }),
    en: createMember(guild, { roles: [role('en')] }),
    modEn: createMember(guild, { roles: [role('moderator'), role('en')] }),
    admin: createMember(guild, { roles: [role('admin')] }),
  };
  const staffKeys = planKeys(w, (c) => c.scope === 'staff' && !c.adminOnly);
  const adminOnly = planKeys(w, (c) => c.adminOnly);
  assert.deepEqual(adminOnly, ['staff.adminchat', 'staff.adminvoice']);
  assert.ok(staffKeys.includes('staff.modlog') && staffKeys.includes('staff.chat'), 'both staff categories (staff + logs)');

  for (const lang of LANGS) {
    assert.deepEqual(visibleKeys(w, members[lang]), ['gate.language', ...planKeys(w, (c) => c.lang === lang)].sort(), `${lang} member`);
  }
  assert.deepEqual(
    visibleKeys(w, members.modEn),
    ['gate.language', ...planKeys(w, (c) => c.lang === 'en'), ...staffKeys].sort(),
    'moderator (en): en section + staff/logs, no admin-only channel, no ru section',
  );
  assert.deepEqual(visibleKeys(w, members.admin), planKeys(w, () => true), 'admins see every channel');
  for (const key of adminOnly) {
    const ch = ctx.channel(guild, key);
    assert.ok(!ch.permissionsFor(members.modEn).has(P.ViewChannel), `${key} hidden from moderators`);
    assert.ok(!ch.permissionsFor(role('moderator')).has(P.ViewChannel), `${key} hidden from the Moderator role`);
    assert.ok(ch.permissionsFor(members.admin).has(P.ViewChannel), `${key} visible to admins`);
  }

  // Categories: staff areas are invisible to members, visible to moderators.
  for (const key of ['staff', 'logs', 'tickets']) {
    const cat = ctx.category(guild, key);
    assert.ok(!cat.permissionsFor(members.ru).has(P.ViewChannel), `${key} category hidden from members`);
    assert.ok(cat.permissionsFor(members.modEn).has(P.ViewChannel), `${key} category visible to moderators`);
  }

  // Writing / connecting follows readonly / locked.
  const can = (member, key, flag) => ctx.channel(guild, key).permissionsFor(member).has(flag);
  assert.ok(!can(members.ru, 'ru.rules', P.SendMessages) && can(members.ru, 'ru.chat', P.SendMessages));
  assert.ok(!can(members.ru, 'ru.wipe', P.SendMessages), 'only the bot and admins post wipes');
  assert.ok(can(members.ru, 'ru.chill1', P.Connect) && !can(members.ru, 'ru.divider', P.Connect));
  assert.ok(can(members.modEn, 'staff.chat', P.SendMessages) && can(members.modEn, 'staff.commands', P.SendMessages));
  assert.ok(!can(members.modEn, 'staff.announcements', P.SendMessages), 'staff announcements: admins only');
  assert.ok(!can(members.modEn, 'staff.modlog', P.SendMessages), 'logs are read-only');
  assert.ok(can(members.modEn, 'staff.voice', P.Connect), 'moderators can join the staff voice channel');
});

test('moderatorsSeeBothLanguages: true → a moderator sees both language sections', async (t) => {
  const w = await world(t, { config: { staff: { moderatorsSeeBothLanguages: true } } });
  await runSetup(w);
  await cleanAll(w);
  const mod = createMember(w.guild, { roles: [w.ctx.role(w.guild, 'moderator')] });
  const keys = visibleKeys(w, mod);
  for (const lang of LANGS) assert.ok(planKeys(w, (c) => c.lang === lang).every((k) => keys.includes(k)), `sees all of ${lang}`);
  assert.ok(!keys.includes('staff.adminchat'));
});

// ============================================================================= Community refused / off

test('Community refused: fallback channel types + a warning; later runs retry it and convert announcement channels in place', async (t) => {
  const w = await world(t, { guild: { communityMode: 'reject' } });
  const { guild, ctx } = w;
  const r1 = await runSetup(w);
  for (const lang of LANGS) {
    assert.equal(ctx.channel(guild, `${lang}.announcements`).type, ChannelType.GuildText);
    assert.equal(ctx.channel(guild, `${lang}.wipe`).type, ChannelType.GuildText);
    assert.equal(ctx.channel(guild, `${lang}.ideas`).type, ChannelType.GuildText);
    assert.equal(ctx.channel(guild, `${lang}.stage`).type, ChannelType.GuildVoice);
  }
  for (const def of ctx.plan.channels) {
    assert.equal(ctx.channel(guild, def.key).type, DISCORD_TYPE[FALLBACK[def.type] ?? def.type], `${def.key} fallback type`);
    assert.deepEqual(overwritesOf(ctx.channel(guild, def.key)), planOverwrites(w, def.overwrites), `${def.key} still protected`);
  }
  assert.ok(!guild.features.includes(GuildFeature.Community));
  assert.equal(w.g.setup.community, false);
  assert.match(r1.report, /Could not turn on Community mode \(Invalid Form Body/);
  assert.match(r1.report, /\*\*Community mode:\*\* off/);
  const ru = createMember(guild, { roles: [ctx.role(guild, 'ru')] });
  assert.ok(!ctx.channel(guild, 'ru.announcements').permissionsFor(ru).has(P.SendMessages), 'fallback announcements stay read-only');

  const r2 = await runSetup(w);
  assert.deepEqual(
    r2.mutations.map((e) => [e.op, e.keys.includes('features'), e.error?.code]),
    [['guild.edit', true, 50035]],
    'the only request that changes anything is the retry of Community',
  );

  guild.fake.communityMode = 'accept';
  const wipe = ctx.channel(guild, 'ru.wipe');
  const old = createMessage(wipe, { author: w.client.user, content: 'old wipe post' });
  const r3 = await runSetup(w, { locale: 'ru' });
  assert.ok(guild.features.includes(GuildFeature.Community));
  assert.equal(w.g.setup.community, true);
  const converted = r3.mutations.filter((e) => e.op === 'channel.edit');
  assert.deepEqual(converted.map((e) => e.keys), converted.map(() => ['type']), 'converted with setType, nothing else');
  assert.deepEqual(
    converted.map((e) => ctx.channelKeyOf(guild, e.targetId)).sort(),
    planKeys(w, (c) => c.type === 'announcement'),
  );
  for (const key of planKeys(w, (c) => c.type === 'announcement')) assert.equal(ctx.channel(guild, key).type, ChannelType.GuildAnnouncement);
  assert.equal(ctx.channel(guild, 'ru.wipe').id, wipe.id, 'same channel');
  assert.ok(ctx.channel(guild, 'ru.wipe').messages.cache.has(old.id), 'its messages are kept');
  assert.equal(ctx.channel(guild, 'ru.ideas').type, ChannelType.GuildText, 'a forum cannot be converted: kept, with a warning');
  assert.match(r3.report, /#💡・ваши-идеи — это текстовый канал, а по макету здесь нужен другой тип: форум/);
  assert.match(r3.report, /🔊 Трибуна — это голосовой канал, а по макету здесь нужен другой тип: трибуна/);

  const r4 = await runSetup(w);
  assert.deepEqual(describe(w, r4.mutations), [], 'idempotent after the conversion');
});

test('Discord accepting the Community request without enabling it is reported too', async (t) => {
  const w = await world(t, { guild: { communityMode: 'ignore' } });
  const r = await runSetup(w);
  assert.ok(!w.guild.features.includes(GuildFeature.Community));
  assert.equal(w.g.setup.community, false);
  assert.match(r.report, /Could not turn on Community mode \(Discord did not turn it on\)/);
  assert.equal(w.ctx.channel(w.guild, 'en.announcements').type, ChannelType.GuildText);
});

test('community.enable: false → no Community request, fallback types, no Community warning', async (t) => {
  const w = await world(t, { config: { community: { enable: false } } });
  const r = await runSetup(w);
  assert.ok(!r.calls.some((e) => e.op === 'guild.edit' && e.keys.includes('features')));
  assert.equal(w.ctx.channel(w.guild, 'ru.announcements').type, ChannelType.GuildText);
  assert.equal(w.ctx.channel(w.guild, 'en.stage').type, ChannelType.GuildVoice);
  assert.doesNotMatch(r.report, /Could not turn on Community/);
  assert.match(r.report, /\*\*Community mode:\*\* off/);
  assert.equal(w.guild.defaultMessageNotifications, GuildDefaultMessageNotifications.OnlyMentions, 'set by the settings step instead');
});

// ============================================================================= clean-up

test('clean:true deletes only channels outside the layout: never layout channels, tickets, temp voice, threads or the command channel', async (t) => {
  const w = await world(t);
  await runSetup(w);
  const { guild, ctx, g } = w;
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const ticket = addChannel(guild, { name: 'ticket-0001-bob', parent: ctx.category(guild, 'tickets') });
  g.tickets.open[ticket.id] = { userId: '1', number: 1, lang: 'en', createdAt: Date.now(), subject: 'help' };
  const lostTicket = addChannel(guild, { name: 'ticket-0002-amy', parent: ctx.category(guild, 'tickets') });
  const temp = addChannel(guild, { name: '🔊│bob', type: ChannelType.GuildVoice, parent: ctx.category(guild, 'ru.create') });
  g.tempVoice[temp.id] = { ownerId: '1', createdAt: Date.now() };
  const thread = createThread(ctx.channel(guild, 'ru.chat'), { name: 'some thread' });
  const junk = addChannel(guild, { name: 'junk', parent: ctx.category(guild, 'ru.communication') });
  const oldCategory = addChannel(guild, { name: 'OLD STUFF', type: ChannelType.GuildCategory });
  const oldChat = addChannel(guild, { name: 'old-chat', parent: oldCategory });

  const r = await runSetup(w, { channel: staffChat(w), clean: true });
  assert.ok(!r.calls.some((e) => e.op === 'channel.delete'), 'nothing is deleted before the confirmation');
  assert.match(r.report, /0 created · 0 updated · 0 deleted/);
  const c = await pressButton(w, r);
  const deleted = c.calls.filter((e) => e.op === 'channel.delete');
  assert.deepEqual(
    deleted.map((e) => e.target).sort(),
    ['General', 'OLD STUFF', 'Text Channels', 'Voice Channels', 'general', 'junk', 'old-chat'].sort(),
  );
  assert.ok(deleted.every((e) => !e.error));
  const categoryAt = deleted.findIndex((e) => ['OLD STUFF', 'Text Channels', 'Voice Channels'].includes(e.target));
  assert.ok(deleted.slice(categoryAt).every((e) => ['OLD STUFF', 'Text Channels', 'Voice Channels'].includes(e.target)), 'categories last');
  for (const ch of [ticket, lostTicket, temp, thread]) assert.ok(guild.channels.cache.has(ch.id), `${ch.name} kept`);
  for (const ch of [junk, oldCategory, oldChat]) assert.ok(!guild.channels.cache.has(ch.id), `${ch.name} deleted`);
  assertLayoutIntact(w);
  assert.match(c.content, /^🗑️ Deleted \(7\): /, 'the names of what was deleted');
  for (const name of ['#junk', '#old-chat', '#general', '🔊 General', '📁 OLD STUFF', '📁 Text Channels', '📁 Voice Channels']) {
    assert.ok(c.content.includes(name), `${name} is named in the result`);
  }
  assert.doesNotMatch(c.content, /will be deleted in 1 minute/, 'staff.chat is a layout channel: never deleted');

  t.mock.timers.tick(60_000);
  await flushAsync();
  assert.ok(staffChat(w), 'nothing scheduled for later');
  assert.equal(w.client.calls.count('channel.delete'), deleted.length);
});

test('clean:true + "Delete" in a channel outside the layout (or a thread in it): that channel is deleted only a minute later', async (t) => {
  const w = await world(t);
  await runSetup(w, { clean: true }); // from #general: its buttons are never pressed
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const here = addChannel(w.guild, { name: 'setup-here' });
  const thread = createThread(here, { name: 'asking in a thread' });
  const r = await runSetup(w, { channel: thread, clean: true });
  const c = await pressButton(w, r, { channel: thread });
  assert.ok(w.guild.channels.cache.has(here.id), 'not deleted yet');
  assert.match(c.content, /🕐 This channel is not part of the layout and will be deleted in 1 minute\./);
  assert.ok(!c.calls.some((e) => e.op === 'channel.delete' && e.targetId === here.id));
  t.mock.timers.tick(59_000);
  await flushAsync();
  assert.ok(w.guild.channels.cache.has(here.id), 'still there after 59 s');
  t.mock.timers.tick(1_000);
  await flushAsync();
  assert.ok(!w.guild.channels.cache.has(here.id), 'deleted after a minute');
  assertLayoutIntact(w);
});

test('clean:true never deletes anything when the channel list could not be read', async (t) => {
  const w = await world(t);
  await runSetup(w);
  const before = w.guild.channels.cache.size;
  const doneAt = w.g.setup.at;
  w.client.calls.failOn('channels.fetch', { code: 0, message: 'Service unavailable' });
  const r = await runSetup(w, { clean: true });
  assert.equal(r.calls.filter((e) => e.op === 'channel.delete').length, 0, 'no deletion');
  assert.equal(w.guild.channels.cache.size, before);
  assert.match(r.report, /The step "Categories and channels" failed: Service unavailable/);
  assert.match(r.report, /Nothing was deleted: the clean-up was skipped/);
  assert.deepEqual(reportButtons(r), [], 'no "Delete" button for a list made from an incomplete picture');
  assert.ok(!r.calls.some((e) => e.op === 'channels.setPositions'), 'nothing reordered from an incomplete picture');
  assert.equal(w.g.setup.at, doneAt, 'not marked as a completed setup again');
});

test('a layout category that cannot be re-created: its channels are skipped (warned once), survive clean:true hidden, and are repaired later', async (t) => {
  const w = await world(t);
  await runSetup(w);
  const { guild, ctx, g } = w;
  const category = ctx.category(guild, 'ru.communication');
  const name = category.name;
  const orphanIds = ctx.plan.channels.filter((c) => c.categoryKey === 'ru.communication').map((c) => g.channels[c.key]);
  removeChannel(category); // deleted by hand in Discord: its channels lose their category
  const stop = w.client.calls.failOn('channels.create', { when: (e) => e.target === name, times: Infinity });

  const r = await runSetup(w, { clean: true });
  const warnings = w.logs.of('warn').filter((m) => m.includes(name));
  assert.equal(warnings.length, 2, `create failure + skipped channels, not repeated in pass B:\n${warnings.join('\n')}`);
  assert.match(warnings.join('\n'), /Could not create the category "КОММУНИКАЦИЯ": Missing Permissions/);
  assert.match(warnings.join('\n'), /Skipped the channels of the category "КОММУНИКАЦИЯ"/);
  const c = await pressButton(w, r);
  assert.ok(c.calls.some((e) => e.op === 'channel.delete'), 'the clean-up did run');
  const newcomer = createMember(guild, { username: 'newcomer' });
  for (const id of orphanIds) {
    const ch = guild.channels.cache.get(id);
    assert.ok(ch, 'orphaned layout channel is not deleted by clean');
    assert.equal(ch.parentId, null);
    assert.ok(!ch.permissionsFor(newcomer).has(P.ViewChannel), `${ch.name} still hidden from newcomers`);
    assert.ok(!c.content.includes(ch.name), `${ch.name} is not in the result`);
  }
  assert.ok(!c.calls.some((e) => e.op === 'channel.delete' && orphanIds.includes(e.targetId)));

  stop();
  await runSetup(w);
  const repaired = ctx.category(guild, 'ru.communication');
  assert.ok(repaired && repaired.id !== category.id, 'category re-created');
  for (const id of orphanIds) assert.equal(guild.channels.cache.get(id).parentId, repaired.id, 'orphans moved back, same channels');
  const r3 = await runSetup(w);
  assert.deepEqual(describe(w, r3.mutations), [], 'idempotent after the repair');
});

test('fresh server where one category cannot be created: the rest is built, the next run creates what is missing', async (t) => {
  const w = await world(t);
  const stop = w.client.calls.failOn('channels.create', { when: (e) => e.target === 'КОММУНИКАЦИЯ', times: Infinity });
  const r = await runSetup(w);
  assert.equal(w.ctx.channel(w.guild, 'ru.chat'), null);
  assert.equal(w.ctx.channel(w.guild, 'ru.ideas'), null);
  assert.ok(w.ctx.channel(w.guild, 'en.chat') && w.ctx.channel(w.guild, 'en.ideas'));
  assert.equal(w.logs.of('warn').filter((m) => m.includes('КОММУНИКАЦИЯ')).length, 2);
  assert.match(r.report, /Could not create the category "КОММУНИКАЦИЯ"/);
  stop();
  const r2 = await runSetup(w);
  const missing = 1 + w.ctx.plan.channels.filter((c) => c.categoryKey === 'ru.communication').length;
  assert.equal(r2.calls.filter((e) => e.op === 'channels.create').length, missing);
  assertLayoutIntact(w);
});

test('existing Community server whose rules channel is #general: /setup moves Community to the layout channels, then clean can delete it', async (t) => {
  const w = await world(t, {
    guild: { features: [GuildFeature.Community], verificationLevel: GuildVerificationLevel.Low, explicitContentFilter: GuildExplicitContentFilter.AllMembers },
  });
  const { guild, ctx } = w;
  const general = guild.fake.general;
  guild.rulesChannelId = general.id;
  guild.publicUpdatesChannelId = general.id;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const r = await runSetup(w, { channel: general, clean: true });
  const repoint = r.calls.find((e) => e.op === 'guild.edit' && e.keys.includes('rulesChannel'));
  assert.deepEqual(repoint.keys, ['publicUpdatesChannel', 'rulesChannel']);
  assert.equal(guild.rulesChannelId, ctx.channel(guild, `${LANGS[0]}.rules`).id);
  assert.equal(guild.publicUpdatesChannelId, ctx.channel(guild, 'staff.updates').id);
  await pressButton(w, r);
  t.mock.timers.tick(60_000);
  await flushAsync();
  assert.ok(!guild.channels.cache.has(general.id), '#general deleted once it is no longer required by Community');
  assert.deepEqual(visibleKeys(w, createMember(guild, {})), ['gate.language']);
});

test('clean keeps a channel Community still requires when Discord refuses to move the rules channel (in the list and at "Delete")', async (t) => {
  const w = await world(t, {
    guild: { features: [GuildFeature.Community], verificationLevel: GuildVerificationLevel.Low, explicitContentFilter: GuildExplicitContentFilter.AllMembers },
  });
  const general = w.guild.fake.general;
  w.guild.rulesChannelId = general.id;
  w.guild.publicUpdatesChannelId = general.id;
  const stop = w.client.calls.failOn('guild.edit', { when: (e) => e.keys.includes('rulesChannel'), code: 50013, times: Infinity });
  await runSetup(w);
  const r = await runSetup(w, { clean: true });
  assert.match(r.report, /Could not move the Community rules \/ updates channel to the new channels: Missing Permissions/);
  assert.match(r.report, /#general is not in the clean-up list: Discord needs it as the Community rules or updates channel\./);
  const list = r.interaction.response.embeds[0].fields.find((f) => f.name.startsWith('🗑️'));
  assert.ok(!list.value.includes('#general'), 'not offered for deletion');
  const c = await pressButton(w, r);
  assert.ok(w.guild.channels.cache.has(general.id));
  assert.ok(!c.calls.some((e) => e.op === 'channel.delete' && e.targetId === general.id), 'no doomed delete request');

  // Discord-side change between the list and the click: a listed channel became the rules channel.
  const oldRules = addChannel(w.guild, { name: 'old-rules' });
  const r2 = await runSetup(w, { clean: true });
  w.guild.rulesChannelId = oldRules.id;
  const c2 = await pressButton(w, r2);
  assert.ok(w.guild.channels.cache.has(oldRules.id));
  assert.ok(!c2.calls.some((e) => e.op === 'channel.delete' && e.targetId === oldRules.id), 'no doomed delete request');
  assert.match(c2.content, /#old-rules was not deleted: Discord needs it as the Community rules or updates channel\./);
  assert.match(c2.content, /Could not move the Community rules \/ updates channel to the new channels: Missing Permissions/);
  stop();
});

// ============================================================================= repair and adoption

test('store lost: everything is found again by name — nothing created or changed; same-named ru/en copies map to their language', async (t) => {
  const w = await world(t);
  await runSetup(w);
  await cleanAll(w);
  const { guild, ctx, g } = w;
  const before = { roles: { ...g.roles }, channels: { ...g.channels }, categories: { ...g.categories }, invite: g.invite, emojis: { ...g.emojis } };
  Object.assign(g, { roles: {}, channels: {}, categories: {}, invite: null, emojis: {} });

  const r = await runSetup(w);
  assert.deepEqual(describe(w, r.mutations), [], 'adopting by name changes nothing');
  assert.deepEqual(g.roles, before.roles);
  assert.deepEqual(g.channels, before.channels, 'every channel back under its key');
  assert.deepEqual(g.categories, before.categories, 'every category back under its key');
  assert.equal(g.invite, before.invite, 'the bot\'s permanent invite is reused');
  assert.deepEqual(g.emojis, before.emojis);
  for (const lang of LANGS) {
    assert.ok(ctx.channel(guild, `${lang}.welcome`).permissionOverwrites.cache.has(ctx.role(guild, lang).id), `${lang}.welcome`);
    for (const key of ['feedback', 'amnesty']) {
      assert.ok(ctx.category(guild, `${lang}.${key}`).permissionOverwrites.cache.has(ctx.role(guild, lang).id), `${lang}.${key} (same name in both languages)`);
    }
  }
});

test('manual changes are repaired, another role\'s overwrite is kept, and the next run is idempotent', async (t) => {
  const w = await world(t);
  await runSetup(w);
  const { guild, ctx } = w;
  const rules = ctx.channel(guild, 'en.rules');
  const vip = addRole(guild, { name: 'VIP' });
  rules.name = 'renamed-by-hand';
  rules.permissionOverwrites._replace([
    ...[...rules.permissionOverwrites.cache.values()].map((o) => ({ ...o.toJSON(), deny: 0n })),
    { id: vip.id, type: OverwriteType.Role, allow: P.SendMessages, deny: 0n },
  ]);
  const chat = ctx.channel(guild, 'ru.chat');
  chat.parentId = ctx.category(guild, 'en.communication').id;
  ctx.role(guild, 'moderator').hoist = false;

  const r = await runSetup(w);
  assert.deepEqual(
    describe(w, r.mutations).sort(),
    ['channel.edit renamed-by-hand {name,permissionOverwrites}', 'channel.edit 💬・chat {parent}', 'role.edit 🛡️ Moderator {hoist}'].sort(),
  );
  assert.equal(rules.name, ctx.plan.channels.find((c) => c.key === 'en.rules').name);
  assert.ok(rules.permissionOverwrites.cache.get(guild.id).deny.has(P.SendMessages), 'read-only again');
  assert.equal(rules.permissionOverwrites.cache.get(vip.id)?.allow.bitfield, P.SendMessages, 'VIP overwrite kept');
  assert.equal(chat.parentId, ctx.category(guild, 'ru.communication').id);
  assert.equal(ctx.role(guild, 'moderator').hoist, true);
  assert.match(r.report, /0 created · 2 updated · 0 deleted/);
  const r2 = await runSetup(w);
  assert.deepEqual(describe(w, r2.mutations), []);
});

test('Discord storing a channel name its own way does not cause a rename on every run', async (t) => {
  const w = await world(t, { guild: { nameQuirk: (name) => name.replace(/│/g, '') } });
  await runSetup(w);
  assert.equal(w.ctx.channel(w.guild, 'ru.chill1').name, '⚪ Chillzone #1');
  const r = await runSetup(w);
  assert.deepEqual(describe(w, r.mutations), [], 'no rename loop');
});

test('an "Admin" role above the bot is adopted, reported as locked, never edited, and runs stay idempotent', async (t) => {
  const w = await world(t);
  const adminName = w.ctx.plan.roles.find((r) => r.key === 'admin').name;
  const existing = addRole(w.guild, { name: adminName, permissions: 0n, position: 10 });
  assert.ok(existing.comparePositionTo(w.guild.members.me.roles.highest) > 0, 'above the bot');
  const r = await runSetup(w);
  assert.equal(w.ctx.role(w.guild, 'admin').id, existing.id, 'adopted by name, not duplicated');
  assert.equal(r.calls.filter((e) => e.op === 'roles.create').length, 3);
  assert.ok(!r.calls.some((e) => e.targetId === existing.id && e.op === 'role.edit'), 'never edited (Discord would refuse)');
  assert.match(r.report, new RegExp(`The role @${adminName} is above my highest role`));
  const r2 = await runSetup(w);
  assert.deepEqual(describe(w, r2.mutations), []);
});

test('@everyone with Administrator loses it (with a warning): otherwise every member would see every channel', async (t) => {
  const w = await world(t, { guild: { everyonePermissions: DEFAULT_EVERYONE_PERMISSIONS | P.Administrator } });
  const r = await runSetup(w, { clean: true });
  assert.ok(!w.guild.roles.everyone.permissions.has(P.Administrator, false));
  assert.ok(!w.guild.roles.everyone.permissions.has(P.MentionEveryone, false));
  assert.match(r.report, /Removed the Administrator permission from @everyone/);
  const newcomer = createMember(w.guild, {});
  assert.ok(!w.ctx.channel(w.guild, 'staff.chat').permissionsFor(newcomer).has(P.ViewChannel));
});

// ============================================================================= refusals and guards

test('members without Administrator are refused before anything happens', async (t) => {
  const w = await world(t);
  const helper = addRole(w.guild, { name: 'Helper', permissions: P.ModerateMembers | P.KickMembers | P.ManageMessages });
  const member = createMember(w.guild, { roles: [helper] });
  for (const [locale, text] of [['en-US', '❌ You do not have permission to do that.'], ['ru', '❌ У вас нет прав на это действие.']]) {
    const r = await runSetup(w, { member, locale });
    assert.deepEqual(r.calls.map((e) => e.op), ['interaction.reply'], 'one ephemeral reply, no other request');
    assert.equal(r.interaction.responses[0].payload.content, text);
    assert.equal(r.interaction.responses[0].payload.flags, MessageFlags.Ephemeral);
  }
  assert.equal(w.g.setup.done, false);

  const admin = createMember(w.guild, { admin: true }); // Administrator through a role (not the owner)
  const r = await runSetup(w, { member: admin });
  assert.equal(r.interaction.responses[0].type, 'deferReply');
  assert.equal(w.g.setup.done, true, 'an Administrator who is not the owner may run it');
});

test('bot without Administrator: explains how to fix it (role or re-invite link) and changes nothing', async (t) => {
  const w = await world(t, { guild: { botPermissions: P.ManageChannels | P.ManageRoles | P.ManageGuild | P.ViewChannel | P.SendMessages } });
  for (const [locale, start] of [['en-US', '❌ I need the **Administrator** permission'], ['ru', '❌ Чтобы собрать сервер, мне нужно право **Администратор**']]) {
    const r = await runSetup(w, { locale });
    assert.deepEqual(r.calls.map((e) => e.op), ['interaction.deferReply', 'interaction.editReply']);
    const text = r.interaction.response.content;
    assert.ok(text.startsWith(start), text);
    assert.ok(text.includes(`https://discord.com/oauth2/authorize?client_id=${w.client.user.id}&scope=bot%20applications.commands&permissions=8`));
    assert.ok(r.interaction.response.flags.has(MessageFlags.Ephemeral));
  }
  assert.equal(w.g.setup.done, false);
});

test('two /setup runs at once in one server: the second is refused; other servers are not blocked; the guard is released', async (t) => {
  const w = await world(t);
  const first = createChatInput({ guild: w.guild, member: w.owner, channel: w.guild.fake.general, command: setup.commands[0] });
  const second = createChatInput({ guild: w.guild, member: w.owner, channel: w.guild.fake.general, command: setup.commands[0], locale: 'ru' });
  const otherGuild = createFakeGuild({ client: w.client });
  const other = createChatInput({ guild: otherGuild, member: otherGuild.fake.owner, channel: otherGuild.fake.general, command: setup.commands[0] });

  const running = setup.handlers.setup(w.ctx, first);
  const parallel = setup.handlers.setup(w.ctx, other);
  await setup.handlers.setup(w.ctx, second);
  await Promise.all([running, parallel]);

  assert.deepEqual(second.responses.map((r) => r.type), ['reply']);
  assert.equal(second.responses[0].payload.content, '⏳ На этом сервере уже идёт настройка (/setup). Пожалуйста, дождитесь её завершения.');
  assert.equal(second.responses[0].payload.flags, MessageFlags.Ephemeral);
  assert.equal(first.response.embeds.length, 1, 'the first run finished with its report');
  assert.equal(other.response.embeds.length, 1, 'another server ran at the same time');
  assert.equal(w.client.calls.find('roles.create').filter((e) => e.guildId === w.guild.id).length, 4, 'roles created once');

  const again = await runSetup(w);
  assert.equal(again.interaction.responses[0].type, 'deferReply', 'guard released after the run');
});

test('role limit reached: setup stops before touching any channel, says so, and a later run continues', async (t) => {
  const w = await world(t, { guild: { limits: { roles: 4 } } }); // @everyone + bot + 2 more
  const r = await runSetup(w, { locale: 'ru' });
  assert.equal(r.interaction.response.content, '❌ Настройка остановлена: не удалось создать роли (Maximum number of guild roles reached (250)). Больше ничего не изменилось.');
  assert.ok(!r.calls.some((e) => e.op.startsWith('channel') || e.op === 'guild.edit'), 'no channel or server request');
  assert.equal(w.g.setup.done, false);
  assert.equal(w.syncAllCalls.length, 0);
  assert.ok(w.logs.has('Could not create the roles', 'error'));

  w.guild.fake.limits.roles = 250;
  const r2 = await runSetup(w);
  assert.deepEqual(r2.calls.filter((e) => e.op === 'roles.create').map((e) => e.args[0].name), w.ctx.plan.roles.slice(2).map((d) => d.name), 'only the missing roles');
  assert.equal(w.g.setup.done, true);
});

// ============================================================================= report, progress, startup

test('progress: one ephemeral line, edited at most every 1.5 s while /setup works, finally replaced by the report', async (t) => {
  const w = await world(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  w.client.calls.on('channels.create', () => t.mock.timers.tick(100)); // every channel takes 100 ms
  const edits = [];
  w.client.calls.on('interaction.editReply', (e) => edits.push({ at: Date.now(), payload: e.args[0] }));
  await runSetup(w);

  const report = edits.at(-1);
  assert.equal(report.payload.embeds.length, 1, 'the report is the last edit');
  const progress = edits.slice(0, -1);
  assert.ok(progress.length >= 3, `several progress lines (${progress.length})`);
  const steps = progress.map((e) => Number(/^⏳ (\d+)\/10 /.exec(e.payload.content)?.[1]));
  assert.equal(progress[0].payload.content, '⏳ 1/10 Roles…');
  for (let i = 1; i < progress.length; i++) {
    assert.ok(steps[i] > steps[i - 1], `steps move forward: ${steps}`);
    assert.ok(progress[i].at - progress[i - 1].at >= 1500, 'at most one edit per 1.5 s');
  }
});

test('errors from the modules\' posts (ctx.syncAll) become warnings in the report', async (t) => {
  const w = await world(t, { syncAll: async () => ['content: Missing Access'] });
  const r = await runSetup(w);
  assert.match(r.report, /Posting messages failed: content: Missing Access/);
});

test('the report stays within Discord\'s embed limits even with dozens of warnings', async (t) => {
  const w = await world(t);
  w.client.calls.failOn('channels.create', { when: (e) => e.args[0].type !== ChannelType.GuildCategory, times: Infinity });
  const r = await runSetup(w, { locale: 'ru' });
  const edit = r.calls.filter((e) => e.op === 'interaction.editReply').at(-1);
  assert.ok(!edit.error, `report accepted by Discord: ${edit.error?.message}`);
  const embed = r.interaction.response.embeds[0];
  assert.ok(embed, 'the report was shown');
  assert.match(r.report, /…и ещё \d+ \(подробности — в консоли бота\)\./);
  assert.ok(embed.fields.length <= 4);
});

test('links.discord set: no invite is created, the configured link is reported', async (t) => {
  const w = await world(t, { config: { links: { discord: 'https://discord.gg/plaquerust' } } });
  const r = await runSetup(w);
  assert.ok(!r.calls.some((e) => e.op.startsWith('invites.')));
  assert.match(r.report, /\*\*Invite link:\*\* https:\/\/discord\.gg\/plaquerust/);
});

test('branding.setServerIcon and welcome.deleteJoinMessages off: icon and join messages left alone', async (t) => {
  const w = await world(t, { config: { branding: { setServerIcon: false }, welcome: { deleteJoinMessages: false } } });
  const r = await runSetup(w);
  assert.ok(!r.calls.some((e) => e.op === 'guild.edit' && (e.keys.includes('icon') || e.keys.includes('systemChannelFlags'))));
  assert.equal(w.guild.systemChannelFlags.bitfield, 0);
  assert.equal(w.guild.icon, null);
});

test('onReady: bot avatar from assets/logo once per process; nothing about missing items before /setup; afterwards lists what is gone', async (t) => {
  const w = await world(t);
  await setup.onReady(w.ctx, w.guild);
  await flushAsync();
  const avatar = w.client.calls.find('client.user.edit');
  assert.equal(avatar.length, 1);
  assert.equal(avatar[0].args[0].avatar, resolveAsset(w.ctx.config.assets.logo));
  assert.equal(w.store.data.meta.avatarHash, fileHash(resolveAsset(w.ctx.config.assets.logo)));
  assert.equal(w.logs.of('warn').length, 0, 'not set up yet: no warning');

  await runSetup(w);
  removeChannel(w.ctx.channel(w.guild, 'ru.chat'));
  removeChannel(w.ctx.category(w.guild, 'logs'));
  removeRole(w.ctx.role(w.guild, 'en'));
  w.logs.clear();
  await setup.onReady(w.ctx, w.guild);
  await flushAsync();
  const [warning, ...more] = w.logs.of('warn');
  assert.equal(more.length, 0);
  assert.match(warning, /"Test Server": 3 item\(s\) of the layout are missing: role "en", category "logs", channel "ru\.chat"\. Run \/setup/);
  assert.equal(w.client.calls.count('client.user.edit'), 1, 'avatar checked once per process');
});

// ============================================================================= more repair paths

test('the /setup command: Administrator by default, guild-only, optional boolean "clean", Russian localizations', () => {
  const json = setup.commands[0].toJSON();
  assert.equal(json.name, 'setup');
  assert.equal(json.default_member_permissions, String(P.Administrator));
  assert.deepEqual(json.contexts, [InteractionContextType.Guild]);
  assert.equal(json.dm_permission, undefined, 'no deprecated setDMPermission');
  assert.ok(json.description.length <= 100 && json.description_localizations?.ru);
  assert.deepEqual(json.options.map((o) => [o.name, o.type, o.required]), [['clean', ApplicationCommandOptionType.Boolean, false]]);
  assert.ok(json.options[0].description_localizations?.ru);
});

test('plan roles made by hand in the wrong order are fixed and re-sorted below the bot in ONE request; integration roles are never adopted', async (t) => {
  const w = await world(t);
  const { guild } = w;
  const plan = Object.fromEntries(w.ctx.plan.roles.map((r) => [r.key, r]));
  const admin = addRole(guild, { name: plan.admin.name });
  const moderator = addRole(guild, { name: plan.moderator.name });
  const ru = addRole(guild, { name: plan.ru.name });
  const en = addRole(guild, { name: plan.en.name, position: guild.fake.botRole.rawPosition }); // just below the bot
  const otherBot = addRole(guild, { name: plan.moderator.name, managed: true, tags: { botId: '123456789012345678' } });
  assert.ok(en.comparePositionTo(moderator) > 0, 'en starts above the moderator role');

  const r = await runSetup(w);
  assert.deepEqual(r.calls.filter((e) => e.op === 'roles.create').map((e) => e.args[0].name), [], 'all four adopted by name');
  assert.deepEqual([admin, moderator, ru, en].map((role) => role.id), ['admin', 'moderator', 'ru', 'en'].map((k) => w.g.roles[k]));
  assert.notEqual(w.g.roles.moderator, otherBot.id, 'another bot\'s managed role is never adopted');
  assert.equal(r.calls.filter((e) => e.op === 'roles.setPositions').length, 1, 'one re-sort request');
  const pos = (role) => role.position;
  assert.ok(guild.members.me.roles.highest.position > pos(admin) && pos(admin) > pos(moderator) && pos(moderator) > pos(ru) && pos(moderator) > pos(en));
  for (const [key, role] of Object.entries({ admin, moderator, ru, en })) {
    assert.equal(role.permissions.bitfield, bits(plan[key].permissions), `${key} permissions fixed`);
    assert.equal(role.hoist, plan[key].hoist);
    if (plan[key].color) assert.equal(role.colors.primaryColor, parseColor(plan[key].color));
  }
  const r2 = await runSetup(w);
  assert.deepEqual(describe(w, r2.mutations), []);
});

test('channels and categories moved around by hand are put back in plan order with ONE setPositions request', async (t) => {
  const w = await world(t);
  await runSetup(w);
  const { guild, ctx } = w;
  const [a, b] = [ctx.channel(guild, 'ru.rules'), ctx.channel(guild, 'ru.announcements')];
  [a.rawPosition, b.rawPosition] = [b.rawPosition, a.rawPosition];
  ctx.category(guild, 'logs').rawPosition = -1;
  ctx.channel(guild, 'en.chill3').rawPosition = -5;
  const r = await runSetup(w);
  assert.deepEqual(r.mutations.map((e) => e.op), ['channels.setPositions']);
  const categories = [...guild.channels.cache.values()].filter((c) => c.type === ChannelType.GuildCategory).sort(byRawPosition);
  assert.deepEqual(categories.slice(0, ctx.plan.categories.length).map((c) => c.id), ctx.plan.categories.map((c) => w.g.categories[c.key]));
  const info = [...guild.channels.cache.values()].filter((c) => c.parentId === w.g.categories['ru.information']).sort(byRawPosition);
  assert.deepEqual(info.map((c) => ctx.channelKeyOf(guild, c.id)), ctx.plan.categories.find((c) => c.key === 'ru.information').channels.map((c) => c.key));
  const r2 = await runSetup(w);
  assert.deepEqual(describe(w, r2.mutations), []);
});

test('a topic edited by hand is restored; hidden channels outside the layout are not reported as visible leftovers', async (t) => {
  const w = await world(t);
  addChannel(w.guild, { name: 'private-notes', permissionOverwrites: [{ id: w.guild.id, type: OverwriteType.Role, deny: P.ViewChannel }] });
  const r1 = await runSetup(w);
  assert.match(r1.report, /New members can still see 2 channel\(s\) that are not in the layout: #general, 🔊 General\./);
  const chat = staffChat(w);
  chat.topic = 'changed by hand';
  const r2 = await runSetup(w);
  assert.deepEqual(describe(w, r2.mutations), [`channel.edit ${chat.name} {topic}`]);
  assert.equal(chat.topic, w.ctx.plan.channels.find((c) => c.key === 'staff.chat').topic);
});

test('the server icon is uploaded again only when the logo differs from the stored hash', async (t) => {
  const w = await world(t);
  await runSetup(w);
  w.g.meta.iconHash = 'an older logo';
  const r = await runSetup(w);
  assert.deepEqual(describe(w, r.mutations), [`guild.edit ${w.guild.name} {icon}`]);
  assert.equal(w.g.meta.iconHash, fileHash(resolveAsset(w.ctx.config.assets.logo)));
  const r2 = await runSetup(w);
  assert.deepEqual(describe(w, r2.mutations), []);
});

test('invite: a valid one is reused, a deleted one replaced, and a re-created language channel gets its own', async (t) => {
  const w = await world(t);
  await runSetup(w);
  const { guild, ctx, g } = w;
  const first = g.invite;
  w.guild.invites.cache.delete(first); // revoked by hand
  const r = await runSetup(w);
  assert.deepEqual(describe(w, r.mutations), [`invites.create ${ctx.channel(guild, 'gate.language').name} {maxAge,maxUses,temporary,unique}`]);
  assert.notEqual(g.invite, first);
  assert.equal(guild.invites.cache.get(g.invite).maxAge, 0);

  const oldGate = ctx.channel(guild, 'gate.language');
  removeChannel(oldGate); // deleted by hand: Discord deletes its invites too
  const r2 = await runSetup(w);
  const gate = ctx.channel(guild, 'gate.language');
  assert.notEqual(gate.id, oldGate.id, 're-created');
  assert.equal(guild.invites.cache.get(g.invite)?.channelId, gate.id, 'new invite to the new language channel');
  assert.equal(r2.calls.filter((e) => e.op === 'invites.create').length, 1);
  assert.ok(r2.report.includes(`https://discord.gg/${g.invite}`));
});

test('emojis: one already on the server is adopted by name, a deleted one is uploaded again, full slots are reported', async (t) => {
  const files = listEmojiAssets();
  const w = await world(t);
  const existing = addEmoji(w.guild, { name: files[0].name });
  const r = await runSetup(w);
  assert.deepEqual(r.calls.filter((e) => e.op === 'emojis.create').map((e) => e.args[0].name), files.slice(1).map((f) => f.name));
  assert.equal(w.g.emojis[files[0].name].id, existing.id);
  w.guild.emojis.cache.delete(w.g.emojis[files[1].name].id); // deleted by hand
  const r2 = await runSetup(w);
  assert.deepEqual(r2.calls.filter((e) => e.op === 'emojis.create').map((e) => e.args[0].name), [files[1].name]);
  assert.ok(w.guild.emojis.cache.has(w.g.emojis[files[1].name].id));

  const full = await world(t);
  for (let i = 0; i < 50; i++) addEmoji(full.guild, { name: `old_${i}` });
  const r3 = await runSetup(full);
  assert.equal(r3.calls.filter((e) => e.op === 'emojis.create' && !e.error).length, 0);
  assert.ok(r3.calls.filter((e) => e.op === 'emojis.create').every((e) => e.error?.code === 30008));
  assert.ok(r3.report.includes(`There are no free emoji slots left, so these were not uploaded: ${files.map((f) => `:${f.name}:`).join(', ')}`));
});

test('a layout change (applied with /refresh) is built by the next /setup: renamed, added and removed channels', async (t) => {
  let version = 1;
  const w = await world(t, {
    layout: (layout) => {
      if (version === 1) return layout;
      const section = layout.sections.find((s) => s.key === 'communication');
      section.channels = section.channels
        .filter((c) => c.key !== 'reviews')
        .map((c) => (c.key === 'teammates' ? { ...c, name: { ru: '🔎・тиммейты', en: '🔎・teammates' } } : c))
        .concat([{ key: 'events', name: { ru: '🎉・ивенты', en: '🎉・events' } }]);
      return layout;
    },
  });
  await runSetup(w);
  const { guild, ctx, g } = w;
  const reviews = LANGS.map((lang) => g.channels[`${lang}.reviews`]);
  const teammates = LANGS.map((lang) => g.channels[`${lang}.teammates`]);
  version = 2;
  await ctx.reload();

  const r = await runSetup(w, { clean: true });
  const edits = r.mutations.filter((e) => e.op === 'channel.edit');
  assert.deepEqual(edits.map((e) => [e.targetId, e.keys]).sort(), teammates.map((id) => [id, ['name']]).sort(), 'renamed in place');
  assert.deepEqual(LANGS.map((lang) => ctx.channel(guild, `${lang}.teammates`).name), ['🔎・тиммейты', '🔎・teammates']);
  assert.deepEqual(r.mutations.filter((e) => e.op === 'channels.create').map((e) => e.args[0].name).sort(), ['🎉・events', '🎉・ивенты']);
  for (const lang of LANGS) assert.equal(ctx.channel(guild, `${lang}.events`).parentId, g.categories[`${lang}.communication`]);
  const c = await pressButton(w, r);
  assert.deepEqual(c.mutations.filter((e) => e.op === 'channel.delete' && reviews.includes(e.targetId)).length, 2, 'removed channels deleted by clean');
  for (const lang of LANGS) assert.equal(g.channels[`${lang}.reviews`], undefined, 'forgotten by the store');
  const r2 = await runSetup(w);
  assert.deepEqual(describe(w, r2.mutations), []);
});

test('the pending self-delete spares a channel that a later /setup adopted as a layout channel', async (t) => {
  const w = await world(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { guild, ctx, g } = w;
  const general = guild.fake.general;
  await pressButton(w, await runSetup(w, { channel: general, clean: true })); // #general: deleted in a minute
  // Meanwhile the owner deletes en.chat and turns #general into it by hand.
  removeChannel(ctx.channel(guild, 'en.chat'));
  general.name = ctx.plan.channels.find((c) => c.key === 'en.chat').name;
  general.parentId = g.categories['en.communication'];
  await runSetup(w);
  assert.equal(g.channels['en.chat'], general.id, 'adopted by name');
  t.mock.timers.tick(60_000);
  await flushAsync();
  assert.ok(guild.channels.cache.has(general.id), 'not deleted: it is a layout channel now');
  assert.ok(!w.client.calls.find('channel.delete').some((e) => e.targetId === general.id));
});

test('robustness: an expired interaction throws to the router and frees the guard; a failing step is reported, the rest still runs', async (t) => {
  const w = await world(t);
  w.client.calls.failOn('interaction.deferReply', { code: 10062 });
  const expired = createChatInput({ guild: w.guild, member: w.owner, channel: w.guild.fake.general, command: setup.commands[0] });
  await assert.rejects(setup.handlers.setup(w.ctx, expired), { code: 10062 });

  w.client.calls.failOn('emojis.fetch', { code: 0, message: 'Service unavailable' });
  w.client.calls.failOn('interaction.editReply', { when: (e) => Boolean(e.args[0].embeds?.length) }); // report cannot be shown
  const r = await runSetup(w);
  assert.equal(w.g.setup.done, true);
  assert.ok(w.g.invite, 'later steps ran');
  assert.deepEqual(w.syncAllCalls, [w.guild.id]);
  assert.ok(w.logs.has(/Could not show the report to owner/, 'warn'));
  const copy = r.calls.find((e) => e.op === 'channel.send');
  assert.ok(copy && !copy.error, 'the staff copy is still posted');
  assert.match(textOf(copy.result), /The step "Emojis" failed: Service unavailable/);
});

test('Community fallbacks: no rules channels → gate.language, no staff.updates → staff.modlog; neither → a clear warning', async (t) => {
  const without = (keys) => (layout) => {
    for (const section of [...layout.sections, ...layout.staff]) section.channels = section.channels.filter((c) => !keys.includes(c.key));
    return layout;
  };
  const w = await world(t, { layout: without(['rules', 'updates']) });
  await runSetup(w);
  assert.ok(w.guild.features.includes(GuildFeature.Community));
  assert.equal(w.guild.rulesChannelId, w.ctx.channel(w.guild, 'gate.language').id);
  assert.equal(w.guild.publicUpdatesChannelId, w.ctx.channel(w.guild, 'staff.modlog').id);

  const none = await world(t, { layout: without(['updates', 'modlog']) });
  const r = await runSetup(none);
  assert.ok(!r.calls.some((e) => e.op === 'guild.edit' && e.keys.includes('features')), 'not even requested');
  assert.match(r.report, /Could not turn on Community mode: the rules channel or the staff updates channel is missing\./);
  assert.equal(none.ctx.channel(none.guild, 'ru.announcements').type, ChannelType.GuildText, 'fallback types');
});
