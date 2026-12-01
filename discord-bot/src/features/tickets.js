/**
 * Tickets: private support channels between a member and the staff.
 *
 * Each language's ticket channel (layout key <lang>.tickets) holds a panel with a "Create a
 * ticket" button (text: content/templates/tickets-panel.<lang>.md). The button opens a short form
 * (subject + details); sending it creates a private text channel "ticket-0001-name" in the hidden
 * tickets category that only the member, the Moderator role, admins and the bot can see. Its first
 * message pings the member (and the Moderator role with tickets.pingStaff) and has Close / Claim
 * buttons. Staff add or remove members with /ticket add|remove.
 *
 * Closing (the button + a confirmation; /ticket close: staff at once, the author after the same
 * confirmation) saves the conversation before the channel goes: a .txt transcript, copied to
 * data/transcripts/ and posted to the ticket-log channel with a summary, then the files posted in
 * the ticket up to SAVE_FILE_MAX_BYTES each (Discord deletes them with the channel, and their links
 * expire). Only that first ticket-log message decides: if it cannot be posted, the ticket stays open
 * and its channel says why. The files follow in smaller messages, best effort (a note names those
 * that could not be uploaded). A server without a ticket-log channel keeps only the local copy. The
 * channel is deleted a few seconds later.
 *
 * Against ticket spam: after opening a ticket a member waits OPEN_COOLDOWN_MS before the next one
 * (staff excepted), a ticket that is being closed still counts toward tickets.maxOpenPerUser until
 * its channel is deleted, and the Moderator role is pinged at most once per member every
 * STAFF_PING_COOLDOWN_MS.
 *
 * Store, g.tickets: `next` = number of the next ticket; `open[channelId]` = { userId, number,
 * lang, createdAt, subject, claimedBy? }. Records of ticket channels deleted by hand are dropped
 * on channelDelete (and on start-up for channels deleted while the bot was offline — never while
 * Discord has not sent the server yet, guild.available = false).
 *
 * customIds: ticket:open:<lang> (panel) → ticket:modal:<lang> (form) · ticket:claim ·
 *            ticket:close → ticket:confirmclose:<channelId> (private confirmation)
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  Events,
  InteractionContextType,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  OverwriteType,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
  escapeMaskedLink,
} from 'discord.js';
import { COMMON, LANGS, tr } from '../core/i18n.js';
import { sendLog } from '../core/logs.js';
import { safeDM, syncMessages } from '../core/messages.js';
import { PATHS } from '../core/paths.js';
import { parseEmbedTemplate, readTemplate, render } from '../core/template.js';
import { discordCode, toChannelSlug, truncate } from '../core/util.js';

/** customId prefix of every button and form of this module. */
const PREFIX = 'ticket';
/** Store record (g.messages) of the panel of `lang`. */
const panelRecord = (lang) => `panel:tickets:${lang}`;
/** Maximum lengths of the two form fields (an embed field holds up to 1024 characters). */
const SUBJECT_MAX = 100;
const DETAILS_MAX = 1000;
/** Time between "this ticket is closed" and the deletion of its channel. */
const CLOSE_DELAY_MS = 5000;
/** config.tickets.transcriptLimit: default and upper bound (100 messages per request). */
const TRANSCRIPT_DEFAULT = 500;
const TRANSCRIPT_MAX = 5000;
/** Colour of the "ticket closed" entry in the ticket log. */
const CLOSED_COLOR = 0xed4245;
/** Minimum time between two "the tickets category is full" notices in the ticket log. */
const FULL_NOTICE_MS = 10 * 60 * 1000;
/** After opening a ticket, a member (not the staff) waits this long before opening the next one. */
const OPEN_COOLDOWN_MS = 5 * 60 * 1000;
/** The Moderator role is pinged at most once per member in this time. */
const STAFF_PING_COOLDOWN_MS = 10 * 60 * 1000;
/**
 * Files posted in a ticket are re-posted to the ticket log when it is closed, up to this size each
 * (every server accepts it: Discord's upload limit is 10 MB without boosts). Bigger ones are only named.
 */
const SAVE_FILE_MAX_BYTES = 8 * 1024 * 1024;
/** At most this many files and bytes are kept per ticket (they are held in memory until posted). */
const SAVE_MAX_FILES = 50;
const SAVE_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
/**
 * One ticket-log message carries at most 10 files (Discord's limit) and this many bytes, so that it
 * is uploaded within discord.js's REST timeout even over a slow home connection; a single bigger file
 * (up to SAVE_FILE_MAX_BYTES) goes alone. A longer transcript is split into parts of this size.
 */
const UPLOAD_MAX_FILES = 10;
const UPLOAD_BATCH_BYTES = 4 * 1024 * 1024;
/** Characters in one message (Discord's limit). */
const MESSAGE_MAX = 2000;
/** Time allowed to download one file, and all files of a ticket together. */
const DOWNLOAD_TIMEOUT_MS = 30_000;
const DOWNLOAD_BUDGET_MS = 2 * 60 * 1000;
const NO_MENTIONS = Object.freeze({ parse: [] });

/** What a member may do in their own ticket (also given by /ticket add). */
const MEMBER_PERMS = ['ViewChannel', 'SendMessages', 'ReadMessageHistory', 'AttachFiles', 'EmbedLinks'];
/** The Moderator role: the same, plus deleting messages. */
const STAFF_PERMS = [...MEMBER_PERMS, 'ManageMessages'];
/** The bot itself (normally an Administrator anyway). */
const BOT_PERMS = [
  'ViewChannel',
  'SendMessages',
  'ReadMessageHistory',
  'ManageChannels',
  'ManageMessages',
  'EmbedLinks',
  'AttachFiles',
];

/** Discord errors meaning "the bot may not do that here": answered politely, not thrown. */
const PERMISSION_ERRORS = new Set([RESTJSONErrorCodes.MissingPermissions, RESTJSONErrorCodes.MissingAccess]);
/** Expected failures when creating a ticket channel. */
const CREATE_ERRORS = new Set([...PERMISSION_ERRORS, RESTJSONErrorCodes.MaximumNumberOfGuildChannelsReached]);

/** Discord refuses a 51st channel in a category: "Invalid Form Body … CHANNEL_PARENT_MAX_CHANNELS". */
function isCategoryFull(err) {
  return (
    discordCode(err) === RESTJSONErrorCodes.InvalidFormBodyOrContentType &&
    /CHANNEL_PARENT_MAX_CHANNELS/.test(err.message)
  );
}

