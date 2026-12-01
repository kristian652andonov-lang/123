// Server log (src/features/serverlog.js), continued: admin-only channels never reach the log (moderators read
// it), and language switches make no entries. Same setup as test/serverlog.test.js: the real module and ctx
// on a temporary store, a fake server seeded from the real layout plan, events delivered the way discord.js
// does (client.emitAsync), entries read back from the staff.serverlog channel.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Collection, Events } from 'discord.js';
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
  makeTestContext,
  partialMessage,
  removeChannel,
  removeMessage,
  seedLayout,
  setMemberRoles,
  setVoiceChannel,
} from './helpers/fake-discord.js';

const CHANNELS = ['ru.chat', 'ru.chill1', 'staff.chat', 'staff.adminchat', 'staff.voice', 'staff.adminvoice', 'staff.serverlog'];

/** Real ctx with serverlog listening on the fake client + a server seeded with `channels`. */
async function world(t, { config = {}, layout, channels = CHANNELS } = {}) {
  const client = createFakeClient();
  const env = await makeTestContext({ t, client, config: deepMerge({ staffLanguage: 'en' }, config), layout, modules: [serverlog], init: true });
  const guild = createFakeGuild({ client });
  const seeded = seedLayout(env.ctx, guild, { channels, setUp: true });
  return { ...env, guild, roles: seeded.roles, ch: seeded.channels, categories: seeded.categories };
}

const emit = (w, event, ...args) => w.client.emitAsync(event, ...args);
/** The server-log entries so far, as embed JSON. */
const entries = (w) =>
  w.client.calls
    .find('channel.send')
    .filter((e) => !e.error && e.targetId === w.ch['staff.serverlog'].id)
    .map((e) => e.result.embeds[0].toJSON());
const field = (embed, name) => embed.fields?.find((f) => f.name === name)?.value;

/** Everything the log could report about messages in `channel`: an edit, a delete, an uncached delete, a purge. */
async function messageActivity(w, channel, author) {
  const m = createMessage(channel, { author, content: 'we remove ModX next week', attachments: [{ name: 'plan.png', size: 10 }] });
  const edit = editMessage(m, { content: 'we remove ModX next week!' });
  await emit(w, Events.MessageUpdate, edit.oldMessage, edit.newMessage);
  await emit(w, Events.MessageDelete, removeMessage(m));
  await emit(w, Events.MessageDelete, partialMessage(createMessage(channel, { author, content: 'from before the restart' })));
  const purged = [1, 2].map((i) => createMessage(channel, { author, content: `secret ${i}` }));
  await emit(w, Events.MessageBulkDelete, new Collection(purged.map((p) => [p.id, removeMessage(p)])), channel);
}

// ============================================================================= admin-only channels

test('admin-only channels never reach the server log (moderators read it): edits, deletions and purges in the admin chat, its threads and the admin voice text chat; the staff chat is logged', async (t) => {
  const w = await world(t);
  const admin = createMember(w.guild, { roles: [w.roles.admin] });
  assert.equal(w.ctx.plan.channels.find((c) => c.key === 'staff.serverlog').adminOnly, false, 'moderators can read the log');

  const adminChat = w.ch['staff.adminchat'];
  for (const channel of [adminChat, createThread(adminChat, { name: 'plans' }), w.ch['staff.adminvoice']]) {
    await messageActivity(w, channel, admin);
  }
  assert.deepEqual(entries(w), [], 'nothing from the admin chat, its thread or the admin voice text chat');

  await messageActivity(w, w.ch['staff.chat'], admin); // moderators see the staff chat: logged as usual
  assert.deepEqual(entries(w).map((e) => e.title), ['✏️ Message edited', '🗑️ Message deleted', '🗑️ Message deleted', '🗑️ 2 messages deleted']);
  assert.ok(entries(w).every((e) => field(e, 'Channel') === `<#${w.ch['staff.chat'].id}>`));
});

