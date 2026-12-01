/**
 * Two kinds of messages the shared toolkit (test/helpers/fake-discord.js) cannot make yet, shaped the way
 * discord.js 14.28 builds them (src/structures/Message.js _patch). They live in their own file because the
 * toolkit is edited by several people at once; the same rules apply: made "by hand" (no request recorded),
 * stored in their channel, and emitted by the test itself (client.emitAsync(Events.MessageCreate, message)).
 *
 *   forwardMessage(channel, { author, from })   a member forwards a message (Discord's Forward button)
 *   appMessage(channel, { user, app, … })       an app's answer to a member's slash command
 *   appUser(client, { username })               the bot user of an app that is not on the server
 */
import { Collection, InteractionType, MessageFlags, MessageReferenceType, MessageType } from 'discord.js';
import { FakeGuildMember, FakeMessage, FakeUser, createMessage, snowflake } from './fake-discord.js';

/**
 * `author` forwards a message into `channel`, as the gateway delivers it: the forward's own text is empty,
 * `flags` has HasSnapshot, `reference` is { type: MessageReferenceType.Forward, channelId, guildId, messageId }
 * and the forwarded message is the one entry of `messageSnapshots` (keyed by its id).
 *
 * `from`: a message of the fake server — discord.js then patches the cached original and uses it as the
 * snapshot (channel.messages._add), so the snapshot is that very message — or the data of a message from
 * another server, `{ content, embeds, attachments }`: a new message without author (`partial` is true,
 * like discord.js's snapshots) in a channel the bot does not know.
 */
export function forwardMessage(channel, { author, from = {}, createdTimestamp } = {}) {
  let snapshot = from;
  if (!(from instanceof FakeMessage)) {
    const elsewhere = { client: channel.client, id: snowflake(), guild: { id: snowflake() } };
    snapshot = new FakeMessage(elsewhere, {
      author: null,
      content: from.content ?? '',
      embeds: from.embeds ?? [],
      attachments: from.attachments ?? [],
    });
  }
  const message = createMessage(channel, { author, content: '', flags: MessageFlags.HasSnapshot, createdTimestamp });
  message.reference = {
    channelId: snapshot.channelId,
    guildId: snapshot.guildId ?? undefined,
    messageId: snapshot.id,
    type: MessageReferenceType.Forward,
  };
  message.messageSnapshots = new Collection([[snapshot.id, snapshot]]);
  return message;
}

/** The bot user of an app (`bot: true`) that is no member of any fake server. */
export function appUser(client, { username = 'SomeApp' } = {}) {
  const user = new FakeUser(client, { username, bot: true });
  client.users.cache.set(user.id, user);
  return user;
}

/**
 * The answer an app posted in `channel` to a slash command of `user` (a member or a user), as discord.js
 * builds it: the author is the app's bot user (`app`, default: a new appUser()), `webhookId` equals
 * `applicationId` (interaction responses are sent through the app's webhook), the type is ChatInputCommand
 * (not a system message), and `interactionMetadata` names the user and who authorized the app: only the
 * user (a user-installed app, the default; authorizingIntegrationOwners { 1: userId }) or this server
 * (`guildInstalled: true`, an app the server's admins added; { 0: guildId }).
 * Content and embeds as given; an app that "thinks" first posts '' and edits its answer in later
 * (editMessage() of the toolkit).
 */
export function appMessage(channel, { app, user, content = '', embeds = [], guildInstalled = false, createdTimestamp, mentions } = {}) {
  const bot = app ?? appUser(channel.client);
  const invoker = user instanceof FakeGuildMember ? user.user : user;
  const owners = guildInstalled ? { 0: channel.guild.id } : { 1: invoker.id };
  const message = new FakeMessage(channel, {
    author: bot,
    content,
    embeds,
    type: MessageType.ChatInputCommand,
    webhookId: bot.id,
    applicationId: bot.id,
    createdTimestamp,
    mentions,
    interactionMetadata: {
      id: snowflake(),
      type: InteractionType.ApplicationCommand,
      user: invoker,
      // discord.js AuthorizingIntegrationOwners: the raw keys plus guildId / userId.
      authorizingIntegrationOwners: { ...owners, guildId: owners[0] ?? null, userId: owners[1] ?? null },
      originalResponseMessageId: null,
      interactedMessageId: null,
      triggeringInteractionMetadata: null,
    },
  });
  channel.messages.cache.set(message.id, message);
  channel.lastMessageId = message.id;
  return message;
}
