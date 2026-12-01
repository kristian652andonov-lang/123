<!--
  Russian "amnesty" channel (layout key ru.amnesty, see config/layout.js).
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

  Adjust the conditions (e.g. "once every 30 days") to your own policy.
-->
## ⭐ Амнистия
Тебя забанили на нашем игровом сервере, и ты хочешь вернуться? Подай заявку на разбан.

**Как подать заявку**
Открой тикет в {channel:tickets} и укажи:
1. Свой SteamID64 или ссылку на профиль Steam.
2. Дату бана (можно примерно).
3. Причину бана, если ты её знаешь.
4. Почему, по-твоему, тебя стоит разбанить.

Ответ придёт в этом же тикете.

**Важно**
- Подать заявку можно не чаще одного раза в 30 дней.
- Заявки без нужных данных, грубые или с ложной информацией не рассматриваются.
- Каждую заявку рассматривают индивидуально, разбан не гарантирован.
- Не пиши администрации в личные сообщения: заявки принимаются только через тикеты.
