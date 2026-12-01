/**
 * /setup — builds (or repairs) the whole server from config/layout.js + config/config.js:
 *
 *   1. roles (Admin, Moderator, one per language)      6. clean-up of channels that are not in the layout
 *   2. categories + text/voice channels                 7. server settings (join messages, notifications, icon)
 *   3. Community mode                                   8. permanent invite to the language channel
 *   4. announcement / forum / stage channels            9. custom emojis from assets/emojis/
 *   5. channel order                                   10. every module's posts and panels (ctx.syncAll)
 *
 * Idempotent: everything is found by its stored id (data/db.json), then by name, and is only edited
 * when it differs from the plan, so running /setup again changes nothing if nothing changed.
 * Safe: channels are always created / edited together with their permission overwrites, so even if
 * /setup stops halfway, a new member never sees more of the layout than the language channel.
 */
import {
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
  SlashCommandBuilder,
} from 'discord.js';
import { COMMON, LANGS, tr } from '../core/i18n.js';
import { TEXT_LIKE, TYPE_FALLBACK, normalizeChannelName } from '../core/layout.js';
import { fileHash, listEmojiAssets, resolveAsset } from '../core/assets.js';
import { discordCode, parseColor, truncate } from '../core/util.js';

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
    step_clean: 'Deleting channels that are not in the layout',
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
    r_selfDelete: '🕐 This channel is not part of the layout and will be deleted in 1 minute.',
    r_warnings: '⚠️ Warnings ({count})',
    r_more: '…and {count} more (see the bot console).',
    r_next: '👉 Next steps',
    r_next1: '1. Server Settings → Roles: drag my role {botRole} to the very top of the list, so I can manage every member.',
    r_next2: '2. Give yourself and your staff the {admin} / {moderator} roles.',
    r_next3: '3. Test with a second account: a new member must see only {gate}.',
    r_by: 'Run by {user}',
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
    w_type:
      '{channel} is {actual}, but the layout needs {wanted}. Delete it and run /setup again to recreate it (its messages will be lost).',
    w_convert: 'Could not turn {channel} into {wanted}: {error}',
    w_communityChannels: 'Could not turn on Community mode: the rules channel or the staff updates channel is missing.',
    w_community:
      'Could not turn on Community mode ({error}). Announcement, forum and stage channels were created as normal text and voice ' +
      'channels. Turn it on in Server Settings → Enable Community, then run /setup again.',
    w_communityRefused: 'Discord did not turn it on',
    w_communityRepoint: 'Could not move the Community rules / updates channel to the new channels: {error}',
    w_positions: 'Could not sort the channels: {error}',
    w_leftovers:
      'New members can still see {count} channel(s) that are not in the layout: {list}. ' +
      'Run `/setup clean:true` to delete them, or hide them from @everyone.',
    w_cleanCommunity: '{channel} was not deleted: Discord needs it as the Community rules or updates channel.',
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
    w_emoji: 'Could not upload the emoji :{name}: {error}',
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
    step_clean: 'Удаление каналов, которых нет в макете',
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
    r_selfDelete: '🕐 Этого канала нет в макете, поэтому через минуту он будет удалён.',
    r_warnings: '⚠️ Предупреждения ({count})',
    r_more: '…и ещё {count} (подробности — в консоли бота).',
    r_next: '👉 Что дальше',
    r_next1:
      '1. Настройки сервера → Роли: перетащите мою роль {botRole} на самый верх списка, чтобы я мог управлять всеми участниками.',
    r_next2: '2. Выдайте себе и своей команде роли {admin} / {moderator}.',
    r_next3: '3. Проверьте всё со второго аккаунта: новый участник должен видеть только канал {gate}.',
    r_by: 'Запущено пользователем {user}',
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
    w_type:
      '{channel} — это {actual}, а по макету здесь нужен другой тип: {wanted}. Удалите этот канал и снова запустите /setup, ' +
      'чтобы он был создан заново (сообщения в нём пропадут).',
    w_convert: 'Не удалось превратить {channel} в {wanted}: {error}',
    w_communityChannels: 'Не удалось включить режим сообщества: нет канала правил или канала обновлений для команды.',
    w_community:
      'Не удалось включить режим сообщества ({error}). Каналы объявлений, форум и трибуна созданы как обычные текстовые ' +
      'и голосовые каналы. Включите сообщество вручную (Настройки сервера → Включить сообщество) и снова запустите /setup.',
    w_communityRefused: 'Discord его не включил',
    w_communityRepoint: 'Не удалось перенести канал правил или обновлений сообщества на новые каналы: {error}',
    w_positions: 'Не удалось упорядочить каналы: {error}',
    w_leftovers:
      'Новые участники всё ещё видят каналы, которых нет в макете ({count}): {list}. ' +
      'Запустите `/setup clean:true`, чтобы удалить их, или скройте их от @everyone.',
    w_cleanCommunity: '{channel} не удалён: Discord использует его как канал правил или обновлений сообщества.',
    w_cleanSkipped:
      'Ничего не удалено: очистка пропущена, потому что не удалось полностью проверить каналы. Запустите /setup clean:true ещё раз.',
    w_delete: 'Не удалось удалить {channel}: {error}',
    w_settings: 'Не удалось изменить настройки сервера: {error}',
    w_iconMissing: 'В папке assets/ нет картинки логотипа «{name}», поэтому значок сервера не изменён.',
    w_icon: 'Не удалось установить значок сервера: {error}',
    w_inviteNoGate: 'Ссылка-приглашение не создана: нет канала выбора языка.',
    w_invite: 'Не удалось создать ссылку-приглашение: {error}',
    w_emojiTooBig: 'Эмодзи :{name}: не загружен: файл больше 256 КБ.',
    w_emojiLimit: 'Закончились свободные слоты для эмодзи, поэтому не загружены: {list}',
    w_emoji: 'Не удалось загрузить эмодзи :{name}: {error}',
    w_sync: 'Не удалось опубликовать сообщения: {error}',
  },
};

