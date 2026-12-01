// Simulates Discord's permission algorithm over the generated layout plan to prove the
// language gate: newcomers see only the selector, each language sees only its own section,
// and only admins see both.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PermissionFlagsBits as P } from 'discord.js';
import config from '../config/config.js';
import layout from '../config/layout.js';
import { buildPlan, validateLayout } from '../src/core/layout.js';

const ALL = Object.values(P).reduce((a, b) => a | b, 0n);

// Permissions Discord gives @everyone in a freshly created server (MentionEveryone is
// removed by /setup, so it is left out here).
const EVERYONE_BASE = [
  'ViewChannel', 'CreateInstantInvite', 'ChangeNickname', 'SendMessages', 'SendMessagesInThreads',
  'CreatePublicThreads', 'CreatePrivateThreads', 'EmbedLinks', 'AttachFiles', 'AddReactions',
  'UseExternalEmojis', 'UseExternalStickers', 'ReadMessageHistory', 'UseApplicationCommands',
  'SendVoiceMessages', 'SendPolls', 'Connect', 'Speak', 'Stream', 'UseVAD', 'UseEmbeddedActivities',
  'UseSoundboard', 'UseExternalSounds', 'RequestToSpeak',
].reduce((a, n) => a | P[n], 0n);

const bits = (names) => names.reduce((a, n) => {
  assert.ok(P[n] !== undefined, `unknown permission name ${n}`);
  return a | P[n];
}, 0n);

/** Discord's algorithm: base role perms → @everyone overwrite → role overwrites (deny then allow). */
function effective(plan, target, roleKeys) {
  const roleDefs = Object.fromEntries(plan.roles.map((r) => [r.key, r]));
  let base = EVERYONE_BASE;
  for (const key of roleKeys) base |= bits(roleDefs[key].permissions);
  if ((base & P.Administrator) === P.Administrator) return ALL;
  let perms = base;
  const ow = Object.fromEntries(target.overwrites.map((o) => [o.target, o]));
  if (ow.everyone) {
    perms &= ~bits(ow.everyone.deny);
    perms |= bits(ow.everyone.allow);
  }
  let allow = 0n;
  let deny = 0n;
  for (const key of roleKeys) {
    if (!ow[key]) continue;
    allow |= bits(ow[key].allow);
    deny |= bits(ow[key].deny);
  }
  perms &= ~deny;
  perms |= allow;
  return perms;
}

const has = (perms, flag) => (perms & flag) === flag;
const visible = (plan, roleKeys) =>
  plan.channels.filter((c) => has(effective(plan, c, roleKeys), P.ViewChannel)).map((c) => c.key).sort();

const plan = buildPlan(layout, config);
const keysWhere = (fn) => plan.channels.filter(fn).map((c) => c.key).sort();

test('shipped layout and config validate without errors', () => {
  const { errors } = validateLayout(layout, config);
  assert.deepEqual(errors, []);
});

test('a new member (no roles) sees ONLY the language selector', () => {
  assert.deepEqual(visible(plan, []), ['gate.language']);
});

test('the language selector is read-only and reaction-free for newcomers', () => {
  const sel = plan.channels.find((c) => c.key === 'gate.language');
  const perms = effective(plan, sel, []);
  assert.ok(has(perms, P.ReadMessageHistory));
  assert.ok(!has(perms, P.SendMessages));
  assert.ok(!has(perms, P.AddReactions));
  assert.ok(!has(perms, P.CreatePublicThreads));
});

for (const [lang, other] of [['ru', 'en'], ['en', 'ru']]) {
  test(`a ${lang} member sees the selector + exactly the ${lang} section`, () => {
    const expected = ['gate.language', ...keysWhere((c) => c.lang === lang)].sort();
    assert.deepEqual(visible(plan, [lang]), expected);
    assert.ok(visible(plan, [lang]).every((k) => !k.startsWith(`${other}.`) && !k.startsWith('staff.')));
  });

  test(`${lang}: read-only channels block writing, chat channels allow it`, () => {
    for (const ch of plan.channels.filter((c) => c.lang === lang)) {
      const perms = effective(plan, ch, [lang]);
      if (['text', 'announcement', 'forum'].includes(ch.type)) {
        assert.equal(has(perms, P.SendMessages), !ch.readonly, `${ch.key} SendMessages`);
      }
      if (['voice', 'stage'].includes(ch.type)) {
        assert.equal(has(perms, P.Connect), !ch.locked, `${ch.key} Connect`);
      }
    }
  });

  test(`${lang}: every ${lang} category is visible, the other language's are not`, () => {
    for (const cat of plan.categories.filter((c) => c.lang)) {
      assert.equal(has(effective(plan, cat, [lang]), P.ViewChannel), cat.lang === lang, cat.key);
    }
  });
}

