<!--
  Russian "info" channel (layout key ru.info, see config/layout.js).
  The bot posts this text there and keeps it up to date: after editing, restart the bot or run
  /refresh in Discord. Comments like this one are never posted.

  Placeholders:
    {link:NAME}    a link from config/config.js → links (store, vk, tiktok, site, siteMirror)
    {invite}       the Discord invite (config.js → links.discord, or the invite /setup created)
    {emoji:NAME}   the server emoji made from assets/emojis/NAME.png, else config.js → emojiFallbacks
    {servers}      the game server list (config.js → servers and serverLine)
    {channel:KEY}  a clickable channel of this language (rules, info, tickets, amnesty, chat …)
                   or a full key such as {channel:gate.language}
    {role:KEY}     a role mention (admin, moderator, ru, en); nobody gets pinged
    {server}       the Discord server name
    {attach:NAME}  a picture from assets/ (config.js → assets.NAME, or a file name)
    ---            a line with only three dashes starts a new message (max. 2000 characters each)
    <https://…>    a link in angle brackets is shown without a preview

  The invite is deliberately NOT in angle brackets, so Discord shows it as a server card.
  The "---" line puts the banner in a second message, right under that card.
  A picture for one language only (assets/banner.ru.png) is used instead of assets/banner.png.
  To hide a link, set it to an empty value ('') in config.js — the whole line disappears.
-->
## Социальные сети {emoji:online}
Магазин: <{link:store}> {emoji:store}
ВКонтакте: <{link:vk}> {emoji:vk}
Discord: {invite} {emoji:discord}
TikTok: <{link:tiktok}> {emoji:tiktok}
Сайт: <{link:site}> {emoji:site}
Сайт (зеркало для РФ): <{link:siteMirror}> {emoji:site}

## Как подключиться? {emoji:servers}
{servers}
---
{attach:banner}
