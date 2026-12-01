/**
 * Slash commands of the moderation module: English descriptions with Russian localizations.
 * Staff commands are hidden from members without the permission (setDefaultMemberPermissions);
 * the handlers check it again, because server admins can change who may use a command.
 */
import { ChannelType, InteractionContextType, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { tr } from '../../core/i18n.js';
import { S } from './strings.js';

/** Choices of the delete_messages options, in seconds (Discord deletes at most 7 days back). */
const DELETE_MESSAGE_CHOICES = [0, 3600, 21600, 43200, 86400, 259200, 604800];

/** /softban deletes one day of messages unless told otherwise. */
export const SOFTBAN_DEFAULT_SECONDS = 86400;

/** Channels /lock and /unlock work on: the ones with their own permission overwrites. */
export const LOCKABLE_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum];

/** English description + Russian localization, for commands and options alike. */
function describe(builder, en, ru) {
  return builder.setDescription(en).setDescriptionLocalizations({ ru });
}

/** A server-only command, by default only for members with `permission` (null = everyone). */
function command(name, permission, en, ru) {
  const builder = describe(new SlashCommandBuilder().setName(name), en, ru).setContexts(InteractionContextType.Guild);
  return permission === null ? builder : builder.setDefaultMemberPermissions(permission);
}

const userOption =
  (en, ru, required = true) =>
  (option) =>
    describe(option.setName('user'), en, ru).setRequired(required);

const reasonOption =
  (en, ru, required = false) =>
  (option) =>
    describe(option.setName('reason'), en, ru).setRequired(required).setMaxLength(512);

const channelOption = (types) => (option) =>
  describe(option.setName('channel'), 'Channel (default: this one)', 'Канал (по умолчанию — этот)').addChannelTypes(
    ...types,
  );

const deleteMessagesOption = (en, ru) => (option) =>
  describe(option.setName('delete_messages'), en, ru).addChoices(
    ...DELETE_MESSAGE_CHOICES.map((seconds) => ({
      name: tr(S, 'en', `del_${seconds}`),
      name_localizations: { ru: tr(S, 'ru', `del_${seconds}`) },
      value: seconds,
    })),
  );

const REASON_EN = 'Reason (saved in the mod-log and sent to the member)';
const REASON_RU = 'Причина (сохраняется в мод-логе и отправляется участнику)';
const LOG_REASON_EN = 'Reason (saved in the mod-log)';
const LOG_REASON_RU = 'Причина (сохраняется в мод-логе)';
const NOTICE_REASON_EN = 'Reason (shown in the channel and saved in the mod-log)';
const NOTICE_REASON_RU = 'Причина (видна в канале и сохраняется в мод-логе)';