test('a member who somehow holds BOTH language roles would see both (so the bot must enforce one)', () => {
  // Documents why language.js enforces exclusivity: overwrites alone cannot prevent this.
  const both = visible(plan, ['ru', 'en']);
  assert.ok(both.some((k) => k.startsWith('ru.')) && both.some((k) => k.startsWith('en.')));
});

test('an admin sees everything (both languages + staff)', () => {
  assert.deepEqual(visible(plan, ['admin']), plan.channels.map((c) => c.key).sort());
});

test('a moderator sees staff channels + only the language they picked (default config)', () => {
  const v = visible(plan, ['moderator', 'ru']);
  assert.ok(v.includes('staff.modlog'));
  assert.ok(v.some((k) => k.startsWith('ru.')));
  assert.ok(!v.some((k) => k.startsWith('en.')));
  const logs = plan.channels.find((c) => c.key === 'staff.modlog');
  assert.ok(!has(effective(plan, logs, ['moderator', 'ru']), P.SendMessages), 'mod-log is read-only');
});

test('moderatorsSeeBothLanguages: true lets moderators see both sections', () => {
  const p2 = buildPlan(layout, { ...config, staff: { ...config.staff, moderatorsSeeBothLanguages: true } });
  const v = visible(p2, ['moderator']);
  assert.ok(v.some((k) => k.startsWith('ru.')) && v.some((k) => k.startsWith('en.')));
});

test('staff, logs and ticket categories are hidden from regular members', () => {
  for (const key of ['staff', 'logs', 'tickets']) {
    const cat = plan.categories.find((c) => c.key === key);
    assert.ok(cat, `category ${key} exists`);
    for (const roles of [[], ['ru'], ['en']]) assert.ok(!has(effective(plan, cat, roles), P.ViewChannel), `${key} ${roles}`);
    assert.ok(has(effective(plan, cat, ['moderator']), P.ViewChannel));
  }
});

test('staff area: moderators see staff chats/commands/voice, but not admin-only channels', () => {
  const staffKeys = keysWhere((c) => c.scope === 'staff');
  for (const key of ['staff.announcements', 'staff.chat', 'staff.commands', 'staff.voice', 'staff.meeting', 'staff.modlog']) {
    assert.ok(staffKeys.includes(key), `${key} exists`);
  }
  const mod = visible(plan, ['moderator', 'en']);
  for (const key of ['staff.chat', 'staff.commands', 'staff.voice', 'staff.meeting', 'staff.announcements']) assert.ok(mod.includes(key), key);
  for (const key of ['staff.adminchat', 'staff.adminvoice']) {
    assert.ok(!mod.includes(key), `${key} hidden from moderators`);
    assert.ok(visible(plan, ['admin']).includes(key), `${key} visible to admins`);
    assert.ok(!visible(plan, ['ru']).includes(key));
  }
  // Moderators can talk in staff-chat and staff-commands, but only read staff-announcements.
  const find = (k) => plan.channels.find((c) => c.key === k);
  assert.ok(has(effective(plan, find('staff.chat'), ['moderator']), P.SendMessages));
  assert.ok(has(effective(plan, find('staff.commands'), ['moderator']), P.SendMessages));
  assert.ok(!has(effective(plan, find('staff.announcements'), ['moderator']), P.SendMessages));
  assert.ok(has(effective(plan, find('staff.voice'), ['moderator']), P.Connect));
});

