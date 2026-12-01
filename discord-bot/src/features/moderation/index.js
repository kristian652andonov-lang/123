/**
 * Moderation: ban / temporary ban / unban / kick / softban / mute / unmute, warnings with automatic
 * punishments, purge / slowmode / lock / unlock, nicknames, case history, user and server info,
 * and /say. Every action is recorded as a numbered case in the mod-log (cases.js) and the member
 * gets a DM in their language (actions.js).
 *
 *   commands.js  slash-command definitions          members.js   commands acting on one user
 *   channels.js  purge, slowmode, lock, unlock, say  info.js      case, modlogs, userinfo, serverinfo
 *   bans.js      ban list + temporary-ban scheduler  shared.js    replies, permission checks, formatting
 *   strings.js   texts (English + Russian)
 */
import { Events } from 'discord.js';
import { onBanAdded, onBanRemoved, recheckTempbans, startTempbanTimer } from './bans.js';
import { forgetLock, lock, purge, say, slowmode, unlock } from './channels.js';
import { COMMANDS } from './commands.js';
import { modlogs, serverinfo, showCase, userinfo } from './info.js';
import {
  ban,
  clearwarns,
  delwarn,
  kick,
  mute,
  nick,
  softban,
  unban,
  unbanAutocomplete,
  unmute,
  warn,
  warnings,
} from './members.js';
import { guard } from './shared.js';

/** Command name → handler. */
const HANDLERS = {
  ban,
  unban,
  kick,
  softban,
  mute,
  unmute,
  warn,
  warnings,
  delwarn,
  clearwarns,
  purge,
  slowmode,
  lock,
  unlock,
  nick,
  case: showCase,
  modlogs,
  userinfo,
  serverinfo,
  say,
};

export default {
  name: 'moderation',
  commands: COMMANDS,
  handlers: Object.fromEntries(Object.entries(HANDLERS).map(([name, handler]) => [name, guard(handler)])),
  autocomplete: { unban: unbanAutocomplete },

  init(ctx) {
    ctx.client.on(Events.GuildBanAdd, (guildBan) => onBanAdded(ctx, guildBan));
    ctx.client.on(Events.GuildBanRemove, (guildBan) => onBanRemoved(ctx, guildBan));
    ctx.client.on(Events.ChannelDelete, (channel) => forgetLock(ctx, channel));
    startTempbanTimer(ctx);
  },

  onReady(ctx, guild) {
    // Unbans made while the bot was offline (or the server unavailable) and temporary bans that ran out
    // meanwhile. Not awaited: lifting many bans can take a while and must not hold up the other modules
    // (the check never rejects).
    recheckTempbans(ctx, guild);
  },
};