// ----------------------------------------------------------------------------- constants

const STEPS = ['roles', 'channels', 'community', 'communityChannels', 'positions', 'clean', 'settings', 'invite', 'emojis', 'messages'];
const PROGRESS_INTERVAL_MS = 1500;
const SELF_DELETE_MS = 60_000;
const EMOJI_MAX_BYTES = 256 * 1024;
const WARN_COLOR = 0xffb300;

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

/** Guilds with a /setup in progress: two runs at once would create everything twice. */
const running = new Set();
/** The bot avatar is checked once per process. */
let avatarChecked = false;

// ----------------------------------------------------------------------------- small helpers

const errText = (err) => truncate(err?.message ?? String(err), 200);

/** How a channel appears in warnings: #text, 🔊 voice, or just the name for a category. */
function label(ch) {
  if (ch.type === ChannelType.GuildCategory) return ch.name;
  return VOICE_GROUP.has(ch.type) ? `🔊 ${ch.name}` : `#${ch.name}`;
}

/** Progress label of a step (the clean step only looks for leftovers unless clean:true). */
const stepLabel = (step, clean) => (step === 'clean' && !clean ? 'step_leftovers' : `step_${step}`);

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

function listNames(channels, max = 10) {
  const names = channels.map(label);
  return names.length > max ? `${names.slice(0, max).join(', ')}, …` : names.join(', ');
}

// ----------------------------------------------------------------------------- progress

/**
 * Ephemeral progress line ("⏳ 2/10 Categories and channels…"), edited at most every 1.5 s.
 * A step that starts too soon after the last edit is shown once the interval has passed, so the
 * line always ends up showing the current step. Edits are chained so they never overtake the report.
 */
