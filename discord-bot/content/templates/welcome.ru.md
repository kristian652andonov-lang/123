<!--
  Russian welcome message, posted by the bot in the Russian welcome channel (layout key ru.welcome)
  as an embed, with the picture from assets/ (config/config.js → assets.welcome) underneath.
  Edits are used for the next welcome right away. Comments like this one are never posted.

  Placeholders:
    {user}          the new member as a clickable mention (inside the embed it does not ping;
                    config.js → welcome.pingUser adds a ping above the embed)
    {username}      the new member's name as plain text
    {server}        the Discord server name
    {channel:KEY}   a clickable channel of this language: rules, info, chat, teammates, tickets …
    {emoji:NAME}    a server emoji (see assets/README.md)
  A first line starting with "# " would become the bold title of the embed.
-->
Добро пожаловать ˚₊‧
ʕ•ᴥ•ʔ ˚₊‧ Привет, {user}! Рады видеть тебя на {emoji:plaque} **{server}** 🏕️
·ᵕ· 🍖 Как дела? Надеемся, у тебя всё хорошо! ˚₊‧
‧₊˚ ︶꒷꒦︶︶꒷꒦︶︶꒷꒦︶ ˚₊‧
Хватай камень, набери дерева — и вперёд на охоту 🏹
🔥 ⋯ ✦ Загляни в эти каналы ~ ⋮
📕 ・˚₊ {channel:rules}
📣 ・˚₊ {channel:info}
💬 ・˚₊ {channel:chat}
🔎 ・˚₊ {channel:teammates}
