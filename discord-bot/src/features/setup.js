/**
 * /setup — builds (or repairs) the whole server from config/layout.js + config/config.js:
 *
 *   1. roles (Admin, Moderator, one per language)      6. channels that are not in the layout (see below)
 *   2. categories + text/voice channels                 7. server settings (join messages, notifications, icon)
 *   3. Community mode                                   8. permanent invite to the language channel
 *   4. announcement / forum / stage channels            9. custom emojis from assets/emojis/
 *   5. channel order                                   10. every module's posts and panels (ctx.syncAll)
 *
 * Idempotent: everything is found by its stored id (data/db.json), then by name, and is only edited
 * when it differs from the plan, so running /setup again changes nothing if nothing changed.
 * Safe: channels are always created / edited together with their permission overwrites, so even if
 * /setup stops halfway, a new member never sees more of the layout than the language channel.
 * Nothing is deleted without asking: /setup warns about the channels and categories that are not in
 * the layout, and with clean:true its report lists them with a "Delete" button (customId
 * 'setup:clean:<token>', valid 10 minutes, once, for the admin who ran it) — only that list is deleted.
 * A channel locked with /lock (g.meta.locks) stays locked: its overwrites are the plan's plus the lock.
 */
import crypto from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  GuildDefaultMessageNotifications,
  GuildExplicitContentFilter,
  GuildFeature,
  GuildSystemChannelFlags,
  GuildVerificationLevel,
  InteractionContextType,
  MessageFlags,
  OverwriteType,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
  RateLimitError,
  SlashCommandBuilder,
} from 'discord.js';
import { COMMON, LANGS, tr } from '../core/i18n.js';
import { TEXT_LIKE, TYPE_FALLBACK, normalizeChannelName } from '../core/layout.js';
import { fileHash, listEmojiAssets, resolveAsset } from '../core/assets.js';
import { discordCode, parseColor, truncate } from '../core/util.js';

/** Russian noun form for a number: 1 канал, 2 канала, 5 каналов. */
function ruPlural(n, one, few, many) {
  const n10 = n % 10;
  const n100 = n % 100;
  if (n10 === 1 && n100 !== 11) return one;
  if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return few;
  return many;
}

