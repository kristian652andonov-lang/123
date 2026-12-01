# Bilingual Discord server bot (🇷🇺 RU / 🇬🇧 EN)

A Discord bot that **builds your whole server** and then runs it. New members can
only see the server-selection channel, where they pick Русский or English. They get
one language role (never both), and only their language's channels open up. Admins see
everything.

What `/setup` builds, modelled on your reference server:

```
ВАЖНОЕ • IMPORTANT
  # 🌏・𝙎𝙀𝙍𝙑𝙀𝙍-𝙎𝙀𝙇𝙀𝘾𝙏𝙄𝙊𝙉     ← the ONLY channel new members see (language buttons)
  # 👋・𝙒𝙀𝙇𝘾𝙊𝙈𝙀  # 🌠・𝙑𝙀𝙍𝙄𝙁𝙔-𝙏𝘼𝙂  # 💰・𝘿𝙊𝙉𝘼𝙏   (per language)
𝐅𝐄𝐄𝐃𝐁𝐀𝐂𝐊              # 📩│создание-тикета        (ticket button)
💎 The amnesty 💎      # ⭐амнистия
ИНФОРМАЦИЯ             📢 объявления · ☢️ вайп (/wipe posts) · blog · вакансии, # правила,
                       # информация (auto info post), # достижения-и-рекорды, # стать-медиа
КОММУНИКАЦИЯ           # chat, 💡 ваши-идеи (forum), # медиа-контент, # поиск-тиммейтов, # отзывы, # bot-command
СВОБОДНЫЕ КАНАЛЫ       🎙 Трибуна, 🔊 Chillzone #1-3, 🔒 ========, 🔊 Комната ожидания
СОЗДАНИЕ КАНАЛА        🔊 ➕ Создание каналов      (join → get your own voice channel)
… the same again in English for English speakers …
🛡️ STAFF               staff-announcements, staff-chat, staff-commands (bot commands), 👑 admin-chat,
                       🔊 Staff Voice, 🔊 Staff Meeting, 🔊 👑 Admin Voice      (👑 = admins only)
📜 LOGS                mod-log, server-log, ticket-log, discord-updates
```

## Features

- **Language gate**: 🇷🇺/🇬🇧 buttons. Members can only ever hold one language role. They
  can switch with the other button: the first pick is immediate, and after that at most once
  every 30 seconds. Admins and the owner see both languages.
- **Info posts**: the bot posts and updates the info channel of each language: social
  links, how to connect to your game servers, your Discord invite card, and your banner.
  Rules and the other info channels work the same way, written as simple text files.
- **Wipe announcements**: `/wipe promocode:…` (admins only) posts "the server has wiped",
  with the promocode for your website, the server IP, the store link and the Discord link,
  in the ☢️ wipe channel of each language. Only the bot posts there. You see a preview first,
  because the post pings everyone. The IP and links come from `config/config.js`.
- **Staff area**: staff announcements, staff chat, a staff-commands channel for bot
  commands, staff voice channels, and an admin-only chat and voice channel. A separate
  logs category holds all the bot's logs.
- **Custom welcome messages**: Discord's "X joined the server" messages are removed. A
  cute welcome embed with your picture is posted instead, in the member's language.
- **Moderation**: ban (also temporary), unban, kick, softban, mute, unmute, warn (with
  automatic punishments), warnings, purge, slowmode, lock/unlock, nickname, case history.
  Every action gets a numbered case in `#mod-log`, and the member gets a DM in their
  language.
- **Automod**: blocks invites to other servers, spam, mass mentions and an optional
  blocked-words list. It also checks forwarded messages and messages members post with
  their own apps. Staff and ticket channels are never affected, and an automatic mute never
  shortens a longer one.
- **Server log**: deleted and edited messages, joins and leaves, nickname and role
  changes (language switches are left out), bans made by hand, and optionally voice
  activity. The admin-only chat and voice are never logged, because moderators can read the
  log.
