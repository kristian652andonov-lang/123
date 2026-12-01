// All feature modules, in the order their sync() runs (channel content first, then panels).
import setup from './setup.js';
import content from './content.js';
import language from './language.js';
import welcome from './welcome.js';
import moderation from './moderation/index.js';
import automod from './automod.js';
import serverlog from './serverlog.js';
import tickets from './tickets.js';
import tempvoice from './tempvoice.js';
import wipe from './wipe.js';

export const MODULES = [setup, content, language, welcome, moderation, automod, serverlog, tickets, tempvoice, wipe];
