// Entry point: load .env BEFORE any other module is evaluated, then start the bot.
import path from 'node:path';
import { PATHS } from './core/paths.js';
import { loadEnvFile } from './core/env.js';

loadEnvFile(path.join(PATHS.root, '.env'));

await import('./bot.js');