const S = {
  en: {
    alreadyRunning: '⏳ /setup is already running in this server. Please wait until it finishes.',
    needAdmin:
      '❌ I need the **Administrator** permission to build the server. Fix it in one of two ways:\n' +
      '• Server Settings → Roles → my role → turn on **Administrator**, or\n' +
      '• open this link and add me to the server again (nothing is lost, only my permissions are updated):\n{invite}',
    aborted: '❌ Setup stopped: I could not create the roles ({error}). Nothing else was changed.',
    audit: 'Server setup (/setup by {user})',
    progress: '⏳ {step}/{total} {label}…',
    step_roles: 'Roles',
    step_channels: 'Categories and channels',
    step_community: 'Community mode',
    step_communityChannels: 'Announcement, forum and stage channels',
    step_positions: 'Channel order',
    step_leftovers: 'Looking for channels that are not in the layout',
    step_settings: 'Server settings',
    step_invite: 'Invite link',
    step_emojis: 'Emojis',
    step_messages: 'Posting the bot messages',
    type_text: 'a text channel',
    type_announcement: 'an announcement channel',
    type_forum: 'a forum',
    type_voice: 'a voice channel',
    type_stage: 'a stage channel',
    type_category: 'a category',
    type_other: 'another kind of channel',
    r_title: '✅ Server setup complete',
    r_titleWarn: '⚠️ Server setup finished with warnings',
    r_roles: '**Roles:** {created} created · {updated} updated',
    r_channels: '**Categories and channels:** {created} created · {updated} updated · {deleted} deleted',
    r_community: '**Community mode:** {state}',
    r_on: 'on',
    r_off: 'off',
    r_invite: '**Invite link:** {invite}',
    r_none: 'none',
    r_emojis: '**Emojis uploaded:** {count}',
    r_emojisReplaced: '**Emojis replaced (new picture):** {list}',
    r_selfDelete: '🕐 This channel is not part of the layout and will be deleted in 1 minute.',
    r_locks: '🔒 Kept the /lock of {list}: members still cannot write there. /unlock lifts it.',
    r_cleanTitle: '🗑️ To delete after confirmation ({count})',
    r_cleanAsk:
      '🗑️ **{count}** channel(s) and categories below are not in `config/layout.js`. Press **{button}** to delete ' +
      'them for good, with all their messages, or **{cancel}** to keep them. Tickets and temporary voice channels ' +
      'are never deleted. The buttons work for 10 minutes.',
    r_cleanNothing: '🧹 Clean-up: nothing to delete — every channel and category is in config/layout.js.',
    r_wholeCategory: '(whole category)',
    r_noCategory: 'no category',
    r_plusMore: '+{count} more',
    r_warnings: '⚠️ Warnings ({count})',
    r_more: '…and {count} more (see the bot console).',
    r_next: '👉 Next steps',
    r_next1: '1. Server Settings → Roles: drag my role {botRole} to the very top of the list, so I can manage every member.',
    r_next2: '2. Give yourself and your staff the {admin} / {moderator} roles.',
    r_next3: '3. Test with a second account: a new member must see only {gate}.',
    r_by: 'Run by {user}',
    b_delete: ({ count }) => `Delete ${count} channel${count === 1 ? '' : 's'}`,
    b_cancel: 'Cancel',
    c_expired: '⌛ These buttons have expired. Run `/setup clean:true` again to get a fresh list.',
    c_notYours: '❌ Only the admin who ran `/setup` can use these buttons.',
    c_cancelled: '✖ Clean-up cancelled — nothing was deleted.',
    c_deleting: '⏳ Deleting the channels and categories ({count})…',
    c_done: '🗑️ Deleted ({count}): {list}',
    c_none: '🗑️ Nothing was deleted.',
    c_kept: 'Not deleted, because they are now part of the layout, a ticket or a temporary voice channel: {list}',
    c_log: '🧹 `/setup clean:true` confirmed by {user}.',
    e_rateLimited: 'Discord rate limit, try again in {minutes} min',
    w_step: 'The step "{step}" failed: {error}',
    w_roleLocked:
      'The role @{role} is above my highest role, so I cannot change or move it. Drag my role above it (Server Settings → Roles).',
    w_roleEdit: 'Could not update the role @{role}: {error}',
    w_roleOrder: 'Could not sort the roles: {error}',
    w_everyonePerms: 'Could not change the permissions of @everyone: {error}',
    w_everyoneAdmin: 'Removed the Administrator permission from @everyone: it let every member see every channel.',
    w_createCategory: 'Could not create the category "{name}": {error}',
    w_createChannel: 'Could not create the channel "{name}": {error}',
    w_noParent: 'Skipped the channels of the category "{name}" because the category could not be created.',
    w_edit: 'Could not update {channel}: {error}',
    w_renameLater:
      '{channel}: name/topic not changed yet — Discord allows only 2 such changes per channel every 10 minutes. ' +
      'Run /setup again in {minutes} min.',
    w_type:
      '{channel} is {actual}, but the layout needs {wanted}. Delete it and run /setup again to recreate it (its messages will be lost).',
    w_convert: 'Could not turn {channel} into {wanted}: {error}',
    w_communityChannels: 'Could not turn on Community mode: the rules channel or the staff updates channel is missing.',
    w_community:
      'Could not turn on Community mode ({error}). Announcement and forum channels were created as text channels, stage ' +
      'channels as voice channels. Turn Community on in Server Settings → Enable Community, then run /setup again: ' +
      'announcement channels are converted automatically, but a forum or stage cannot be — delete those stand-ins ' +
      '(their messages are lost) and run /setup once more.',
    w_communityRefused: 'Discord did not turn it on',
    w_communityRepoint: 'Could not move the Community rules / updates channel to the new channels: {error}',
    w_positions: 'Could not sort the channels: {error}',
    w_leftovers:
      'New members can still see {count} channel(s) that are not in the layout: {list}. Hide them from @everyone or ' +
      'delete them — by hand, or with `/setup clean:true`, which deletes EVERY channel and category that is not in ' +
      'config/layout.js (it shows the list and asks first).',
    w_leftoversMembers:
      'Members who picked a language (or moderators) can still see {count} channel(s) that are not in the layout, so ' +
      'the bot no longer manages them: {list}. Delete or hide them if they are no longer needed.',
    w_cleanPreview:
      '{count} channel(s) and categories are not in config/layout.js: {list}. `/setup clean:true` would delete all of ' +
      'them, hidden ones too (it shows the list and asks first).',
    w_foreignView:
      '{who} still has access to {list}: these existing channels were taken over by name, and /setup keeps the ' +
      'permissions of roles and members it does not manage. If that is not intended (e.g. an old language role), ' +
      'remove those permissions in the channel settings — otherwise they bypass the language choice.',
    w_cleanCommunity: '{channel} was not deleted: Discord needs it as the Community rules or updates channel.',
    w_cleanRequired: '{channel} is not in the clean-up list: Discord needs it as the Community rules or updates channel.',
    w_cleanSkipped:
      'Nothing was deleted: the clean-up was skipped because the channels could not be fully checked. Run /setup clean:true again.',
    w_delete: 'Could not delete {channel}: {error}',
    w_settings: 'Could not change the server settings: {error}',
    w_iconMissing: 'No logo image "{name}" was found in assets/, so the server icon was not changed.',
    w_icon: 'Could not set the server icon: {error}',
    w_inviteNoGate: 'No invite link was created because the language channel is missing.',
    w_invite: 'Could not create the invite link: {error}',
    w_emojiTooBig: 'The emoji :{name}: was not uploaded: the file is bigger than 256 KB.',
    w_emojiLimit: 'There are no free emoji slots left, so these were not uploaded: {list}',
    w_emoji: 'Could not upload the emoji :{name}: — {error}',
    w_emojiReplace: 'Could not replace the emoji :{name}: with its new picture — {error}',
    w_emojiOldDelete:
      'The new picture of :{name}: was uploaded, but the old emoji could not be deleted — {error}. ' +
      'Delete it in Server Settings → Emoji.',
    w_sync: 'Posting messages failed: {error}',
  },
  ru: {
    alreadyRunning: '⏳ На этом сервере уже идёт настройка (/setup). Пожалуйста, дождитесь её завершения.',
    needAdmin:
      '❌ Чтобы собрать сервер, мне нужно право **Администратор**. Исправить это можно одним из двух способов:\n' +
      '• Настройки сервера → Роли → моя роль → включите **Администратор**;\n' +
      '• или откройте эту ссылку и снова добавьте меня на сервер (ничего не пропадёт, обновятся только мои права):\n{invite}',
    aborted: '❌ Настройка остановлена: не удалось создать роли ({error}). Больше ничего не изменилось.',
    audit: 'Настройка сервера (/setup от {user})',
    progress: '⏳ {step}/{total} {label}…',
    step_roles: 'Роли',
    step_channels: 'Категории и каналы',
    step_community: 'Режим сообщества',
    step_communityChannels: 'Каналы объявлений, форум и трибуна',
    step_positions: 'Порядок каналов',
    step_leftovers: 'Поиск каналов, которых нет в макете',
    step_settings: 'Настройки сервера',
    step_invite: 'Ссылка-приглашение',
    step_emojis: 'Эмодзи',
    step_messages: 'Публикация сообщений бота',
    type_text: 'текстовый канал',
    type_announcement: 'канал объявлений',
    type_forum: 'форум',
    type_voice: 'голосовой канал',
    type_stage: 'трибуна',
    type_category: 'категория',
    type_other: 'канал другого типа',
    r_title: '✅ Сервер настроен',
    r_titleWarn: '⚠️ Настройка завершена с предупреждениями',
    r_roles: '**Роли:** создано — {created}, обновлено — {updated}',
    r_channels: '**Категории и каналы:** создано — {created}, обновлено — {updated}, удалено — {deleted}',
    r_community: '**Режим сообщества:** {state}',
    r_on: 'включён',
    r_off: 'выключен',
    r_invite: '**Ссылка-приглашение:** {invite}',
    r_none: 'нет',
    r_emojis: '**Загружено эмодзи:** {count}',
    r_emojisReplaced: '**Заменены эмодзи (новая картинка):** {list}',
    r_selfDelete: '🕐 Этого канала нет в макете, поэтому через минуту он будет удалён.',
    r_locks:
      '🔒 Блокировка /lock сохранена: {list} — участники по-прежнему не могут там писать. Снять её можно командой /unlock.',
    r_cleanTitle: '🗑️ Будет удалено после подтверждения ({count})',
    r_cleanAsk:
      '🗑️ Каналов и категорий, которых нет в `config/layout.js`: **{count}** (список ниже). Нажмите **{button}**, ' +
      'чтобы удалить их навсегда вместе со всеми сообщениями, или **{cancel}**, чтобы оставить. Тикеты и временные ' +
      'голосовые каналы не удаляются никогда. Кнопки действуют 10 минут.',
    r_cleanNothing: '🧹 Очистка: удалять нечего — все каналы и категории есть в config/layout.js.',
    r_wholeCategory: '(вся категория)',
    r_noCategory: 'без категории',
    r_plusMore: 'и ещё {count}',
    r_warnings: '⚠️ Предупреждения ({count})',
    r_more: '…и ещё {count} (подробности — в консоли бота).',
    r_next: '👉 Что дальше',
    r_next1:
      '1. Настройки сервера → Роли: перетащите мою роль {botRole} на самый верх списка, чтобы я мог управлять всеми участниками.',
    r_next2: '2. Выдайте себе и своей команде роли {admin} / {moderator}.',
    r_next3: '3. Проверьте всё со второго аккаунта: новый участник должен видеть только канал {gate}.',
    r_by: 'Запущено пользователем {user}',
    b_delete: ({ count }) => `Удалить ${count} ${ruPlural(count, 'канал', 'канала', 'каналов')}`,
    b_cancel: 'Отмена',
    c_expired: '⌛ Кнопки больше не действуют. Запустите `/setup clean:true` ещё раз, чтобы получить свежий список.',
    c_notYours: '❌ Эти кнопки может нажать только администратор, который запускал `/setup`.',
    c_cancelled: '✖ Очистка отменена — ничего не удалено.',
    c_deleting: '⏳ Удаляю каналы и категории ({count})…',
    c_done: '🗑️ Удалено ({count}): {list}',
    c_none: '🗑️ Ничего не удалено.',
    c_kept: 'Не удалены, потому что теперь это каналы макета, тикеты или временные голосовые каналы: {list}',
    c_log: '🧹 Очистку `/setup clean:true` подтвердил пользователь {user}.',
    e_rateLimited: 'Discord временно ограничил запросы — повторите через {minutes} мин.',
    w_step: 'Шаг «{step}» не выполнен: {error}',
    w_roleLocked:
      'Роль @{role} стоит выше моей самой высокой роли, поэтому я не могу её изменить или переместить. ' +
      'Поднимите мою роль выше неё (Настройки сервера → Роли).',
    w_roleEdit: 'Не удалось обновить роль @{role}: {error}',
    w_roleOrder: 'Не удалось упорядочить роли: {error}',
    w_everyonePerms: 'Не удалось изменить права роли @everyone: {error}',
    w_everyoneAdmin: 'С роли @everyone снято право «Администратор»: из-за него все участники видели все каналы.',
    w_createCategory: 'Не удалось создать категорию «{name}»: {error}',
    w_createChannel: 'Не удалось создать канал «{name}»: {error}',
    w_noParent: 'Каналы категории «{name}» пропущены: саму категорию создать не удалось.',
    w_edit: 'Не удалось обновить {channel}: {error}',
    w_renameLater:
      '{channel}: название или описание пока не изменено — Discord разрешает менять их у одного канала только 2 раза ' +
      'за 10 минут. Запустите /setup ещё раз через {minutes} мин.',
    w_type:
      '{channel} — это {actual}, а по макету здесь нужен другой тип: {wanted}. Удалите этот канал и снова запустите /setup, ' +
      'чтобы он был создан заново (сообщения в нём пропадут).',
    w_convert: 'Не удалось превратить {channel} в {wanted}: {error}',
    w_communityChannels: 'Не удалось включить режим сообщества: нет канала правил или канала обновлений для команды.',
    w_community:
      'Не удалось включить режим сообщества ({error}). Каналы объявлений и форумы созданы как обычные текстовые каналы, ' +
      'трибуны — как голосовые. Включите сообщество (Настройки сервера → Включить сообщество) и снова запустите /setup: ' +
      'каналы объявлений станут настоящими автоматически, а форум и трибуну так не превратить — удалите эти временные ' +
      'каналы (сообщения в них пропадут) и запустите /setup ещё раз.',
    w_communityRefused: 'Discord его не включил',
    w_communityRepoint: 'Не удалось перенести канал правил или обновлений сообщества на новые каналы: {error}',
    w_positions: 'Не удалось упорядочить каналы: {error}',
    w_leftovers:
      'Новые участники всё ещё видят каналы, которых нет в макете ({count}): {list}. Скройте их от @everyone или ' +
      'удалите — вручную или через `/setup clean:true`. Учтите: clean удаляет ВСЕ каналы и категории, которых нет ' +
      'в config/layout.js (сначала он покажет список и попросит подтверждение).',
    w_leftoversMembers:
      'Участники, выбравшие язык (или модераторы), всё ещё видят каналы, которых нет в макете, — бот ими больше ' +
      'не управляет ({count}): {list}. Удалите или скройте их, если они больше не нужны.',
    w_cleanPreview:
      'Каналы и категории, которых нет в config/layout.js ({count}): {list}. `/setup clean:true` удалил бы их все, ' +
      'включая скрытые (сначала он покажет список и попросит подтверждение).',
    w_foreignView:
      'У {who} по-прежнему есть доступ к {list}: эти существующие каналы найдены по названию, а права ролей и ' +
      'участников, которыми бот не управляет, /setup не трогает. Если так не задумано (например, это старая языковая ' +
      'роль), уберите эти права в настройках каналов — иначе они обходят выбор языка.',
    w_cleanCommunity: '{channel} не удалён: Discord использует его как канал правил или обновлений сообщества.',
    w_cleanRequired: '{channel} нет в списке на удаление: Discord использует его как канал правил или обновлений сообщества.',
    w_cleanSkipped:
      'Ничего не удалено: очистка пропущена, потому что не удалось полностью проверить каналы. Запустите /setup clean:true ещё раз.',
    w_delete: 'Не удалось удалить {channel}: {error}',
    w_settings: 'Не удалось изменить настройки сервера: {error}',
    w_iconMissing: 'В папке assets/ нет картинки логотипа «{name}», поэтому значок сервера не изменён.',
    w_icon: 'Не удалось установить значок сервера: {error}',
    w_inviteNoGate: 'Ссылка-приглашение не создана: нет канала выбора языка.',
    w_invite: 'Не удалось создать ссылку-приглашение: {error}',
    w_emojiTooBig: 'Эмодзи :{name}: не загружено: файл больше 256 КБ.',
    w_emojiLimit: 'Закончились свободные слоты для эмодзи, поэтому не загружены: {list}',
    w_emoji: 'Не удалось загрузить эмодзи :{name}: — {error}',
    w_emojiReplace: 'Не удалось заменить эмодзи :{name}: новой картинкой — {error}',
    w_emojiOldDelete:
      'Новая картинка эмодзи :{name}: загружена, но старое эмодзи удалить не удалось — {error}. ' +
      'Удалите его вручную: Настройки сервера → Эмодзи.',
    w_sync: 'Не удалось опубликовать сообщения: {error}',
  },
};

// ----------------------------------------------------------------------------- constants

const STEPS = ['roles', 'channels', 'community', 'communityChannels', 'positions', 'clean', 'settings', 'invite', 'emojis', 'messages'];
const PROGRESS_INTERVAL_MS = 1500;
const SELF_DELETE_MS = 60_000;
/** How long the "Delete" / "Cancel" buttons of a clean:true report stay valid. */
const CLEAN_TTL_MS = 10 * 60 * 1000;
const EMOJI_MAX_BYTES = 256 * 1024;
const WARN_COLOR = 0xffb300;
/** What /lock takes away from @everyone (moderation/channels.js). /setup keeps it while the lock lasts. */
const LOCK_BITS =
  PermissionFlagsBits.SendMessages |
  PermissionFlagsBits.SendMessagesInThreads |
  PermissionFlagsBits.CreatePublicThreads |
  PermissionFlagsBits.CreatePrivateThreads;

