// /setup and the real /lock + /unlock of the moderation module: a lock survives /setup, /unlock restores
// exactly what /setup wants. (Own file: it depends on the moderation module, the other /setup tests do not.)
import test from 'node:test';
import assert from 'node:assert/strict';
import { PermissionFlagsBits as P } from 'discord.js';
import moderation from '../src/features/moderation/index.js';
import { DEFAULT_EVERYONE_PERMISSIONS, addRole, createChatInput, createMember } from './helpers/fake-discord.js';
import { runSetup, staffChat, world } from './helpers/setup-world.js';

/** /lock or /unlock by the owner, from staff.chat, for `channel`. */
async function moderate(w, name, channel) {
  const command = moderation.commands.find((c) => (c.name ?? c.toJSON().name) === name);
  const interaction = createChatInput({ guild: w.guild, member: w.owner, channel: staffChat(w), command, options: { channel } });
  await moderation.handlers[name](w.ctx, interaction);
  return interaction;
}

test('/lock → /setup: still locked, no request, the report says so; /unlock → /setup: nothing to change', async (t) => {
  const w = await world(t);
  await runSetup(w);
  const { guild, ctx, g } = w;
  const chat = ctx.channel(guild, 'en.chat');
  const member = createMember(guild, { roles: [ctx.role(guild, 'en')] });
  const moderator = createMember(guild, { roles: [ctx.role(guild, 'moderator'), ctx.role(guild, 'en')] });

  await moderate(w, 'lock', chat);
  assert.ok(g.meta.locks && Object.hasOwn(g.meta.locks, chat.id), 'locked by the moderation module');
  assert.ok(!chat.permissionsFor(member).has(P.SendMessages));

  const r = await runSetup(w);
  assert.deepEqual(w.client.calls.describe(r.mutations), [], 'the lock is kept as it is');
  assert.ok(!chat.permissionsFor(member).has(P.SendMessages), 'members still cannot write after /setup');
  assert.ok(chat.permissionsFor(moderator).has(P.SendMessages), 'moderators still can');
  assert.match(r.report, /🔒 Kept the \/lock of /);

  await moderate(w, 'unlock', chat);
  assert.ok(!g.meta.locks?.[chat.id], 'unlocked');
  assert.ok(chat.permissionsFor(member).has(P.SendMessages));
  const r2 = await runSetup(w);
  assert.deepEqual(w.client.calls.describe(r2.mutations), [], '/unlock restored exactly the plan');
  assert.doesNotMatch(r2.report, /Kept the \/lock/);
});

test('/lock where moderators could not write (and a role could): /setup keeps it exactly — no Moderator allow appears', async (t) => {
  // A server where only a hand-made role may write (@everyone cannot send by default).
  const w = await world(t, { guild: { everyonePermissions: DEFAULT_EVERYONE_PERMISSIONS & ~P.SendMessages } });
  await runSetup(w);
  const { guild, ctx } = w;
  const chat = ctx.channel(guild, 'en.chat');
  const writers = addRole(guild, { name: 'Writers' });
  await chat.permissionOverwrites.edit(writers.id, { SendMessages: true });
  const writer = createMember(guild, { roles: [writers, ctx.role(guild, 'en')] });
  const moderator = createMember(guild, { roles: [ctx.role(guild, 'moderator'), ctx.role(guild, 'en')] });
  assert.ok(!chat.permissionsFor(moderator).has(P.SendMessages), 'moderators cannot write here');

  await moderate(w, 'lock', chat);
  assert.ok(!chat.permissionsFor(writer).has(P.SendMessages), 'locked');
  const r = await runSetup(w);
  assert.deepEqual(w.client.calls.describe(r.mutations), [], 'what /lock did is what /setup wants');
  assert.ok(!chat.permissionsFor(moderator).has(P.SendMessages), 'the lock did not give moderators a voice here, nor does /setup');
  assert.ok(!chat.permissionsFor(writer).has(P.SendMessages));
});
