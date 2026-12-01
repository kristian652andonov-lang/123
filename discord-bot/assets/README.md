# Images

Put your pictures (logos, banners…) in this folder. Either rename them to the names
below, or change the names in `config/config.js` → `assets`. The extension doesn't
matter: `.png`, `.gif`, `.jpg`, `.jpeg` and `.webp` all work.

| File name | Where it appears | Good size |
|---|---|---|
| `logo.png` | server icon, the bot's avatar, small icon on the bot's messages | 512 × 512, square |
| `banner.png` | under the info posts (like the big "ROSE RUST" banner) and above the language-selection panel | about 1200 × 480 |
| `welcome.gif` (or `.png`) | the big picture under every welcome message | about 800 × 400 |

**Different picture per language:** add `banner.ru.png` / `banner.en.png` (or
`welcome.ru.gif` / `welcome.en.gif`). They are used for that language instead of the
normal one.

## Custom emojis (`emojis/` folder)

Small square images (128 × 128, max 256 KB each) put into `assets/emojis/` are uploaded
as server emojis by `/setup`. The file name is the emoji name. The info posts already use
these names — if a file exists, it replaces the normal emoji automatically:

| File | Replaces | Used for |
|---|---|---|
| `online.png` | 🟢 | the dot next to the headings |
| `store.png` | 🛒 | Store / Магазин |
| `vk.png` | 💙 | VK |
| `discord.png` | 💬 | Discord |
| `tiktok.png` | 🎵 | TikTok |
| `site.png` | 🌐 | website links |
| `servers.png` | 🖥️ | "How to connect?" heading |
| `signal.png` | 📶 | after every game server line |

After adding or changing pictures: run `/setup` again (for the server icon and emojis)
or `/refresh` (for posts), or just restart the bot.