/** Layout channel type → Discord channel type. */
const DISCORD_TYPE = {
  text: ChannelType.GuildText,
  announcement: ChannelType.GuildAnnouncement,
  forum: ChannelType.GuildForum,
  voice: ChannelType.GuildVoice,
  stage: ChannelType.GuildStageVoice,
};
/** Discord channel type → `type_<key>` label in S. */
const TYPE_KEY = new Map([
  ...Object.entries(DISCORD_TYPE).map(([key, type]) => [type, key]),
  [ChannelType.GuildCategory, 'category'],
]);
/** Inside a category Discord sorts text-like and voice-like channels separately (voice always below). */
const TEXT_GROUP = new Set([
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.GuildForum,
  ChannelType.GuildMedia,
]);
const VOICE_GROUP = new Set([ChannelType.GuildVoice, ChannelType.GuildStageVoice]);
/** Channel types that can be turned into each other without losing messages (channel.setType). */
const CONVERTIBLE = new Set([ChannelType.GuildText, ChannelType.GuildAnnouncement]);
/** Candidates for the Community rules / updates channels (must be plain text channels). */
const RULES_KEYS = [...LANGS.map((lang) => `${lang}.rules`), 'gate.language'];
const UPDATES_KEYS = ['staff.updates', 'staff.modlog'];

/** Guilds with a /setup (or a confirmed clean-up) in progress: two runs at once would create everything twice. */
const running = new Set();
/** clean:true lists waiting for "Delete" / "Cancel": token → { guildId, userId, ids, createdAt }. */
const pendingCleans = new Map();
/** The bot avatar is checked once per process. */
let avatarChecked = false;

// ----------------------------------------------------------------------------- small helpers

/** Minutes until Discord accepts the request again (RateLimitError.retryAfter is in ms). */
function retryMinutes(err) {
  const ms = Number(err?.retryAfter) || Number(err?.timeToReset) || 10 * 60_000;
  return Math.max(1, Math.ceil(ms / 60_000));
}

/**
 * Short error text for warnings. A RateLimitError (Discord's per-channel rename limit and other long
 * waits, see the client's rest options in src/bot.js) has no message: it becomes "try again in N min",
 * translated when the warning is rendered.
 */
function errText(err) {
  if (err instanceof RateLimitError) return (lang) => tr(S, lang, 'e_rateLimited', { minutes: retryMinutes(err) });
  return truncate(err?.message || err?.name || String(err), 200);
}

/** A value that may depend on the language (see run.warn). */
const inLang = (value, lang) => (typeof value === 'function' ? value(lang) : value);

/** How a channel appears in warnings: #text, 🔊 voice, 📁 category. */
function label(ch) {
  if (ch.type === ChannelType.GuildCategory) return `📁 ${ch.name}`;
  return VOICE_GROUP.has(ch.type) ? `🔊 ${ch.name}` : `#${ch.name}`;
}

/** Progress label of a step (the clean step only looks for leftovers: deleting needs a confirmation). */
const stepLabel = (step) => (step === 'clean' ? 'step_leftovers' : `step_${step}`);

/** A warning variable that is translated when the warning is rendered. */
const typeVar = (type) => (lang) => tr(S, lang, `type_${TYPE_KEY.get(type) ?? 'other'}`);

const needsCommunity = (planType) => Object.hasOwn(TYPE_FALLBACK, planType);

function sameGroup(a, b) {
  return a === b || (TEXT_GROUP.has(a) && TEXT_GROUP.has(b)) || (VOICE_GROUP.has(a) && VOICE_GROUP.has(b));
}

/** Permission names (keys of PermissionFlagsBits) → bitfield. */
function permBits(names) {
  let bits = 0n;
  for (const name of names ?? []) {
    const bit = PermissionFlagsBits[name];
    if (bit === undefined) throw new Error(`Unknown permission "${name}" in the layout plan.`);
    bits |= bit;
  }
  return bits;
}

/**
 * A name the way Discord stores it. Text-channel names are lowercased with spaces → '-'
 * (normalizeChannelName); Discord may also collapse repeated dashes and trim them.
 */
function canonicalName(name, planType) {
  const n = normalizeChannelName(name, planType);
  return TEXT_LIKE.has(planType) ? n.replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '') : n;
}

/** Discord channel order: position, then id. */
function byPosition(a, b) {
  return a.rawPosition - b.rawPosition || (BigInt(a.id) < BigInt(b.id) ? -1 : 1);
}

/** Channels first, then the (by then empty) categories; each in Discord's order. */
function deletionOrder(a, b) {
  return Number(a.type === ChannelType.GuildCategory) - Number(b.type === ChannelType.GuildCategory) || byPosition(a, b);
}

/** 'a, b, c' cut to about `budget` characters; what does not fit is summed up as "+N more". */
function joinNames(names, lang, budget = 300) {
  const shown = [];
  let used = 0;
  for (const name of names) {
    const cost = name.length + (shown.length ? 2 : 0);
    if (shown.length && used + cost > budget) break;
    shown.push(name);
    used += cost;
  }
  const rest = names.length - shown.length;
  return rest ? `${shown.join(', ')} ${tr(S, lang, 'r_plusMore', { count: rest })}` : shown.join(', ');
}

/** Channel labels as a warning variable ("+N more" is translated when the warning is rendered). */
const namesVar = (channels, budget) => (lang) => joinNames(channels.map(label), lang, budget);

/** Whether a member with only @everyone and `role` can see the channel (Discord's overwrite algorithm). */
function canView(ch, everyone, role) {
  const base = everyone.permissions.bitfield | role.permissions.bitfield;
  if (base & PermissionFlagsBits.Administrator) return true;
  const apply = (bits, o) => (o ? (bits & ~o.deny.bitfield) | o.allow.bitfield : bits);
  let bits = apply(base, ch.permissionOverwrites.cache.get(everyone.id));
  if (role.id !== everyone.id) bits = apply(bits, ch.permissionOverwrites.cache.get(role.id));
  return (bits & PermissionFlagsBits.ViewChannel) !== 0n;
}

// ----------------------------------------------------------------------------- progress

/**
 * Ephemeral progress line ("⏳ 2/10 Categories and channels…"), edited at most every 1.5 s.
 * A step that starts too soon after the last edit is shown once the interval has passed, so the
 * line always ends up showing the current step. Edits are chained so they never overtake the report.
 */
function createProgress(interaction, lang) {
  let lastAt = 0;
  let timer = null;
  let latest = null;
  let done = false;
  let chain = Promise.resolve();

  const flush = () => {
    timer = null;
    if (done || latest === null) return;
    const content = latest;
    latest = null;
    lastAt = Date.now();
    chain = chain.then(() => interaction.editReply({ content })).catch(() => {});
  };

  return {
    update(step) {
      const name = tr(S, lang, stepLabel(step));
      latest = tr(S, lang, 'progress', { step: STEPS.indexOf(step) + 1, total: STEPS.length, label: name });
      const wait = lastAt + PROGRESS_INTERVAL_MS - Date.now();
      if (wait <= 0) flush();
      else if (!timer) {
        timer = setTimeout(flush, wait);
        timer.unref();
      }
    },
    /** Stop updating and wait for the edit in flight, if any. */
    async finish() {
      done = true;
      clearTimeout(timer);
      await chain;
    },
  };
}

// ----------------------------------------------------------------------------- run state

function createRun(ctx, interaction, lang, clean) {
  const { guild } = interaction;
  const warnings = [];
  return {
    ctx,
    guild,
    clean,
    userId: interaction.user.id,
    g: ctx.store.guild(guild.id),
    reason: truncate(tr(S, lang, 'audit', { user: interaction.user.tag }), 512),
    hasCommunity: guild.features.includes(GuildFeature.Community),
    progress: createProgress(interaction, lang),
    /** Overwrite target ('everyone' | role key) → role id. */
    roleIds: {},
    /** @everyone + the roles /setup manages: their overwrites follow the plan exactly. */
    managedRoleIds: new Set(),
    /** Channel/category ids matched to a layout key in this run. */
    claimed: new Set(),
    /** Stored id → 'category:<key>' | 'channel:<key>' (so name matching never steals another key's channel). */
    reserved: new Map(),
    skippedCategories: new Set(),
    /** Channel passes (A and B) that ran to the end; the clean-up needs both. */
    passesDone: 0,
    created: new Set(),
    updated: new Set(),
    rolesCreated: 0,
    rolesUpdated: new Set(),
    emojis: 0,
    /** Emojis uploaded again because their file changed. */
    emojisReplaced: [],
    /** Layout channels locked with /lock whose lock was kept. */
    locksKept: [],
    /** Channels adopted by name that other roles/members can see: overwrite id → { type, channels }. */
    foreignViewers: new Map(),
    /** clean:true: the channels and categories offered for deletion, and the token of their buttons. */
    cleanList: null,
    cleanToken: null,
    aborted: null,
    notes: [],
    /** Each warning is a function lang → text, so the report can be shown in any language. */
    warnings,
    warn(key, vars = {}) {
      const render = (l) => tr(S, l, key, Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, inLang(v, l)])));
      warnings.push(render);
      ctx.log.warn(`[setup] ${guild.name}: ${render('en')}`);
    },
  };
}

function markUpdated(run, id) {
  if (!run.created.has(id)) run.updated.add(id);
}

/** Run one step: show progress, and turn an unexpected failure into a warning. */
async function step(run, name, fn) {
  run.progress.update(name);
  try {
    await fn();
  } catch (err) {
    run.ctx.log.error(`[setup] Step "${name}" failed in ${run.guild.name}:`, err);
    run.warn('w_step', { step: (l) => tr(S, l, stepLabel(name)), error: errText(err) });
  }
  run.ctx.store.save();
}

// ----------------------------------------------------------------------------- 1. roles

