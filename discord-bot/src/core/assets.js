import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { PATHS } from './paths.js';

export const IMAGE_EXTS = ['.png', '.gif', '.jpg', '.jpeg', '.webp'];

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Case-insensitive lookup of `fileName` inside `dir` (Linux filesystems are case-sensitive). */
function findInsensitive(dir, fileName) {
  try {
    const lower = fileName.toLowerCase();
    const hit = fs.readdirSync(dir).find((f) => f.toLowerCase() === lower);
    return hit ? path.join(dir, hit) : null;
  } catch {
    return null;
  }
}

/**
 * Resolve an asset name from config (e.g. 'banner' or 'banner.png' or 'sub/x.gif') to an
 * absolute file path inside assets/. Without an extension, .png/.gif/.jpg/.jpeg/.webp are tried.
 * Language-specific variants win: for lang 'ru', 'banner' → 'banner.ru.png' / 'banner-ru.png' first.
 * @param {string|null|undefined} name
 * @param {string} [lang]
 * @returns {string|null}
 */
export function resolveAsset(name, lang) {
  if (!name || typeof name !== 'string') return null;
  const clean = name.replace(/\\/g, '/').replace(/^\/+/, '');
  if (clean.includes('..')) return null;
  const ext = path.extname(clean).toLowerCase();
  const base = ext && IMAGE_EXTS.includes(ext) ? clean.slice(0, -ext.length) : clean;
  const bases = lang ? [`${base}.${lang}`, `${base}-${lang}`, base] : [base];
  const exts = ext && IMAGE_EXTS.includes(ext) ? [ext, ...IMAGE_EXTS.filter((e) => e !== ext)] : IMAGE_EXTS;
  if (!ext || !IMAGE_EXTS.includes(ext)) {
    // Exact name first (e.g. a file without a known extension).
    const exact = path.join(PATHS.assets, clean);
    if (isFile(exact)) return exact;
  }
  for (const b of bases) {
    for (const e of exts) {
      const candidate = path.join(PATHS.assets, b + e);
      if (isFile(candidate)) return candidate;
      const insensitive = findInsensitive(path.dirname(candidate), path.basename(candidate));
      if (insensitive && isFile(insensitive)) return insensitive;
    }
  }
  return null;
}

/**
 * A file to attach to a message, in the format used by core/messages.js.
 * @param {string|null|undefined} name asset name from config
 * @param {string} [lang]
 * @param {string} [as] file name to use in Discord (default: asset base name). Use this to get a
 *   stable `attachment://<as>` URL for embed images.
 * @returns {{ path: string, name: string } | null}
 */
export function assetFile(name, lang, as) {
  const p = resolveAsset(name, lang);
  if (!p) return null;
  const ext = path.extname(p).toLowerCase();
  const fileName = as ? (path.extname(as) ? as : as + ext) : path.basename(p);
  return { path: p, name: fileName.replace(/[^\w.-]/g, '_') };
}

const hashCache = new Map();

/** SHA-1 of a file's bytes (cached by size + mtime). */
export function fileHash(p) {
  try {
    const st = fs.statSync(p);
    const key = `${p}|${st.size}|${st.mtimeMs}`;
    if (hashCache.has(key)) return hashCache.get(key);
    const h = crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex');
    hashCache.set(key, h);
    return h;
  } catch {
    return 'missing';
  }
}

/**
 * Images in assets/emojis/ to upload as custom server emojis.
 * The emoji name is the file name without extension, reduced to [a-z0-9_] (2-32 chars).
 * @returns {{ name: string, path: string, size: number }[]}
 */
export function listEmojiAssets() {
  let files = [];
  try {
    files = fs.readdirSync(PATHS.emojis);
  } catch {
    return [];
  }
  const out = [];
  for (const f of files) {
    const ext = path.extname(f).toLowerCase();
    if (!IMAGE_EXTS.includes(ext)) continue;
    const name = path
      .basename(f, path.extname(f))
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, '_')
      .slice(0, 32);
    if (name.length < 2) continue;
    const p = path.join(PATHS.emojis, f);
    if (!isFile(p)) continue;
    out.push({ name, path: p, size: fs.statSync(p).size });
  }
  return out;
}