test('voice: admin-only voice channels are left out (a move from or to one is a plain join or leave of the other channel); other staff voice is logged', async (t) => {
  const w = await world(t, { config: { logging: { voice: true } } });
  const admin = createMember(w.guild, { roles: [w.roles.admin] });
  const [adminVoice, chill, staffVoice] = [w.ch['staff.adminvoice'], w.ch['ru.chill1'], w.ch['staff.voice']];
  const move = async (channel) => {
    const { oldState, newState } = setVoiceChannel(admin, channel);
    await emit(w, Events.VoiceStateUpdate, oldState, newState);
  };

  await move(adminVoice); // joins admin voice: nothing
  await move(chill); // admin voice → chillzone: joined the chillzone
  await move(adminVoice); // chillzone → admin voice: left the chillzone
  await move(null); // leaves admin voice: nothing
  await move(staffVoice);
  assert.deepEqual(
    entries(w).map((e) => [e.title, field(e, 'Channel')]),
    [
      ['🔊 Joined a voice channel', `<#${chill.id}>`],
      ['🔇 Left a voice channel', `<#${chill.id}>`],
      ['🔊 Joined a voice channel', `<#${staffVoice.id}>`],
    ],
  );
  assert.ok(!JSON.stringify(entries(w)).includes(adminVoice.id), 'the admin voice channel is never named');
});

test('a whole admin-only staff category: its channels and channels made there by hand are not logged (by hand in the normal staff category: logged); nor is a channel the bot does not know', async (t) => {
  const layout = (l) => {
    l.staff.push({ key: 'board', name: '👑 BOARD', adminOnly: true, channels: [{ key: 'boardroom', name: 'boardroom' }] });
    return l;
  };
  const w = await world(t, { layout, channels: [...CHANNELS, 'staff.boardroom'] });
  const admin = createMember(w.guild, { roles: [w.roles.admin] });
  assert.equal(w.ctx.plan.channels.find((c) => c.key === 'staff.boardroom').adminOnly, true);

  const boardNotes = addChannel(w.guild, { name: 'board-notes', parent: w.categories.board });
  for (const channel of [w.ch['staff.boardroom'], boardNotes]) await messageActivity(w, channel, admin);
  assert.deepEqual(entries(w), []);

  // A thread the bot no longer has in its cache (e.g. archived, then its message deleted): where is it?
  const thread = createThread(w.ch['staff.adminchat'], { name: 'old plans' });
  const old = createMessage(thread, { author: admin, content: 'old secret' });
  removeChannel(thread);
  await emit(w, Events.MessageDelete, partialMessage(old));
  assert.deepEqual(entries(w), [], 'unknown place: not logged');

  const teamNotes = addChannel(w.guild, { name: 'team-notes', parent: w.categories.staff });
  await emit(w, Events.MessageDelete, removeMessage(createMessage(teamNotes, { author: admin, content: 'hi team' })));
  assert.deepEqual(entries(w).map((e) => [e.title, field(e, 'Content')]), [['🗑️ Message deleted', 'hi team']]);
});

// ============================================================================= language switches

test('language switches make no entry: updates that only add, remove or swap language roles (the panel, the one-language sweep); other role changes made with them are logged without the language roles', async (t) => {
  const w = await world(t);
  const m = createMember(w.guild);
  const apply = async (roles) => {
    const { oldMember, newMember } = setMemberRoles(m, roles);
    await emit(w, Events.GuildMemberUpdate, oldMember, newMember);
  };

  await apply([w.roles.ru]); // first pick
  for (let i = 0; i < 6; i++) await apply([i % 2 ? w.roles.ru : w.roles.en]); // switching back and forth
  await apply([w.roles.ru, w.roles.en]); // both for a moment (another bot) …
  await apply([w.roles.en]); // … and the sweep removes one
  await apply([]); // an admin removes the language role
  assert.deepEqual(entries(w), []);

  await apply([w.roles.ru, w.roles.moderator]);
  await apply([w.roles.en]);
  assert.deepEqual(
    entries(w).map((e) => [e.title, field(e, 'Roles added'), field(e, 'Roles removed')]),
    [
      ['👤 Member updated', `<@&${w.roles.moderator.id}>`, undefined],
      ['👤 Member updated', undefined, `<@&${w.roles.moderator.id}>`],
    ],
  );
});
