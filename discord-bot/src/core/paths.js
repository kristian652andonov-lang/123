import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Project root (the folder that contains package.json). */
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const PATHS = {
  root: ROOT,
  config: path.join(ROOT, 'config'),
  content: path.join(ROOT, 'content'),
  templates: path.join(ROOT, 'content', 'templates'),
  channelContent: path.join(ROOT, 'content', 'channels'),
  assets: path.join(ROOT, 'assets'),
  emojis: path.join(ROOT, 'assets', 'emojis'),
  /** Evaluated lazily so DATA_DIR from .env is respected. */
  get data() {
    return process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
  },
};
