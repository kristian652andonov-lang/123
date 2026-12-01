import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PATHS } from './paths.js';
import { validateLayout } from './layout.js';
import { validateConfig } from './configcheck.js';

let version = 0;

async function importFresh(file) {
  // A query string makes Node load a fresh copy (needed for /refresh without restart).
  const mod = await import(`${pathToFileURL(file).href}?v=${Date.now()}-${version++}`);
  return mod.default;
}

/**
 * Load and validate config/config.js + config/layout.js.
 * @returns {Promise<{ config: object, layout: object, errors: string[], warnings: string[] }>}
 */
export async function loadSettings() {
  const config = await importFresh(path.join(PATHS.config, 'config.js'));
  const layout = await importFresh(path.join(PATHS.config, 'layout.js'));
  const c = validateConfig(config);
  const l = validateLayout(layout, config ?? {});
  return { config, layout, errors: [...c.errors, ...l.errors], warnings: [...c.warnings, ...l.warnings] };
}