const S = {
  en: {
    // Panel text used only when content/templates/tickets-panel.en.md is missing or empty.
    panelFallback: '# 📩 Tickets\nNeed help from the staff? Press the button below to open a private ticket.',
    openButton: 'Create a ticket',
    // Form (title and labels: max. 45 characters; hints and placeholders: max. 100)
    modalTitle: 'New ticket',
    subjectLabel: 'Subject',
    subjectHint: 'In a few words: what is it about?',
    subjectPlaceholder: "e.g. I can't connect to the server",
    detailsLabel: 'Describe your issue',
    detailsHint: 'The more details, the faster we can help: what happened, when, on which server.',
    detailsPlaceholder: 'You can send screenshots and videos in the ticket channel afterwards.',
    // Replies to the member opening a ticket
    disabled: '🔒 Tickets are turned off right now. Please try again later.',
    busy: '⏳ Your ticket is being created, one moment…',
    limitOne: '📩 You already have an open ticket: {channels}\nPlease continue there, the staff will answer you soon.',
    limitMany: '📩 You already have {count} open tickets: {channels}\nPlease continue there, or close one of them first.',
    stillClosing: '⏳ Your previous ticket is still being closed. Please try again in a few seconds.',
    // {when} is a Discord timestamp shown as "in 4 minutes" in the reader's language.
    cooldown: '⏳ Please wait a little: you can open a new ticket {when}.',
    created: '✅ Your ticket is ready: {channel}\nThe staff will answer you there.',
    createFailed: "❌ I couldn't create a channel for your ticket. Please let the staff know.",
    categoryFull: '😔 Too many tickets are open right now. Please try again a bit later.',
    // Ticket channel (in the ticket's language)
    topic: 'Ticket #{number} • {tag} ({id})',
    introTitle: '🎫 Ticket #{number}',
    introText:
      'Hi {user}! Thanks for reaching out 💚\n' +
      'The staff will answer here as soon as they can. Meanwhile, add anything that may help: ' +
      'screenshots, videos, a link to your Steam profile.\n' +
      'Files over {size} are not kept once the ticket is closed, so share long videos as a link (e.g. YouTube).\n' +
      'Once everything is sorted out, press **Close ticket**.',
    fieldSubject: 'Subject',
    fieldDetails: 'Details',
    fieldLanguage: 'Language',
    fieldClaimedBy: 'Claimed by',
    closeButton: 'Close ticket',
    claimButton: 'Claim',
    claimedNotice: '🙋 {staff} is now taking care of this ticket.',
    added: '➕ {user} has been added to this ticket.',
    removed: '➖ {user} has been removed from this ticket.',
    // CLOSE_DELAY_MS is 5 s.
    closedNotice: '🔒 The ticket was closed by {user}. This channel will be deleted in {seconds} seconds.',
    deleteFailed: "⚠️ I couldn't delete this channel. Please delete it by hand.",
    // Replies to whoever presses a ticket button or uses /ticket (and the notice in the ticket)
    notTicket: '❌ This only works inside a ticket channel.',
    notOwnerOrStaff: '❌ Only the author of the ticket or the staff can close it.',
    closeConfirm:
      '⚠️ Close this ticket? The channel will be deleted. The staff keep a copy of the conversation ' +
      'and of the attached files up to {size}; bigger files are not kept.',
    closeConfirmNoCopy: '⚠️ Close this ticket? The channel will be deleted together with the whole conversation.',
    confirmButton: 'Yes, close it',
    closing: '🔒 Closing the ticket…',
    notClosed:
      "⚠️ The ticket was not closed: I couldn't save a copy of the conversation to the ticket log. " +
      'Staff: check the ticket-log channel (or run /setup), then close the ticket again.',
    alreadyClosing: '⏳ This ticket is already being closed.',
    wrongTicket: '❌ This button belongs to another ticket.',
    claimed: '✅ You have claimed this ticket.',
    alreadyClaimed: 'ℹ️ You have already claimed this ticket.',
    alreadyIn: 'ℹ️ {user} can already see this ticket.',
    notAdded: 'ℹ️ {user} has no access of their own to this ticket.',
    cannotRemoveOwner: "❌ The author of the ticket can't be removed. Close the ticket instead.",
    notInGuild: '❌ That user is not on the server.',
    botNoPermission: "❌ I'm missing permissions for that here (Manage Channels / Manage Permissions).",
    // DM to the author when someone else closed their ticket
    dmClosed: '🔒 Your ticket #{number} on **{server}** has been closed. Need more help? Just open a new ticket.',
    // Ticket log (config.staffLanguage)
    logOpened: '🎫 Ticket #{number} opened',
    logClosed: '🔒 Ticket #{number} closed',
    logDeleted: '🗑️ Ticket #{number} deleted',
    logDeletedText: 'The channel was deleted without closing the ticket, so there is no transcript.',
    logCategoryFull:
      '⚠️ New tickets cannot be opened: the tickets category already has 50 channels, the most Discord allows. ' +
      'Please close some old tickets.',
    logFiles: '📎 Ticket #{number}: files, part {part} of {parts}',
    // {files}: `05-clip.mp4`, `06-clip.mp4` … followed by logFilesMore when the list is cut to fit one message.
    logFilesFailed: '⚠️ Ticket #{number}: these files could not be uploaded to the ticket log: {files}',
    logFilesMore: ' … and {count} more',
    fieldMember: 'Member',
    fieldChannel: 'Channel',
    fieldClosedBy: 'Closed by',
    fieldOpened: 'Opened',
    fieldMessages: 'Messages',
    fieldFiles: 'Files',
    filesSummary: 'saved: {saved} · not saved: {notSaved}',
    // Transcript file (config.staffLanguage)
    tTitle: 'Ticket #{number} — {server}',
    tMember: 'Member: {tag} ({id})',
    tSubject: 'Subject: {subject}',
    tOpened: 'Opened: {date} UTC',
    tClosed: 'Closed: {date} UTC by {tag} ({id})',
    tCount: 'Messages: {count} (times in UTC)',
    tCountLimited: 'Messages: the last {count} only (tickets.transcriptLimit; times in UTC)',
    tEmbed: 'embed',
    tAttachments: 'attachments',
    // How the transcript names a file: saved ones by the name they have in the ticket log.
    tRenamed: '{name} (original name: {original})',
    tTooLarge: '{name} (not saved: too large, {size})',
    tTooMany: '{name} (not saved: too many files in this ticket)',
    tFailed: '{name} (not saved: download failed)',
    tNoLog: '{name} (not saved: no ticket-log channel)',
    megabytes: '{n} MB',
    // Audit log (config.staffLanguage)
    reasonOpen: 'Ticket #{number} opened by {tag}',
    reasonClose: 'Ticket #{number} closed by {tag}',
    reasonAdd: 'Ticket #{number}: {target} added by {tag}',
    reasonRemove: 'Ticket #{number}: {target} removed by {tag}',
  },
  ru: {
    panelFallback: '# 📩 Тикеты\nНужна помощь администрации? Нажми кнопку ниже, чтобы открыть личный тикет.',
    openButton: 'Создать тикет',
    modalTitle: 'Новый тикет',
    subjectLabel: 'Тема',
    subjectHint: 'В двух словах: о чём обращение?',
    subjectPlaceholder: 'Например: не могу зайти на сервер',
    detailsLabel: 'Опиши проблему',
    detailsHint: 'Чем подробнее, тем быстрее поможем: что случилось, когда, на каком сервере.',
    detailsPlaceholder: 'Скриншоты и видео можно будет отправить уже в канале тикета.',
    disabled: '🔒 Сейчас тикеты отключены. Попробуй позже.',
    busy: '⏳ Твой тикет уже создаётся, подожди секунду…',
    limitOne: '📩 У тебя уже есть открытый тикет: {channels}\nПродолжай там, администрация скоро ответит.',
    limitMany: '📩 У тебя уже открыто тикетов: {count} — {channels}\nПродолжай в них или сначала закрой один из них.',
    stillClosing: '⏳ Твой прошлый тикет ещё закрывается. Попробуй снова через несколько секунд.',
    // {when}: «через 4 минуты» (Discord shows it in the reader's language).
    cooldown: '⏳ Подожди немного: новый тикет можно будет создать {when}.',
    created: '✅ Тикет создан: {channel}\nАдминистрация ответит тебе там.',
    createFailed: '❌ Не получилось создать канал для тикета. Пожалуйста, сообщи об этом администрации.',
    categoryFull: '😔 Сейчас открыто слишком много тикетов. Попробуй чуть позже.',
    topic: 'Тикет #{number} • {tag} ({id})',
    introTitle: '🎫 Тикет #{number}',
    introText:
      'Привет, {user}! Спасибо за обращение 💚\n' +
      'Администрация ответит здесь, как только сможет. А пока добавь всё, что поможет разобраться: ' +
      'скриншоты, видео, ссылку на профиль Steam.\n' +
      'Файлы больше {size} после закрытия тикета не сохраняются, поэтому длинные видео лучше присылать ссылкой ' +
      '(например, на YouTube).\n' +
      'Когда вопрос будет решён, нажми **Закрыть тикет**.',
    fieldSubject: 'Тема',
    fieldDetails: 'Описание',
    fieldLanguage: 'Язык',
    fieldClaimedBy: 'Ответственный',
    closeButton: 'Закрыть тикет',
    claimButton: 'Взять в работу',
    claimedNotice: '🙋 Тикетом занимается {staff}.',
    added: '➕ {user} теперь участвует в тикете.',
    removed: '➖ {user} больше не участвует в тикете.',
    // CLOSE_DELAY_MS is 5 s: "через 5 секунд".
    closedNotice: '🔒 Тикет закрыт ({user}). Канал будет удалён через {seconds} секунд.',
    deleteFailed: '⚠️ Не получилось удалить этот канал. Удалите его вручную.',
    notTicket: '❌ Это работает только в канале тикета.',
    notOwnerOrStaff: '❌ Закрыть тикет может только его автор или администрация.',
    closeConfirm:
      '⚠️ Закрыть тикет? Канал будет удалён. У администрации останется копия переписки ' +
      'и приложенных файлов размером до {size}; более крупные файлы не сохраняются.',
    closeConfirmNoCopy: '⚠️ Закрыть тикет? Канал будет удалён вместе со всей перепиской.',
    confirmButton: 'Да, закрыть',
    closing: '🔒 Закрываю тикет…',
    notClosed:
      '⚠️ Тикет не закрыт: не получилось сохранить копию переписки в лог тикетов. ' +
      'Администрация, проверьте канал лога тикетов (или запустите /setup) и закройте тикет ещё раз.',
    alreadyClosing: '⏳ Тикет уже закрывается.',
    wrongTicket: '❌ Эта кнопка относится к другому тикету.',
    claimed: '✅ Вы взяли тикет в работу.',
    alreadyClaimed: 'ℹ️ Этот тикет уже у вас в работе.',
    alreadyIn: 'ℹ️ {user} уже видит этот тикет.',
    notAdded: 'ℹ️ У {user} нет личного доступа к этому тикету.',
    cannotRemoveOwner: '❌ Автора тикета убрать нельзя. Вместо этого закройте тикет.',
    notInGuild: '❌ Этого пользователя нет на сервере.',
    botNoPermission: '❌ Мне не хватает прав для этого (Управлять каналами / Управлять правами).',
    dmClosed: '🔒 Твой тикет #{number} на сервере **{server}** закрыт. Если понадобится помощь, просто открой новый.',
    logOpened: '🎫 Открыт тикет #{number}',
    logClosed: '🔒 Закрыт тикет #{number}',
    logDeleted: '🗑️ Удалён тикет #{number}',
    logDeletedText: 'Канал удалили, не закрыв тикет, поэтому копии переписки нет.',
    logCategoryFull:
      '⚠️ Новые тикеты не открываются: в категории тикетов уже 50 каналов — это максимум Discord. ' +
      'Пожалуйста, закройте старые тикеты.',
    logFiles: '📎 Тикет #{number}: файлы, часть {part} из {parts}',
    logFilesFailed: '⚠️ Тикет #{number}: эти файлы не удалось загрузить в лог тикетов: {files}',
    logFilesMore: ' … и ещё {count}',
    fieldMember: 'Участник',
    fieldChannel: 'Канал',
    fieldClosedBy: 'Кто закрыл',
    fieldOpened: 'Открыт',
    fieldMessages: 'Сообщений',
    fieldFiles: 'Файлы',
    filesSummary: 'сохранено: {saved} · не сохранено: {notSaved}',
    tTitle: 'Тикет #{number} — {server}',
    tMember: 'Участник: {tag} ({id})',
    tSubject: 'Тема: {subject}',
    tOpened: 'Открыт: {date} UTC',
    tClosed: 'Закрыт: {date} UTC, кто закрыл: {tag} ({id})',
    tCount: 'Сообщений: {count} (время в UTC)',
    tCountLimited: 'Сообщений: только последние {count} (tickets.transcriptLimit; время в UTC)',
    tEmbed: 'эмбед',
    tAttachments: 'вложения',
    tRenamed: '{name} (исходное имя: {original})',
    tTooLarge: '{name} (не сохранён: слишком большой, {size})',
    tTooMany: '{name} (не сохранён: в тикете слишком много файлов)',
    tFailed: '{name} (не сохранён: не удалось скачать)',
    tNoLog: '{name} (не сохранён: нет канала лога тикетов)',
    megabytes: '{n} МБ',
    reasonOpen: 'Тикет #{number} от {tag}',
    reasonClose: 'Тикет #{number} закрыт (по запросу {tag})',
    reasonAdd: 'Тикет #{number}: доступ для {target} (по запросу {tag})',
    reasonRemove: 'Тикет #{number}: отозван доступ у {target} (по запросу {tag})',
  },
};

