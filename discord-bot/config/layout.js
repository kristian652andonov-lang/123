// =============================================================================
//  SERVER LAYOUT — the categories and channels /setup creates.
//
//  • name: one string (same for both languages) or { ru: '…', en: '…' }.
//  • key:  how the bot recognises a channel. Keys marked "used by the bot" must
//          stay (you can still rename the channel). The texts in content/ also link
//          to chat, teammates, amnesty, becomemedia, mediacontent, rules, info and
//          tickets — if you remove one of those, edit the texts that mention it.
//          Everything else can be renamed, reordered or added freely — re-run /setup.
//  • type: 'text' (default) | 'announcement' | 'forum' | 'voice' | 'stage'
//  • readonly: members can read but not write (admins and the bot can).
//  • reactions: false → members can't add reactions either (readonly channels only).
//  • locked: (voice) visible, but nobody can join — used for divider lines.
//  • tempVoiceHub: (voice) joining it creates a personal voice channel.
//  • topic: channel description (text channels), string or { ru, en }.
//  • gate channels only:
//      perLanguage: true → one copy per language, each visible only to that language
//      without perLanguage the channel is visible to EVERYONE, even before choosing a
//      language — only the language selector should be like that (npm run check warns).
//  • staff channels only: adminOnly: true → hidden from moderators too (admins only).
//
//  Removing a channel from this file does NOT delete it in Discord: the bot just stops
//  managing it (members who could see it still can). Delete it in Discord, or run
//  /setup clean:true — it lists everything that is not in this file and asks before deleting.
//  /setup's report warns about such channels.
//
//  Text-channel names: Discord turns them lowercase and replaces spaces with "-".
//  The bold-italic capitals (𝘼…𝙕) are special Unicode letters, so they stay as is.
// =============================================================================