function createProgress(interaction, lang, clean) {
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
      const name = tr(S, lang, stepLabel(step, clean));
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
    g: ctx.store.guild(guild.id),
    reason: truncate(tr(S, lang, 'audit', { user: interaction.user.tag }), 512),
    // If the command was used in a thread, its parent channel is the one that would be deleted.
    commandChannelId: interaction.channel?.isThread() ? interaction.channel.parentId : interaction.channelId,
    hasCommunity: guild.features.includes(GuildFeature.Community),
    progress: createProgress(interaction, lang, clean),
    /** Overwrite target ('everyone' | role key) → role id. */
    roleIds: {},
    /** @everyone + the roles /setup manages: their overwrites follow the plan exactly. */
    managedRoleIds: new Set(),
    /** Channel/category ids matched to a layout key in this run. */
    claimed: new Set(),
    /** Stored id → 'category:<key>' | 'channel:<key>' (so name matching never steals another key's channel). */
    reserved: new Map(),
    skippedCategories: new Set(),
    /** Channel passes (A and B) that ran to the end; clean-up needs both. */
    passesDone: 0,
    created: new Set(),
    updated: new Set(),
    rolesCreated: 0,
    rolesUpdated: new Set(),
    deleted: 0,
    emojis: 0,
    /** Channel the command was used in, deleted ~60 s after the report (clean only). */
    deleteLater: null,
    aborted: null,
    notes: [],
    /** Each warning is a function lang → text, so the report can be shown in any language. */
    warnings,
    warn(key, vars = {}) {
      const render = (l) =>
        tr(S, l, key, Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, typeof v === 'function' ? v(l) : v])));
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
    run.warn('w_step', { step: (l) => tr(S, l, stepLabel(name, run.clean)), error: errText(err) });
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

/**
 * The plan's overwrites plus the channel's overwrites for roles/members the layout does not manage
 * (e.g. a role the owner added by hand), which are kept. Managed roles follow the plan exactly.
 */