/** Members whose ticket channel is being created right now (one at a time per member). */
const creating = new Set();
/** Ticket channels being closed (between the confirmation and the deletion of the channel). */
const closing = new Set();
/** guildId → panel sync in progress: syncs run one after the other, so a panel is never posted twice. */
const syncing = new Map();
/** guildId → when the staff were last told that the tickets category is full. */
const fullNoticeAt = new Map();
/** 'guildId:userId' → when the member last opened a ticket (entries older than OPEN_COOLDOWN_MS are dropped). */
const lastOpened = new Map();
/** 'guildId:userId' → when the Moderator role was last pinged for one of the member's tickets. */
const lastStaffPing = new Map();
/**
 * Ticket channel id → the copy of its transcript in data/transcripts/ written by an attempt to close it
 * that failed: a retry with the same text reuses that file instead of writing a second one.
 */
const transcriptCopies = new Map();

/**
 * File access of closed tickets, replaceable in tests (e.g. with `t.mock.method(ticketIO, 'download', …)`):
 *  - download(url, { maxBytes, timeoutMs }) → Buffer: a file posted in a ticket, from Discord's CDN;
 *  - transcriptDir() → the folder that keeps a copy of every transcript (data/transcripts).
 */
export const ticketIO = {
  download: downloadFile,
  transcriptDir: () => path.join(PATHS.data, 'transcripts'),
};

/** GET `url` (global fetch) as a Buffer of at most `maxBytes`. Throws on HTTP errors, timeouts and bigger files. */
async function downloadFile(url, { maxBytes, timeoutMs }) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const tooLarge = () => Object.assign(new Error(`larger than ${maxBytes} bytes`), { tooLarge: true });
  if (Number(response.headers.get('content-length')) > maxBytes) throw tooLarge();
  const data = Buffer.from(await response.arrayBuffer());
  if (data.length > maxBytes) throw tooLarge();
  return data;
}

// ----------------------------------------------------------------------------- helpers

const staffLang = (ctx) => ctx.config.staffLanguage ?? 'en';
/** Ticket numbers are shown with four digits: #0001. */
const pad = (number) => String(number).padStart(4, '0');
/** '<@id> `tag`' (the tag is plain text, so it stays readable after the account is gone). */
const userLabel = (user) => `<@${user.id}> \`${String(user.tag).replace(/`/g, 'ˋ')}\``;
/** '2026-12-01 13:45' in UTC ('?' for a missing time, e.g. in a hand-edited data file). */
const utcStamp = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') : '?');
/** Discord timestamp shown in each reader's own time zone: 'f' = date and time, 'R' = "2 hours ago". */
const timestamp = (ms, style) => `<t:${Math.floor(ms / 1000)}:${style}>`;
/** Key of the per-member maps (lastOpened, lastStaffPing). */
const memberKey = (guildId, userId) => `${guildId}:${userId}`;

/** '8 MB' / '8 МБ', '24.3 MB' / '24,3 МБ'. */
function formatSize(bytes, lang) {
  const mb = bytes / (1024 * 1024);
  const n = Number.isInteger(mb) ? String(mb) : mb.toFixed(1);
  return tr(S, lang, 'megabytes', { n: lang === 'ru' ? n.replace('.', ',') : n });
}

/** User text squeezed onto one line of at most `max` characters. */
function oneLine(text, max) {
  return truncate(String(text ?? '').replace(/\s+/g, ' ').trim(), max);
}

/** User text for an embed field: no disguised [links](…), never empty, at most 1024 characters. */
function fieldText(text) {
  return truncate(escapeMaskedLink(String(text ?? '').trim()) || '—', 1024);
}

/** config.tickets with defaults for missing or invalid values. */
function settings(ctx) {
  const t = ctx.config.tickets ?? {};
  const limit = t.transcriptLimit;
  return {
    enabled: t.enabled !== false,
    maxOpen: Number.isInteger(t.maxOpenPerUser) && t.maxOpenPerUser > 0 ? t.maxOpenPerUser : 1,
    pingStaff: Boolean(t.pingStaff),
    // 0 = no transcript file.
    transcriptLimit: Number.isInteger(limit) && limit >= 0 ? Math.min(limit, TRANSCRIPT_MAX) : TRANSCRIPT_DEFAULT,
  };
}

/** '🇬🇧 English', from the language buttons in config.language.buttons. */
function languageName(ctx, lang) {
  const button = ctx.config.language?.buttons?.[lang] ?? {};
  return [button.emoji, button.label || lang.toUpperCase()].filter(Boolean).join(' ');
}

/** The open ticket in channel `channelId`, or null. */
function ticketRecord(ctx, guild, channelId) {
  return ctx.store.guild(guild.id).tickets.open[channelId] ?? null;
}

/** The ticket author and the staff may close a ticket. */
function canClose(ctx, member, record) {
  return member.id === record.userId || ctx.isStaff(member);
}

/** Mark a ticket as closing. False if it already is (a second click, two staff at once…). */
function beginClose(channelId) {
  if (closing.has(channelId)) return false;
  closing.add(channelId);
  return true;
}

/** Forget the entries of a time-stamped Map that are at least `ms` old. */
function prune(map, ms, now) {
  for (const [key, at] of map) if (now - at >= ms) map.delete(key);
}

/** Private answer: a new reply, or an edit of the deferred / updated one. Nothing pings. */
async function answer(interaction, content) {
  const options = { content, components: [], allowedMentions: NO_MENTIONS };
  if (interaction.deferred || interaction.replied) await interaction.editReply(options);
  else await interaction.reply({ ...options, flags: MessageFlags.Ephemeral });
}

/** Run `task` after the previous panel sync of the same guild has finished. */
function serialized(guildId, task) {
  const run = (syncing.get(guildId) ?? Promise.resolve()).catch(() => {}).then(task);
  syncing.set(guildId, run);
  const cleanUp = () => {
    if (syncing.get(guildId) === run) syncing.delete(guildId);
  };
  run.then(cleanUp, cleanUp);
  return run;
}

// ----------------------------------------------------------------------------- panels

function panelPayload(ctx, guild, lang) {
  const vars = { maxFileSize: formatSize(SAVE_FILE_MAX_BYTES, lang) };
  let text = parseEmbedTemplate(render(ctx, guild, readTemplate('tickets-panel', lang) ?? '', { lang, vars }));
  if (!text.title && !text.description) {
    ctx.log.warn(`[tickets] content/templates/tickets-panel.${lang}.md is missing or empty: using a short built-in text.`);
    text = parseEmbedTemplate(tr(S, lang, 'panelFallback'));
  }
  const embed = new EmbedBuilder().setColor(ctx.brandColor());
  if (text.title) embed.setTitle(text.title);
  if (text.description) embed.setDescription(text.description);

  const button = new ButtonBuilder()
    .setCustomId(`${PREFIX}:open:${lang}`)
    .setLabel(tr(S, lang, 'openButton'))
    .setEmoji('📩')
    .setStyle(ButtonStyle.Success);
  return { embeds: [embed], components: [new ActionRowBuilder().addComponents(button)], allowedMentions: NO_MENTIONS };
}

/** Delete a panel posted earlier (tickets turned off, or its channel is no longer in the layout). */
async function removePanel(ctx, guild, key) {
  const g = ctx.store.guild(guild.id);
  const record = g.messages[key];
  if (!record) return;
  const channel = guild.channels.cache.get(record.channelId);
  if (channel?.isTextBased()) {
    await syncMessages(ctx, guild, key, channel, []);
  } else if (guild.available) {
    delete g.messages[key]; // the channel is gone, and its messages with it
    ctx.store.save();
  }
  // (Server not sent by Discord yet: its channels are unknown, not gone. The record stays.)
}

