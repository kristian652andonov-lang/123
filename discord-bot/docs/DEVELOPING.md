# Developer guide

How the bot is put together, the contract every feature module follows, and what each
feature does. Read this before changing code.

## What the bot does (product requirements)

A bilingual (Russian / English) Discord community server for a game-server project (Rust):

1. **Language gate.** A new member sees exactly ONE channel (`gate.language`) with a panel
   and two buttons: 🇷🇺 Русский / 🇬🇧 English. Pressing one gives that language role and
   removes the other — a member can never hold both. Each language role unlocks its own copy
   of the server (categories/channels in that language). Admins (Administrator permission,
   and the server owner) see everything. Members may switch language with the other button: the first pick is
   immediate; after a change, the next switch is possible 30 s later.
2. **Server structure** modelled on a reference server (see `config/layout.js`), built by
   `/setup`: roles, categories, channels, permissions, Community mode, invite, emojis, icon.
3. **Moderation**: ban/tempban/unban/kick/softban/mute/unmute/warn(+thresholds)/warnings/
   delwarn/clearwarns/purge/slowmode/lock/unlock/nick/case/modlogs/userinfo/serverinfo/say,
   numbered cases in a mod-log channel, DMs to punished members, automod, server log.
4. **Info posts**: the bot posts and keeps up to date the content of `content/channels/**.md`
   (e.g. the info channel of each language: social links, how to connect, banner image).
5. **Welcome**: Discord's own "X joined" system messages are suppressed/deleted; the bot posts
   a custom, cute embed welcome (text in `content/templates/welcome.<lang>.md`, image from assets).
6. **Tickets** (panel + modal → private channel → transcript on close) and
   **join-to-create voice** channels, as in the reference layout.
7. **Wipe announcements** (`/wipe`, admins): "server wiped" + website promocode + server IP + store
   and Discord links, in each language's read-only wipe channel (only the bot posts there).