- **Tickets**: a button opens a short form, which creates a private channel with staff.
  Closing it saves a transcript to `#ticket-log` and to `data/transcripts/`, then posts the
  files from the ticket (up to 8 MB each) to `#ticket-log` too. If the transcript can't be
  posted there, the ticket stays open. Files that can't be uploaded are listed in a note in
  `#ticket-log`. A member can open a new ticket at most every 5 minutes.
- **Join-to-create voice**: joining "➕ Create a channel" gives you your own voice channel,
  which is deleted when it's empty.

---

## Setup (about 15 minutes)

### 1. Install Node.js
Download the **LTS** version from <https://nodejs.org> and install it (defaults are fine).

### 2. Get the bot files
Download this folder (`discord-bot`) to your PC, e.g. on GitHub: **Code → Download ZIP**,
extract it, and open the `discord-bot` folder.

### 3. Create the bot in Discord
1. Open <https://discord.com/developers/applications> → **New Application** → give it a name.
2. Left menu **Bot**:
   - **Reset Token** → copy the token (keep it secret — it controls your bot).
   - Scroll to **Privileged Gateway Intents** and turn ON **SERVER MEMBERS INTENT** and
     **MESSAGE CONTENT INTENT** → **Save Changes**.
3. Left menu **Installation** → set **Install Link** to **None** → **Save Changes**. Then
   **Bot** → turn **Public Bot** OFF → **Save Changes**. Only you can add the bot to a server
   now; otherwise anyone who knows its ID could add it to their own server.
4. Left menu **General Information** → copy the **Application ID**.

### 4. Create your server and invite the bot
1. In Discord: **+** (Add a Server) → **Create My Own** → **For a club or community** → name it.
2. Open this link in your browser (replace `APP_ID` with your Application ID), choose your
   new server and press **Authorize**:
   ```
   https://discord.com/oauth2/authorize?client_id=APP_ID&scope=bot%20applications.commands&permissions=8
   ```
   (`permissions=8` = Administrator. It is needed to create channels and roles, and to turn on Community mode.)

### 5. Add your pictures and texts
- Your Plaque Rust logo, banners and backpack mascot are already in **`assets/`**.
  [`assets/README.md`](assets/README.md) says which picture appears where and how to
  swap one.
- Open **`config/config.js`** (Notepad is fine) and fill in:
  - **your server's IP**: `servers` → `address`, e.g. `'123.45.67.89:28015'`. The info post
    ("How to connect?") and `/wipe` both use it.
  - your links: the store and website are already `https://plaquerust.xyz/`. Add VK or
    TikTok if you have them. An empty link (`''`) hides its line.
- The texts live in **`content/`**:
  - `content/channels/ru/info.md` / `content/channels/en/info.md`: the info posts.
  - `rules.md` and the other files: rules, donate, verify-tag, amnesty, become-media.
    ⚠ These are **examples**, for instance the 30-day amnesty rule and the verify-tag bonus.
    Read `donate.md`, `amnesty.md`, `verify.md` and `becomemedia.md` in both `ru/` and `en/`
    and change them to your real rules before you run `/setup`. Everyone can see them
    straight away.
  - `content/templates/welcome.ru.md` / `welcome.en.md`: the welcome message.
  - `language-panel.md`, `tickets-panel.*.md`: the panels.

### 6. Start the bot
- **Windows**: double-click **`start.bat`**. The first time, Notepad opens a file called
  `.env`. Paste your token after `DISCORD_TOKEN=`, save it and close Notepad. The bot
  installs what it needs and starts.
- **Mac / Linux**:
  ```bash
  npm install
  ```
  ```bash
  cp .env.example .env
  ```
  Edit `.env`, then:
  ```bash
  npm start
  ```
- Optional: `npm run check` checks your settings, texts and pictures without starting the bot.
- `.env` also has an optional `GUILD_ID`. You can leave it empty. The first server where you
  run `/setup` becomes the bot's **home server**, and the bot does nothing in any other
  server.

You should see `Logged in as …` and `Ready.` in the window. Keep the window open, because
the bot only works while it's running.

