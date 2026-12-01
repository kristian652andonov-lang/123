# Images

The Plaque Rust pictures from your gallery are already here. The file names below are
what the bot looks for; they are set in `config/config.js` → `assets` (and
`language.panelImage`). The extension doesn't matter: `.png`, `.gif`, `.jpg`, `.jpeg`
and `.webp` all work.

| File | Picture | Where it appears |
|---|---|---|
| `logo.png` | "PR" slime monogram | server icon, the bot's avatar, small icon on the bot's messages |
| `banner.png` | "PLAQUE RUST" (2 : 1) | under the info posts, like the big banner in the reference screenshot |
| `banner-wide.png` | "PR + PLAQUE RUST" (3 : 1) | top of the language-selection panel, the first thing new members see |
| `welcome.png` | slim "PLAQUE RUST" (5 : 1) | the picture under every welcome message |
| `backpack.png` | slime backpack mascot | small picture in the top-right corner of welcome messages |
| `logo-text.png` | "PLAQUE RUST" (square) | spare: not used yet |

To use a different picture, replace the file (keep the name), or change the name in
`config/config.js`.

**Different picture per language:** add e.g. `banner.ru.png` / `banner.en.png` or
`welcome.ru.gif` / `welcome.en.gif`. They are used for that language instead of the
normal one. A GIF works too, e.g. an animated `welcome.gif`.

## Custom emojis (`emojis/` folder)

Images in `assets/emojis/` are uploaded as server emojis by `/setup`. They must be
square and at most 256 KB each. The file name becomes the emoji name. Texts use them as
`{emoji:NAME}`; if the file doesn't exist, the normal emoji in the right-hand column is
used instead:

| File | Without the file | Used for |
|---|---|---|
| `plaque.png` ✅ | ☣️ | the PR logo, usable anywhere as `{emoji:plaque}` |
| `store.png` ✅ (backpack) | 🛒 | Store / Магазин line in the info posts |
| `online.png` | 🟢 | the dot next to the headings |
| `vk.png` | 💙 | VK |
| `discord.png` | 💬 | Discord |
| `tiktok.png` | 🎵 | TikTok |
| `site.png` | 🌐 | website links |
| `servers.png` | 🖥️ | "How to connect?" heading |
| `signal.png` | 📶 | after every game server line |

✅ = already added from your gallery.

After adding or changing pictures: run `/setup` again (for the server icon and emojis)
or `/refresh` (for posts), or just restart the bot.