8. **Staff area**: staff announcements/chat/commands, staff + admin-only voice, admin-only chat,
   and a separate LOGS category (the game is Rust; the brand is Plaque Rust, https://plaquerust.xyz/).

## Tech

- Node.js ≥ 18.17, ESM (`"type": "module"`), **discord.js 14.28.x** (`node_modules/discord.js/typings/index.d.ts`
  is the ground truth — check every method/property/enum you use against it).
- No database: JSON file `data/db.json` via `src/core/store.js`.
- Start: `node src/index.js` (loads `.env`, then imports `src/bot.js`).
- Offline checks: `npm run check` (config/layout/content/commands), `npm test` (node:test).

## Directory map

```
config/config.js        settings (owner edits)          config/layout.js   server structure
content/channels/<scope>/<key>.md   synced into channel '<scope>.<key>' (scope = ru|en|gate|staff)
content/templates/*.md  texts used by features (welcome.ru.md, language-panel.md, tickets-panel.en.md …)
assets/                 images (logo, banner, welcome) + assets/emojis/*.png → custom emojis
data/db.json            runtime state (git-ignored)
src/index.js            entry: .env → bot.js
src/bot.js              client, intents, module wiring, interaction router, guild lifecycle
src/core/*              shared services (see below) — feature modules must not modify these
src/features/*          feature modules (one file or folder each)
scripts/check.js        offline validator     test/*.test.js   unit + scenario tests (`npm test`)
test/helpers/fake-discord.js   in-memory fake Discord (guild/channels/roles/members/interactions with discord.js
                               semantics, Discord's permission math, real DiscordAPIError codes) — used by most tests
test/helpers/fake-rest.js      the REAL discord.js Client/Guild/interactions from raw payloads, only client.rest.request
                               replaced by an in-memory Discord — used by test/moderation.test.js
test/helpers/*-addons.js, fake-discord-forwards.js, fake-discord-uploads.js, setup-world.js   extra builders for single test files
```

## Feature module contract

Every feature module default-exports an object; `src/bot.js` wires them:

```js
export default {
  name: 'tickets',
  // Slash command builders (SlashCommandBuilder). Registered as GUILD commands on startup.
  commands: [new SlashCommandBuilder()...],
  // Chat-input command handlers by command name.
  handlers: { ticket: async (ctx, interaction) => {} },
  // Autocomplete handlers by command name.
  autocomplete: { unban: async (ctx, interaction) => {} },
  // Button / select / modal handlers by customId PREFIX. customId format: '<prefix>:<action>[:<arg>…]'
  // (max 100 chars). The router calls components[prefix] for any customId starting with 'prefix:'.
  components: { ticket: async (ctx, interaction) => {} },
  // Called once before login: register client event listeners here (client.on(Events.X, …)).
  init(ctx) {},
  // Called after login for every managed guild (and when the bot joins a guild).
  async onReady(ctx, guild) {},
  // (Re)post/update this module's persistent messages (panels, posts). Called on startup when the
  // guild is set up, at the end of /setup, and by /refresh. Must be idempotent (use syncMessages).
  async sync(ctx, guild) {},
};
```

Router rules (`src/bot.js`): only interactions from a cached, managed guild reach modules.
If a handler throws, the router logs it and replies with a generic ephemeral error — so throw on
unexpected failures, but handle EXPECTED ones (missing permissions, user not found, already banned…)
with a friendly localized ephemeral reply.

Event listeners registered in `init` must themselves check `message.guild` / `member.guild` with
`ctx.isManagedGuild(guild)` and must never throw unhandled (wrap in try/catch, log with `ctx.log`).

## The `ctx` object (`src/core/context.js`)

| member | meaning |
|---|---|
| `ctx.client` | discord.js Client |
| `ctx.config` / `ctx.layout` | current `config/config.js` / `config/layout.js` objects (getters; replaced by `/refresh`) |
| `ctx.plan` | resolved layout plan (`src/core/layout.js` → `buildPlan`): `{ roles, categories, channels, hubs }` |
| `ctx.reload()` | re-read config + layout from disk; resolves with the warnings, throws on invalid settings (old settings kept) |
| `ctx.store` | JSON store: `ctx.store.guild(guildId)` → mutable state object, then `ctx.store.save()` |
| `ctx.log` | `{ info, warn, error, debug }` |
| `ctx.isManagedGuild(guild)` | the bot's home server only: `GUILD_ID` if set, else the first server where `/setup` completed (`store.data.meta.homeGuildId`, pinned by `ctx.pinHomeGuild(guild)` from `syncAll`); before any setup every server counts |
| `ctx.pinHomeGuild(guild)` | pin the home server (no-op with `GUILD_ID` or when already pinned) |
| `ctx.isSetUp(guild)` | `/setup` has completed |
| `ctx.channel(guild, key)` | channel by layout key (`'gate.language'`, `'ru.rules'`, `'en.voicehub'`, `'staff.modlog'`) or null |
| `ctx.category(guild, key)` | category by key (`'gate'`, `'ru.information'`, `'staff'`, `'tickets'`) or null |
| `ctx.role(guild, key)` | role by key: `'admin'`, `'moderator'`, `'ru'`, `'en'` |
| `ctx.channelKeyOf(guild, channelId)` | reverse lookup → key or null |
| `ctx.memberLang(member)` | `'ru'`, `'en'` or null (from language roles) |
| `ctx.interactionLang(interaction)` | member's language, else Discord client locale (`ru*` → `'ru'`, else `'en'`) |
| `ctx.isAdmin(member)` | owner or Administrator |
| `ctx.isStaff(member)` | admin, Admin/Moderator role, or ModerateMembers permission |
| `ctx.brandColor()` | embed colour (number) |
| `ctx.inviteUrl(guild)` | `config.links.discord` or the invite created by `/setup`, or null |
| `ctx.syncAll(guild)` | runs every module's `sync` (serialized per guild — overlapping calls queue up); returns array of error strings |
| `ctx.modules` | all feature modules |

## Store schema (`src/core/store.js → defaultGuildState()`)

`setup {done, at, community}`, `roles {key→id}`, `categories {key→id}`, `channels {key→id}`,
`messages {recordKey→{channelId, messageIds[], hash}}` (hash `partial:…` while a repost is in progress), `invite`,
`emojis {name→{id, animated, hash?}}`, `cases []`, `nextCase`, `tempbans {userId→{until, caseId}}`,
`tickets {next, open{channelId→{userId, number, lang, createdAt, subject, claimedBy?}}}`,
`tempVoice {channelId→{ownerId, createdAt}}`, `welcomed {userId→['ru','en']}`,
`meta {iconHash, channelNames{channelId→{wanted, actual}}, locks{channelId→{everyone, moderator, moderatorWrites, roles, members}}}`.
Global: `ctx.store.data.meta` (`avatarHash`, `homeGuildId`). Always `ctx.store.save()` after mutating.
The file is written compactly (temp file + fsync + rename, with retries; if the rename keeps being refused, a direct
write), every save stamps `savedAt`, a `db.json.bak` is refreshed every ~10 min, and on start a valid `db.json.tmp`
newer than `db.json` wins while a damaged `db.json` is recovered from `db.json.tmp` or `db.json.bak`.

## Core helpers

- `core/i18n.js`: `LANGS = ['ru','en']`; `tr(dict, lang, key, vars)` with module-local dictionaries
  `const S = { en: {...}, ru: {...} }` (every user-facing string in BOTH languages, natural Russian);
  `pickLang(value, lang)` for `string | {ru, en}`; `localeToLang(locale)`; `COMMON` shared strings
  (`error`, `noPermission`, `notSetUp`, `hierarchy_*`, `reason_none`).
- `core/template.js`: `readTemplate(name, lang)` (content/templates/<name>.<lang>.md → <name>.md),
  `readTextFile(file)`, `listChannelContent()`, `render(ctx, guild, text, { lang, vars })` (placeholders
  `{server} {memberCount} {invite} {link:x} {channel:key} {role:key} {emoji:name} {servers}` + `vars`;
  a line using a link that is EMPTY in `config.links` is dropped; `{servers}` skips servers without an
  address), `fillVars(text, vars)` (one-pass `{name}` fill for user-provided values — never re-scanned —
  dropping lines whose value is empty),
  `toPayloads(ctx, rendered, lang)` (splits on `---` lines / 2000 chars, `{attach:name}` → files),
  `parseEmbedTemplate(text)` → `{ title, description }` (first line `# Title` = embed title), `emojiString`.
- `core/messages.js`: `syncMessages(ctx, guild, recordKey, channel, payloads, {force})` keeps persistent
  messages in sync (unchanged → no-op, changed → edit, missing → repost; each reposted part is recorded as
  soon as it is sent, so a failed repost leaves no orphans). `src/bot.js` also reposts automatically: when a
  message that belongs to a record is deleted, `syncAll` runs 5 s later (debounced per guild). Deletions syncMessages
  makes itself are remembered for 2 min (`deletedBySync(id)`) and never trigger that, so a failing repost cannot loop. Payload format:
  `{ content?, embeds?, components?, files?: [{ path, name }], allowedMentions? }` — reference attached
  images in embeds as `attachment://<name>`. Also `toDiscordPayload`, `sendTemporary(channel, payload, ms)`,
  `safeDM(user, payload)`.
- `core/assets.js`: `resolveAsset(name, lang?)`, `assetFile(name, lang?, as?)` → `{ path, name }` or null
  (use `as` for a stable `attachment://` name), `fileHash(path)`, `listEmojiAssets()`.
- `core/logs.js`: `sendLog(ctx, guild, 'modlog'|'serverlog'|'ticketlog', payload)` (never throws).
- `core/duration.js`: `parseDuration('1h30m'|'2д'|'90')` → ms|null, `formatDuration(ms, lang)`, `MAX_TIMEOUT_MS`.
- `core/perms.js`: `hierarchyError(ctx, guild, moderator, targetUser, targetMember, 'ban'|'kick'|'timeout'|'nick'|'warn')`
  → null or a key for `tr(COMMON, lang, 'hierarchy_' + key)`.
- `core/util.js`: `parseColor`, `truncate`, `splitText`, `sleep`, `toChannelSlug`, `discordCode(err)`.
- `core/layout.js`: `buildPlan`, `validateLayout`, `normalizeChannelName`, `staffCategories`, `TYPE_FALLBACK`,
  `TEXT_LIKE`, `VOICE_LIKE`, `MODERATOR_PERMISSIONS`. Plan overwrites use targets `'everyone' | 'ru' | 'en' | 'moderator'`
  and permission NAMES (keys of `PermissionFlagsBits`). `layout.staff` is a LIST of categories (category key =
  its `key`, e.g. `'staff'`, `'logs'`); every staff channel key is `'staff.<key>'` whichever category it is in.
  `adminOnly: true` (channel or category) = hidden from everyone incl. moderators (admins bypass overwrites).
  The gate category denies @everyone ViewChannel (the selector has its own allow), read-only STAFF channels
  deny the Moderator role ManageMessages + PinMessages (logs are tamper-proof for moderators), and the
  Moderator role is not mentionable. `validateLayout` errors when the selector is not public and warns about
  any other channel newcomers would see.
- `features/moderation/cases.js`: `createCase(ctx, guild, {type, target, moderator, reason, durationMs, expiresAt, channelId, details})`
  (stores + posts to mod-log), `getCase`, `listCases`, `activeWarnings`, `deactivateCase`, `caseEmbed(ctx, case, lang)`,
  `caseTypeLabel`, `notifyUser(ctx, guild, user, {type, reason, durationMs, moderator, warnCount})`, `CASE_TYPES`.
- `features/moderation/actions.js`: `timeoutMember`, `kickMember`, `banUser` (tempban when `durationMs`),
  `warnMember` (+ thresholds; serialized per member so thresholds are never skipped or doubled),
  `applyWarnThresholds`, `auditReason`, `reasonFor`, `localizedReason`. A reason is a string or
  `{ staff, member }` (case/mod-log/audit log in `config.staffLanguage`, DM in the member's language).
  Kick/ban DM first; a timeout DMs only after Discord accepted it. `timeoutMember(…, { extendOnly: true })`
  (automatic punishments) returns null without acting when the member is already muted at least as long.

## Conventions

- Replies: `flags: MessageFlags.Ephemeral` (NOT the deprecated `ephemeral: true`). Defer
  (`deferReply`/`deferUpdate`) before anything that may take > 2 s; you have 3 s to respond.
- Never ping @everyone/@here/roles by accident: pass `allowedMentions` explicitly when content
  contains mentions; bot-wide default is `{ parse: ['users'] }`.
- Don't read `process.env` at module top level (read inside functions).
- Slash commands: lowercase names, descriptions ≤ 100 chars, add Russian via
  `.setDescriptionLocalizations({ ru: '…' })` (and on options). Use `.setDefaultMemberPermissions(...)`
  for staff commands AND re-check permissions at runtime (server admins can override command perms).
  Guild-only: `.setContexts(InteractionContextType.Guild)`. Do NOT use deprecated `setDMPermission`.
- Discord limits: message content 2000, embed title 256, description 4096, field value 1024,
  ≤ 25 fields, total embed 6000, ≤ 5 buttons per row, ≤ 5 rows, customId ≤ 100, modal ≤ 5 inputs,
  channel name ≤ 100, nickname ≤ 32, timeout ≤ 28 days, bulk delete only < 14 days and ≤ 100.
- Errors from Discord are `DiscordAPIError` with numeric `code` (`RESTJSONErrorCodes`); use `discordCode(err)`.
- Keep the bot usable before `/setup`: if a needed channel/role is missing, reply `COMMON.notSetUp`.

---

## Feature specs

### setup — `src/features/setup.js`
`/setup [clean:boolean]` (default permission Administrator; runtime check `ctx.isAdmin`). Requires the
bot to have Administrator (else explain how to fix). `deferReply` ephemeral, progress via `editReply`.
1. **Roles** from `ctx.plan.roles`: find by stored id → exact name → create (`name, color (parseColor),
   permissions (names → PermissionFlagsBits), hoist, mentionable`). Edit when different. Store ids in
   `g.roles`. Order admin > moderator > ru/en, all below the bot's highest role (warn if impossible).
   Remove `MentionEveryone` from @everyone's permissions.
2. **Pass A**: every category, and every channel whose type does not need Community
   (`TYPE_FALLBACK` keys need it). Find by stored id → by normalized name in the same parent (not already
   claimed) → create. Update name/topic/parent/overwrites when different. Overwrites: plan targets →
   ids (`everyone` = `guild.roles.everyone.id`), `type: OverwriteType.Role`, names → bits; compare before `.set`.
   Overwrites of roles/members the layout does not manage are kept. A channel with a `g.meta.locks[channelId]`
   record keeps its /lock (only the key is read): @everyone denies SendMessages, SendMessagesInThreads,
   CreatePublicThreads, CreatePrivateThreads; other managed roles' allows of those become denies (admin/moderator
   exempt); the Moderator role gets allow SendMessages where the plan lets moderators write; the report notes kept
   locks. A channel adopted BY NAME: one warning per unmanaged role/member whose overwrite allows ViewChannel
   (w_foreignView). A RateLimitError on the channel PATCH (2 name/topic changes per channel per 10 min; src/bot.js
   rejects waits > 30 s) → the same edit again without name/topic + warning w_renameLater with the minutes.
3. **Community** (if `config.community.enable` and the guild lacks `COMMUNITY`): `guild.edit({ features: [...guild.features, 'COMMUNITY'],
   verificationLevel: ≥ Low, explicitContentFilter: AllMembers, rulesChannel: <first lang>.rules (fallback gate.language),
   publicUpdatesChannel: staff.updates (fallback staff.modlog) })`. On failure: warning, continue with fallbacks.
4. **Pass B**: all channels; Community-only types use their real type if the guild has `COMMUNITY`, else
   `TYPE_FALLBACK`. An existing text channel that should be announcement → `setType` when possible.
5. **Positions**: one `guild.channels.setPositions()` with plan order (categories in order, channels in order
   within each category).
6. **Channels not in the layout** (everything except layout ids claimed or stored, open tickets, channels in the
   tickets category, temp voice channels, threads), only after both passes. On every run, a Community server's
   rules / updates channel that points at such a channel is moved to <first lang>.rules / staff.updates. Without
   clean: warnings w_leftovers (visible to @everyone), w_leftoversMembers (visible to a language or the Moderator
   role, e.g. removed from the layout), w_cleanPreview (everything clean would delete: count + first names).
   With clean: the run deletes NOTHING; the ephemeral report lists the channels grouped by category ('+N more')
   with buttons `setup:clean:<token>` (Danger, 'Delete N channels') / `setup:cancel:<token>` (`components: { setup }`;
   in memory, 10 min TTL, single use, only the admin who ran it, ctx.isAdmin re-checked, only the newest list per
   server, refused while /setup runs). On Delete the list is re-checked (only what is still unmanaged), channels
   before categories, Community-required channels skipped, the channel the button was pressed in is deleted
   ~60 s later; the result (deleted names) replaces the message content and is posted in staff.chat.
7. **Guild settings**: system channel flags `SuppressJoinNotifications` + `SuppressJoinNotificationReplies`
   (when `welcome.deleteJoinMessages`); default notifications → only mentions; server icon from `assets.logo`
   when `branding.setServerIcon` and its hash changed (`g.meta.iconHash`).
8. **Invite**: permanent invite (maxAge 0) to `gate.language` unless `config.links.discord` is set; reuse
   `g.invite` if still valid.
9. **Emojis**: `g.emojis[name] = {id, animated, hash}` (sha1 of the file). Missing → upload (≤ 256 KB). Stored emoji
   with another hash → upload the new picture, then delete the old emoji (a failed upload keeps the old one and is
   retried next run). Adopted by name, or stored without hash → takes the current file's hash, no upload.
10. `g.setup = { done: true, at, community }`, then `await ctx.syncAll(guild)`.
11. Report embed (ephemeral): created/updated counts, Community status, invite, warnings, next steps (move bot
    role to top, give staff roles, test with an alt); with clean:true also the clean-up list and, in the ephemeral
    copy only, the Delete/Cancel buttons. Also posted in `staff.chat` (without buttons).
`onReady`: bot avatar from `assets.logo` when `branding.setBotAvatar` and hash ≠ `ctx.store.data.meta.avatarHash`
(once per process). If set up: warn in the console about stored channels that no longer exist.

### content — `src/features/content.js`
`sync`: for every `listChannelContent()` file → `ctx.channel(guild, channelKey)` (text/announcement only) →
`render` → `toPayloads` → `syncMessages(…, 'content:' + channelKey, …)`. Records `content:*` whose file was
removed → `syncMessages(…, [])`. `/refresh` (Administrator): `ctx.reload()` (show errors), `ctx.syncAll(guild)`, report.
Content files (both languages): `info.md` (modelled on the reference: "## Социальные сети / Our social" link list with
emoji, "## Как подключиться? / How to connect?" + `{servers}`, the `{invite}` link (Discord renders a server card),
and `{attach:banner}`), `rules.md`, `verify.md`, `donate.md`, `amnesty.md`, `becomemedia.md`.

### language — `src/features/language.js`
`sync`: panel in `gate.language` (record `panel:language`): optional banner embed (image `attachment://banner.<ext>`
from `config.language.panelImage`: a key of `config.assets` such as `bannerWide`, or a file name in assets/ — resolved
like `wipe.image`) + text embed from `content/templates/language-panel.md` (bilingual) + one row with buttons
`lang:set:ru` / `lang:set:en` (labels/emojis from `config.language.buttons`).
Button: the first pick is immediate; after a SUCCESSFUL change the member waits 30 s (`COOLDOWN_MS`) before switching
again (ephemeral "⏳ … in N s", in the language pressed). Pressing the language they already have always gets the
"already" reply, and a failed change starts no wait. Roles are set atomically with `member.roles.set([...current without
other language roles and without @everyone, target])`; ephemeral confirmation in the chosen language with links to its
rules/info/chat channels that exist (missing ones are left out); if `welcome.trigger === 'language'` →
`postWelcome(ctx, member, lang)`.
`init`: `guildMemberUpdate` exclusivity: a non-admin, non-bot member with ≥ 2 language roles keeps only the newly added
one. Every language-role change of a member (these checks and the button's `roles.set`) runs in a per-member queue
(`guildId:memberId`) and first re-reads the member (`guild.members.fetch({ user, force: true, cache: false })`). If the
update cannot tell which language is new (old member missing or partial, e.g. right after a restart, or nothing added),
the newest `AuditLogEvent.MemberRoleUpdate` `$add` of a language role for that member in the last 10 s decides (with a
partial old member it looks once more after 1.5 s); otherwise the first in `LANGS` order. `onReady`:
`guild.members.fetch()` then the same sweep (same queue and audit-log rule).

### welcome — `src/features/welcome.js`
`init`: `messageCreate` → delete `MessageType.UserJoin` system messages when `welcome.deleteJoinMessages`;
`guildMemberAdd` → if `welcome.trigger === 'join'` post the welcome in every language's welcome channel (skip bots) —
without the ping above the embed: the newcomer cannot see the welcome channels before picking a language, and a mention
in a channel they cannot view never notifies.
`export async function postWelcome(ctx, member, lang, { ping = true } = {})`: once per member per language
(`g.welcomed`), into `<lang>.welcome`: content = mention (if `pingUser` and `ping`, allowedMentions users:[id]), embed
in the style of the reference (author = server name + icon, description = rendered `welcome.<lang>.md` with `{user}`
`{username}` filled in after render, image = `config.assets.welcome` as attachment, thumbnail = member avatar
(`showAvatar`) or `config.assets.welcomeThumbnail`, colour `welcome.color` ?? brand, timestamp).

### moderation — `src/features/moderation/` (index.js + any extra files; NOT cases.js/actions.js)
Commands (ru localizations): `/ban user reason? duration? delete_messages?` (duration → tempban), `/unban user(autocomplete
from bans) reason?`, `/kick`, `/softban`, `/mute user duration? reason?` (default `moderation.defaultMuteDuration`, ≤ 28 d),
`/unmute`, `/warn user reason`, `/warnings user`, `/delwarn case_id`, `/clearwarns user`, `/purge amount user? contains?`,
`/slowmode seconds channel?`, `/lock channel? reason?`, `/unlock channel? reason?`, `/nick user nickname?`, `/case id`,
`/modlogs user`, `/userinfo user?`, `/serverinfo`, `/say message channel?` (default permission Administrator + runtime
`ctx.isAdmin`, like /wipe; `\n` → newline; no pings). `/slowmode`, `/lock`, `/unlock` need ModerateMembers (moderators
have it) plus ViewChannel on the channel. Hierarchy via `hierarchyError` (/delwarn and /clearwarns too, with the 'warn'
rules: not yourself, not the same or a higher role); responses ephemeral unless `moderation.publicResponses`; use
`actions.js` for warn/mute/kick/ban.
`/purge` never deletes pinned messages, the bot's persistent posts (ids in `g.messages` records) or anything in
`staff.modlog` / `staff.serverlog` / `staff.ticketlog` (refused there, admins included).
`/lock` refuses layout channels with `readonly` and channels nobody but staff can write in. It denies @everyone
SendMessages, SendMessagesInThreads, CreatePublicThreads, CreatePrivateThreads; switches every role and member overwrite
that allows one of them to deny (not the admin/moderator/bot roles, roles with Administrator, staff members or the bot);
and allows the Moderator role SendMessages only where moderators could already write. Before changing anything it writes
`g.meta.locks[channelId] = { everyone: {perm: true|false|null}, moderator: {SendMessages: …}, moderatorWrites,
roles: {id: [perms]}, members: {id: [perms]} }`. `/unlock` gives layout channels the plan's @everyone/Moderator state and
other channels exactly their state before the lock, gives switched roles/members their allows back, and refuses without a
lock record (also for channels closed by hand); older records `{ roles: [ids] }` are still undone. (`/setup` keeps a
locked channel locked — it only checks that the record key exists.)
Tempban scheduler (every 30 s + on ready): expired `g.tempbans` → unban + case `unban` by the bot, unless the user's latest
'member banned' audit-log entry was made by someone else (then only the entry is dropped). `guildBanRemove` clears the
entry, and so does a `guildBanAdd` whose audit-log executor is not the bot. On ready (and when a server becomes available
again) entries of users who are no longer banned are dropped (one `fetchBan` per entry).

### automod — `src/features/automod.js`
`messageCreate` (+ `messageUpdate` for invites/words): skip this bot, other bots and apps the server installed, webhooks,
system messages, staff (`ctx.isStaff`), `automod.exemptChannels` and ticket channels (`g.tickets.open[channelId]` or any
channel in the `tickets` category; threads count as their parent). A message a user-installed app posts for a member
(`message.interactionMetadata.user`, `authorizingIntegrationOwners.guildId` ≠ this guild) is that member's message
(punished, named in the notice and the log). Rules in order — antiSpam (> maxMessages in perSeconds per user; EVERY new
message counts, whatever other rule it breaks; delete the burst minus messages already removed, then quietly remove what
follows for perSeconds), blockedWords, antiInvite (allow invites to this guild: own invite code, vanity, or `fetchInvite`
→ same guild id, cached), massMention (> maxMentions unique user+role mentions). blockedWords/antiInvite read the text
plus forwarded messages (`message.messageSnapshots`: content + embeds) and, for app messages, their embeds; edits (text,
or an app's embeds) are re-checked for these two. Action: `delete` (delete + short self-deleting notice + compact
serverlog entry), `warn` (`warnMember` by the bot), `mute` (`timeoutMember(…, { extendOnly: true })` by the bot, rule
duration; a longer existing mute is kept and the log says "Already muted until …"). Reasons via `localizedReason`
(case/mod-log/audit log in staffLanguage, DM in the member's language). First match wins. Exports
`removedByAutomod(messageId)` (true for 2 min after automod deleted it) for serverlog.

### serverlog — `src/features/serverlog.js`
To `staff.serverlog`, toggled by `config.logging`: message delete (incl. bulk; attachments listed by name under
"Attachments (no longer available)", never as links), edit (with jump link), member join (account age, ⚠ if < 7 days) /
leave (roles), nickname & role changes (language roles left out: a language switch makes no entry), bans/unbans not made
by the bot, voice join/leave/move (`logging.voice`). Skip bots' messages, the log channels themselves, admin-only channels
(plan `adminOnly`, or a hand-made channel inside an `adminOnly` staff category; a thread counts as its parent, a voice
channel's text chat as the voice channel; channels not in the cache are skipped; voice entries leave the admin-only side
out), and messages automod removed (`removedByAutomod` from automod.js; the two modules import each other and only call
each other at event time). Language `config.staffLanguage`.

### tickets — `src/features/tickets.js`
`sync`: panel per language in `<lang>.tickets` (record `panel:tickets:<lang>`), text from
`content/templates/tickets-panel.<lang>.md`, button `ticket:open:<lang>`. Open → modal `ticket:modal:<lang>`
(subject, description) → private channel in category `tickets` (`ticket-0001-name`, overwrites: @everyone deny view,
user + Moderator allow, bot allow) → intro embed + Close/Claim buttons, pings (allowedMentions!). Max open per user.
Close: the button gives a private confirmation (`ticket:confirmclose:<channelId>`); `/ticket close` closes at once for
staff, the author gets the same confirmation first. On close the bot takes the last `tickets.transcriptLimit` messages and downloads the files posted in the ticket (up to
8 MB each, at most 50 files / 50 MB per ticket, within a 2-minute budget; nothing is downloaded when there is no
`staff.ticketlog` channel). The transcript names saved files and marks the others "not saved (too large / too many
files / download failed / no ticket-log channel)". A copy of the transcript is written to
`<data>/transcripts/ticket-0001_<UTC date>.txt` (never overwritten; a retry with an identical transcript reuses it).
Then ONE message decides: the summary embed + the transcript .txt, no attachments (a transcript over 4 MB is split
into `ticket-0001-partN.txt`; only part 1 goes here). If `staff.ticketlog` refuses it, nothing else is posted and
(transcriptLimit > 0) the ticket stays open with a notice. Once it is in, the ticket is closed (notice, channel deleted
~5 s later, DM), and the remaining transcript parts and the files follow best effort as "📎 Ticket #0001: files, part N
of M" (≤ 10 files and ≤ 4 MB per message; a bigger file alone); files of a message that fails are named in one note in
`staff.ticketlog` and in a console warning. Every ticket-log post of a close carries a per-ticket `nonce` with
`enforceNonce`, so an upload retried after a REST timeout gets Discord's existing message back instead of a second
summary. Without a `staff.ticketlog` channel the ticket is closed all the same, with the local copy as the record and
one console warning, unless that copy could not be written either (then it stays open). Anti-spam: 5 min
cooldown after opening a ticket (staff exempt); a ticket being closed still counts toward `maxOpenPerUser`; the
Moderator role is pinged at most once per member every 10 min. `onReady`/`sync` do nothing while `guild.available`
is false. The panel template gets the var `{maxFileSize}`. Test hook: named export `ticketIO`
{ download(url, { maxBytes, timeoutMs }) → Buffer, transcriptDir() }.
`/ticket add|remove user`, `/ticket close`. `channelDelete` cleans `g.tickets.open`.

### tempvoice — `src/features/tempvoice.js`
`voiceStateUpdate`: joining a hub (`ctx.plan.hubs`) creates `🔊│{username}` (config `tempVoice.name`) in the hub's
category with the category's overwrites + owner allow ManageChannels/MoveMembers/Speak/Stream — never
ViewChannel/Connect (seeing and joining come from the language role, so an owner who switches language loses the
channel), moves the member (10 s cooldown; reuse an existing own channel); temp channels are deleted when empty.
`onReady` cleans stale ones (skipped while `guild.available` is false); `channelDelete` cleans store.

### wipe — `src/features/wipe.js`
`/wipe promocode [server_ip] [note]` (default permission Administrator; runtime `ctx.isAdmin`). Validates the
promocode (one line, no backticks) and resolves the IP: option → `config.wipe.serverIp` → first `config.servers`
entry with an address (`wipeServerIp`). Replies with an ephemeral PREVIEW (admin's language, no ping) and
Post/Cancel buttons (`wipe:post:<id>` / `wipe:cancel:<id>`, in-memory, 10 min TTL, single use). Post → for each
language with a `<lang>.wipe` channel: `buildWipePayload(ctx, guild, lang, data)` (template
`content/templates/wipe.<lang>.md` via `render` + `fillVars` with `{promocode} {serverIp} {note} {store} {discord}`,
embed + `config.wipe.image` banner, content `@everyone`/`@here` per `config.wipe.ping` with matching
allowedMentions), crosspost when it is an announcement channel, then an audit embed in `staff.serverlog`.