### 7. Build the server
1. In Discord: **Server Settings → Roles** → drag the bot's role to the **very top**.
2. In any channel, type **`/setup`**, pick the option **`clean: True`** and press Enter.
   The bot builds every role, category and channel (1–2 minutes) and shows a report. A copy
   of the report is also posted in **💬・staff-chat**.
3. Because `clean` was on, the report also lists the channels that are **not** in the layout,
   with a **Delete** button. On a fresh server these are Discord's default `#general` and
   `General` channels and their two categories. Check the list and press the button. The
   channel you are in is deleted a minute later.
   ⚠ `clean` deletes **every** channel and category that is not in `config/layout.js`,
   together with its messages. Use it on a new server, and always read the list first.
4. Give yourself or your staff the **👑 Admin** or **🛡️ Moderator** role.
5. Test with a second Discord account: it should only see the server-selection channel.

---

## Everyday use

| You want to… | Do this |
|---|---|
| Announce a wipe | `/wipe promocode:CODE` → check the preview → **Post** |
| Change a text (info, rules, welcome, wipe post, panels) | edit the file in `content/`, then `/refresh` |
| Change links, the server IP or game servers | edit `config/config.js`, then `/refresh` |
| Rename / add channels | edit `config/layout.js`, then `/setup` |
| Remove a channel | delete it in Discord (removing it from `config/layout.js` only makes the bot stop managing it), or run `/setup clean:True`, which shows a list before deleting |
| Change pictures | replace the file in `assets/`: `/setup` updates the server icon and emojis, `/refresh` updates posts and panels, and the bot's avatar changes the next time the bot starts |
| Make someone a moderator | give them **🛡️ Moderator**. Like everyone else, they pick a language with the buttons and only see that section. To show moderators both sections, set `staff.moderatorsSeeBothLanguages: true` in `config/config.js` |
| Add another bot (e.g. a music bot) | give it **both** language roles (🇷🇺 and 🇬🇧) so it can see and join both sections. Bots may hold both. For staff channels, also give it 🛡️ Moderator |
| Post as the bot | `/say` |
| Update the bot to a new version | replace the files, but keep `config/`, `content/`, `assets/`, `data/` and `.env`. Start the bot, then run `/setup` once, because permission changes in a new version only reach your server through `/setup` |

### Commands

| Command | Who | What it does |
|---|---|---|
| `/setup [clean]` | Admin | Builds or repairs the whole server. Safe to run again. With `clean: True` it also offers to delete the channels that are not in the layout (shows the list first) |
| `/refresh` | Admin | Re-reads the config and texts, and updates all posts and panels |
| `/wipe promocode [server_ip] [note]` | Admin | Wipe announcement in every wipe channel: promocode, server IP, store and Discord links. Shows a preview first. `server_ip` overrides the IP from the config for this one post |
| `/ban user [reason] [duration] [delete_messages]` | Ban Members | Ban. With a `duration` (e.g. `7d`) the ban is temporary |
| `/unban user [reason]` | Ban Members | Unban (start typing a name to pick from the ban list) |
| `/kick user [reason]` | Kick Members | Kick |
| `/softban user [reason] [delete_messages]` | Ban Members | Kick and delete their recent messages (default: last 24 h) |
| `/mute user [duration] [reason]` | Timeout Members | Discord timeout (`10m`, `1h`, `2d`, `1ч`, `3д`…, max 28 days) |
| `/unmute user [reason]` | Timeout Members | Remove timeout |
| `/warn user reason` | Timeout Members | Warning. Automatic mute, kick or ban at 3 / 5 / 7 warnings (configurable) |
| `/warnings user` · `/delwarn case_id` · `/clearwarns user` | Timeout Members | View, remove or clear warnings (not your own, and not those of someone with the same or a higher role) |
| `/purge amount [user] [contains]` | Manage Messages | Delete up to 100 recent messages. Pinned messages and the bot's panels and info posts are kept. Not available in the log channels |
| `/slowmode seconds [channel]` | Timeout Members | Slowmode (0 = off) |
| `/lock [channel] [reason]` · `/unlock …` | Timeout Members | Stop or allow members writing in a channel, threads included. Moderators can still write where they could before. Read-only channels (rules, wipe, logs…) can't be locked or opened. `/unlock` only undoes a `/lock` and restores exactly what was there |
| `/nick user [nickname]` | Manage Nicknames | Change or reset a nickname |
| `/case id` · `/modlogs user` | Timeout Members | Show a case, or a member's history |
| `/userinfo [user]` · `/serverinfo` | everyone | Info |
| `/say message [channel]` | Admin | Post a message as the bot (`\n` = new line) |
| `/ticket add/remove/close` | staff / ticket owner | Manage a ticket |

