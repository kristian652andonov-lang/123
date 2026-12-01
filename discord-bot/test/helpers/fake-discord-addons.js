/**
 * Additions to the fake Discord (test/helpers/fake-discord.js), first written for the tickets and
 * join-to-create voice tests. They live in their own file because the shared toolkit is edited by
 * several people at once; the same fidelity rules apply (discord.js shapes, Discord's server-side
 * behaviour, helpers marked "by hand" record no request), so they can be merged into it later.
 *
 *   categoryFullError()                 the DiscordAPIError Discord answers when a category already holds
 *                                       50 channels (50035, parent_id[CHANNEL_PARENT_MAX_CHANNELS])
 *   enforceCategoryLimit(client)        channel creation in a full category fails with exactly that error
 *                                       (the toolkit's own check throws a generic 50035 with another code)
 *   seedCategory(ctx, guild, key)       by hand: a plan category that has no layout channels (e.g. 'tickets'),
 *                                       with its plan name and overwrites, its id stored the way /setup does
 *   emitChannelDeleteLikeDiscordJs(guild) the bot's own channel deletions emit channelDelete the way discord.js
 *                                       does: synchronously, before `await channel.delete()` returns (the
 *                                       toolkit's `{ events: true }` dispatches it asynchronously, afterwards)
 *   moveVoice(client, member, channel)  a member joins / moves to / leaves (`null`) voice: the state changes,
 *                                       voiceStateUpdate is emitted and awaited, then pending work is flushed
 *   duplicateVoiceEvent(client, member, channel)  the same join delivered twice at once (a quick double join)
 *   unavailableGuild(guild)             the Guild discord.js holds while Discord has not sent the server yet
 *                                       (READY during an outage): same id, available = false, nothing cached
 */
import { ChannelType, DiscordAPIError, Events, OverwriteType, PermissionsBitField } from 'discord.js';
import { FakeGuild, addChannel, flushAsync, seedLayout, setVoiceChannel } from './fake-discord.js';

// ============================================================================ Discord's errors

/**
 * What Discord answers to POST /guilds/:id/channels with a parent that already has 50 channels.
 * discord.js flattens it into the message: 'Invalid Form Body\nparent_id[CHANNEL_PARENT_MAX_CHANNELS]: …'.
 */
export function categoryFullError({ method = 'POST', url = '/fake-discord/guilds/channels' } = {}) {
  return new DiscordAPIError(
    {
      code: 50035,
      message: 'Invalid Form Body',
      errors: {
        parent_id: {
          _errors: [{ code: 'CHANNEL_PARENT_MAX_CHANNELS', message: 'Maximum number of channels in category reached (50)' }],
        },
      },
    },
    50035,
    400,
    method,
    url,
    {},
  );
}

/**
 * From now on, `channels.create` into a category that already has `guild.fake.limits.categoryChannels`
 * channels (50 unless the guild was created with other limits) fails with `categoryFullError()`, like
 * Discord. Returns a function that removes the rule.
 * @param {import('./fake-discord.js').FakeClient} client
 */
export function enforceCategoryLimit(client) {
  return client.calls.on('channels.create', (entry) => {
    const options = entry.args[0] ?? {};
    if (!options.parent) return;
    const guild = client.guilds.cache.get(entry.guildId);
    const parentId = guild?.channels.resolveId(options.parent);
    const parent = parentId ? guild.channels.cache.get(parentId) : null;
    if (parent?.type !== ChannelType.GuildCategory) return; // the toolkit reports a wrong parent itself
    const children = guild.channels.cache.filter((c) => c.parentId === parent.id && !c.isThread()).size;
    if (children >= guild.fake.limits.categoryChannels) throw categoryFullError();
  });
}

// ============================================================================ seeded servers

/**
 * By hand (no request): the plan category `key` the way /setup creates it — for categories that have no
 * layout channels, which seedLayout() cannot reach (e.g. 'tickets', filled by the bot later). The plan's
 * roles are seeded too if they are not there yet. Calling it again returns the same category.
 * @param {object} ctx makeTestContext().ctx
 * @param {import('./fake-discord.js').FakeGuild} guild
 * @param {string} key a category key of ctx.plan ('tickets', 'staff', 'ru.create' …)
 * @returns {import('./fake-discord.js').FakeCategoryChannel}
 */