export const COMMANDS = [
  command(
    'ban',
    PermissionFlagsBits.BanMembers,
    'Ban a user. With a duration (e.g. 7d) the ban is temporary',
    'Забанить пользователя. С длительностью (например, 7d) бан будет временным',
  )
    .addUserOption(
      userOption(
        'Who to ban (also works for users who are not on the server)',
        'Кого забанить (можно и тех, кого нет на сервере)',
      ),
    )
    .addStringOption(reasonOption(REASON_EN, REASON_RU))
    .addStringOption((option) =>
      describe(
        option.setName('duration'),
        'Temporary ban length, e.g. 12h, 7d, 30d (empty = permanent)',
        'Срок временного бана, например 12h, 7d, 30d (пусто — навсегда)',
      ).setMaxLength(32),
    )
    .addIntegerOption(
      deleteMessagesOption(
        'Also delete their messages from this period',
        'Также удалить сообщения пользователя за этот период',
      ),
    ),

  command('unban', PermissionFlagsBits.BanMembers, 'Lift a ban', 'Снять бан с пользователя')
    .addStringOption((option) =>
      describe(
        option.setName('user'),
        'Banned user (start typing a name) or their user ID',
        'Забаненный пользователь (начните вводить имя) или его ID',
      )
        .setRequired(true)
        .setMaxLength(100)
        .setAutocomplete(true),
    )
    .addStringOption(reasonOption(LOG_REASON_EN, LOG_REASON_RU)),

  command('kick', PermissionFlagsBits.KickMembers, 'Kick a member from the server', 'Выгнать участника с сервера')
    .addUserOption(userOption('Who to kick', 'Кого выгнать'))
    .addStringOption(reasonOption(REASON_EN, REASON_RU)),

  command(
    'softban',
    PermissionFlagsBits.BanMembers,
    'Kick a member and delete their recent messages (ban + instant unban)',
    'Выгнать участника и удалить его недавние сообщения (бан и сразу разбан)',
  )
    .addUserOption(userOption('Who to softban', 'Кому выдать софтбан'))
    .addStringOption(reasonOption(REASON_EN, REASON_RU))
    .addIntegerOption(
      deleteMessagesOption(
        'Delete their messages from this period (default: 24 hours)',
        'Удалить сообщения пользователя за этот период (по умолчанию — 24 часа)',
      ),
    ),

  command(
    'mute',
    PermissionFlagsBits.ModerateMembers,
    'Mute a member (Discord timeout, up to 28 days)',
    'Выдать участнику мут (тайм-аут Discord, до 28 дней)',
  )
    .addUserOption(userOption('Who to mute', 'Кому выдать мут'))
    .addStringOption((option) =>
      describe(
        option.setName('duration'),
        'How long, e.g. 10m, 1h, 2d (empty = the default length)',
        'На сколько, например 10m, 1h, 2d (пусто — длительность по умолчанию)',
      ).setMaxLength(32),
    )
    .addStringOption(reasonOption(REASON_EN, REASON_RU)),

  command('unmute', PermissionFlagsBits.ModerateMembers, 'Remove a mute (timeout)', 'Снять мут (тайм-аут)')
    .addUserOption(userOption('Who to unmute', 'С кого снять мут'))
    .addStringOption(reasonOption(LOG_REASON_EN, LOG_REASON_RU)),

  command(
    'warn',
    PermissionFlagsBits.ModerateMembers,
    'Warn a member (several warnings lead to an automatic punishment)',
    'Выдать предупреждение (за несколько — автоматическое наказание)',
  )
    .addUserOption(userOption('Who to warn', 'Кому выдать предупреждение'))
    .addStringOption(
      reasonOption(
        'Reason for the warning (sent to the member)',
        'Причина предупреждения (отправляется участнику)',
        true,
      ),
    ),

  command(
    'warnings',
    PermissionFlagsBits.ModerateMembers,
    "Show a member's active warnings",
    'Показать активные предупреждения участника',
  ).addUserOption(userOption('Whose warnings to show', 'Чьи предупреждения показать')),

  command(
    'delwarn',
    PermissionFlagsBits.ModerateMembers,
    'Remove one warning by its case number',
    'Снять одно предупреждение по номеру случая',
  ).addIntegerOption((option) =>
    describe(
      option.setName('case_id'),
      'Case number of the warning (see /warnings)',
      'Номер случая с предупреждением (см. /warnings)',
    )
      .setRequired(true)
      .setMinValue(1),
  ),

  command(
    'clearwarns',
    PermissionFlagsBits.ModerateMembers,
    'Remove all active warnings of a member',
    'Снять все активные предупреждения участника',
  ).addUserOption(userOption('Whose warnings to remove', 'С кого снять предупреждения')),

  command(
    'purge',
    PermissionFlagsBits.ManageMessages,
    'Delete recent messages in this channel (pinned ones are kept)',
    'Удалить последние сообщения в этом канале (закреплённые не трогаются)',
  )
    .addIntegerOption((option) =>
      describe(option.setName('amount'), 'How many messages to delete (1–100)', 'Сколько сообщений удалить (1–100)')
        .setRequired(true)
        .setMinValue(1)
        .setMaxValue(100),
    )
    .addUserOption(userOption('Only messages from this user', 'Только сообщения этого пользователя', false))
    .addStringOption((option) =>
      describe(
        option.setName('contains'),
        'Only messages containing this text',
        'Только сообщения с этим текстом',
      ).setMaxLength(100),
    ),

  command(
    'slowmode',
    PermissionFlagsBits.ModerateMembers,
    'Set slowmode in a channel',
    'Настроить медленный режим в канале',
  )
    .addIntegerOption((option) =>
      describe(
        option.setName('seconds'),
        'Seconds between messages: 0 = off, up to 21600 (6 hours)',
        'Секунд между сообщениями: 0 — выключить, максимум 21600 (6 часов)',
      )
        .setRequired(true)
        .setMinValue(0)
        .setMaxValue(21600),
    )
    .addChannelOption(channelOption([ChannelType.GuildText])),

  command(
    'lock',
    PermissionFlagsBits.ModerateMembers,
    'Stop members from writing in a channel',
    'Запретить участникам писать в канале',
  )
    .addChannelOption(channelOption(LOCKABLE_TYPES))
    .addStringOption(reasonOption(NOTICE_REASON_EN, NOTICE_REASON_RU)),

  command(
    'unlock',
    PermissionFlagsBits.ModerateMembers,
    'Let members write in a locked channel again',
    'Снова разрешить участникам писать в закрытом канале',
  )
    .addChannelOption(channelOption(LOCKABLE_TYPES))
    .addStringOption(reasonOption(NOTICE_REASON_EN, NOTICE_REASON_RU)),

  command(
    'nick',
    PermissionFlagsBits.ManageNicknames,
    "Change or reset a member's nickname",
    'Изменить или сбросить ник участника',
  )
    .addUserOption(userOption('Whose nickname to change', 'Чей ник изменить'))
    .addStringOption((option) =>
      describe(
        option.setName('nickname'),
        'New nickname (leave empty to reset)',
        'Новый ник (оставьте пустым, чтобы сбросить)',
      ).setMaxLength(32),
    ),

  command('case', PermissionFlagsBits.ModerateMembers, 'Show a moderation case', 'Показать случай модерации')
    .addIntegerOption((option) =>
      describe(option.setName('id'), 'Case number', 'Номер случая').setRequired(true).setMinValue(1),
    ),

  command(
    'modlogs',
    PermissionFlagsBits.ModerateMembers,
    "Show a user's moderation history",
    'Показать историю модерации пользователя',
  ).addUserOption(userOption('Whose history to show', 'Чью историю показать')),

  command('userinfo', null, 'Show information about a member', 'Показать информацию об участнике').addUserOption(
    userOption('Member (default: you)', 'Участник (по умолчанию — вы)', false),
  ),

  command('serverinfo', null, 'Show information about the server', 'Показать информацию о сервере'),

  // Admins only (like /wipe): the bot can post anywhere, read-only channels included.
  command('say', PermissionFlagsBits.Administrator, 'Post a message as the bot', 'Отправить сообщение от имени бота')
    .addStringOption((option) =>
      describe(
        option.setName('message'),
        'Text to post (write \\n for a new line)',
        'Текст сообщения (\\n — новая строка)',
      )
        .setRequired(true)
        .setMaxLength(2000),
    )
    .addChannelOption(channelOption([ChannelType.GuildText, ChannelType.GuildAnnouncement])),
];