async function syncRoles(run) {
  const { ctx, guild, g } = run;
  await guild.roles.fetch();
  const plan = ctx.plan.roles;
  const reserved = new Map(plan.filter((r) => g.roles[r.key]).map((r) => [g.roles[r.key], r.key]));
  const taken = new Set();
  // Never adopt @everyone, integration roles, or a role stored for another key.
  const usable = (role, key) =>
    !!role && !role.managed && role.id !== guild.id && !taken.has(role.id) && (reserved.get(role.id) ?? key) === key;

  for (const def of plan) {
    let role = guild.roles.cache.get(g.roles[def.key]);
    if (!usable(role, def.key)) role = guild.roles.cache.find((r) => r.name === def.name && usable(r, def.key));
    const color = parseColor(def.color);
    const permissions = permBits(def.permissions);
    if (role) {
      await updateRole(run, role, def, color, permissions);
    } else {
      // Not caught here: without its roles the plan's permissions cannot be applied (/setup aborts).
      const options = { name: def.name, permissions, hoist: def.hoist, mentionable: def.mentionable, reason: run.reason };
      if (color !== null) options.colors = { primaryColor: color };
      role = await guild.roles.create(options);
      run.rolesCreated++;
    }
    taken.add(role.id);
    g.roles[def.key] = role.id;
    ctx.store.save();
  }

  run.roleIds = { everyone: guild.id, ...Object.fromEntries(plan.map((r) => [r.key, g.roles[r.key]])) };
  run.managedRoleIds = new Set(Object.values(run.roleIds));

  try {
    await orderRoles(run);
  } catch (err) {
    run.warn('w_roleOrder', { error: errText(err) });
  }
  try {
    await fixEveryone(run);
  } catch (err) {
    run.warn('w_everyonePerms', { error: errText(err) });
  }
}

async function updateRole(run, role, def, color, permissions) {
  const changes = {};
  if (role.name !== def.name) changes.name = def.name;
  // A colour of null in the config means "leave the role's colour alone".
  // (`role.color` is only a fallback for API payloads without `colors`.)
  if (color !== null && (role.colors?.primaryColor ?? role.color) !== color) changes.colors = { primaryColor: color };
  if (role.permissions.bitfield !== permissions) changes.permissions = permissions;
  if (role.hoist !== def.hoist) changes.hoist = def.hoist;
  if (role.mentionable !== def.mentionable) changes.mentionable = def.mentionable;
  // A role above the bot cannot be edited; orderRoles() warns about it.
  if (!Object.keys(changes).length || !role.editable) return;
  try {
    await role.edit({ ...changes, reason: run.reason });
    run.rolesUpdated.add(role.id);
  } catch (err) {
    run.warn('w_roleEdit', { role: role.name, error: errText(err) });
  }
}

/** Admin > Moderator > language roles, all below the bot's highest role. Moves roles only when needed. */
async function orderRoles(run) {
  const { guild, g } = run;
  const top = guild.members.me.roles.highest;
  const wanted = ['admin', 'moderator', ...LANGS].map((key) => guild.roles.cache.get(g.roles[key])); // top → bottom
  const [admin, moderator, ...langRoles] = wanted;
  const locked = wanted.filter((r) => r.comparePositionTo(top) >= 0);
  for (const r of locked) run.warn('w_roleLocked', { role: r.name });

  const above = (a, b) => a.comparePositionTo(b) > 0;
  if (above(admin, moderator) && langRoles.every((r) => above(moderator, r))) return;

  // Put the movable roles right below the bot's highest role, in the wanted order.
  const movable = wanted.filter((r) => !locked.includes(r));
  const order = [...guild.roles.cache.values()].sort((a, b) => a.position - b.position).filter((r) => !movable.includes(r));
  order.splice(order.indexOf(top), 0, ...movable.reverse()); // `order` is bottom → top
  const moves = order
    .map((role, position) => ({ role, position }))
    .filter(({ role, position }) => role.position !== position);
  if (!moves.length) return;
  await guild.roles.setPositions(moves.map(({ role, position }) => ({ role: role.id, position })));
  for (const { role } of moves) if (run.managedRoleIds.has(role.id)) run.rolesUpdated.add(role.id);
}

/** @everyone must not ping everyone, and must never be Administrator (it would see every channel). */
async function fixEveryone(run) {
  const everyone = run.guild.roles.everyone;
  const strip = PermissionFlagsBits.MentionEveryone | PermissionFlagsBits.Administrator;
  const bits = everyone.permissions.bitfield;
  if (!(bits & strip)) return;
  await everyone.setPermissions(bits & ~strip, run.reason);
  run.rolesUpdated.add(everyone.id);
  if (bits & PermissionFlagsBits.Administrator) run.warn('w_everyoneAdmin');
}

// ----------------------------------------------------------------------------- 2 + 4. categories and channels

function resolveOverwrites(run, list) {
  return list.map((o) => {
    const id = run.roleIds[o.target];
    if (!id) throw new Error(`No role for the overwrite target "${o.target}".`);
    return { id, type: OverwriteType.Role, allow: permBits(o.allow), deny: permBits(o.deny) };
  });
}

function categorySpec(run, cat) {
  return {
    kind: 'category',
    ref: `category:${cat.key}`,
    key: cat.key,
    name: cat.name,
    planType: 'category',
    discordType: ChannelType.GuildCategory,
    topic: null,
    userLimit: null,
    overwrites: resolveOverwrites(run, cat.overwrites),
  };
}

function channelSpec(run, def) {
  // Community-only types fall back to text / voice when the server is not a Community server.
  const planType = !run.hasCommunity && needsCommunity(def.type) ? TYPE_FALLBACK[def.type] : def.type;
  return {
    kind: 'channel',
    ref: `channel:${def.key}`,
    key: def.key,
    name: def.name,
    planType,
    discordType: DISCORD_TYPE[planType],
    topic: def.topic,
    userLimit: def.userLimit,
    overwrites: resolveOverwrites(run, def.overwrites),
  };
}

function reservedIds(run) {
  const reserved = new Map();
  for (const cat of run.ctx.plan.categories) {
    if (run.g.categories[cat.key]) reserved.set(run.g.categories[cat.key], `category:${cat.key}`);
  }
  for (const ch of run.ctx.plan.channels) {
    if (run.g.channels[ch.key]) reserved.set(run.g.channels[ch.key], `channel:${ch.key}`);
  }
  return reserved;
}

/** True while the channel is locked with /lock. The moderation module owns the record; only its key counts here. */
function isLocked(run, ch) {
  const locks = run.g.meta?.locks;
  return !!locks && Object.hasOwn(locks, ch.id);
}

/** Whether a member with only @everyone and the role `roleId` may write, given these overwrites (Discord's algorithm). */
function roleCanSend(run, overwrites, roleId) {
  const { guild } = run;
  const role = guild.roles.cache.get(roleId);
  if (!role) return false;
  const base = guild.roles.everyone.permissions.bitfield | role.permissions.bitfield;
  if (base & PermissionFlagsBits.Administrator) return true;
  const apply = (bits, id) => {
    const o = overwrites.find((x) => x.id === id);
    return o ? (bits & ~o.deny) | o.allow : bits;
  };
  return (apply(apply(base, run.roleIds.everyone), roleId) & PermissionFlagsBits.SendMessages) !== 0n;
}

/**
 * The plan's overwrites with an active /lock kept, exactly as /lock sets it (moderation/channels.js):
 * @everyone may neither write nor start threads; another managed role that allows any of that is switched
 * to deny (its allow would beat the @everyone deny; admin and moderator roles are exempt); and the
 * Moderator role is allowed to write — only where moderators may write without the lock.
 */
function withLock(run, overwrites) {
  const { everyone, admin, moderator } = run.roleIds;
  const send = PermissionFlagsBits.SendMessages;
  const list = overwrites.map((o) => ({ ...o }));
  const entry = (id) => {
    let o = list.find((x) => x.id === id);
    if (!o) list.push((o = { id, type: OverwriteType.Role, allow: 0n, deny: 0n }));
    return o;
  };
  const moderatorWrites = Boolean(moderator) && roleCanSend(run, list, moderator);
  const all = entry(everyone);
  all.allow &= ~LOCK_BITS;
  all.deny |= LOCK_BITS;
  for (const o of list) {
    const allowed = o.allow & LOCK_BITS;
    if (o.id === everyone || o.id === admin || o.id === moderator || !allowed) continue;
    o.allow &= ~allowed;
    o.deny |= allowed;
  }
  if (moderatorWrites) {
    const mod = entry(moderator);
    mod.allow |= send;
    mod.deny &= ~send;
  }
  return list;
}

/**
 * The plan's overwrites (plus an active /lock) and the channel's overwrites for roles/members the layout
 * does not manage (e.g. a role the owner added by hand), which are kept. Managed roles follow the plan exactly.
 */
function wantedOverwrites(run, spec, ch) {
  const plan = spec.kind === 'channel' && isLocked(run, ch) ? withLock(run, spec.overwrites) : spec.overwrites;
  const kept = [...ch.permissionOverwrites.cache.values()]
    .filter((o) => !run.managedRoleIds.has(o.id))
    .map((o) => ({ id: o.id, type: o.type, allow: o.allow.bitfield, deny: o.deny.bitfield }));
  return [...plan, ...kept];
}

function sameOverwrites(ch, wanted) {
  const cache = ch.permissionOverwrites.cache;
  return (
    cache.size === wanted.length &&
    wanted.every((w) => {
      const o = cache.get(w.id);
      return !!o && o.type === w.type && o.allow.bitfield === w.allow && o.deny.bitfield === w.deny;
    })
  );
}

/**
 * Whether the channel already has the plan's name. Besides our own normalisation, accept the name
 * Discord made of exactly this plan name last time (remembered in g.meta.channelNames), so an
 * unexpected server-side normalisation can never cause a rename on every run.
 */
function nameMatches(run, ch, spec) {
  if (canonicalName(ch.name, spec.planType) === canonicalName(spec.name, spec.planType)) return true;
  const memo = run.g.meta.channelNames?.[ch.id];
  return memo?.wanted === spec.name && memo.actual === ch.name;
}

/** After creating/renaming: remember what Discord made of the name if it differs from ours. */
function noteName(run, ch, spec) {
  const names = (run.g.meta.channelNames ??= {});
  if (canonicalName(ch.name, spec.planType) === canonicalName(spec.name, spec.planType)) delete names[ch.id];
  else names[ch.id] = { wanted: spec.name, actual: ch.name };
}

/** The channel stored for this key, if it still exists and has not been claimed by another key. */
function findStored(run, spec, map) {
  const ch = run.guild.channels.cache.get(map[spec.key]);
  if (!ch || ch.isThread() || run.claimed.has(ch.id)) return null;
  return (ch.type === ChannelType.GuildCategory) === (spec.kind === 'category') ? ch : null;
}