export function seedCategory(ctx, guild, key) {
  const def = ctx.plan.categories.find((c) => c.key === key);
  if (!def) throw new Error(`fake-discord-addons: there is no category "${key}" in the layout plan`);
  const g = ctx.store.guild(guild.id);
  const existing = g.categories[key] ? guild.channels.cache.get(g.categories[key]) : null;
  if (existing) return existing;

  const { roles } = seedLayout(ctx, guild, { channels: [] });
  const ids = { everyone: guild.id, ...Object.fromEntries(Object.entries(roles).map(([k, role]) => [k, role.id])) };
  const permissionOverwrites = def.overwrites
    .filter((o) => ids[o.target])
    .map((o) => ({
      id: ids[o.target],
      type: OverwriteType.Role,
      allow: PermissionsBitField.resolve(o.allow),
      deny: PermissionsBitField.resolve(o.deny),
    }));
  const category = addChannel(guild, { name: def.name, type: ChannelType.GuildCategory, permissionOverwrites });
  g.categories[key] = category.id;
  return category;
}

// ============================================================================ events

/**
 * discord.js (GuildChannelManager#delete) handles the deletion right after the REST call:
 * ChannelDeleteAction emits `channelDelete` synchronously, so the bot's own listeners run BEFORE
 * `await channel.delete()` resumes. Make the bot's deletions in `guild` behave like that. Use it on a
 * client created WITHOUT `{ events: true }` (else the toolkit emits the event a second time, later).
 * Returns a function that restores the toolkit's behaviour.
 */
export function emitChannelDeleteLikeDiscordJs(guild) {
  const manager = guild.channels;
  const original = manager.delete;
  manager.delete = async function deleteAndEmit(channel, reason) {
    const id = manager.resolveId(channel);
    const cached = id ? manager.cache.get(id) : null;
    const result = await original.call(manager, channel, reason);
    if (cached) guild.client.emit(Events.ChannelDelete, cached);
    return result;
  };
  return () => {
    manager.delete = original;
  };
}

/**
 * A member joins / moves to / leaves (`channel: null`) a voice channel, as the gateway reports it:
 * the voice state changes, `voiceStateUpdate` is emitted and every listener awaited (rejects if one
 * throws), then pending work (events the fake dispatched meanwhile) is flushed.
 * @returns {Promise<{ oldState, newState }>}
 */
export async function moveVoice(client, member, channel) {
  const states = setVoiceChannel(member, channel);
  await client.emitAsync(Events.VoiceStateUpdate, states.oldState, states.newState);
  await flushAsync();
  return states;
}

/** The same voice join delivered twice at the same time (a quick double join / a duplicated event). */
export async function duplicateVoiceEvent(client, member, channel) {
  const { oldState, newState } = setVoiceChannel(member, channel);
  await Promise.all([
    client.emitAsync(Events.VoiceStateUpdate, oldState, newState),
    client.emitAsync(Events.VoiceStateUpdate, oldState._clone(), newState._clone()),
  ]);
  await flushAsync();
  return { oldState, newState };
}

// ============================================================================ outages

/**
 * The guild as discord.js holds it when READY listed it as `{ id, unavailable: true }` and its
 * GUILD_CREATE has not arrived yet (a Discord outage, or a slow start): Guild#available is false,
 * `name` is undefined and no channel, role, member or voice state is cached (Guild.js only sets
 * `available = false` for such data). It is NOT put into client.guilds (the real one stays there):
 * pass it to a module's onReady / sync to see what it does before Discord sends the server.
 * @param {import('./fake-discord.js').FakeGuild} guild the server it stands for (same id, same store)
 */
export function unavailableGuild(guild) {
  const stub = new FakeGuild(guild.client, { id: guild.id });
  stub.available = false;
  stub.name = undefined;
  return stub;
}