function wantedOverwrites(run, spec, ch) {
  const kept = [...ch.permissionOverwrites.cache.values()]
    .filter((o) => !run.managedRoleIds.has(o.id))
    .map((o) => ({ id: o.id, type: o.type, allow: o.allow.bitfield, deny: o.deny.bitfield }));
  return [...spec.overwrites, ...kept];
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
  if (!nameMatches(run, ch, spec)) changes.name = spec.name; // renames are rate-limited (2 per 10 min)
  if (spec.topic && TEXT_GROUP.has(ch.type) && (ch.topic ?? '').trim() !== spec.topic.trim()) changes.topic = spec.topic;
  if (spec.kind === 'channel' && ch.parentId !== parentId) changes.parent = parentId;
  if (spec.userLimit !== null && VOICE_GROUP.has(ch.type) && ch.userLimit !== spec.userLimit) {
    changes.userLimit = spec.userLimit;
  }
  const overwrites = wantedOverwrites(run, spec, ch);
  if (!sameOverwrites(ch, overwrites)) changes.permissionOverwrites = overwrites;
  if (!Object.keys(changes).length) return;
  const updated = await ch.edit({ ...changes, reason: run.reason });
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
  let ch = findStored(run, spec, map) ?? findByName(run, spec, parentId);
  if (!ch) {
    try {
      claim(await createChannel(run, spec, parentId));
    } catch (err) {
      run.warn(spec.kind === 'category' ? 'w_createCategory' : 'w_createChannel', { name: spec.name, error: errText(err) });
    }
    return;
  }
  claim(ch);
  ch = await convertType(run, spec, ch);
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

// ----------------------------------------------------------------------------- 3. Community

function firstTextChannel(run, keys) {
  for (const key of keys) {
    const ch = run.guild.channels.cache.get(run.g.channels[key]);
    if (ch?.type === ChannelType.GuildText) return ch;
  }
  return null;
}

async function enableCommunity(run) {
  const { ctx, guild } = run;
  if (run.hasCommunity || !ctx.config.community?.enable) return;
  const rules = firstTextChannel(run, RULES_KEYS);
  const updates = firstTextChannel(run, UPDATES_KEYS);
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

// ----------------------------------------------------------------------------- 6. clean-up

/** Community servers need a rules and an updates channel: point them at ours before deleting the old ones. */
async function repointCommunityChannels(run, extra) {
  const { guild } = run;
  if (!guild.features.includes(GuildFeature.Community)) return;
  const changes = {};
  const rules = firstTextChannel(run, RULES_KEYS);
  const updates = firstTextChannel(run, UPDATES_KEYS);
  if (extra.some((c) => c.id === guild.rulesChannelId) && rules) changes.rulesChannel = rules.id;
  if (extra.some((c) => c.id === guild.publicUpdatesChannelId) && updates) changes.publicUpdatesChannel = updates.id;
  if (!Object.keys(changes).length) return;
  try {
    await guild.edit({ ...changes, reason: run.reason });
  } catch (err) {
    run.warn('w_communityRepoint', { error: errText(err) });
  }
}

async function cleanUp(run) {
  const { ctx, guild, g } = run;
  // Never touched: layout channels (matched in this run, or stored by an earlier one, e.g. when their
  // category could not be re-created), open tickets, every channel in the tickets category, join-to-create channels.
  const keep = new Set([
    ...run.claimed,
    ...Object.values(g.channels),
    ...Object.values(g.categories),
    ...Object.keys(g.tickets?.open ?? {}),
    ...Object.keys(g.tempVoice ?? {}),
  ]);
  const ticketCategory = g.categories.tickets ?? null;
  const extra = [...guild.channels.cache.values()].filter(
    (c) => !c.isThread() && !keep.has(c.id) && !(ticketCategory && c.parentId === ticketCategory),
  );

  if (!run.clean) {
    const everyone = guild.roles.everyone;
    const visible = extra.filter(
      (c) => c.type !== ChannelType.GuildCategory && c.permissionsFor(everyone)?.has(PermissionFlagsBits.ViewChannel),
    );
    if (visible.length) run.warn('w_leftovers', { count: visible.length, list: listNames(visible.sort(byPosition)) });
    return;
  }
  // Deleting is only safe when both channel passes went through: otherwise layout channels might
  // not have been recognised and would look like leftovers.
  if (run.passesDone < 2) {
    run.warn('w_cleanSkipped');
    return;
  }

  await repointCommunityChannels(run, extra);
  // Channels first, then the (now empty) categories.
  extra.sort((a, b) => Number(a.type === ChannelType.GuildCategory) - Number(b.type === ChannelType.GuildCategory));
  for (const ch of extra) {
    if (ch.id === run.commandChannelId) {
      run.deleteLater = ch.id;
      run.notes.push((l) => tr(S, l, 'r_selfDelete'));
      continue;
    }
    const communityRequired = [guild.rulesChannelId, guild.publicUpdatesChannelId].includes(ch.id);
    if (communityRequired && guild.features.includes(GuildFeature.Community)) {
      run.warn('w_cleanCommunity', { channel: label(ch) });
      continue;
    }
    try {
      await ch.delete(run.reason);
      run.deleted++;
      ctx.log.info(`[setup] ${guild.name}: deleted ${label(ch)} (not in the layout).`);
    } catch (err) {
      if (discordCode(err) === RESTJSONErrorCodes.UnknownChannel) continue; // already gone
      run.warn('w_delete', { channel: label(ch), error: errText(err) });
    }
  }
}

/** Delete the channel /setup was used in, after the admin had time to read the report. */
function scheduleDelete(ctx, guild, channelId, reason) {
  const timer = setTimeout(async () => {
    try {
      const ch = guild.channels.cache.get(channelId);
      const g = ctx.store.guild(guild.id);
      // A /setup run in the meantime may have adopted it as a layout channel: then it stays.
      if (!ch || Object.values(g.channels).includes(channelId) || Object.values(g.categories).includes(channelId)) return;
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
    const stored = g.emojis[file.name];
    if (stored?.id && guild.emojis.cache.has(stored.id)) continue;
    const existing = guild.emojis.cache.find((e) => e.name === file.name);
    if (existing) {
      g.emojis[file.name] = { id: existing.id, animated: existing.animated };
      continue;
    }
    if (file.size > EMOJI_MAX_BYTES) {
      run.warn('w_emojiTooBig', { name: file.name });
      continue;
    }
    try {
      const emoji = await guild.emojis.create({ attachment: file.path, name: file.name, reason: run.reason });
      g.emojis[file.name] = { id: emoji.id, animated: emoji.animated };
      run.emojis++;
    } catch (err) {
      if (discordCode(err) === RESTJSONErrorCodes.MaximumNumberOfEmojisReached) noSlots.push(`:${file.name}:`);
      else run.warn('w_emoji', { name: file.name, error: errText(err) });
    }
  }
  if (noSlots.length) run.warn('w_emojiLimit', { list: noSlots.join(', ') });
}

// ----------------------------------------------------------------------------- report

/** Warning lines packed into ≤ 3 embed fields (1024 chars each); the rest is only in the console. */
function warningFields(texts, lang) {
  const chunks = [];
  for (const text of texts) {
    const line = `• ${truncate(text, 300)}`;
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
    name: i === 0 ? tr(S, lang, 'r_warnings', { count: texts.length }) : '\u200b', // later fields: no title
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
    t('r_channels', { created: run.created.size, updated: run.updated.size, deleted: run.deleted }),
    t('r_community', { state: t(run.hasCommunity ? 'r_on' : 'r_off') }),
    t('r_invite', { invite: ctx.inviteUrl(guild) ?? t('r_none') }),
    t('r_emojis', { count: run.emojis }),
  ];
  if (run.notes.length) lines.push('', ...run.notes.map((note) => note(lang)));

  const embed = new EmbedBuilder()
    .setColor(run.warnings.length ? WARN_COLOR : ctx.brandColor())
    .setTitle(t(run.warnings.length ? 'r_titleWarn' : 'r_title'))
    .setDescription(lines.join('\n'))
    .setFooter({ text: t('r_by', { user: user.tag }) })
    .setTimestamp();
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

/** Ephemeral report to the admin + a copy in the staff chat (in the staff language). */
async function deliverReport(ctx, interaction, run, lang) {
  const { guild } = interaction;
  if (run.aborted) {
    await interaction.editReply({ content: tr(S, lang, 'aborted', { error: run.aborted }) }).catch(() => {});
    return;
  }
  const embed = buildReport(ctx, guild, run, lang, interaction.user);
  try {
    await interaction.editReply({ content: '', embeds: [embed] });
  } catch (err) {
    ctx.log.warn(`[setup] Could not show the report to ${interaction.user.tag}: ${err.message}`);
  }
  const staffChat = ctx.channel(guild, 'staff.chat');
  if (staffChat?.isTextBased()) {
    const staffLang = LANGS.includes(ctx.config.staffLanguage) ? ctx.config.staffLanguage : 'en';
    const staffEmbed = staffLang === lang ? embed : buildReport(ctx, guild, run, staffLang, interaction.user);
    await staffChat
      .send({ embeds: [staffEmbed], allowedMentions: { parse: [] } })
      .catch((err) => ctx.log.warn(`[setup] Could not post the report in the staff chat: ${err.message}`));
  }
  if (run.deleteLater) scheduleDelete(ctx, guild, run.deleteLater, run.reason);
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
    ctx.log.warn(`[setup] Could not update the bot avatar: ${err.message}`);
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
      .setDescription('Also delete channels and categories that are not in the layout')
      .setDescriptionLocalizations({ ru: 'Также удалить каналы и категории, которых нет в макете' })
      .setRequired(false),
  );

export default {
  name: 'setup',
  commands: [command],
  handlers: { setup: handleSetup },
  onReady,
};
