/**
 * Texts of the moderation commands, in English and Russian (use with tr() from core/i18n.js).
 * These are system / moderation messages, so the Russian texts address the reader formally ("вы").
 * Russian sentences about a member are built around "пользователь" / "участник" so that they read
 * correctly whatever the member's gender.
 */

/** '1 message', '5 messages'. */
function pluralEn(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

/** '1 сообщение', '3 сообщения', '5 сообщений'. */
function pluralRu(n, one, few, many) {
  const mod100 = Math.abs(n) % 100;
  const mod10 = mod100 % 10;
  const word = mod100 > 10 && mod100 < 20 ? many : mod10 === 1 ? one : mod10 >= 2 && mod10 <= 4 ? few : many;
  return `${n} ${word}`;
}

export const S = {
  en: {
    // ---- shared
    notMember: '❌ {user} is not on this server.',
    botNoPermission:
      "❌ I don't have permission to do that. Check my role's permissions and make sure my role is above " +
      "the member's roles (Server Settings → Roles).",
    botNoChannelPermission:
      "❌ I don't have the permissions I need in {channel}. Check that channel's permissions for my role.",
    invalidDuration: '❌ {input} is not a duration I understand. Examples: `30m`, `2h`, `1d12h`, `7d`.',
    andMore: '…and {count} more',

    // ---- delete_messages: choice names and "their messages {period}"
    del_0: 'None',
    del_3600: '1 hour',
    del_21600: '6 hours',
    del_43200: '12 hours',
    del_86400: '24 hours',
    del_259200: '3 days',
    del_604800: '7 days',
    period_3600: 'from the last hour',
    period_21600: 'from the last 6 hours',
    period_43200: 'from the last 12 hours',
    period_86400: 'from the last 24 hours',
    period_259200: 'from the last 3 days',
    period_604800: 'from the last 7 days',

    // ---- /ban, /unban
    banned: '🔨 {user} has been banned. Case #{case}',
    tempbanned: '🔨 {user} has been banned for **{duration}** (until {until}). Case #{case}',
    bannedMessages: 'Their messages {period} were deleted.',
    alreadyBanned: '❌ {user} is already banned.',
    alreadyTempbanned:
      '❌ {user} is already banned (temporary ban, ends {until}). To change it, lift the ban with `/unban` first.',
    tempbanTooLong: '❌ A temporary ban can last at most 365 days. Leave the duration empty for a permanent ban.',
    unbanned: '✅ {user} has been unbanned. Case #{case}',
    notBanned: '❌ That user is not banned.',
    unbanNoMatch: '❌ No banned user matches {input}. Pick one from the list or paste their user ID.',
    tempbanExpired: 'Temporary ban expired (case #{case})',

    // ---- /kick, /softban
    kicked: '👢 {user} has been kicked. Case #{case}',
    softbanned: '🧹 {user} has been softbanned: kicked, and their messages {period} were deleted. Case #{case}',
    softbannedNoDelete: '🧹 {user} has been softbanned (kicked, no messages deleted). Case #{case}',
    softbanStuck:
      '⚠️ {user} was banned, but I could not lift the ban again. Use `/unban` to finish the softban. Case #{case}',
    softbanDetails: 'Messages deleted {period}',

    // ---- /mute, /unmute
    muted: '🔇 {user} has been muted for **{duration}** (until {until}). Case #{case}',
    muteTooLong: '❌ A mute can last at most 28 days.',
    muteRefused: '❌ Discord did not accept this mute length. Try a slightly shorter one (the maximum is 28 days).',
    unmuted: '🔊 {user} has been unmuted. Case #{case}',
    notMuted: '❌ {user} is not muted.',

    // ---- warnings
    warned: '⚠️ {user} has been warned. Case #{case}\nActive warnings: **{count}**',
    warnAuto: '🤖 Automatic punishment: **{action}**. Case #{case}',
    noWarnings: '✅ {user} has no active warnings.',
    warningsTitle: 'Active warnings: {user} ({count})',
    warningLine: '**#{id}** · {date} · {reason} · by {moderator}',
    warningsFooter: 'Remove one with /delwarn, all of them with /clearwarns',
    warnNotFound: '❌ There is no warning with case number #{id}.',
    warnInactive: '❌ Warning #{id} has already been removed.',
    warnRemoved: '✅ Warning #{id} of {user} has been removed. Active warnings: **{count}**. Case #{case}',
    warnsCleared: (v) => `✅ Removed ${pluralEn(v.count, 'warning', 'warnings')} of {user}. Case #{case}`,
    unwarnDetails: 'Removed warning #{id} (reason: {reason})',
    clearwarnsDetails: (v) => `Removed ${pluralEn(v.count, 'warning', 'warnings')}: {ids}`,

    // ---- /nick
    nickSet: '✏️ The nickname of {user} is now **{nick}**. Case #{case}',
    nickReset: '✏️ The nickname of {user} has been reset. Case #{case}',
    nickSame: 'ℹ️ {user} already has that nickname.',
    nickRejected: '❌ Discord did not accept that nickname.',
    noNickname: '(none)',

    // ---- /purge
    purgeBadChannel: "❌ Messages can't be purged here.",
    purgeLogChannel:
      "❌ /purge can't be used in the log channels (mod-log, server-log, ticket-log): they are the record of " +
      'what happens on the server.',
    purged: (v) => `🧹 Deleted ${pluralEn(v.count, 'message', 'messages')}. Case #{case}`,
    purgeNothing: 'ℹ️ No messages to delete were found.',
    purgeTooOld: (v) =>
      `${pluralEn(v.count, 'message is', 'messages are')} older than 14 days: ` +
      'Discord does not allow deleting those in bulk.',
    purgePinned: (v) => `${pluralEn(v.count, 'pinned message was', 'pinned messages were')} kept.`,
    purgeKept: (v) =>
      `${pluralEn(v.count, 'bot post (a panel or an info post) was', 'bot posts (panels or info posts) were')} kept.`,
    purgeDetails: (v) => `Deleted ${pluralEn(v.count, 'message', 'messages')}`,
    purgeFromUser: 'only from {user}',
    purgeContaining: 'only containing {text}',

    // ---- /slowmode
    slowmodeBadChannel: "❌ Slowmode can't be used in this channel.",
    slowmodeSet: '🐢 Slowmode in {channel}: one message every **{duration}**. Case #{case}',
    slowmodeOff: '✅ Slowmode in {channel} is off. Case #{case}',
    slowmodeSame: 'ℹ️ {channel} already has that slowmode.',
    slowmodeDetails: 'Slowmode: {from} → {to}',
    off: 'off',

    // ---- /lock, /unlock
    lockBadChannel: "❌ This channel can't be locked.",
    locked: '🔒 {channel} is locked: members can no longer write there. Case #{case}',
    alreadyLocked: 'ℹ️ {channel} is already locked.',
    unlocked: '🔓 {channel} is unlocked. Case #{case}',
    notLocked: 'ℹ️ {channel} is not locked.',
    readonlyChannel: 'ℹ️ {channel} is read-only by design (see config/layout.js), so there is nothing to unlock.',
    lockReadonly:
      'ℹ️ {channel} is read-only by design (see config/layout.js): only the bot and admins post there, so there ' +
      'is nothing to lock.',
    lockNothing: "ℹ️ Members already can't write in {channel}, so there is nothing to lock.",
    notLockedByBot:
      'ℹ️ {channel} was not locked with /lock, so /unlock leaves it as it is. Its permissions can be changed in ' +
      'the channel settings.',
    noticeLocked: '🔒 This channel has been locked by the moderators.',
    noticeUnlocked: '🔓 This channel is open again.',
    noticeReason: 'Reason: {reason}',

    // ---- /say
    sayBadChannel: "❌ I can't post in that channel.",
    sayEmpty: '❌ The message is empty.',
    saySent: '✅ Posted in {channel}: {url}',

    // ---- /case, /modlogs
    caseNotFound: '❌ There is no case #{id}.',
    warnRemovedFooter: 'This warning has been removed.',
    modlogsTitle: 'Moderation history: {user}',
    modlogsNone: 'ℹ️ {user} has no moderation cases.',
    modlogsLine: '**#{id}** · {type} · {date} · {reason}',
    removedMark: '*(removed)*',
    modlogsFooter: (v) => `${pluralEn(v.count, 'case', 'cases')} in total`,
    modlogsFooterPartial: 'The latest {shown} of {count} cases',

    // ---- /userinfo
    uiId: 'User ID',
    uiCreated: 'Account created',
    uiJoined: 'Joined the server',
    uiLanguage: 'Language',
    uiNoLanguage: 'Not chosen yet',
    uiMute: 'Mute',
    uiMutedUntil: 'Until {until}',
    uiNotMuted: 'Not muted',
    uiRoles: 'Roles ({count})',
    uiNoRoles: 'No roles',
    uiNotMember: 'Not on this server.',
    uiWarnings: 'Active warnings',
    uiCases: 'Moderation cases',

    // ---- /serverinfo
    siOwner: 'Owner',
    siCreated: 'Created',
    siMembers: 'Members',
    siLanguages: 'Languages',
    siChannels: 'Channels',
    siChannelCounts: '💬 {text} text · 🔊 {voice} voice · 📁 {categories} categories',
    siRoles: 'Roles',
    siEmojis: 'Emojis',
    siBoosts: 'Boosts',
    siBoostValue: (v) => `Level ${v.tier} · ${pluralEn(v.count, 'boost', 'boosts')}`,
    siInvite: 'Invite',
    siFooter: 'Server ID: {id}',
  },

  ru: {
    // ---- shared
    notMember: '❌ Пользователя {user} нет на этом сервере.',
    botNoPermission:
      '❌ У меня нет прав на это действие. Проверьте права моей роли и то, что она стоит выше ролей ' +
      'участника (Настройки сервера → Роли).',
    botNoChannelPermission: '❌ Мне не хватает прав в канале {channel}. Проверьте права этого канала для моей роли.',
    invalidDuration: '❌ Не удалось распознать длительность {input}. Примеры: `30m`, `2h`, `1d12h`, `7d`, `3д`.',
    andMore: '…и ещё {count}',

    // ---- delete_messages
    del_0: 'Не удалять',
    del_3600: '1 час',
    del_21600: '6 часов',
    del_43200: '12 часов',
    del_86400: '24 часа',
    del_259200: '3 дня',
    del_604800: '7 дней',
    period_3600: 'за последний час',
    period_21600: 'за последние 6 часов',
    period_43200: 'за последние 12 часов',
    period_86400: 'за последние 24 часа',
    period_259200: 'за последние 3 дня',
    period_604800: 'за последние 7 дней',

    // ---- /ban, /unban
    banned: '🔨 Пользователь {user} забанен. Случай #{case}',
    tempbanned: '🔨 Пользователь {user} забанен на **{duration}** (до {until}). Случай #{case}',
    bannedMessages: 'Сообщения пользователя {period} удалены.',
    alreadyBanned: '❌ Пользователь {user} уже забанен.',
    alreadyTempbanned:
      '❌ Пользователь {user} уже забанен (временный бан, закончится {until}). Чтобы изменить срок, ' +
      'сначала снимите бан командой `/unban`.',
    tempbanTooLong:
      '❌ Временный бан можно выдать максимум на 365 дней. Для бана навсегда оставьте длительность пустой.',
    unbanned: '✅ Пользователь {user} разбанен. Случай #{case}',
    notBanned: '❌ Этот пользователь не забанен.',
    unbanNoMatch: '❌ Среди забаненных нет {input}. Выберите пользователя из списка или вставьте его ID.',
    tempbanExpired: 'Истёк срок временного бана (случай #{case})',

    // ---- /kick, /softban
    kicked: '👢 Участник {user} выгнан с сервера. Случай #{case}',
    softbanned: '🧹 Софтбан: участник {user} выгнан с сервера, его сообщения {period} удалены. Случай #{case}',
    softbannedNoDelete: '🧹 Софтбан: участник {user} выгнан с сервера, сообщения не удалялись. Случай #{case}',
    softbanStuck:
      '⚠️ Пользователь {user} забанен, но снять бан обратно не получилось. Чтобы завершить софтбан, ' +
      'используйте `/unban`. Случай #{case}',
    softbanDetails: 'Удалены сообщения {period}',

    // ---- /mute, /unmute
    muted: '🔇 Участнику {user} выдан мут на **{duration}** (до {until}). Случай #{case}',
    muteTooLong: '❌ Мут можно выдать максимум на 28 дней.',
    muteRefused: '❌ Discord не принял такую длительность мута. Попробуйте чуть меньше (максимум — 28 дней).',
    unmuted: '🔊 С участника {user} снят мут. Случай #{case}',
    notMuted: '❌ У участника {user} нет мута.',

    // ---- warnings
    warned: '⚠️ Участнику {user} выдано предупреждение. Случай #{case}\nАктивных предупреждений: **{count}**',
    warnAuto: '🤖 Автоматическое наказание: **{action}**. Случай #{case}',
    noWarnings: '✅ У {user} нет активных предупреждений.',
    warningsTitle: 'Активные предупреждения: {user} ({count})',
    warningLine: '**#{id}** · {date} · {reason} · модератор {moderator}',
    warningsFooter: 'Снять одно — /delwarn, снять все — /clearwarns',
    warnNotFound: '❌ Предупреждения с номером случая #{id} нет.',
    warnInactive: '❌ Предупреждение #{id} уже снято.',
    warnRemoved: '✅ Предупреждение #{id} для {user} снято. Активных предупреждений: **{count}**. Случай #{case}',
    warnsCleared: (v) =>
      `✅ Для {user} снято ${pluralRu(v.count, 'предупреждение', 'предупреждения', 'предупреждений')}. Случай #{case}`,
    unwarnDetails: 'Снято предупреждение #{id} (причина: {reason})',
    clearwarnsDetails: (v) => `Снято ${pluralRu(v.count, 'предупреждение', 'предупреждения', 'предупреждений')}: {ids}`,

    // ---- /nick
    nickSet: '✏️ Ник участника {user} изменён на **{nick}**. Случай #{case}',
    nickReset: '✏️ Ник участника {user} сброшен. Случай #{case}',
    nickSame: 'ℹ️ У участника {user} уже такой ник.',
    nickRejected: '❌ Discord не принял этот ник.',
    noNickname: '(нет)',

    // ---- /purge
    purgeBadChannel: '❌ Здесь нельзя удалять сообщения.',
    purgeLogChannel:
      '❌ В каналах логов (мод-лог, сервер-лог, тикет-лог) нельзя использовать /purge: в них хранится история ' +
      'того, что происходит на сервере.',
    purged: (v) => `🧹 Удалено ${pluralRu(v.count, 'сообщение', 'сообщения', 'сообщений')}. Случай #{case}`,
    purgeNothing: 'ℹ️ Сообщений для удаления не найдено.',
    purgeTooOld: (v) =>
      `Старше 14 дней: ${pluralRu(v.count, 'сообщение', 'сообщения', 'сообщений')} — ` +
      'их Discord не даёт удалять массово.',
    purgePinned: (v) => `Закреплённые не тронуты: ${pluralRu(v.count, 'сообщение', 'сообщения', 'сообщений')}.`,
    purgeKept: (v) =>
      `Посты бота (панели и инфо-посты) не тронуты: ${pluralRu(v.count, 'сообщение', 'сообщения', 'сообщений')}.`,
    purgeDetails: (v) => `Удалено ${pluralRu(v.count, 'сообщение', 'сообщения', 'сообщений')}`,
    purgeFromUser: 'только от {user}',
    purgeContaining: 'только с текстом {text}',

    // ---- /slowmode
    slowmodeBadChannel: '❌ В этом канале нельзя включить медленный режим.',
    slowmodeSet: '🐢 Медленный режим в {channel}: одно сообщение раз в **{duration}**. Случай #{case}',
    slowmodeOff: '✅ Медленный режим в {channel} выключен. Случай #{case}',
    slowmodeSame: 'ℹ️ В {channel} уже стоит такой медленный режим.',
    slowmodeDetails: 'Медленный режим: {from} → {to}',
    off: 'выкл.',

    // ---- /lock, /unlock
    lockBadChannel: '❌ Этот канал нельзя закрыть.',
    locked: '🔒 Канал {channel} закрыт: участники больше не могут там писать. Случай #{case}',
    alreadyLocked: 'ℹ️ Канал {channel} уже закрыт.',
    unlocked: '🔓 Канал {channel} снова открыт. Случай #{case}',
    notLocked: 'ℹ️ Канал {channel} не закрыт.',
    readonlyChannel:
      'ℹ️ Канал {channel} задуман только для чтения (так задано в config/layout.js), открывать здесь нечего.',
    lockReadonly:
      'ℹ️ Канал {channel} задуман только для чтения (так задано в config/layout.js): там пишут только бот и ' +
      'администраторы, закрывать нечего.',
    lockNothing: 'ℹ️ Участники и так не могут писать в канале {channel}, закрывать нечего.',
    notLockedByBot:
      'ℹ️ Канал {channel} закрыт не командой /lock, поэтому /unlock его не трогает. Права канала можно изменить ' +
      'в его настройках.',
    noticeLocked: '🔒 Канал временно закрыт модераторами.',
    noticeUnlocked: '🔓 Канал снова открыт.',
    noticeReason: 'Причина: {reason}',

    // ---- /say
    sayBadChannel: '❌ В этот канал я не могу отправить сообщение.',
    sayEmpty: '❌ Сообщение пустое.',
    saySent: '✅ Отправлено в {channel}: {url}',

    // ---- /case, /modlogs
    caseNotFound: '❌ Случая #{id} нет.',
    warnRemovedFooter: 'Это предупреждение снято.',
    modlogsTitle: 'История модерации: {user}',
    modlogsNone: 'ℹ️ Записей о модерации для {user} нет.',
    modlogsLine: '**#{id}** · {type} · {date} · {reason}',
    removedMark: '*(снято)*',
    modlogsFooter: (v) => `Всего: ${pluralRu(v.count, 'случай', 'случая', 'случаев')}`,
    modlogsFooterPartial: 'Последние {shown} из {count}',

    // ---- /userinfo
    uiId: 'ID пользователя',
    uiCreated: 'Аккаунт создан',
    uiJoined: 'На сервере с',
    uiLanguage: 'Язык',
    uiNoLanguage: 'Ещё не выбран',
    uiMute: 'Мут',
    uiMutedUntil: 'До {until}',
    uiNotMuted: 'Нет',
    uiRoles: 'Роли ({count})',
    uiNoRoles: 'Нет ролей',
    uiNotMember: 'Нет на этом сервере.',
    uiWarnings: 'Активные предупреждения',
    uiCases: 'Случаи модерации',

    // ---- /serverinfo
    siOwner: 'Владелец',
    siCreated: 'Создан',
    siMembers: 'Участники',
    siLanguages: 'Языки',
    siChannels: 'Каналы',
    siChannelCounts: '💬 текстовых: {text} · 🔊 голосовых: {voice} · 📁 категорий: {categories}',
    siRoles: 'Роли',
    siEmojis: 'Эмодзи',
    siBoosts: 'Бусты',
    siBoostValue: 'Уровень {tier} · бустов: {count}',
    siInvite: 'Приглашение',
    siFooter: 'ID сервера: {id}',
  },
};