/** An unclaimed channel in the same place with a compatible type and the same (normalised) name. */
function findByName(run, spec, parentId) {
  const name = canonicalName(spec.name, spec.planType).toLowerCase();
  const candidates = [...run.guild.channels.cache.values()].filter(
    (c) =>
      !c.isThread() &&
      !run.claimed.has(c.id) &&
      (run.reserved.get(c.id) ?? spec.ref) === spec.ref &&
      c.parentId === parentId &&
      sameGroup(c.type, spec.discordType) &&
      canonicalName(c.name, spec.planType).toLowerCase() === name,
  );
  // Prefer the exact type, then the copy whose permissions already match (the ru and en copies of a
  // channel can share a name), then the top-most one.
  const score = (c) => (c.type === spec.discordType ? 2 : 0) + (sameOverwrites(c, wantedOverwrites(run, spec, c)) ? 1 : 0);
  return candidates.sort((a, b) => score(b) - score(a) || byPosition(a, b))[0] ?? null;
}

/**
 * A channel adopted by name keeps the overwrites of roles/members /setup does not manage. Those that
 * let someone see it (e.g. an old language role of the server) bypass the language choice: remember
 * them, to warn once per role/member (noteChannelFindings).
 */
function noteForeignViewers(run, ch) {
  const { guild } = run;
  const me = guild.members.me;
  const ignore = new Set([...run.managedRoleIds, me?.id, me?.roles.botRole?.id, guild.ownerId].filter(Boolean));
  for (const o of ch.permissionOverwrites.cache.values()) {
    if (ignore.has(o.id) || !o.allow.has(PermissionFlagsBits.ViewChannel)) continue;
    // An Administrator role sees every channel anyway.
    if (o.type === OverwriteType.Role && guild.roles.cache.get(o.id)?.permissions.has(PermissionFlagsBits.Administrator)) continue;
    const entry = run.foreignViewers.get(o.id) ?? { type: o.type, channels: [] };
    entry.channels.push(ch);
    run.foreignViewers.set(o.id, entry);
  }
}

async function createChannel(run, spec, parentId) {
  const options = { name: spec.name, type: spec.discordType, permissionOverwrites: spec.overwrites, reason: run.reason };
  if (parentId) options.parent = parentId;
  if (spec.topic && TEXT_GROUP.has(spec.discordType)) options.topic = spec.topic;
  if (spec.userLimit !== null && VOICE_GROUP.has(spec.discordType)) options.userLimit = spec.userLimit;
  const ch = await run.guild.channels.create(options);
  run.created.add(ch.id);
  noteName(run, ch, spec);
  return ch;
}

/**
 * Text ↔ announcement is converted in place (no messages lost). Any other type mismatch keeps the
 * channel as it is and warns: we never delete a member's content without being asked.
 */
async function convertType(run, spec, ch) {
  if (ch.type === spec.discordType) return ch;
  if (CONVERTIBLE.has(ch.type) && CONVERTIBLE.has(spec.discordType)) {
    try {
      const converted = await ch.setType(spec.discordType, run.reason);
      markUpdated(run, converted.id);
      return converted;
    } catch (err) {
      run.warn('w_convert', { channel: label(ch), wanted: typeVar(spec.discordType), error: errText(err) });
      return ch;
    }
  }
  run.warn('w_type', { channel: label(ch), actual: typeVar(ch.type), wanted: typeVar(spec.discordType) });
  return ch;
}

/** Edit name / topic / parent / user limit / overwrites in ONE request, and only what differs. */
async function updateChannel(run, spec, ch, parentId) {
  const changes = {};
  if (!nameMatches(run, ch, spec)) changes.name = spec.name;
  if (spec.topic && TEXT_GROUP.has(ch.type) && (ch.topic ?? '').trim() !== spec.topic.trim()) changes.topic = spec.topic;
  if (spec.kind === 'channel' && ch.parentId !== parentId) changes.parent = parentId;
  if (spec.userLimit !== null && VOICE_GROUP.has(ch.type) && ch.userLimit !== spec.userLimit) {
    changes.userLimit = spec.userLimit;
  }
  const overwrites = wantedOverwrites(run, spec, ch);
  if (!sameOverwrites(ch, overwrites)) changes.permissionOverwrites = overwrites;
  if (!Object.keys(changes).length) return;
  let updated;
  try {
    updated = await ch.edit({ ...changes, reason: run.reason });
  } catch (err) {
    // Discord allows only 2 name/topic changes per channel per 10 minutes. Instead of waiting, the
    // client rejects such a request with a RateLimitError (src/bot.js): apply the rest of the changes
    // (permissions, category) now, and leave the name/topic for a later run.
    if (!(err instanceof RateLimitError) || (changes.name === undefined && changes.topic === undefined)) throw err;
    run.warn('w_renameLater', { channel: label(ch), minutes: retryMinutes(err) });
    const rest = { ...changes };
    delete rest.name;
    delete rest.topic;
    if (!Object.keys(rest).length) return;
    markUpdated(run, (await ch.edit({ ...rest, reason: run.reason })).id);
    return;
  }
  if (changes.name) noteName(run, updated, spec);
  markUpdated(run, updated.id);
}

/** Find (stored id → name) or create the channel for `spec`, then bring it in line with the plan. */
async function ensureChannel(run, spec, parentId) {
  const map = spec.kind === 'category' ? run.g.categories : run.g.channels;
  const claim = (ch) => {
    run.claimed.add(ch.id);
    map[spec.key] = ch.id;
  };
  let ch = findStored(run, spec, map);
  const adoptedByName = !ch;
  if (!ch) ch = findByName(run, spec, parentId);
  if (!ch) {
    try {
      claim(await createChannel(run, spec, parentId));
    } catch (err) {
      run.warn(spec.kind === 'category' ? 'w_createCategory' : 'w_createChannel', { name: spec.name, error: errText(err) });
    }
    return;
  }
  claim(ch);
  if (adoptedByName) noteForeignViewers(run, ch);
  ch = await convertType(run, spec, ch);
  if (spec.kind === 'channel' && isLocked(run, ch)) run.locksKept.push(ch);
  try {
    await updateChannel(run, spec, ch, parentId);
  } catch (err) {
    run.warn('w_edit', { channel: label(ch), error: errText(err) });
  }
}

/**
 * Pass A (communityPass = false): every category + every channel that does not need Community.
 * Pass B (communityPass = true): announcement / forum / stage channels, in their real type when the
 * server is a Community server, else as TYPE_FALLBACK.
 */
async function syncStructure(run, communityPass) {
  const { guild, g } = run;
  for (const cat of run.ctx.plan.categories) {
    if (!communityPass) await ensureChannel(run, categorySpec(run, cat), null);
    const defs = cat.channels.filter((def) => needsCommunity(def.type) === communityPass);
    if (!defs.length) continue;
    const parent = run.claimed.has(g.categories[cat.key]) ? guild.channels.cache.get(g.categories[cat.key]) : null;
    if (!parent) {
      if (!run.skippedCategories.has(cat.key)) run.warn('w_noParent', { name: cat.name });
      run.skippedCategories.add(cat.key);
      continue;
    }
    for (const def of defs) await ensureChannel(run, channelSpec(run, def), parent.id);
  }
}

/** Forget stored keys that are no longer in the layout (their channels become unmanaged). */
function pruneStore(run) {
  const { g, ctx } = run;
  const channelKeys = new Set(ctx.plan.channels.map((c) => c.key));
  const categoryKeys = new Set(ctx.plan.categories.map((c) => c.key));
  for (const key of Object.keys(g.channels)) if (!channelKeys.has(key)) delete g.channels[key];
  for (const key of Object.keys(g.categories)) if (!categoryKeys.has(key)) delete g.categories[key];
  for (const id of Object.keys(g.meta.channelNames ?? {})) if (!run.claimed.has(id)) delete g.meta.channelNames[id];
}

/** What the channel passes noticed: kept /locks (a note) and adopted channels other roles can see (warnings). */
function noteChannelFindings(run) {
  const { guild } = run;
  if (run.locksKept.length) {
    const channels = run.locksKept;
    run.notes.push((l) => tr(S, l, 'r_locks', { list: joinNames(channels.map(label), l) }));
  }
  for (const [id, { type, channels }] of run.foreignViewers) {
    const name =
      type === OverwriteType.Member
        ? (guild.members.cache.get(id)?.displayName ?? guild.client.users.cache.get(id)?.username)
        : guild.roles.cache.get(id)?.name;
    run.warn('w_foreignView', { who: `@${name ?? id}`, list: namesVar(channels, 250) });
  }
}

// ----------------------------------------------------------------------------- 3. Community

function firstTextChannel(guild, g, keys) {
  for (const key of keys) {
    const ch = guild.channels.cache.get(g.channels[key]);
    if (ch?.type === ChannelType.GuildText) return ch;
  }
  return null;
}

async function enableCommunity(run) {
  const { ctx, guild, g } = run;
  if (run.hasCommunity || !ctx.config.community?.enable) return;
  const rules = firstTextChannel(guild, g, RULES_KEYS);
  const updates = firstTextChannel(guild, g, UPDATES_KEYS);
  if (!rules || !updates) {
    run.warn('w_communityChannels');
    return;
  }
  try {
    const updated = await guild.edit({
      features: [...new Set([...guild.features, GuildFeature.Community])],
      verificationLevel: Math.max(guild.verificationLevel, GuildVerificationLevel.Low),
      explicitContentFilter: GuildExplicitContentFilter.AllMembers,
      defaultMessageNotifications: GuildDefaultMessageNotifications.OnlyMentions,
      rulesChannel: rules.id,
      publicUpdatesChannel: updates.id,
      reason: run.reason,
    });
    run.hasCommunity = updated.features.includes(GuildFeature.Community);
    if (!run.hasCommunity) run.warn('w_community', { error: (l) => tr(S, l, 'w_communityRefused') });
  } catch (err) {
    run.warn('w_community', { error: errText(err) });
  }
}

/**
 * A Community server needs a rules and an updates channel, and Discord refuses to delete them. When one
 * points at a channel that is not in the layout (e.g. the #rules the "Enable Community" wizard creates),
 * point it at the layout's own, so the old one can be deleted. Throws on failure.
 */