---

## Keeping the bot online 24/7

The bot works only while it is running. If you close the window, the buttons, welcome
messages and automod stop. Options:
- Leave your PC on with `start.bat` running. It restarts the bot by itself if the bot crashes
  or the internet drops. It only waits for a key press when a setting needs fixing.
  Don't click inside the window: selecting text there pauses the bot until you press **Esc**.
  This is a Windows console feature.
- Rent a small VPS (any cheap Linux server). Copy the folder there, then run:
  ```bash
  npm install
  ```
  ```bash
  npm install -g pm2
  ```
  ```bash
  pm2 start src/index.js --name discord-bot
  ```
  ```bash
  pm2 startup
  ```
  If `pm2 startup` prints a command (starting with `sudo env PATH=…`), copy and run it, then:
  ```bash
  pm2 save
  ```
  The bot now starts by itself after a reboot. All its data is in the `data` folder
  (`db.json` and the ticket transcripts). Copy that folder if you move the bot.

## Troubleshooting

| Problem | Fix |
|---|---|
| `Discord refused the privileged intents` | Developer Portal → Bot → turn on **SERVER MEMBERS** and **MESSAGE CONTENT** intents |
| `Discord rejected the token` | Developer Portal → Bot → **Reset Token**, paste the new one into `.env` |
| Slash commands don't appear | Wait a minute, press Ctrl+R in Discord. If they still don't appear, invite the bot again with the link from step 4 |
| "My role is not high enough" | Server Settings → Roles → drag the bot's role to the top |
| New members still see `#general` | Delete that channel, or run `/setup clean: True` and confirm the list |
| The `/setup` report says Community mode could not be turned on | Turn it on yourself: Server Settings → Enable Community. In the wizard, pick **📕・правила** as the Rules channel and **📢・discord-updates** as the Community Updates channel. Don't pick "Create one for me": that makes channels new members can see. Then run `/setup`. The announcement channels are converted automatically. The forum (💡 ideas) and stage (Трибуна / Tribune) stand-ins can't be converted: delete them and run `/setup` again |
| A music or other bot can't join the voice channels | Give it both language roles (see *Everyday use*) |
| A new moderator "can't see the server" | They need to pick a language with the buttons, like everyone else |
| The `/setup` report says a channel was not renamed | Discord allows only 2 name or topic changes per channel every 10 minutes. Run `/setup` again after the number of minutes the report gives. Everything else was already fixed |
| Commands don't appear in a second server | The bot only works in its home server, the first one where `/setup` ran (or `GUILD_ID` in `.env`) |
| The bot stopped answering ("This interaction failed") and its window shows *Select* in the title | Text in the console window is selected. Press **Esc** |
| You (the owner) see both languages | That's normal: owners and admins see everything. Test with a second account |
| An info post didn't update | Run `/refresh`. If a post or panel was deleted by hand, the bot puts it back by itself within a few seconds |

## Files

```
config/config.js      settings: links, game servers, colours, moderation and automod options
config/layout.js      categories and channels (names in both languages)
content/channels/     posts the bot keeps in channels (ru/…, en/…)
content/templates/    welcome message and panels
assets/               your pictures and custom emojis
data/db.json          the bot's memory (cases, tickets…) — created automatically
data/transcripts/     a copy of every closed ticket's transcript
src/                  the bot's code (see docs/DEVELOPING.md)
```
