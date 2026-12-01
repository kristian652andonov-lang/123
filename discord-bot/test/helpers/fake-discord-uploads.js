/**
 * Slow uploads on the fake Discord (test/helpers/fake-discord.js), first written for the ticket-log
 * tests. Same fidelity rules as the toolkit: discord.js shapes, Discord's server-side behaviour, and
 * every request that reaches Discord is recorded in `client.calls` (failOn / on hooks apply to it).
 *
 *   enforceNonces(channel)    channel.send({ nonce, enforceNonce: true }) is answered the way Discord's
 *                             Create Message answers enforce_nonce: if the bot posted a message with that
 *                             nonce in the channel within NONCE_WINDOW_MS ("the past few minutes"), that
 *                             message is returned and no new one is posted. Messages keep their nonce
 *                             (message.nonce), as Discord echoes it.
 *   loseResponses(channel, { when, times, retries })
 *                             the next `times` sends whose options match `when` reach Discord, but the
 *                             answer never comes back (an upload that outlives the REST timeout):
 *                             discord.js sends the request again `retries` times (rest.retries, 3 by
 *                             default) and then rejects with the AbortError of its timeout. Every try
 *                             is a request that Discord carries out — without enforceNonce, a new message
 *                             each time.
 *
 * Both replace `send` on that one channel object (the one ctx.channel() returns) and return a function
 * that puts the previous one back. Install enforceNonces() first when both are used.
 */

/** How long Discord remembers a nonce for enforce_nonce (it documents "the past few minutes"). */
export const NONCE_WINDOW_MS = 5 * 60 * 1000;

/** What undici / discord.js reject with when the REST timeout aborts a request. */
export function timeoutError() {
  return new DOMException('This operation was aborted', 'AbortError');
}

function replaceSend(channel, send) {
  const had = Object.hasOwn(channel, 'send');
  const previous = channel.send;
  channel.send = send;
  return () => {
    if (had) channel.send = previous;
    else delete channel.send;
  };
}

/** @param {import('./fake-discord.js').FakeTextChannel} channel */
export function enforceNonces(channel) {
  const send = channel.send;
  return replaceSend(channel, async function sendEnforcingNonce(options) {
    const nonce = options?.nonce;
    if (nonce === undefined || !options.enforceNonce) return send.call(this, options);
    const earlier = this.messages.cache.find(
      (m) => m.author?.id === this.client.user.id && m.nonce === nonce && Date.now() - m.createdTimestamp < NONCE_WINDOW_MS,
    );
    if (earlier) {
      const keys = Object.keys(options).filter((k) => options[k] !== undefined).sort();
      const meta = { guildId: this.guild.id, targetId: this.id, target: this.name, keys, args: [options] };
      return this.client.calls.request('channel.send', 'message', meta, () => earlier);
    }
    const message = await send.call(this, options);
    message.nonce = nonce;
    return message;
  });
}

/**
 * @param {import('./fake-discord.js').FakeTextChannel} channel
 * @param {{ when?: (options: object) => boolean, times?: number, retries?: number }} [opts]
 */
export function loseResponses(channel, { when = () => true, times = 1, retries = 3 } = {}) {
  const send = channel.send;
  return replaceSend(channel, async function sendLosingResponse(options) {
    if (times <= 0 || !when(options)) return send.call(this, options);
    times--;
    for (let attempt = 0; attempt <= retries; attempt++) await send.call(this, options);
    throw timeoutError();
  });
}