async function syncPanel(ctx, guild, lang, enabled) {
  const key = `${lang}.tickets`;
  const channel = ctx.channel(guild, key);
  if (enabled && channel?.isTextBased()) {
    await syncMessages(ctx, guild, panelRecord(lang), channel, [panelPayload(ctx, guild, lang)]);
    return;
  }
  if (enabled && ctx.plan.channels.some((c) => c.key === key)) {
    ctx.log.warn(`[tickets] No ticket panel for ${lang} in "${guild.name}": the channel ${key} is missing (run /setup).`);
  }
  await removePanel(ctx, guild, panelRecord(lang));
}

async function syncPanels(ctx, guild) {
  const { enabled } = settings(ctx);
  const errors = [];
  for (const lang of LANGS) {
    try {
      await syncPanel(ctx, guild, lang, enabled);
    } catch (err) {
      errors.push(`${lang}: ${err.message}`);
    }
  }
  // Thrown once every language was tried, so that ctx.syncAll() reports it (startup log, /setup report).
  if (errors.length) throw new Error(`ticket panel (${errors.join('; ')})`);
}

// ----------------------------------------------------------------------------- opening a ticket

/**
 * Channel ids of the member's tickets, including those being closed (they count until their channel
 * is deleted). Forgets tickets whose channel no longer exists.
 */
function openTicketsOf(ctx, guild, userId) {
  const open = ctx.store.guild(guild.id).tickets.open;
  const ids = [];
  let changed = false;
  for (const [channelId, record] of Object.entries(open)) {
    if (record?.userId !== userId) continue;
    if (guild.channels.cache.has(channelId) || !guild.available) {
      ids.push(channelId);
    } else {
      delete open[channelId];
      changed = true;
    }
  }
  if (changed) ctx.store.save();
  return ids;
}

/** The refusal when the member already has the maximum number of open tickets, else null. */
function limitMessage(ctx, guild, userId, lang) {
  const open = openTicketsOf(ctx, guild, userId);
  if (open.length < settings(ctx).maxOpen) return null;
  if (open.some((id) => closing.has(id))) return tr(S, lang, 'stillClosing');
  const channels = open.map((id) => `<#${id}>`).join(', ');
  return tr(S, lang, open.length === 1 ? 'limitOne' : 'limitMany', { channels, count: open.length });
}

/** The refusal when the member opened a ticket less than OPEN_COOLDOWN_MS ago (staff: never), else null. */
function cooldownMessage(ctx, member, lang) {
  if (ctx.isStaff(member)) return null;
  prune(lastOpened, OPEN_COOLDOWN_MS, Date.now());
  const at = lastOpened.get(memberKey(member.guild.id, member.id));
  return at === undefined ? null : tr(S, lang, 'cooldown', { when: timestamp(at + OPEN_COOLDOWN_MS, 'R') });
}

/** The refusal for a member who may not open a ticket now (limit, closing, cooldown), else null. */
function refusalFor(ctx, interaction, lang) {
  return limitMessage(ctx, interaction.guild, interaction.user.id, lang) ?? cooldownMessage(ctx, interaction.member, lang);
}

/** True (and remembered) if the Moderator role may be pinged for a ticket of `userId` now. */
function mayPingStaff(guildId, userId) {
  const now = Date.now();
  prune(lastStaffPing, STAFF_PING_COOLDOWN_MS, now);
  const key = memberKey(guildId, userId);
  if (lastStaffPing.has(key)) return false;
  lastStaffPing.set(key, now);
  return true;
}

function ticketModal(lang) {
  const subject = new TextInputBuilder()
    .setCustomId('subject')
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMaxLength(SUBJECT_MAX)
    .setPlaceholder(tr(S, lang, 'subjectPlaceholder'));
  const details = new TextInputBuilder()
    .setCustomId('details')
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(true)
    .setMaxLength(DETAILS_MAX)
    .setPlaceholder(tr(S, lang, 'detailsPlaceholder'));
  return new ModalBuilder()
    .setCustomId(`${PREFIX}:modal:${lang}`)
    .setTitle(tr(S, lang, 'modalTitle'))
    .addLabelComponents(
      new LabelBuilder()
        .setLabel(tr(S, lang, 'subjectLabel'))
        .setDescription(tr(S, lang, 'subjectHint'))
        .setTextInputComponent(subject),
      new LabelBuilder()
        .setLabel(tr(S, lang, 'detailsLabel'))
        .setDescription(tr(S, lang, 'detailsHint'))
        .setTextInputComponent(details),
    );
}

/** 'ticket:open:<lang>' (panel button): show the form, unless the member may not open a ticket now. */
async function onOpenButton(ctx, interaction, lang) {
  const { user } = interaction;
  if (!settings(ctx).enabled) {
    await answer(interaction, tr(S, lang, 'disabled'));
    return;
  }
  if (creating.has(user.id)) {
    await answer(interaction, tr(S, lang, 'busy'));
    return;
  }
  const refusal = refusalFor(ctx, interaction, lang);
  if (refusal) {
    await answer(interaction, refusal);
    return;
  }
  await interaction.showModal(ticketModal(lang));
}

/** Who can see a ticket channel: nobody except the author, the Moderator role and the bot (admins see everything). */
function ticketOverwrites(ctx, guild, userId) {
  const overwrites = [
    { id: guild.roles.everyone.id, type: OverwriteType.Role, deny: ['ViewChannel'] },
    { id: userId, type: OverwriteType.Member, allow: MEMBER_PERMS },
    { id: ctx.client.user.id, type: OverwriteType.Member, allow: BOT_PERMS },
  ];
  const moderator = ctx.role(guild, 'moderator');
  if (moderator) overwrites.push({ id: moderator.id, type: OverwriteType.Role, allow: STAFF_PERMS });
  return overwrites;
}

/** Take the next ticket number. Saved right away, so two tickets opened together never share one. */
function reserveNumber(ctx, g) {
  const number = Number.isInteger(g.tickets.next) && g.tickets.next > 0 ? g.tickets.next : 1;
  g.tickets.next = number + 1;
  ctx.store.save();
  return number;
}

function ticketButtons(lang) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`${PREFIX}:close`)
      .setLabel(tr(S, lang, 'closeButton'))
      .setEmoji('🔒')
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId(`${PREFIX}:claim`)
      .setLabel(tr(S, lang, 'claimButton'))
      .setEmoji('🙋')
      .setStyle(ButtonStyle.Secondary),
  );
}

/** First message of a ticket, in the ticket's language. */
function introEmbed(ctx, user, record, details) {
  const { lang } = record;
  return new EmbedBuilder()
    .setColor(ctx.brandColor())
    .setAuthor({ name: user.tag, iconURL: user.displayAvatarURL() })
    .setTitle(tr(S, lang, 'introTitle', { number: pad(record.number) }))
    .setDescription(tr(S, lang, 'introText', { user: `<@${user.id}>`, size: formatSize(SAVE_FILE_MAX_BYTES, lang) }))
    .addFields(
      { name: tr(S, lang, 'fieldSubject'), value: fieldText(record.subject) },
      { name: tr(S, lang, 'fieldDetails'), value: fieldText(details) },
      { name: tr(S, lang, 'fieldLanguage'), value: languageName(ctx, lang), inline: true },
    )
    .setTimestamp(record.createdAt);
}

function openedLogEmbed(ctx, user, record, channel) {
  const lang = staffLang(ctx);
  return new EmbedBuilder()
    .setColor(ctx.brandColor())
    .setTitle(tr(S, lang, 'logOpened', { number: pad(record.number) }))
    .addFields(
      { name: tr(S, lang, 'fieldMember'), value: userLabel(user), inline: true },
      { name: tr(S, lang, 'fieldChannel'), value: `<#${channel.id}>`, inline: true },
      { name: tr(S, lang, 'fieldLanguage'), value: languageName(ctx, record.lang), inline: true },
      { name: tr(S, lang, 'fieldSubject'), value: fieldText(record.subject) },
    )
    .setTimestamp(record.createdAt);
}

/** Tell the staff (at most every FULL_NOTICE_MS) that no ticket can be opened until some are closed. */
async function noticeCategoryFull(ctx, guild) {
  ctx.log.warn(`[tickets] The tickets category in "${guild.name}" is full (Discord allows 50 channels per category).`);
  const now = Date.now();
  if (now - (fullNoticeAt.get(guild.id) ?? 0) < FULL_NOTICE_MS) return;
  fullNoticeAt.set(guild.id, now);
  await sendLog(ctx, guild, 'ticketlog', { content: tr(S, staffLang(ctx), 'logCategoryFull') });
}

/**
 * Create the ticket channel of `interaction.user`, post its first message and log it.
 * @returns {Promise<{ channel?: import('discord.js').TextChannel, problem?: 'createFailed'|'categoryFull' }>}
 *   `problem` (a key of S) when Discord refused to create the channel
 */
