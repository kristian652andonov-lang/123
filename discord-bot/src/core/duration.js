const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

/** Unit words (English + Russian) → milliseconds. Matched by exact word or prefix rules below. */
const UNIT_TABLE = [
  [/^(s|sec|secs|second|seconds|с|сек|секунд[аы]?|секунды)$/, SECOND],
  [/^(m|min|mins|minute|minutes|м|мин|минут[аы]?|минуты)$/, MINUTE],
  [/^(h|hr|hrs|hour|hours|ч|час|часа|часов)$/, HOUR],
  [/^(d|day|days|д|дн|день|дня|дней)$/, DAY],
  [/^(w|wk|wks|week|weeks|н|нед|неделя|недели|недель|неделю)$/, WEEK],
];

/** Discord's maximum timeout length (28 days). */
export const MAX_TIMEOUT_MS = 28 * DAY;

/**
 * Parse a human duration: "10m", "1h30m", "2d", "1 час", "3д 4ч", "90" (bare number = minutes).
 * @param {string|number|null|undefined} input
 * @returns {number|null} milliseconds, or null if invalid / zero
 */
export function parseDuration(input) {
  if (input === null || input === undefined) return null;
  if (typeof input === 'number') return input > 0 ? input * MINUTE : null;
  const text = String(input).trim().toLowerCase().replace(',', '.');
  if (!text) return null;
  if (/^\d+(\.\d+)?$/.test(text)) {
    const n = Number(text);
    return n > 0 ? Math.round(n * MINUTE) : null;
  }
  const re = /(\d+(?:\.\d+)?)\s*([a-zа-яё]+)/gu;
  let total = 0;
  let consumed = '';
  let m;
  while ((m = re.exec(text)) !== null) {
    const unit = UNIT_TABLE.find(([rx]) => rx.test(m[2]));
    if (!unit) return null;
    total += Number(m[1]) * unit[1];
    consumed += m[0];
  }
  // Reject garbage like "abc" or "10x": everything except spaces must have been consumed.
  if (consumed.replace(/\s+/g, '') !== text.replace(/\s+/g, '')) return null;
  return total > 0 ? Math.round(total) : null;
}

const UNIT_LABELS = {
  en: { d: 'd', h: 'h', m: 'm', s: 's' },
  ru: { d: ' д', h: ' ч', m: ' мин', s: ' сек' },
};

/**
 * Format milliseconds compactly: "1d 2h", "1h 30m", "45s" (or Russian units).
 * @param {number} ms
 * @param {'en'|'ru'} [lang]
 */
export function formatDuration(ms, lang = 'en') {
  const L = UNIT_LABELS[lang] ?? UNIT_LABELS.en;
  let rest = Math.max(0, Math.round(ms / SECOND));
  const d = Math.floor(rest / 86400);
  rest -= d * 86400;
  const h = Math.floor(rest / 3600);
  rest -= h * 3600;
  const m = Math.floor(rest / 60);
  const s = rest - m * 60;
  const parts = [];
  if (d) parts.push(`${d}${L.d}`);
  if (h) parts.push(`${h}${L.h}`);
  if (m) parts.push(`${m}${L.m}`);
  if (s && !d && !h) parts.push(`${s}${L.s}`);
  return parts.length ? parts.slice(0, 3).join(' ') : `0${L.s}`;
}