async function repointCommunity(guild, g, unmanaged, reason) {
  if (!guild.features.includes(GuildFeature.Community)) return;
  const changes = {};
  const rules = firstTextChannel(guild, g, RULES_KEYS);
  const updates = firstTextChannel(guild, g, UPDATES_KEYS);
  if (rules && unmanaged.some((c) => c.id === guild.rulesChannelId)) changes.rulesChannel = rules.id;
  if (updates && unmanaged.some((c) => c.id === guild.publicUpdatesChannelId)) changes.publicUpdatesChannel = updates.id;
  if (!Object.keys(changes).length) return;
  await guild.edit({ ...changes, reason });
}

/** True when Discord refuses to delete the channel: a Community server's rules or updates channel. */
function communityRequired(guild, ch) {
  return guild.features.includes(GuildFeature.Community) && [guild.rulesChannelId, guild.publicUpdatesChannelId].includes(ch.id);
}

// ----------------------------------------------------------------------------- 5. positions

/**
 * One setPositions() call: the layout's categories in plan order (others below them), and inside each
 * of them the layout's channels in plan order (others below them). Nothing is sent when all is in place.
 */
async function syncPositions(run) {
  const { ctx, guild, g } = run;
  const all = [...guild.channels.cache.values()].filter((c) => !c.isThread());
  const managed = (id) => (run.claimed.has(id) ? guild.channels.cache.get(id) : undefined);
  const ordered = (own, siblings) => [...own, ...siblings.filter((c) => !run.claimed.has(c.id)).sort(byPosition)];
  const moves = [];
  const touched = [];

  const categories = ctx.plan.categories.map((cat) => managed(g.categories[cat.key])).filter(Boolean);
  ordered(categories, all.filter((c) => c.type === ChannelType.GuildCategory)).forEach((c, position) => {
    if (c.rawPosition === position) return;
    moves.push({ channel: c.id, position });
    touched.push(c.id);
  });

  for (const cat of ctx.plan.categories) {
    const parent = managed(g.categories[cat.key]);
    if (!parent) continue;
    const own = cat.channels.map((def) => managed(g.channels[def.key])).filter(Boolean);
    const children = all.filter((c) => c.parentId === parent.id);
    for (const group of [TEXT_GROUP, VOICE_GROUP]) {
      const list = ordered(own.filter((c) => group.has(c.type)), children.filter((c) => group.has(c.type)));
      list.forEach((c, position) => {
        if (c.rawPosition === position && c.parentId === parent.id) return;
        // lockPermissions: false → moving never syncs the category's permissions onto the channel.
        moves.push({ channel: c.id, position, parent: parent.id, lockPermissions: false });
        touched.push(c.id);
      });
    }
  }

  if (!moves.length) return;
  await guild.channels.setPositions(moves);
  for (const id of touched) if (run.claimed.has(id)) markUpdated(run, id);
}

// ----------------------------------------------------------------------------- 6. channels outside the layout

/**
 * Channels and categories /setup does not manage — what clean deletes. Never in it: layout channels
 * (matched in this run, or stored by an earlier one, e.g. when their category could not be re-created),
 * open tickets, every channel in the tickets category, join-to-create voice channels and threads.
 */
function unmanagedChannels(guild, g, claimed = []) {
  const keep = new Set([
    ...claimed,
    ...Object.values(g.channels),
    ...Object.values(g.categories),
    ...Object.keys(g.tickets?.open ?? {}),
    ...Object.keys(g.tempVoice ?? {}),
  ]);
  const ticketCategory = g.categories.tickets ?? null;
  return [...guild.channels.cache.values()].filter(
    (c) => !c.isThread() && !keep.has(c.id) && !(ticketCategory && c.parentId === ticketCategory),
  );
}

/**
 * Without clean: warnings about what new members or language members can still see, and about
 * everything clean would delete. With clean: the list for the report, with a "Delete" button
 * (onCleanButton deletes after the confirmation). Nothing is deleted here.
 */
async function cleanUp(run) {
  const { guild, g } = run;
  // Only when both channel passes went through: otherwise layout channels might not have been
  // recognised and would look like leftovers.
  if (run.passesDone < 2) {
    if (run.clean) run.warn('w_cleanSkipped');
    return;
  }
  const extra = unmanagedChannels(guild, g, run.claimed);
  try {
    await repointCommunity(guild, g, extra, run.reason);
  } catch (err) {
    run.warn('w_communityRepoint', { error: errText(err) });
  }
  const required = extra.filter((c) => communityRequired(guild, c));
  const deletable = extra.filter((c) => !required.includes(c)).sort(deletionOrder);

  if (run.clean) {
    for (const ch of required) run.warn('w_cleanRequired', { channel: label(ch) });
    if (!deletable.length) {
      run.notes.push((l) => tr(S, l, 'r_cleanNothing'));
      return;
    }
    run.cleanList = deletable;
    run.cleanToken = createCleanToken(run, deletable);
    return;
  }

  const everyone = guild.roles.everyone;
  const memberRoles = [...LANGS, 'moderator'].map((key) => guild.roles.cache.get(run.roleIds[key])).filter(Boolean);
  const channels = extra.filter((c) => c.type !== ChannelType.GuildCategory).sort(byPosition);
  const visible = channels.filter((c) => canView(c, everyone, everyone));
  const forMembers = channels.filter((c) => !visible.includes(c) && memberRoles.some((role) => canView(c, everyone, role)));
  if (visible.length) run.warn('w_leftovers', { count: visible.length, list: namesVar(visible) });
  if (forMembers.length) run.warn('w_leftoversMembers', { count: forMembers.length, list: namesVar(forMembers) });
  if (deletable.length) run.warn('w_cleanPreview', { count: deletable.length, list: namesVar(deletable) });
}

/** Remember a clean-up list for its buttons. Only the newest list of a server stays valid. */
function createCleanToken(run, channels) {
  const now = Date.now();
  for (const [token, p] of pendingCleans) {
    if (now - p.createdAt > CLEAN_TTL_MS || p.guildId === run.guild.id) pendingCleans.delete(token);
  }
  const token = crypto.randomBytes(8).toString('hex');
  pendingCleans.set(token, { guildId: run.guild.id, userId: run.userId, ids: channels.map((c) => c.id), createdAt: now });
  return token;
}

/**
 * The clean-up list for the report, grouped by category, e.g.
 *   *no category*: #a
 *   📁 **OLD STUFF** *(whole category)*: #b, #c
 *   📁 **КОММУНИКАЦИЯ**: #junk
 * cut to `max` characters, the rest summed up as "+N more".
 */
