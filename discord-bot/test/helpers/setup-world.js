/**
 * Shared by the /setup tests (test/setup*.test.js): a real ctx (temp store, shipped config/layout) and a
 * fresh fake server, /setup delivered the way Discord delivers it, and the "Delete" / "Cancel" buttons
 * of a `clean:true` report.
 */
import assert from 'node:assert/strict';
import { RateLimitError } from 'discord.js';
import setup from '../../src/features/setup.js';
import { createButton, createChatInput, createFakeGuild, makeTestContext, textOf, visibleChannels } from './fake-discord.js';

/** A real ctx + a fresh fake server (owner, bot, #general …). */
export async function world(t, { config, layout, guild = {}, syncAll, modules } = {}) {
  const env = await makeTestContext({ t, config, layout, syncAll, modules });
  const fakeGuild = createFakeGuild({ client: env.client, ...guild });
  return { ...env, guild: fakeGuild, owner: fakeGuild.fake.owner, g: env.store.guild(fakeGuild.id) };
}

export const staffChat = (w) => w.ctx.channel(w.guild, 'staff.chat');

/** Run /setup (default: by the owner, from staff.chat once it exists, else #general). */
export async function runSetup(w, { member = w.owner, channel, clean, locale = 'en-US' } = {}) {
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

/** The buttons under the ephemeral report of a /setup run (discord.js ButtonComponents). */
export function reportButtons(r) {
  return (r.interaction.response?.components ?? []).flatMap((row) => row.components ?? []);
}

/**
 * Press "Delete" (`action: 'clean'`) or "Cancel" (`'cancel'`) under the report `r`, in the channel /setup ran
 * in unless `channel` is given. `customId` presses any id (e.g. an old or forged one).
 */
export async function pressButton(w, r, { action = 'clean', customId, member = r.interaction.member, channel = r.channel, locale = 'en-US' } = {}) {
  const id = customId ?? reportButtons(r).find((b) => b.customId.startsWith(`setup:${action}:`))?.customId;
  assert.ok(id, `the report has a "${action}" button`);
  const interaction = createButton({ guild: w.guild, member, channel, customId: id, message: r.interaction.response, locale });
  const mark = w.client.calls.mark();
  await setup.components.setup(w.ctx, interaction);
  return {
    interaction,
    calls: w.client.calls.since(mark),
    mutations: w.client.calls.mutations(mark),
    /** The text of the message the buttons were on, after the click (content first). */
    content: interaction.response?.content ?? '',
  };
}

/** /setup clean:true, then "Delete" in the same channel. */
export async function cleanAll(w, opts = {}) {
  const r = await runSetup(w, { ...opts, clean: true });
  const c = await pressButton(w, r, { locale: opts.locale });
  return { r, c };
}

/** Layout keys (or #name for channels outside the layout) of the channels `who` can see. */
export function visibleKeys(w, who) {
  return visibleChannels(w.guild, who)
    .map((c) => w.ctx.channelKeyOf(w.guild, c.id) ?? `#${c.name}`)
    .sort();
}

/** What @discordjs/rest throws when the client's rejectOnRateLimit says so (src/bot.js): no message, retryAfter in ms. */
export function rateLimitError({ retryAfter = 540_000, route = '/channels/:id', method = 'PATCH' } = {}) {
  return new RateLimitError({
    timeToReset: retryAfter,
    limit: 2,
    method,
    hash: 'fake-sublimit',
    url: `https://discord.com/api/v10${route}`,
    route,
    majorParameter: '0',
    global: false,
    retryAfter,
    sublimitTimeout: retryAfter,
    scope: 'user',
  });
}
