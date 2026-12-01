import { LANGS } from './i18n.js';
import { parseDuration } from './duration.js';
import { parseColor } from './util.js';

const ACTIONS = ['delete', 'warn', 'mute'];
const THRESHOLD_ACTIONS = ['mute', 'kick', 'ban'];

/**
 * Sanity-check config/config.js. Returns { errors, warnings } (arrays of strings).
 * Errors stop the bot from starting; warnings are printed.
 */
export function validateConfig(config) {
  const errors = [];
  const warnings = [];
  if (!config || typeof config !== 'object') return { errors: ['config/config.js must export an object.'], warnings };

  if (parseColor(config.brandColor) === null) errors.push(`brandColor "${config.brandColor}" is not a colour like '#7CB342'.`);
  if (config.staffLanguage && !LANGS.includes(config.staffLanguage)) {
    errors.push(`staffLanguage must be one of: ${LANGS.join(', ')}.`);
  }
  for (const lang of LANGS) {
    if (!config.language?.roles?.[lang]?.name) errors.push(`language.roles.${lang}.name is missing.`);
    if (!config.language?.buttons?.[lang]?.label) errors.push(`language.buttons.${lang}.label is missing.`);
  }
  for (const key of ['admin', 'moderator']) {
    const role = config.staff?.[key];
    if (!role?.name) errors.push(`staff.${key}.name is missing.`);
    if (role?.color && parseColor(role.color) === null) errors.push(`staff.${key}.color is not a valid colour.`);
  }

  for (const [name, url] of Object.entries(config.links ?? {})) {
    if (url && !/^https?:\/\//i.test(url)) warnings.push(`links.${name} should start with https:// ("${url}").`);
    if (/example\.com/i.test(String(url))) warnings.push(`links.${name} is still a placeholder (${url}) — put your real link in config/config.js.`);
  }
  if (!Array.isArray(config.servers)) errors.push('servers must be a list.');
  else {
    config.servers.forEach((s, i) => {
      if (!s?.name) errors.push(`servers[${i}] needs a name.`);
      if (!s?.address) warnings.push(`servers[${i}] ("${s?.name ?? '?'}") has no address yet — put your server IP in config/config.js (it is hidden from the info posts until then).`);
      if (/example\.com/i.test(String(s?.address))) warnings.push(`servers[${i}] address is still a placeholder (${s.address}).`);
    });
  }

  const wipe = config.wipe ?? {};
  if (wipe.ping && !['everyone', 'here', 'none'].includes(wipe.ping)) errors.push(`wipe.ping must be 'everyone', 'here' or 'none'.`);
  if (!wipe.serverIp && !(config.servers ?? []).some((s) => s?.address)) {
    warnings.push('No server IP for /wipe yet — set wipe.serverIp or a server address in config/config.js (or type it in /wipe each time).');
  }
  if (!config.links?.store) warnings.push('links.store is empty — /wipe posts will have no store link.');

  const welcome = config.welcome ?? {};
  if (welcome.trigger && !['language', 'join'].includes(welcome.trigger)) {
    errors.push(`welcome.trigger must be 'language' or 'join'.`);
  }
  if (welcome.color && parseColor(welcome.color) === null) errors.push('welcome.color is not a valid colour.');

  const mod = config.moderation ?? {};
  if (mod.defaultMuteDuration && !parseDuration(mod.defaultMuteDuration)) {
    errors.push(`moderation.defaultMuteDuration "${mod.defaultMuteDuration}" is not a duration like '1h' or '30m'.`);
  }
  (mod.warnThresholds ?? []).forEach((t, i) => {
    if (!Number.isInteger(t?.warns) || t.warns < 1) errors.push(`moderation.warnThresholds[${i}].warns must be a whole number ≥ 1.`);
    if (!THRESHOLD_ACTIONS.includes(t?.action)) errors.push(`moderation.warnThresholds[${i}].action must be one of ${THRESHOLD_ACTIONS.join(', ')}.`);
    if (t?.action === 'mute' && !parseDuration(t.duration)) errors.push(`moderation.warnThresholds[${i}] needs a duration for 'mute'.`);
  });

  const am = config.automod ?? {};
  for (const rule of ['antiInvite', 'antiSpam', 'massMention', 'blockedWords']) {
    const r = am[rule];
    if (!r) continue;
    if (r.action && !ACTIONS.includes(r.action)) errors.push(`automod.${rule}.action must be one of ${ACTIONS.join(', ')}.`);
    if (r.action === 'mute' && r.duration && !parseDuration(r.duration)) errors.push(`automod.${rule}.duration is not a valid duration.`);
  }
  if (am.antiSpam?.enabled && (!(am.antiSpam.maxMessages > 1) || !(am.antiSpam.perSeconds > 0))) {
    errors.push('automod.antiSpam needs maxMessages > 1 and perSeconds > 0.');
  }
  if (am.blockedWords?.enabled && !Array.isArray(am.blockedWords.words)) errors.push('automod.blockedWords.words must be a list.');
  if (am.exemptChannels !== undefined && !(Array.isArray(am.exemptChannels) && am.exemptChannels.every((k) => typeof k === 'string'))) {
    errors.push(`automod.exemptChannels must be a list of channel keys, e.g. ['ru.mediacontent'].`);
  }
  if (am.massMention?.enabled && !(Number.isInteger(am.massMention.maxMentions) && am.massMention.maxMentions >= 1)) {
    errors.push('automod.massMention.maxMentions must be a whole number ≥ 1.');
  }

  const tickets = config.tickets ?? {};
  if (tickets.maxOpenPerUser !== undefined && !(Number.isInteger(tickets.maxOpenPerUser) && tickets.maxOpenPerUser >= 1)) {
    errors.push('tickets.maxOpenPerUser must be a whole number ≥ 1.');
  }
  if (
    tickets.transcriptLimit !== undefined &&
    !(Number.isInteger(tickets.transcriptLimit) && tickets.transcriptLimit >= 0 && tickets.transcriptLimit <= 5000)
  ) {
    errors.push('tickets.transcriptLimit must be a whole number from 0 to 5000.');
  }

  const tv = config.tempVoice ?? {};
  if (tv.userLimit !== undefined && (!Number.isInteger(tv.userLimit) || tv.userLimit < 0 || tv.userLimit > 99)) {
    errors.push('tempVoice.userLimit must be a whole number from 0 to 99.');
  }
  return { errors, warnings };
}