function cleanPreview(guild, items, lang, max = 1000) {
  const t = (key, vars) => tr(S, lang, key, vars);
  const whole = new Set(items.filter((c) => c.type === ChannelType.GuildCategory).map((c) => c.id));
  const groups = new Map([...whole].map((id) => [id, []]));
  for (const c of [...items].sort(byPosition)) {
    if (c.type === ChannelType.GuildCategory) continue;
    const key = c.parentId ?? '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  const category = (id) => guild.channels.cache.get(id);
  const order = [...groups.keys()].sort((a, b) => {
    if (!a || !b) return a ? 1 : -1; // channels without a category first, like in Discord
    const [ca, cb] = [category(a), category(b)];
    return ca && cb ? byPosition(ca, cb) : 0;
  });
  const budget = max - 40; // room for "+N more"
  const lines = [];
  let used = 0;
  let hidden = 0;
  let full = false;
  for (const id of order) {
    const channels = groups.get(id);
    if (full) {
      hidden += channels.length + (whole.has(id) ? 1 : 0);
      continue;
    }
    const head = id
      ? `📁 **${category(id)?.name ?? id}**${whole.has(id) ? ` *${t('r_wholeCategory')}*` : ''}`
      : `*${t('r_noCategory')}*`;
    const sep = lines.length ? 1 : 0;
    if (used + sep + head.length > budget) {
      full = true;
      hidden += channels.length + (whole.has(id) ? 1 : 0);
      continue;
    }
    let line = head;
    let shown = 0;
    for (const c of channels) {
      const part = `${shown ? ', ' : ': '}${label(c)}`;
      if (used + sep + line.length + part.length > budget) {
        full = true;
        break;
      }
      line += part;
      shown++;
    }
    hidden += channels.length - shown;
    if (!shown && !whole.has(id)) continue; // a kept category with nothing shown in it
    lines.push(line);
    used += sep + line.length;
  }
  if (hidden) lines.push(t('r_plusMore', { count: hidden }));
  return truncate(lines.join('\n'), 1024);
}

/**
 * Delete a confirmed clean-up list: only what is STILL not managed (a /setup run, a new ticket or a temp
 * voice channel since then keeps it), channels before categories. The channel the button was pressed in
 * (`here`) goes ~60 s later (returned as `later`).
 */
async function deleteUnmanaged(ctx, guild, ids, { reason, here }) {
  const g = ctx.store.guild(guild.id);
  const unmanaged = unmanagedChannels(guild, g);
  const still = new Set(unmanaged.map((c) => c.id));
  const result = { deleted: [], kept: [], community: [], failed: [], later: null, repointError: null };
  const targets = [];
  for (const id of ids) {
    const ch = guild.channels.cache.get(id);
    if (!ch) continue; // already gone
    if (still.has(id)) targets.push(ch);
    else result.kept.push(label(ch));
  }
  try {
    await repointCommunity(guild, g, unmanaged, reason);
  } catch (err) {
    result.repointError = errText(err);
  }
  for (const ch of targets.sort(deletionOrder)) {
    if (communityRequired(guild, ch)) {
      result.community.push(label(ch));
      continue;
    }
    if (ch.id === here) {
      result.later = ch;
      continue;
    }
    try {
      await ch.delete(reason);
      result.deleted.push(label(ch));
      ctx.log.info(`[setup] ${guild.name}: deleted ${label(ch)} (not in the layout).`);
    } catch (err) {
      if (discordCode(err) === RESTJSONErrorCodes.UnknownChannel) continue; // already gone
      result.failed.push({ channel: label(ch), error: errText(err) });
    }
  }
  return result;
}

/** What a confirmed clean-up did, for the admin and the staff chat. */
function cleanResultText(result, lang) {
  const t = (key, vars) => tr(S, lang, key, vars);
  const lines = [
    result.deleted.length ? t('c_done', { count: result.deleted.length, list: joinNames(result.deleted, lang, 1200) }) : t('c_none'),
  ];
  if (result.later) lines.push(t('r_selfDelete'));
  for (const channel of result.community) lines.push(`⚠️ ${t('w_cleanCommunity', { channel })}`);
  if (result.kept.length) lines.push(`⚠️ ${t('c_kept', { list: joinNames(result.kept, lang) })}`);
  for (const f of result.failed) lines.push(`⚠️ ${t('w_delete', { channel: f.channel, error: inLang(f.error, lang) })}`);
  if (result.repointError) lines.push(`⚠️ ${t('w_communityRepoint', { error: inLang(result.repointError, lang) })}`);
  return truncate(lines.join('\n'), 1900);
}

/** "Delete" / "Cancel" under a /setup clean:true report: customId 'setup:clean:<token>' | 'setup:cancel:<token>'. */
async function onCleanButton(ctx, interaction) {
  const lang = ctx.interactionLang(interaction);
  const { guild } = interaction;
  const [, action, token] = interaction.customId.split(':');
  const pending = token ? pendingCleans.get(token) : undefined;
  if (!pending || pending.guildId !== interaction.guildId || Date.now() - pending.createdAt > CLEAN_TTL_MS) {
    if (token) pendingCleans.delete(token);
    await interaction.update({ content: tr(S, lang, 'c_expired'), components: [] });
    return;
  }
  const refuse = (content) => interaction.reply({ content, flags: MessageFlags.Ephemeral });
  if (pending.userId !== interaction.user.id) {
    await refuse(tr(S, lang, 'c_notYours'));
    return;
  }
  if (!ctx.isAdmin(interaction.member)) {
    await refuse(tr(COMMON, lang, 'noPermission'));
    return;
  }
  if (action !== 'clean') {
    pendingCleans.delete(token);
    await interaction.update({ content: tr(S, lang, 'c_cancelled'), components: [] });
    return;
  }
  // A /setup run at the same time could be adopting some of these channels right now.
  if (running.has(guild.id)) {
    await refuse(tr(S, lang, 'alreadyRunning'));
    return;
  }
  // Single use, and gone before anything else happens: a double click can never delete twice.
  pendingCleans.delete(token);
  running.add(guild.id);
  try {
    await interaction.update({ content: tr(S, lang, 'c_deleting', { count: pending.ids.length }), components: [] });
    const reason = truncate(tr(S, lang, 'audit', { user: interaction.user.tag }), 512);
    // A thread's parent is the channel that would be deleted.
    const here = interaction.channel?.isThread() ? interaction.channel.parentId : interaction.channelId;
    const result = await deleteUnmanaged(ctx, guild, pending.ids, { reason, here });
    await interaction
      .editReply({ content: cleanResultText(result, lang), allowedMentions: { parse: [] } })
      .catch((err) => ctx.log.warn(`[setup] Could not show the clean-up result to ${interaction.user.tag}: ${err.message}`));
    await postToStaff(ctx, guild, (l) => ({
      content: truncate(`${tr(S, l, 'c_log', { user: interaction.user.tag })}\n${cleanResultText(result, l)}`, 2000),
    }));
    if (result.later) scheduleDelete(ctx, guild, result.later.id, reason);
  } finally {
    running.delete(guild.id);
  }
}

/** Delete the channel a clean-up was confirmed in, after the admin had time to read the result. */
function scheduleDelete(ctx, guild, channelId, reason) {
  const timer = setTimeout(async () => {
    try {
      const ch = guild.channels.cache.get(channelId);
      // A /setup run in the meantime may have adopted it as a layout channel (or it became a ticket…): then it stays.
      if (!ch || !unmanagedChannels(guild, ctx.store.guild(guild.id)).some((c) => c.id === channelId)) return;
      await ch.delete(reason);
      ctx.log.info(`[setup] ${guild.name}: deleted ${label(ch)} (not in the layout).`);
    } catch (err) {
      ctx.log.warn(`[setup] ${guild.name}: could not delete the channel ${channelId}: ${err.message}`);
    }
  }, SELF_DELETE_MS);
  timer.unref();
}

// ----------------------------------------------------------------------------- 7. server settings

async function syncSettings(run) {
  const { ctx, guild } = run;
  const changes = {};
  if (ctx.config.welcome?.deleteJoinMessages) {
    // The welcome module posts its own welcome; hide Discord's "X joined" messages and their sticker replies.
    const wanted = GuildSystemChannelFlags.SuppressJoinNotifications | GuildSystemChannelFlags.SuppressJoinNotificationReplies;
    const current = guild.systemChannelFlags.bitfield;
    if ((current & wanted) !== wanted) changes.systemChannelFlags = current | wanted;
  }
  if (guild.defaultMessageNotifications !== GuildDefaultMessageNotifications.OnlyMentions) {
    changes.defaultMessageNotifications = GuildDefaultMessageNotifications.OnlyMentions;
  }
  if (Object.keys(changes).length) {
    try {
      await guild.edit({ ...changes, reason: run.reason });
    } catch (err) {
      run.warn('w_settings', { error: errText(err) });
    }
  }
  if (ctx.config.branding?.setServerIcon) await syncIcon(run);
}

/** Server icon from config.assets.logo, uploaded again only when the file changed. */
async function syncIcon(run) {
  const { ctx, guild, g } = run;
  const name = ctx.config.assets?.logo;
  const file = resolveAsset(name);
  if (!file) {
    run.warn('w_iconMissing', { name: String(name ?? '') });
    return;
  }
  const hash = fileHash(file);
  if (hash === g.meta.iconHash) return;
  try {
    await guild.setIcon(file, run.reason);
    g.meta.iconHash = hash;
  } catch (err) {
    run.warn('w_icon', { error: errText(err) });
  }
}

// ----------------------------------------------------------------------------- 8. invite

async function syncInvite(run) {
  const { ctx, guild, g } = run;
  if (ctx.config.links?.discord) return; // the owner's own invite / vanity link is used instead
  const gate = run.guild.channels.cache.get(g.channels['gate.language']);
  if (!gate) {
    run.warn('w_inviteNoGate');
    return;
  }
  try {
    const invites = await guild.invites.fetch({ channelId: gate.id });
    const permanent = (i) => !!i && i.channelId === gate.id && !i.maxAge && !i.maxUses && !i.temporary;
    let invite = invites.get(g.invite);
    if (!permanent(invite)) invite = invites.find((i) => permanent(i) && i.inviterId === ctx.client.user.id);
    if (!permanent(invite)) {
      invite = await guild.invites.create(gate.id, { maxAge: 0, maxUses: 0, unique: false, reason: run.reason });
    }
    g.invite = invite.code;
  } catch (err) {
    run.warn('w_invite', { error: errText(err) });
  }
}

// ----------------------------------------------------------------------------- 9. emojis

/**
 * One emoji per file in assets/emojis/. The file's hash is stored with the emoji: when the file
 * changes, the emoji is uploaded again (Discord cannot change an emoji's picture) and the old one
 * deleted. Emojis stored before hashes existed, and ones adopted by name, are taken as they are.
 */
async function syncEmojis(run) {
  const { guild, g } = run;
  const files = listEmojiAssets();
  if (!files.length) return;
  await guild.emojis.fetch();
  const seen = new Set();
  const noSlots = [];
  for (const file of files) {
    if (seen.has(file.name)) continue; // e.g. star.png and star.gif: the first one wins
    seen.add(file.name);
    const hash = fileHash(file.path);
    const stored = g.emojis[file.name];
    const current = stored?.id ? guild.emojis.cache.get(stored.id) : undefined;
    if (current) {
      stored.hash ??= hash;
      if (stored.hash === hash) continue;
    } else {
      const existing = guild.emojis.cache.find((e) => e.name === file.name);
      if (existing) {
        g.emojis[file.name] = { id: existing.id, animated: existing.animated, hash };
        continue;
      }
    }
    if (file.size > EMOJI_MAX_BYTES) {
      run.warn('w_emojiTooBig', { name: file.name });
      continue;
    }
    // New picture first, then the old one goes: if the upload fails, the old emoji stays.
    let emoji;
    try {
      emoji = await guild.emojis.create({ attachment: file.path, name: file.name, reason: run.reason });
    } catch (err) {
      if (discordCode(err) === RESTJSONErrorCodes.MaximumNumberOfEmojisReached) noSlots.push(`:${file.name}:`);
      else run.warn(current ? 'w_emojiReplace' : 'w_emoji', { name: file.name, error: errText(err) });
      continue;
    }
    g.emojis[file.name] = { id: emoji.id, animated: emoji.animated, hash };
    run.emojis++;
    if (!current) continue;
    run.emojisReplaced.push(file.name);
    try {
      await current.delete(run.reason);
    } catch (err) {
      if (discordCode(err) !== RESTJSONErrorCodes.UnknownEmoji) {
        run.warn('w_emojiOldDelete', { name: file.name, error: errText(err) });
      }
    }
  }
  if (noSlots.length) run.warn('w_emojiLimit', { list: noSlots.join(', ') });
}

// ----------------------------------------------------------------------------- report

/** Warning lines packed into ≤ 3 embed fields (1024 chars each); the rest is only in the console. */
function warningFields(texts, lang) {
  const chunks = [];
  for (const text of texts) {
    // ≤ 900: a line on its own plus the "…and N more" line still fit in one field.
    const line = `• ${truncate(text, 900)}`;
    const last = chunks[chunks.length - 1];
    if (last && last.text.length + 1 + line.length <= 960) {
      last.text += `\n${line}`;
      last.count++;
    } else {
      chunks.push({ text: line, count: 1 });
    }
  }
  const shown = chunks.slice(0, 3);
  const hidden = texts.length - shown.reduce((n, c) => n + c.count, 0);
  if (hidden > 0) shown[shown.length - 1].text += `\n${tr(S, lang, 'r_more', { count: hidden })}`;
  return shown.map((c, i) => ({
    name: i === 0 ? tr(S, lang, 'r_warnings', { count: texts.length }) : '​', // later fields: no title
    value: c.text,
  }));
}

function buildReport(ctx, guild, run, lang, user) {
  const t = (key, vars) => tr(S, lang, key, vars);
  const roleMention = (key) => {
    const role = ctx.role(guild, key);
    return role ? `<@&${role.id}>` : '—';
  };
  const me = guild.members.me;
  const botRole = me?.roles.botRole ?? me?.roles.highest;
  const gate = ctx.channel(guild, 'gate.language');

  const lines = [
    t('r_roles', { created: run.rolesCreated, updated: run.rolesUpdated.size }),
    // Nothing is deleted by the run itself any more: a clean-up needs its "Delete" button.
    t('r_channels', { created: run.created.size, updated: run.updated.size, deleted: 0 }),
    t('r_community', { state: t(run.hasCommunity ? 'r_on' : 'r_off') }),
    t('r_invite', { invite: ctx.inviteUrl(guild) ?? t('r_none') }),
    t('r_emojis', { count: run.emojis }),
  ];
  if (run.emojisReplaced.length) lines.push(t('r_emojisReplaced', { list: run.emojisReplaced.map((n) => `:${n}:`).join(', ') }));
  if (run.notes.length) lines.push('', ...run.notes.map((note) => note(lang)));

  const embed = new EmbedBuilder()
    .setColor(run.warnings.length ? WARN_COLOR : ctx.brandColor())
    .setTitle(t(run.warnings.length ? 'r_titleWarn' : 'r_title'))
    .setDescription(truncate(lines.join('\n'), 4096))
    .setFooter({ text: t('r_by', { user: user.tag }) })
    .setTimestamp();
  if (run.cleanList?.length) {
    embed.addFields({ name: t('r_cleanTitle', { count: run.cleanList.length }), value: cleanPreview(guild, run.cleanList, lang) });
  }
  if (run.warnings.length) embed.addFields(warningFields(run.warnings.map((w) => w(lang)), lang));
  embed.addFields({
    name: t('r_next'),
    value: [
      t('r_next1', { botRole: botRole && botRole.id !== guild.id ? `<@&${botRole.id}>` : `**${ctx.client.user.username}**` }),
      t('r_next2', { admin: roleMention('admin'), moderator: roleMention('moderator') }),
      t('r_next3', { gate: gate ? `<#${gate.id}>` : '#language' }),
    ].join('\n'),
  });
  return embed;
}

/** "Delete N channels" / "Cancel" for a clean:true report. */
function cleanButtons(run, lang) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`setup:clean:${run.cleanToken}`)
      .setStyle(ButtonStyle.Danger)
      .setLabel(tr(S, lang, 'b_delete', { count: run.cleanList.length })),
    new ButtonBuilder().setCustomId(`setup:cancel:${run.cleanToken}`).setStyle(ButtonStyle.Secondary).setLabel(tr(S, lang, 'b_cancel')),
  );
}

