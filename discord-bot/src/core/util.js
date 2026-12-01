/** '#7CB342' | '7cb342' | 0x7cb342 → number, or null if invalid/empty. */
export function parseColor(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffff) return value;
  if (typeof value !== 'string') return null;
  const m = value.trim().match(/^#?([0-9a-f]{6})$/i);
  return m ? parseInt(m[1], 16) : null;
}

/** Cut a string to `max` characters, adding an ellipsis when shortened. */
export function truncate(text, max) {
  const s = String(text ?? '');
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`;
}

/**
 * Split text into pieces of at most `max` characters, preferring line breaks.
 * @returns {string[]} (at least one element, possibly '')
 */
export function splitText(text, max = 2000) {
  const s = String(text ?? '');
  if (s.length <= max) return [s];
  const out = [];
  let cur = '';
  for (const line of s.split('\n')) {
    let piece = line;
    while (piece.length > max) {
      if (cur) {
        out.push(cur);
        cur = '';
      }
      out.push(piece.slice(0, max));
      piece = piece.slice(max);
    }
    const candidate = cur ? `${cur}\n${piece}` : piece;
    if (candidate.length > max) {
      out.push(cur);
      cur = piece;
    } else {
      cur = candidate;
    }
  }
  if (cur) out.push(cur);
  return out.length ? out : [''];
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Make a string safe for a text-channel name: lowercase, spaces → '-', strip characters
 * Discord rejects, collapse dashes, max `max` chars. Falls back to `fallback` if empty.
 */
export function toChannelSlug(text, max = 90, fallback = 'channel') {
  const slug = String(text ?? '')
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[\s_]+/g, '-')
    .replace(/[^\p{L}\p{N}-]/gu, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, max);
  return slug || fallback;
}

/** Discord error code helper (DiscordAPIError has a numeric `code`). */
export function discordCode(err) {
  return typeof err?.code === 'number' ? err.code : null;
}
