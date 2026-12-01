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

test('staff and ticket categories are hidden from regular members', () => {
  for (const key of ['staff', 'tickets']) {
    const cat = plan.categories.find((c) => c.key === key);
    for (const roles of [[], ['ru'], ['en']]) assert.ok(!has(effective(plan, cat, roles), P.ViewChannel), `${key} ${roles}`);
    assert.ok(has(effective(plan, cat, ['moderator']), P.ViewChannel));
  }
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