test('wipe channels: one per language, read-only for members', () => {
  for (const lang of ['ru', 'en']) {
    const ch = plan.channels.find((c) => c.key === `${lang}.wipe`);
    assert.ok(ch, `${lang}.wipe exists`);
    const perms = effective(plan, ch, [lang]);
    assert.ok(has(perms, P.ViewChannel) && has(perms, P.ReadMessageHistory));
    assert.ok(!has(perms, P.SendMessages), 'members cannot write in the wipe channel');
    assert.ok(!has(effective(plan, ch, [lang === 'ru' ? 'en' : 'ru']), P.ViewChannel), 'other language cannot see it');
  }
});

test('the older single-category staff layout is still accepted', () => {
  const legacy = { ...layout, staff: { name: 'STAFF', channels: [{ key: 'chat', name: 'staff-chat' }] } };
  const p = buildPlan(legacy, config);
  const cat = p.categories.find((c) => c.key === 'staff');
  assert.equal(cat.channels[0].key, 'staff.chat');
});

test('every channel hides itself explicitly (no reliance on base permissions), except the selector', () => {
  for (const ch of plan.channels) {
    const everyone = ch.overwrites.find((o) => o.target === 'everyone');
    assert.ok(everyone, `${ch.key} has an @everyone overwrite`);
    if (ch.key === 'gate.language') assert.ok(everyone.allow.includes('ViewChannel'));
    else assert.ok(everyone.deny.includes('ViewChannel'), `${ch.key} denies ViewChannel to @everyone`);
  }
});

test('language roles never allow SendMessages (it would override read-only)', () => {
  for (const c of [...plan.channels, ...plan.categories]) {
    for (const o of c.overwrites.filter((x) => x.target === 'ru' || x.target === 'en')) {
      assert.ok(!o.allow.includes('SendMessages'), c.key);
    }
  }
});

test('channel keys are unique and text-channel names are already normalized', () => {
  const keys = plan.channels.map((c) => c.key);
  assert.equal(new Set(keys).size, keys.length);
  for (const c of plan.channels.filter((x) => ['text', 'announcement', 'forum'].includes(x.type))) {
    assert.equal(c.name, c.name.toLowerCase().replace(/\s+/g, '-'), c.key);
  }
});

test('a channel created by hand inside the gate category (copying its permissions) stays hidden from newcomers', () => {
  const gateCat = plan.categories.find((c) => c.key === 'gate');
  const synced = { key: 'gate.handmade', overwrites: gateCat.overwrites };
  assert.ok(!has(effective(plan, synced, []), P.ViewChannel));
  // …while the selector itself keeps its own channel-level allow.
  assert.deepEqual(visible(plan, []), ['gate.language']);
});

test('moderators can read but not delete or pin entries in read-only staff channels (logs, staff announcements)', () => {
  for (const key of ['staff.modlog', 'staff.serverlog', 'staff.ticketlog', 'staff.announcements', 'staff.updates']) {
    const ch = plan.channels.find((c) => c.key === key);
    const perms = effective(plan, ch, ['moderator']);
    assert.ok(has(perms, P.ViewChannel), `${key} visible`);
    assert.ok(!has(perms, P.ManageMessages), `${key}: no Manage Messages`);
    assert.ok(!has(perms, P.PinMessages), `${key}: no Pin Messages`);
  }
  // In normal staff channels moderators keep their role permissions.
  const chat = plan.channels.find((c) => c.key === 'staff.chat');
  assert.ok(has(effective(plan, chat, ['moderator']), P.ManageMessages));
});

test('the Moderator role cannot be pinged by members', () => {
  assert.equal(plan.roles.find((r) => r.key === 'moderator').mentionable, false);
});

test('layout validation protects the gate: private selector = error, extra public channel = warning', () => {
  const gate = layout.gate;
  const privateSelector = {
    ...layout,
    gate: { ...gate, channels: gate.channels.map((c) => (c.key === 'language' ? { ...c, everyone: false } : c)) },
  };
  assert.ok(validateLayout(privateSelector, config).errors.some((e) => e.includes('gate.language')));
  const extraPublic = { ...layout, gate: { ...gate, channels: [...gate.channels, { key: 'news', name: 'news' }] } };
  const res = validateLayout(extraPublic, config);
  assert.deepEqual(res.errors, []);
  assert.ok(res.warnings.some((w) => w.includes('gate.news')));
  assert.ok(!validateLayout(layout, config).warnings.some((w) => w.includes('before choosing a language')));
});