async function openTicket(ctx, interaction, { category, lang, subject, details }) {
  const { guild, user } = interaction;
  const g = ctx.store.guild(guild.id);
  const number = reserveNumber(ctx, g);

  let channel;
  try {
    channel = await guild.channels.create({
      name: `ticket-${pad(number)}-${toChannelSlug(user.username, 20, 'user')}`,
      type: ChannelType.GuildText,
      parent: category.id,
      topic: tr(S, lang, 'topic', { number: pad(number), tag: user.tag, id: user.id }),
      permissionOverwrites: ticketOverwrites(ctx, guild, user.id),
      reason: tr(S, staffLang(ctx), 'reasonOpen', { number: pad(number), tag: user.tag }),
    });
  } catch (err) {
    // Give the number back, unless another ticket has taken the next one meanwhile.
    if (g.tickets.next === number + 1) {
      g.tickets.next = number;
      ctx.store.save();
    }
    if (isCategoryFull(err)) {
      await noticeCategoryFull(ctx, guild);
      return { problem: 'categoryFull' };
    }
    if (!CREATE_ERRORS.has(discordCode(err))) throw err;
    ctx.log.warn(`[tickets] Could not create a ticket channel in "${guild.name}": ${err.message}`);
    return { problem: 'createFailed' };
  }

  const record = { userId: user.id, number, lang, createdAt: Date.now(), subject };
  g.tickets.open[channel.id] = record;
  ctx.store.save();
  lastOpened.set(memberKey(guild.id, user.id), Date.now());

  const role = settings(ctx).pingStaff ? ctx.role(guild, 'moderator') : null;
  const moderator = role && mayPingStaff(guild.id, user.id) ? role : null;
  try {
    await channel.send({
      content: moderator ? `<@${user.id}> <@&${moderator.id}>` : `<@${user.id}>`,
      embeds: [introEmbed(ctx, user, record, details)],
      components: [ticketButtons(lang)],
      allowedMentions: { users: [user.id], roles: moderator ? [moderator.id] : [] },
    });
  } catch (err) {
    // The ticket still works (and /ticket close too): still send the member there.
    ctx.log.error(`[tickets] Could not post the first message of ticket #${pad(number)} in "${guild.name}":`, err);
  }

  await sendLog(ctx, guild, 'ticketlog', { embeds: [openedLogEmbed(ctx, user, record, channel)] });
  return { channel };
}

/** 'ticket:modal:<lang>' (form sent): create the ticket. */
async function onModalSubmit(ctx, interaction, lang) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const { guild, user } = interaction;
  // Checked again: things may have changed while the form was open.
  if (!settings(ctx).enabled) {
    await answer(interaction, tr(S, lang, 'disabled'));
    return;
  }
  if (creating.has(user.id)) {
    await answer(interaction, tr(S, lang, 'busy'));
    return;
  }
  const refusal = refusalFor(ctx, interaction, lang);
  if (refusal) {
    await answer(interaction, refusal);
    return;
  }
  const category = ctx.category(guild, 'tickets');
  if (category?.type !== ChannelType.GuildCategory) {
    await answer(interaction, tr(COMMON, lang, 'notSetUp'));
    return;
  }

  const subject = oneLine(interaction.fields.getTextInputValue('subject'), SUBJECT_MAX);
  const details = interaction.fields.getTextInputValue('details').trim();
  creating.add(user.id);
  try {
    const { channel, problem } = await openTicket(ctx, interaction, { category, lang, subject, details });
    await answer(interaction, channel ? tr(S, lang, 'created', { channel: `<#${channel.id}>` }) : tr(S, lang, problem));
  } finally {
    creating.delete(user.id);
  }
}

// ----------------------------------------------------------------------------- claiming