export default {
  // ---------------------------------------------------------------------------
  //  Visible to EVERYONE. Holds the language selector — the ONLY channel a new
  //  member can see. The per-language channels listed here appear under it once
  //  the member has picked a language (each member only sees their own language).
  // ---------------------------------------------------------------------------
  gate: {
    name: 'ВАЖНОЕ • IMPORTANT',
    channels: [
      {
        key: 'language', // used by the bot (language selection panel)
        name: '🌏・𝙎𝙀𝙍𝙑𝙀𝙍-𝙎𝙀𝙇𝙀𝘾𝙏𝙄𝙊𝙉',
        everyone: true,
        readonly: true,
        reactions: false,
        topic: 'Выбери язык • Choose your language',
      },
      {
        key: 'welcome', // used by the bot (welcome messages)
        perLanguage: true,
        readonly: true,
        name: '👋・𝙒𝙀𝙇𝘾𝙊𝙈𝙀',
        topic: { ru: 'Новые игроки сервера', en: 'New players of the server' },
      },
      { key: 'verify', perLanguage: true, readonly: true, name: '🌠・𝙑𝙀𝙍𝙄𝙁𝙔-𝙏𝘼𝙂' },
      { key: 'donate', perLanguage: true, readonly: true, name: { ru: '💰・𝘿𝙊𝙉𝘼𝙏', en: '💰・𝘿𝙊𝙉𝘼𝙏𝙀' } },
    ],
  },

  // ---------------------------------------------------------------------------
  //  Created ONCE PER LANGUAGE. Each copy is visible only to that language's role.
  // ---------------------------------------------------------------------------
  sections: [
    {
      key: 'feedback',
      name: '𝐅𝐄𝐄𝐃𝐁𝐀𝐂𝐊',
      channels: [
        // used by the bot (ticket panel)
        { key: 'tickets', readonly: true, name: { ru: '📩│создание-тикета', en: '📩│create-ticket' } },
      ],
    },
    {
      key: 'amnesty',
      name: '💎 The amnesty 💎',
      channels: [{ key: 'amnesty', readonly: true, name: { ru: '⭐амнистия', en: '⭐amnesty' } }],
    },
    {
      key: 'information',
      name: { ru: 'ИНФОРМАЦИЯ', en: 'INFORMATION' },
      channels: [
        { key: 'announcements', type: 'announcement', readonly: true, name: { ru: '🔔・объявления', en: '🔔・announcements' } },
        // used by the bot (/wipe posts here; only the bot and admins can write)
        {
          key: 'wipe',
          type: 'announcement',
          readonly: true,
          name: { ru: '☢️・вайп', en: '☢️・wipe' },
          topic: { ru: 'Вайпы, промокоды и IP сервера', en: 'Wipes, promocodes and the server IP' },
        },
        { key: 'blog', type: 'announcement', readonly: true, name: '🛠・blog' },
        { key: 'vacancies', type: 'announcement', readonly: true, name: { ru: '📑・вакансии', en: '📑・vacancies' } },
        { key: 'rules', readonly: true, name: { ru: '📕・правила', en: '📕・rules' } }, // used by the bot
        { key: 'info', readonly: true, name: { ru: '📣・информация', en: '📣・information' } }, // used by the bot
        { key: 'achievements', readonly: true, name: { ru: '👑・достижения-и-рекорды', en: '👑・achievements-and-records' } },
        { key: 'becomemedia', readonly: true, name: { ru: '🎬・стать-медиа', en: '🎬・become-media' } },
      ],
    },
    {
      key: 'communication',
      name: { ru: 'КОММУНИКАЦИЯ', en: 'COMMUNICATION' },
      channels: [
        { key: 'chat', name: '💬・chat' },
        { key: 'ideas', type: 'forum', name: { ru: '💡・ваши-идеи', en: '💡・your-ideas' } },
        { key: 'mediacontent', name: { ru: '🎥・медиа-контент', en: '🎥・media-content' } },
        { key: 'teammates', name: { ru: '🔎・поиск-тиммейтов', en: '🔎・find-teammates' } },
        { key: 'reviews', name: { ru: '📢・отзывы', en: '📢・reviews' } },
        { key: 'botcommands', name: { ru: '🤖・bot-command', en: '🤖・bot-commands' } },
      ],
    },
    {
      key: 'voice',
      name: { ru: 'СВОБОДНЫЕ КАНАЛЫ', en: 'FREE CHANNELS' },
      channels: [
        { key: 'stage', type: 'stage', name: { ru: 'Трибуна', en: 'Tribune' } },
        { key: 'chill1', type: 'voice', name: '│⚪ Chillzone #1' },
        { key: 'chill2', type: 'voice', name: '│⚪ Chillzone #2' },
        { key: 'chill3', type: 'voice', name: '│⚪ Chillzone #3' },
        { key: 'divider', type: 'voice', locked: true, name: '========================' },
        { key: 'waiting', type: 'voice', name: { ru: '│⚫ Комната ожидания', en: '│⚫ Waiting room' } },
      ],
    },
    {
      key: 'create',
      name: { ru: 'СОЗДАНИЕ КАНАЛА', en: 'CREATE A CHANNEL' },
      channels: [
        // used by the bot (join-to-create voice)
        { key: 'voicehub', type: 'voice', tempVoiceHub: true, name: { ru: '➕ Создание каналов', en: '➕ Create a channel' } },
      ],
    },
  ],

  // ---------------------------------------------------------------------------
  //  STAFF ONLY — a list of categories. Admin + Moderator see them;
  //  `adminOnly: true` (on a channel or a whole category) = only Admins.
  //  Staff channel keys must be unique across all staff categories.
  // ---------------------------------------------------------------------------
  staff: [
    {
      key: 'staff',
      name: '🛡️ STAFF',
      channels: [
        {
          key: 'announcements',
          readonly: true,
          name: '📢・staff-announcements',
          topic: 'News for the team — only admins can post here',
        },
        { key: 'chat', name: '💬・staff-chat', topic: 'Team chat' }, // used by the bot (/setup report)
        {
          key: 'commands',
          name: '🤖・staff-commands',
          topic: 'Commands for this bot and other bots — please keep chatting in staff-chat',
        },
        { key: 'adminchat', adminOnly: true, name: '👑・admin-chat', topic: 'Admins only' },
        { key: 'voice', type: 'voice', name: '│🛡️ Staff Voice' },
        { key: 'meeting', type: 'voice', name: '│📋 Staff Meeting' },
        { key: 'adminvoice', type: 'voice', adminOnly: true, name: '│👑 Admin Voice' },
      ],
    },
    {
      key: 'logs',
      name: '📜 LOGS',
      channels: [
        { key: 'modlog', readonly: true, name: '🛡・mod-log' }, // used by the bot
        { key: 'serverlog', readonly: true, name: '📜・server-log' }, // used by the bot
        { key: 'ticketlog', readonly: true, name: '🎫・ticket-log' }, // used by the bot
        { key: 'updates', readonly: true, name: '📢・discord-updates' }, // Discord's own Community updates
      ],
    },
  ],

  // Category for ticket channels. Hidden; each ticket is visible to its author + staff.
  tickets: { name: '🎫 TICKETS' },
};
