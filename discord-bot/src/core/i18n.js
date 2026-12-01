/** Supported languages. Each has a role, its own channel section and its own texts. */
export const LANGS = /** @type {const} */ (['ru', 'en']);

/** Replace {name} placeholders with values from `vars` (unknown ones are left untouched). */
export function fill(text, vars = {}) {
  return String(text).replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : m));
}

/**
 * Translate `key` from a module-local dictionary: { en: { key: 'text {x}' }, ru: { … } }.
 * Values may also be functions (vars) => string. Falls back to English, then the key.
 */
export function tr(dict, lang, key, vars = {}) {
  const entry = dict?.[lang]?.[key] ?? dict?.en?.[key] ?? dict?.ru?.[key];
  if (entry === undefined) return key;
  return fill(typeof entry === 'function' ? entry(vars) : entry, vars);
}

/** Pick the value for `lang` from a string or a { ru, en } object. */
export function pickLang(value, lang) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value[lang] ?? value.en ?? value.ru ?? Object.values(value)[0];
  }
  return value;
}

/** Map a Discord locale (e.g. 'ru', 'en-US') to one of LANGS. */
export function localeToLang(locale) {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('ru') ? 'ru' : 'en';
}

/** Strings shared by several modules. */
export const COMMON = {
  en: {
    error: '❌ Something went wrong. Please try again later.',
    noPermission: '❌ You do not have permission to do that.',
    notSetUp: '⚠️ The server has not been set up yet. An admin needs to run `/setup` first.',
    wrongGuild: '❌ This bot only works in its own server.',
    hierarchy_self: '❌ You cannot do that to yourself.',
    hierarchy_owner: '❌ You cannot do that to the server owner.',
    hierarchy_bot: '❌ You cannot do that to me.',
    hierarchy_higher: '❌ That member has the same or a higher role than you.',
    hierarchy_botLower: '❌ My role is not high enough to do that. Move my role above theirs in Server Settings → Roles.',
    hierarchy_notManageable: '❌ I am not allowed to do that to this member (check my role position and permissions).',
    reason_none: 'No reason given',
  },
  ru: {
    error: '❌ Что-то пошло не так. Попробуйте позже.',
    noPermission: '❌ У вас нет прав на это действие.',
    notSetUp: '⚠️ Сервер ещё не настроен. Администратору нужно выполнить `/setup`.',
    wrongGuild: '❌ Этот бот работает только на своём сервере.',
    hierarchy_self: '❌ Нельзя применить это к самому себе.',
    hierarchy_owner: '❌ Нельзя применить это к владельцу сервера.',
    hierarchy_bot: '❌ Нельзя применить это ко мне.',
    hierarchy_higher: '❌ У этого участника такая же или более высокая роль, чем у вас.',
    hierarchy_botLower: '❌ Моя роль недостаточно высокая. Поднимите мою роль выше в Настройках сервера → Роли.',
    hierarchy_notManageable: '❌ Я не могу применить это действие к участнику (проверьте позицию моей роли и права).',
    reason_none: 'Причина не указана',
  },
};