/** A message in the staff chat, in the staff language; pings nobody. */
async function postToStaff(ctx, guild, build) {
  const staffChat = ctx.channel(guild, 'staff.chat');
  if (!staffChat?.isTextBased()) return;
  const staffLang = LANGS.includes(ctx.config.staffLanguage) ? ctx.config.staffLanguage : 'en';
  await staffChat
    .send({ ...build(staffLang), allowedMentions: { parse: [] } })
    .catch((err) => ctx.log.warn(`[setup] Could not post in the staff chat: ${err.message}`));
}

/** Ephemeral report to the admin (with the clean-up buttons) + a copy in the staff chat (in the staff language). */
async function deliverReport(ctx, interaction, run, lang) {
  const { guild } = interaction;
  if (run.aborted) {
    await interaction.editReply({ content: tr(S, lang, 'aborted', { error: inLang(run.aborted, lang) }) }).catch(() => {});
    return;
  }
  const embed = buildReport(ctx, guild, run, lang, interaction.user);
  const reply = { content: '', embeds: [embed], components: [] };
  if (run.cleanToken) {
    reply.content = tr(S, lang, 'r_cleanAsk', {
      count: run.cleanList.length,
      button: tr(S, lang, 'b_delete', { count: run.cleanList.length }),
      cancel: tr(S, lang, 'b_cancel'),
    });
    reply.components = [cleanButtons(run, lang)];
  }
  try {
    await interaction.editReply(reply);
  } catch (err) {
    if (run.cleanToken) pendingCleans.delete(run.cleanToken); // nobody can press its buttons
    ctx.log.warn(`[setup] Could not show the report to ${interaction.user.tag}: ${err.message}`);
  }
  await postToStaff(ctx, guild, (l) => ({ embeds: [l === lang ? embed : buildReport(ctx, guild, run, l, interaction.user)] }));
}

// ----------------------------------------------------------------------------- command

async function runSetup(ctx, interaction, lang, clean) {
  const run = createRun(ctx, interaction, lang, clean);
  run.progress.update('roles');
  try {
    await syncRoles(run);
  } catch (err) {
    ctx.log.error(`[setup] Could not create the roles in ${run.guild.name}:`, err);
    run.aborted = errText(err);
    ctx.store.save();
    await run.progress.finish();
    return run;
  }

  await step(run, 'channels', async () => {
    await run.guild.channels.fetch();
    run.reserved = reservedIds(run);
    await syncStructure(run, false);
    run.passesDone++;
  });
  await step(run, 'community', () => enableCommunity(run));
  // The steps below rely on the channels found / created above; after a failed pass (already
  // reported) they are skipped instead of acting on an incomplete picture of the server.
  await step(run, 'communityChannels', async () => {
    if (run.passesDone < 1) return;
    await syncStructure(run, true);
    pruneStore(run);
    run.passesDone++;
  });
  noteChannelFindings(run);
  await step(run, 'positions', async () => {
    if (run.passesDone < 2) return;
    try {
      await syncPositions(run);
    } catch (err) {
      run.warn('w_positions', { error: errText(err) });
    }
  });
  await step(run, 'clean', () => cleanUp(run));
  await step(run, 'settings', () => syncSettings(run));
  await step(run, 'invite', () => syncInvite(run));
  await step(run, 'emojis', () => syncEmojis(run));
  await step(run, 'messages', async () => {
    if (run.passesDone === 2) run.g.setup = { done: true, at: Date.now(), community: run.hasCommunity };
    ctx.store.save();
    if (!ctx.isSetUp(run.guild)) return;
    for (const error of await ctx.syncAll(run.guild)) run.warn('w_sync', { error });
  });
  await run.progress.finish();
  return run;
}

async function handleSetup(ctx, interaction) {
  const { guild } = interaction;
  const lang = ctx.interactionLang(interaction);
  if (!ctx.isAdmin(interaction.member)) {
    await interaction.reply({ content: tr(COMMON, lang, 'noPermission'), flags: MessageFlags.Ephemeral });
    return;
  }
  if (running.has(guild.id)) {
    await interaction.reply({ content: tr(S, lang, 'alreadyRunning'), flags: MessageFlags.Ephemeral });
    return;
  }
  running.add(guild.id);
  try {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const me = guild.members.me ?? (await guild.members.fetchMe());
    if (!me.permissions.has(PermissionFlagsBits.Administrator)) {
      const invite = `https://discord.com/oauth2/authorize?client_id=${ctx.client.user.id}&scope=bot%20applications.commands&permissions=8`;
      await interaction.editReply({ content: tr(S, lang, 'needAdmin', { invite }) });
      return;
    }
    const run = await runSetup(ctx, interaction, lang, interaction.options.getBoolean('clean') ?? false);
    await deliverReport(ctx, interaction, run, lang);
  } finally {
    running.delete(guild.id);
  }
}

// ----------------------------------------------------------------------------- startup

/** Bot avatar from config.assets.logo, uploaded only when the file changed (hash in the global meta). */
async function syncBotAvatar(ctx) {
  try {
    if (!ctx.config.branding?.setBotAvatar) return;
    const file = resolveAsset(ctx.config.assets?.logo);
    if (!file) {
      ctx.log.warn('[setup] branding.setBotAvatar is on, but no logo image was found in assets/.');
      return;
    }
    const hash = fileHash(file);
    const meta = ctx.store.data.meta;
    if (meta.avatarHash === hash) return;
    await ctx.client.user.setAvatar(file);
    meta.avatarHash = hash;
    ctx.store.save();
    ctx.log.info('[setup] Updated the bot avatar from assets/.');
  } catch (err) {
    ctx.log.warn(`[setup] Could not update the bot avatar: ${err.message || err.name}`);
  }
}

/** Layout keys whose stored role / category / channel no longer exists (or was never created). */
function missingItems(ctx, guild) {
  const g = ctx.store.guild(guild.id);
  const { roles, categories, channels } = ctx.plan;
  return [
    ...roles.filter((r) => !guild.roles.cache.has(g.roles[r.key])).map((r) => `role "${r.key}"`),
    ...categories.filter((c) => !guild.channels.cache.has(g.categories[c.key])).map((c) => `category "${c.key}"`),
    ...channels.filter((c) => !guild.channels.cache.has(g.channels[c.key])).map((c) => `channel "${c.key}"`),
  ];
}

async function onReady(ctx, guild) {
  if (!avatarChecked) {
    avatarChecked = true;
    // In the background: an avatar upload must not delay the other modules' startup.
    syncBotAvatar(ctx);
  }
  if (!ctx.isSetUp(guild)) return;
  const missing = missingItems(ctx, guild);
  if (missing.length) {
    ctx.log.warn(
      `[setup] "${guild.name}": ${missing.length} item(s) of the layout are missing: ${missing.join(', ')}. ` +
        'Run /setup in that server to repair them.',
    );
  }
}

const command = new SlashCommandBuilder()
  .setName('setup')
  .setDescription('Build or repair the whole server: roles, channels, permissions and bot posts')
  .setDescriptionLocalizations({ ru: 'Создать или починить весь сервер: роли, каналы, права и посты бота' })
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
  .setContexts(InteractionContextType.Guild)
  .addBooleanOption((option) =>
    option
      .setName('clean')
      .setDescription('Also list channels/categories not in the layout, with a button to delete them')
      .setDescriptionLocalizations({ ru: 'Также показать каналы и категории не из макета, с кнопкой для их удаления' })
      .setRequired(false),
  );

export default {
  name: 'setup',
  commands: [command],
  handlers: { setup: handleSetup },
  components: { setup: onCleanButton },
  onReady,
};