/** 'ticket:claim': a staff member takes the ticket ("Claimed by" on the first message). */
async function onClaim(ctx, interaction) {
  const lang = ctx.interactionLang(interaction);
  const { guild, channelId, member } = interaction;
  const record = ticketRecord(ctx, guild, channelId);
  const channel = guild.channels.cache.get(channelId);
  if (!record || !channel?.isTextBased()) {
    await answer(interaction, tr(S, lang, 'notTicket'));
    return;
  }
  if (!ctx.isStaff(member)) {
    await answer(interaction, tr(COMMON, lang, 'noPermission'));
    return;
  }
  if (record.claimedBy === member.id) {
    await answer(interaction, tr(S, lang, 'alreadyClaimed'));
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  // The button sits on the first message: add the field there, or replace an earlier claim.
  const embed = EmbedBuilder.from(interaction.message.embeds[0] ?? {});
  const field = { name: tr(S, record.lang, 'fieldClaimedBy'), value: `<@${member.id}>`, inline: true };
  const index = (embed.data.fields ?? []).findIndex((f) => f.name === field.name);
  if (index === -1) embed.addFields(field);
  else embed.spliceFields(index, 1, field);
  await interaction.message.edit({ embeds: [embed] });

  record.claimedBy = member.id;
  ctx.store.save();
  await channel.send({
    content: tr(S, record.lang, 'claimedNotice', { staff: `<@${member.id}>` }),
    allowedMentions: NO_MENTIONS,
  });
  await answer(interaction, tr(S, lang, 'claimed'));
}

// ----------------------------------------------------------------------------- closing

/**
 * The last `limit` messages of `channel`, oldest first.
 * @returns {Promise<{ messages: import('discord.js').Message[], more: boolean }>}
 *   more = the limit was reached, so older messages may be missing
 */
async function fetchHistory(channel, limit) {
  const messages = [];
  let before;
  while (messages.length < limit) {
    const want = Math.min(100, limit - messages.length);
    const batch = await channel.messages.fetch({ limit: want, before, cache: false });
    messages.push(...batch.values());
    if (batch.size < want) return { messages: sortOldestFirst(messages), more: false };
    before = batch.reduce((oldest, m) => (BigInt(m.id) < BigInt(oldest) ? m.id : oldest), batch.firstKey());
  }
  return { messages: sortOldestFirst(messages), more: true };
}

function sortOldestFirst(messages) {
  return messages.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
}

/**
 * The name a saved file gets in the ticket log: '03-clip.mp4' (numbered in the order the files were
 * posted, so two 'image.png' stay apart; plain ASCII). A 'SPOILER_' prefix stays in front, so the
 * file stays hidden behind a spoiler there too.
 */
function savedFileName(index, original) {
  let name = String(original || 'file');
  const spoiler = /^SPOILER_/i.test(name);
  if (spoiler) name = name.slice('SPOILER_'.length);
  const ext = path.extname(name).replace(/[^\w.]/g, '').slice(0, 12);
  const stem =
    path
      .basename(name, path.extname(name))
      .replace(/[^\w-]+/g, '_')
      .replace(/^[_-]+|[_-]+$/g, '')
      .slice(0, 60) || 'file';
  const prefix = `${String(index).padStart(2, '0')}-`;
  return { name: `${spoiler ? 'SPOILER_' : ''}${prefix}${stem}${ext}`, renamed: `${stem}${ext}` !== name };
}

/**
 * Download the files posted in the ticket so they can be re-posted to the ticket log: Discord
 * deletes them with the channel (and their links expire anyway). Files over SAVE_FILE_MAX_BYTES,
 * those past SAVE_MAX_FILES / SAVE_MAX_TOTAL_BYTES / DOWNLOAD_BUDGET_MS and failed downloads are
 * only named in the transcript. With `keep` false (there is no ticket-log channel to post them to)
 * nothing is downloaded and every file is named "not saved". Never throws.
 * @returns {Promise<{ notes: Map<string, string>, files: { name: string, data: Buffer }[], notSaved: number }>}
 *   notes: attachment id → how the transcript names it (in `lang`)
 */
async function saveAttachments(ctx, messages, { lang, number, keep = true }) {
  const notes = new Map();
  const files = [];
  let total = 0;
  let notSaved = 0;
  let index = 0;
  const deadline = Date.now() + DOWNLOAD_BUDGET_MS;
  for (const message of messages) {
    for (const attachment of message.attachments.values()) {
      index++;
      const rawName = String(attachment.name || 'file');
      const original = oneLine(rawName, 100);
      let size = formatSize(Number(attachment.size) || 0, lang);
      let problem = 'tFailed';
      const bytes = Number(attachment.size) || 0;
      if (!keep) problem = 'tNoLog';
      else if (bytes > SAVE_FILE_MAX_BYTES) problem = 'tTooLarge';
      else if (files.length >= SAVE_MAX_FILES || total + bytes > SAVE_MAX_TOTAL_BYTES) problem = 'tTooMany';
      else if (Date.now() < deadline) {
        try {
          const data = await ticketIO.download(attachment.url, {
            maxBytes: SAVE_FILE_MAX_BYTES,
            timeoutMs: Math.max(1, Math.min(DOWNLOAD_TIMEOUT_MS, deadline - Date.now())),
          });
          const { name, renamed } = savedFileName(index, rawName);
          files.push({ name, data });
          total += data.length;
          notes.set(attachment.id, renamed ? tr(S, lang, 'tRenamed', { name, original }) : name);
          continue;
        } catch (err) {
          if (err?.tooLarge) {
            // Bigger than Discord said: its real size is unknown, only that it is over the limit.
            problem = 'tTooLarge';
            size = `> ${formatSize(SAVE_FILE_MAX_BYTES, lang)}`;
          }
          ctx.log.warn(`[tickets] Could not download "${original}" from ticket #${number}: ${err?.message ?? err}`);
        }
      }
      notSaved++;
      notes.set(attachment.id, tr(S, lang, problem, { name: original, size }));
    }
  }
  return { notes, files, notSaved };
}

/** One message of the transcript: "[2026-12-01 13:45] tag: text [attachments: …]", or null if empty. */
function transcriptLine(message, lang, notes) {
  const parts = [];
  if (message.content) parts.push(message.content);
  for (const embed of message.embeds) {
    const text = [embed.title, embed.description, ...embed.fields.map((f) => `${f.name}: ${f.value}`)]
      .filter(Boolean)
      .join(' | ');
    if (text) parts.push(`[${tr(S, lang, 'tEmbed')}: ${text}]`);
  }
  if (message.attachments.size) {
    const names = message.attachments.map((a) => notes.get(a.id) ?? oneLine(a.name || 'file', 100));
    parts.push(`[${tr(S, lang, 'tAttachments')}: ${names.join(', ')}]`);
  }
  if (!parts.length) return null; // e.g. "pinned a message" system messages
  // Continuation lines are indented, so that every message still starts with its time.
  const text = parts.join(' ').replace(/\n/g, '\n    ');
  return `[${utcStamp(message.createdTimestamp)}] ${message.author?.tag ?? '?'}: ${text}`;
}

function transcriptText(ctx, guild, record, { owner, closer, lines, more }) {
  const lang = staffLang(ctx);
  return [
    tr(S, lang, 'tTitle', { number: pad(record.number), server: guild.name }),
    tr(S, lang, 'tMember', { tag: owner?.tag ?? record.userId, id: record.userId }),
    tr(S, lang, 'tSubject', { subject: record.subject }),
    tr(S, lang, 'tOpened', { date: utcStamp(record.createdAt) }),
    tr(S, lang, 'tClosed', { date: utcStamp(Date.now()), tag: closer.tag, id: closer.id }),
    tr(S, lang, more ? 'tCountLimited' : 'tCount', { count: lines.length }),
    '='.repeat(60),
    ...lines,
    '',
  ].join('\n');
}

/**
 * The transcript as .txt files: 'ticket-0001.txt', or 'ticket-0001-part1.txt', '-part2.txt' … of at
 * most UPLOAD_BATCH_BYTES each when it is longer (the first one goes with the summary).
 */
function transcriptFiles(text, number) {
  const whole = Buffer.from(text, 'utf8');
  if (whole.length <= UPLOAD_BATCH_BYTES) return [{ name: `ticket-${number}.txt`, data: whole }];
  const parts = [];
  let lines = [];
  let bytes = 0;
  for (const line of text.split('\n')) {
    const size = Buffer.byteLength(line, 'utf8') + 1;
    if (lines.length && bytes + size > UPLOAD_BATCH_BYTES) {
      parts.push(lines.join('\n'));
      lines = [];
      bytes = 0;
    }
    lines.push(line);
    bytes += size;
  }
  if (lines.length) parts.push(lines.join('\n'));
  return parts.map((part, i) => ({ name: `ticket-${number}-part${i + 1}.txt`, data: Buffer.from(part, 'utf8') }));
}

/**
 * Keep a copy of the transcript in data/transcripts/ ('ticket-0001_2026-12-01_13-45-12.txt', never
 * overwriting an older one): it survives even if somebody deletes the ticket-log message. Never throws.
 * @returns {Promise<string|null>} the file written
 */
async function saveTranscriptCopy(ctx, number, text) {
  let dir = '?';
  try {
    dir = ticketIO.transcriptDir();
    await fs.mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().slice(0, 19).replace('T', '_').replace(/:/g, '-');
    for (let n = 1; ; n++) {
      const file = path.join(dir, `ticket-${number}_${stamp}${n > 1 ? `_${n}` : ''}.txt`);
      try {
        await fs.writeFile(file, text, { encoding: 'utf8', flag: 'wx' });
        return file;
      } catch (err) {
        if (err.code !== 'EEXIST' || n >= 100) throw err;
      }
    }
  } catch (err) {
    ctx.log.warn(`[tickets] Could not save a copy of the transcript of ticket #${number} in ${dir}: ${err.message}`);
    return null;
  }
}

/**
 * saveTranscriptCopy(), unless an earlier attempt to close the same ticket (since the bot started)
 * wrote a copy with exactly this text: that file is the copy then, and no second one is written.
 * @returns {Promise<string|null>} the copy (null: none could be written)
 */
async function keepTranscriptCopy(ctx, channelId, number, text) {
  const earlier = transcriptCopies.get(channelId);
  if (earlier && (await fs.readFile(earlier, 'utf8').catch(() => null)) === text) return earlier;
  const file = await saveTranscriptCopy(ctx, number, text);
  if (file) transcriptCopies.set(channelId, file);
  return file;
}

/**
 * Files grouped into ticket-log messages, in order: at most UPLOAD_MAX_FILES and UPLOAD_BATCH_BYTES
 * each; a file bigger than UPLOAD_BATCH_BYTES goes alone.
 */
function packUploads(files) {
  const batches = [];
  let current = [];
  let bytes = 0;
  for (const file of files) {
    if (current.length && (current.length >= UPLOAD_MAX_FILES || bytes + file.data.length > UPLOAD_BATCH_BYTES)) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(file);
    bytes += file.data.length;
  }
  if (current.length) batches.push(current);
  return batches;
}

/** The ticket-log channel, or null if the server has none (not in the layout, or deleted). */
function ticketLogChannel(ctx, guild) {
  const channel = ctx.channel(guild, 'staff.ticketlog');
  return channel?.isTextBased() ? channel : null;
}

const toAttachment = (file) => new AttachmentBuilder(file.data, { name: file.name });

/**
 * Nonce of a ticket-log message posted when the ticket in `channelId` is closed (`part`: 1 = the
 * summary, 2… = the files, 'n' = the note), the same in every attempt to close that ticket. Sent with
 * enforceNonce: Discord then answers with the message it already has instead of posting it again.
 * An upload that outlives the REST timeout may have arrived all the same — and discord.js sends it
 * again, and so may the staff by closing the ticket again — so this keeps the summary from appearing
 * twice. At most 25 characters (Discord's limit).
 */
function logNonce(channelId, part) {
  const id = /^\d+$/.test(channelId) ? BigInt(channelId).toString(36) : String(channelId).slice(-16);
  return `t${id}.${part}`;
}

/** The note naming the files that could not be uploaded: as many as fit in one message, then "… and 3 more". */
function failedUploadsNote(lang, number, names) {
  const note = (shown) =>
    tr(S, lang, 'logFilesFailed', { number, files: names.slice(0, shown).map((name) => `\`${name}\``).join(', ') }) +
    (shown < names.length ? tr(S, lang, 'logFilesMore', { count: names.length - shown }) : '');
  let shown = names.length;
  while (shown > 1 && note(shown).length > MESSAGE_MAX) shown--;
  return note(shown);
}

/**
 * After the summary: the files that did not go with it (transcript parts after the first, then the
 * saved attachments) as "📎 Ticket #0001: files, part 2 of 3" messages (packUploads). Best effort —
 * the ticket is closed already: a message that fails does not stop the others, and afterwards the
 * files that could not be uploaded are named in one note in the ticket log and in the console.
 * @param {string} channelId the ticket's channel (for the nonces)
 */
async function postFiles(ctx, guild, channelId, number, files) {
  const lang = staffLang(ctx);
  const batches = packUploads(files);
  const failed = [];
  for (const [i, batch] of batches.entries()) {
    const part = i + 2; // part 1: the summary with the transcript
    const sent = await sendLog(ctx, guild, 'ticketlog', {
      content: tr(S, lang, 'logFiles', { number, part, parts: batches.length + 1 }),
      files: batch.map(toAttachment),
      nonce: logNonce(channelId, part),
      enforceNonce: true,
    });
    if (!sent) failed.push(...batch.map((f) => f.name));
  }
  if (!failed.length) return;
  ctx.log.warn(
    `[tickets] Ticket #${number} in "${guild.name}": ${failed.length} of ${files.length} file(s) could not be ` +
      `uploaded to the ticket log: ${failed.join(', ')}`,
  );
  await sendLog(ctx, guild, 'ticketlog', {
    content: failedUploadsNote(lang, number, failed),
    nonce: logNonce(channelId, 'n'),
    enforceNonce: true,
  });
}

/** Summary in the ticket log. `count` = messages in the transcript (null: no transcript). */
function closedLogEmbed(ctx, record, { owner, closer, count, more, saved, notSaved }) {
  const lang = staffLang(ctx);
  const embed = new EmbedBuilder()
    .setColor(CLOSED_COLOR)
    .setTitle(tr(S, lang, 'logClosed', { number: pad(record.number) }))
    .addFields(
      { name: tr(S, lang, 'fieldMember'), value: owner ? userLabel(owner) : `<@${record.userId}>`, inline: true },
      { name: tr(S, lang, 'fieldClosedBy'), value: userLabel(closer), inline: true },
    )
    .setTimestamp();
  if (record.claimedBy) {
    embed.addFields({ name: tr(S, lang, 'fieldClaimedBy'), value: `<@${record.claimedBy}>`, inline: true });
  }
  const opened = Number.isFinite(record.createdAt)
    ? `${timestamp(record.createdAt, 'f')} (${timestamp(record.createdAt, 'R')})`
    : '—';
  embed.addFields(
    { name: tr(S, lang, 'fieldOpened'), value: opened, inline: true },
    { name: tr(S, lang, 'fieldMessages'), value: count === null ? '—' : `${count}${more ? '+' : ''}`, inline: true },
  );
  if (saved + notSaved > 0) {
    embed.addFields({ name: tr(S, lang, 'fieldFiles'), value: tr(S, lang, 'filesSummary', { saved, notSaved }), inline: true });
  }
  return embed.addFields({ name: tr(S, lang, 'fieldSubject'), value: fieldText(record.subject) });
}

/** Delete a closed ticket's channel and forget the ticket. Never throws. */
async function deleteTicketChannel(ctx, guild, channelId, reason) {
  const g = ctx.store.guild(guild.id);
  const channel = guild.channels.cache.get(channelId);
  if (!channel && !guild.available) {
    // Discord has not sent the server (outage): the channel is unknown, not gone. Keep the ticket.
    closing.delete(channelId);
    return;
  }
  try {
    if (channel) await channel.delete(reason);
  } catch (err) {
    if (discordCode(err) !== RESTJSONErrorCodes.UnknownChannel) {
      ctx.log.warn(`[tickets] Could not delete the ticket channel #${channel.name} in "${guild.name}": ${err.message}`);
      await channel
        .send({ content: tr(S, staffLang(ctx), 'deleteFailed'), allowedMentions: NO_MENTIONS })
        .catch(() => {});
    }
  } finally {
    closing.delete(channelId);
    if (g.tickets.open[channelId]) {
      delete g.tickets.open[channelId];
      ctx.store.save();
    }
  }
}

/**
 * Close a ticket. With a transcript (tickets.transcriptLimit > 0) the conversation is saved first: a
 * copy in data/transcripts/, then ONE ticket-log message with the summary and the transcript (its
 * first part when it is long), never the attachments, so that it is small enough for a slow
 * connection. That message decides: if the ticket log refuses it, nothing else is posted or deleted
 * (the ticket stays open, its channel says why, and false is returned), so a later attempt never
 * finds a summary posted already. Once it is in, the ticket is closed — a notice in the channel, the
 * channel deleted CLOSE_DELAY_MS later, a DM to the author if someone else closed it — and the files
 * follow, best effort (postFiles). Without a ticket-log channel at all, the local copy is the record:
 * the ticket is closed all the same, unless that copy could not be written either.
 * The caller has marked the channel with beginClose().
 * @param {object} ctx
 * @param {import('discord.js').TextChannel} channel
 * @param {object} record g.tickets.open[channel.id]
 * @param {import('discord.js').User} closer
 * @returns {Promise<boolean>} true if the ticket was closed
 */
async function closeTicket(ctx, channel, record, closer) {
  const { guild } = channel;
  const number = pad(record.number);
  const lang = staffLang(ctx);
  const owner = await ctx.client.users.fetch(record.userId).catch(() => null);

  const { transcriptLimit } = settings(ctx);
  const summary = { owner, closer, count: null, more: false, saved: 0, notSaved: 0 };
  let transcript = [];
  let files = [];
  let copy = null;
  if (transcriptLimit > 0) {
    const history = await fetchHistory(channel, transcriptLimit);
    // The files are kept by re-posting them to the ticket log: without one, they are not downloaded.
    const keep = Boolean(ticketLogChannel(ctx, guild));
    const attachments = await saveAttachments(ctx, history.messages, { lang, number, keep });
    const lines = history.messages.map((m) => transcriptLine(m, lang, attachments.notes)).filter(Boolean);
    const text = transcriptText(ctx, guild, record, { owner, closer, lines, more: history.more });
    copy = await keepTranscriptCopy(ctx, channel.id, number, text);
    transcript = transcriptFiles(text, number);
    files = attachments.files;
    Object.assign(summary, {
      count: lines.length,
      more: history.more,
      saved: attachments.files.length,
      notSaved: attachments.notSaved,
    });
  }

  // The message that decides. (Checked and sent in one go: sendLog looks the channel up before it awaits.)
  const hasLog = Boolean(ticketLogChannel(ctx, guild));
  const logged = hasLog
    ? await sendLog(ctx, guild, 'ticketlog', {
        embeds: [closedLogEmbed(ctx, record, summary)],
        files: transcript.slice(0, 1).map(toAttachment),
        nonce: logNonce(channel.id, 1),
        enforceNonce: true,
      })
    : null;
  if (!logged && transcriptLimit > 0 && (hasLog || !copy)) {
    // The conversation would be lost for good: keep the ticket and say why.
    closing.delete(channel.id);
    ctx.log.warn(
      `[tickets] Ticket #${number} in "${guild.name}" was NOT closed: ` +
        (hasLog
          ? 'its transcript could not be posted to the ticket log.'
          : 'there is no ticket-log channel (staff.ticketlog), and the copy of its transcript could not be saved either.'),
    );
    await channel
      .send({ content: tr(S, record.lang, 'notClosed'), allowedMentions: NO_MENTIONS })
      .catch((err) => ctx.log.warn(`[tickets] Could not post to ticket #${number}: ${err.message}`));
    return false;
  }
  if (!logged && transcriptLimit > 0) {
    ctx.log.warn(
      `[tickets] Ticket #${number} in "${guild.name}" was closed without a ticket log (there is no staff.ticketlog ` +
        `channel; /setup creates it when config/layout.js has one). Its transcript is only in ${copy}` +
        (summary.saved + summary.notSaved > 0 ? '; the files posted in the ticket were not kept.' : '.'),
    );
  } else if (!logged) {
    ctx.log.warn(`[tickets] Ticket #${number} in "${guild.name}" was closed, but nothing could be posted to the ticket log.`);
  }
  transcriptCopies.delete(channel.id);

  await channel
    .send({
      content: tr(S, record.lang, 'closedNotice', { user: `<@${closer.id}>`, seconds: CLOSE_DELAY_MS / 1000 }),
      allowedMentions: NO_MENTIONS,
    })
    .catch((err) => ctx.log.warn(`[tickets] Could not announce the closing of ticket #${number}: ${err.message}`));

  const reason = tr(S, lang, 'reasonClose', { number, tag: closer.tag });
  setTimeout(() => {
    deleteTicketChannel(ctx, guild, channel.id, reason).catch((err) => ctx.log.error('[tickets] Delete failed:', err));
  }, CLOSE_DELAY_MS).unref();

  if (owner && owner.id !== closer.id) {
    await safeDM(owner, {
      content: tr(S, record.lang, 'dmClosed', { number, server: guild.name }),
      allowedMentions: NO_MENTIONS,
    });
  }

  // The files are held in memory, so the channel may go meanwhile. Whatever happens to them, the ticket is closed.
  if (logged) {
    await postFiles(ctx, guild, channel.id, number, [...transcript.slice(1), ...files]).catch((err) =>
      ctx.log.error(`[tickets] Posting the files of ticket #${number} failed:`, err),
    );
  }
  return true;
}

/** Close the ticket now (the caller checked who may), answering `interaction` with the outcome. */
async function closeNow(ctx, interaction, channel, record, lang, acknowledge) {
  if (!beginClose(channel.id)) {
    await acknowledge('alreadyClosing');
    return;
  }
  try {
    await acknowledge('closing');
    if (!(await closeTicket(ctx, channel, record, interaction.user))) await answer(interaction, tr(S, lang, 'notClosed'));
  } catch (err) {
    closing.delete(channel.id); // let them try again
    throw err;
  }
}

/** The private "Close this ticket?" question with its confirmation button. */
function closeConfirmation(ctx, lang, channelId) {
  const confirm = new ButtonBuilder()
    .setCustomId(`${PREFIX}:confirmclose:${channelId}`)
    .setLabel(tr(S, lang, 'confirmButton'))
    .setEmoji('🔒')
    .setStyle(ButtonStyle.Danger);
  const key = settings(ctx).transcriptLimit > 0 ? 'closeConfirm' : 'closeConfirmNoCopy';
  return {
    content: tr(S, lang, key, { size: formatSize(SAVE_FILE_MAX_BYTES, lang) }),
    components: [new ActionRowBuilder().addComponents(confirm)],
    flags: MessageFlags.Ephemeral,
    allowedMentions: NO_MENTIONS,
  };
}

/** 'ticket:close': ask for confirmation (privately). */
async function onCloseButton(ctx, interaction) {
  const lang = ctx.interactionLang(interaction);
  const { guild, channelId, member } = interaction;
  const record = ticketRecord(ctx, guild, channelId);
  if (!record) {
    await answer(interaction, tr(S, lang, 'notTicket'));
    return;
  }
  if (!canClose(ctx, member, record)) {
    await answer(interaction, tr(S, lang, 'notOwnerOrStaff'));
    return;
  }
  if (closing.has(channelId)) {
    await answer(interaction, tr(S, lang, 'alreadyClosing'));
    return;
  }
  await interaction.reply(closeConfirmation(ctx, lang, channelId));
}

/** 'ticket:confirmclose:<channelId>' (button of the private confirmation): close the ticket. */
async function onConfirmClose(ctx, interaction, channelId) {
  const lang = ctx.interactionLang(interaction);
  const { guild, member } = interaction;
  // The confirmation is replaced by the outcome, so its button cannot be pressed twice.
  const replaceWith = (key) =>
    interaction.update({ content: tr(S, lang, key), components: [], allowedMentions: NO_MENTIONS });
  if (channelId !== interaction.channelId) {
    await replaceWith('wrongTicket');
    return;
  }
  const record = ticketRecord(ctx, guild, channelId);
  const channel = guild.channels.cache.get(channelId);
  if (!record || !channel?.isTextBased()) {
    await replaceWith('notTicket');
    return;
  }
  if (!canClose(ctx, member, record)) {
    await replaceWith('notOwnerOrStaff');
    return;
  }
  await closeNow(ctx, interaction, channel, record, lang, replaceWith);
}

// ----------------------------------------------------------------------------- /ticket

async function addToTicket(ctx, interaction, channel, record, lang) {
  const user = interaction.options.getUser('user', true);
  const member = interaction.options.getMember('user');
  const mention = `<@${user.id}>`;
  if (!member) {
    await answer(interaction, tr(S, lang, 'notInGuild'));
    return;
  }
  if (channel.permissionsFor(member).has(PermissionFlagsBits.ViewChannel)) {
    await answer(interaction, tr(S, lang, 'alreadyIn', { user: mention }));
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const reason = tr(S, staffLang(ctx), 'reasonAdd', {
    number: pad(record.number),
    target: user.tag,
    tag: interaction.user.tag,
  });
  try {
    await channel.permissionOverwrites.edit(user.id, Object.fromEntries(MEMBER_PERMS.map((p) => [p, true])), {
      type: OverwriteType.Member,
      reason,
    });
  } catch (err) {
    if (!PERMISSION_ERRORS.has(discordCode(err))) throw err;
    await answer(interaction, tr(S, lang, 'botNoPermission'));
    return;
  }
  // Pinged, so that they find the ticket.
  await channel.send({ content: tr(S, record.lang, 'added', { user: mention }), allowedMentions: { users: [user.id] } });
  await answer(interaction, tr(S, lang, 'added', { user: mention }));
}

async function removeFromTicket(ctx, interaction, channel, record, lang) {
  const user = interaction.options.getUser('user', true);
  const mention = `<@${user.id}>`;
  if (user.id === record.userId) {
    await answer(interaction, tr(S, lang, 'cannotRemoveOwner'));
    return;
  }
  if (user.id === ctx.client.user.id) {
    await answer(interaction, tr(COMMON, lang, 'hierarchy_bot'));
    return;
  }
  if (channel.permissionOverwrites.cache.get(user.id)?.type !== OverwriteType.Member) {
    await answer(interaction, tr(S, lang, 'notAdded', { user: mention }));
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    await channel.permissionOverwrites.delete(
      user.id,
      tr(S, staffLang(ctx), 'reasonRemove', { number: pad(record.number), target: user.tag, tag: interaction.user.tag }),
    );
  } catch (err) {
    if (!PERMISSION_ERRORS.has(discordCode(err))) throw err;
    await answer(interaction, tr(S, lang, 'botNoPermission'));
    return;
  }
  await channel.send({ content: tr(S, record.lang, 'removed', { user: mention }), allowedMentions: NO_MENTIONS });
  await answer(interaction, tr(S, lang, 'removed', { user: mention }));
}

/** /ticket add|remove|close — only inside a ticket channel. */
async function onTicketCommand(ctx, interaction) {
  const lang = ctx.interactionLang(interaction);
  const { guild, channelId, member } = interaction;
  const sub = interaction.options.getSubcommand();
  const record = ticketRecord(ctx, guild, channelId);
  const channel = guild.channels.cache.get(channelId);
  if (!record || !channel?.isTextBased()) {
    await answer(interaction, tr(S, lang, 'notTicket'));
    return;
  }

  if (sub === 'close') {
    if (!canClose(ctx, member, record)) {
      await answer(interaction, tr(S, lang, 'notOwnerOrStaff'));
      return;
    }
    if (closing.has(channelId)) {
      await answer(interaction, tr(S, lang, 'alreadyClosing'));
      return;
    }
    // The staff close at once; the author confirms first, as with the button.
    if (!ctx.isStaff(member)) {
      await interaction.reply(closeConfirmation(ctx, lang, channelId));
      return;
    }
    await closeNow(ctx, interaction, channel, record, lang, (key) => answer(interaction, tr(S, lang, key)));
    return;
  }

  // add / remove: staff only (the command is visible to everyone, so that authors can close).
  if (!ctx.isStaff(member)) {
    await answer(interaction, tr(COMMON, lang, 'noPermission'));
    return;
  }
  if (sub === 'add') await addToTicket(ctx, interaction, channel, record, lang);
  else await removeFromTicket(ctx, interaction, channel, record, lang);
}

// ----------------------------------------------------------------------------- module

async function onComponent(ctx, interaction) {
  const [, action, arg] = interaction.customId.split(':');
  // Panel buttons and forms carry the language of their panel.
  const panelLang = LANGS.includes(arg) ? arg : ctx.interactionLang(interaction);
  if (action === 'open' && interaction.isButton()) await onOpenButton(ctx, interaction, panelLang);
  else if (action === 'modal' && interaction.isModalSubmit()) await onModalSubmit(ctx, interaction, panelLang);
  else if (action === 'claim' && interaction.isButton()) await onClaim(ctx, interaction);
  else if (action === 'close' && interaction.isButton()) await onCloseButton(ctx, interaction);
  else if (action === 'confirmclose' && interaction.isButton()) await onConfirmClose(ctx, interaction, arg);
  else await answer(interaction, tr(COMMON, ctx.interactionLang(interaction), 'error'));
}

const command = new SlashCommandBuilder()
  .setName('ticket')
  .setDescription('Manage the ticket you are in')
  .setDescriptionLocalizations({ ru: 'Управление тикетом, в канале которого вы находитесь' })
  .setContexts(InteractionContextType.Guild)
  .addSubcommand((sub) =>
    sub
      .setName('add')
      .setDescription('Staff: give a member access to this ticket')
      .setDescriptionLocalizations({ ru: 'Для администрации: дать участнику доступ к этому тикету' })
      .addUserOption((option) =>
        option
          .setName('user')
          .setDescription('The member to add')
          .setDescriptionLocalizations({ ru: 'Кого добавить' })
          .setRequired(true),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('remove')
      .setDescription("Staff: take a member's access to this ticket away")
      .setDescriptionLocalizations({ ru: 'Для администрации: забрать у участника доступ к этому тикету' })
      .addUserOption((option) =>
        option
          .setName('user')
          .setDescription('The member to remove')
          .setDescriptionLocalizations({ ru: 'Кого убрать' })
          .setRequired(true),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('close')
      .setDescription('Close this ticket and save a transcript (ticket author or staff)')
      .setDescriptionLocalizations({ ru: 'Закрыть этот тикет и сохранить копию переписки (автор тикета или администрация)' }),
  );

export default {
  name: 'tickets',
  // Everyone sees /ticket (authors may close their ticket); add/remove are checked at run time.
  commands: [command],
  handlers: { ticket: onTicketCommand },
  components: { [PREFIX]: onComponent },

  init(ctx) {
    // A ticket channel deleted by hand: forget the ticket (and note it in the ticket log).
    ctx.client.on(Events.ChannelDelete, async (channel) => {
      try {
        if (channel.isDMBased() || !ctx.isManagedGuild(channel.guild)) return;
        transcriptCopies.delete(channel.id);
        const g = ctx.store.guild(channel.guild.id);
        const record = g.tickets.open[channel.id];
        if (!record) return;
        delete g.tickets.open[channel.id];
        ctx.store.save();
        if (closing.has(channel.id)) return; // closed with the button or /ticket close: already logged
        const lang = staffLang(ctx);
        const embed = new EmbedBuilder()
          .setColor(CLOSED_COLOR)
          .setTitle(tr(S, lang, 'logDeleted', { number: pad(record.number) }))
          .setDescription(tr(S, lang, 'logDeletedText'))
          .addFields(
            { name: tr(S, lang, 'fieldMember'), value: `<@${record.userId}>`, inline: true },
            { name: tr(S, lang, 'fieldSubject'), value: fieldText(record.subject) },
          )
          .setTimestamp();
        await sendLog(ctx, channel.guild, 'ticketlog', { embeds: [embed] });
      } catch (err) {
        ctx.log.error('[tickets] channelDelete handler failed:', err);
      }
    });
  },

  onReady(ctx, guild) {
    // Discord has not sent the server yet (outage): its channels are not loaded, so every ticket
    // would look deleted. src/bot.js calls onReady again once the server is available.
    if (!guild.available) return;
    // Ticket channels deleted while the bot was offline.
    const open = ctx.store.guild(guild.id).tickets.open;
    const stale = Object.keys(open).filter((id) => !guild.channels.cache.has(id));
    for (const id of stale) delete open[id];
    if (stale.length) {
      ctx.store.save();
      ctx.log.info(`[tickets] "${guild.name}": forgot ${stale.length} ticket(s) whose channel no longer exists.`);
    }
  },

  async sync(ctx, guild) {
    // Without the server's channels (Discord outage) every panel channel would look deleted.
    if (!guild.available) return;
    await serialized(guild.id, () => syncPanels(ctx, guild));
  },
};
