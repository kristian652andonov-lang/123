// =============================================================================
//  MAIN SETTINGS
//  Edit this file to customise the bot. After editing, restart the bot or run
//  /refresh in Discord.
//
//  • Channel / category names and the server structure → config/layout.js
//  • Long texts (info posts, rules, welcome message, panels) → content/
//  • Images (logo, banners, welcome picture, custom emojis) → assets/
// =============================================================================

export default {
  // Colour of the bot's embeds (the stripe on the left side of a message box).
  brandColor: '#7CB342',

  // Language used for staff-only messages (mod-log, server-log, ticket-log): 'en' or 'ru'.
  staffLanguage: 'en',

  // ---------------------------------------------------------------------------
  //  LANGUAGE GATE
  //  New members see ONLY the server-selection channel. Pressing a button gives
  //  them ONE language role (never both). Admins see every channel.
  // ---------------------------------------------------------------------------
  language: {
    roles: {
      ru: { name: '🇷🇺 Русский' },
      en: { name: '🇬🇧 English' },
    },
    buttons: {
      ru: { label: 'Русский', emoji: '🇷🇺' },
      en: { label: 'English', emoji: '🇬🇧' },
    },
    // Picture shown above the selection panel (a file in assets/, see assets/README.md).
    // Set to null for no picture.
    panelImage: 'banner',
  },

  // ---------------------------------------------------------------------------
  //  STAFF ROLES (created by /setup)
  // ---------------------------------------------------------------------------
  staff: {
    admin: { name: '👑 Admin', color: '#E53935' }, // has the Administrator permission → sees everything
    moderator: { name: '🛡️ Moderator', color: '#1E88E5' },
    // false = moderators only see the language they picked (only admins see both).
    // true  = moderators see both language sections too.
    moderatorsSeeBothLanguages: false,
  },

  // ---------------------------------------------------------------------------
  //  LINKS — used in content/*.md as {link:NAME}
  //  ⚠ Replace the example.com placeholders with your real links!
  // ---------------------------------------------------------------------------
  links: {
    store: 'https://store.example.com/',
    vk: 'https://vk.com/example',
    tiktok: 'https://www.tiktok.com/@example',
    site: 'https://example.com/',
    siteMirror: 'https://ru.example.com/',
    // Your Discord invite / vanity link. Leave empty ('') to use the permanent
    // invite the bot creates automatically during /setup.
    discord: '',
  },

  // ---------------------------------------------------------------------------
  //  GAME SERVERS — listed in the info posts by {servers}
  // ---------------------------------------------------------------------------
  servers: [
    { name: 'MyRust — Green X2', address: 'green.example.com' },
    { name: 'MyRust — Build & Creative', address: 'build.example.com' },
    { name: 'MyRust — PvE X5 & Quests & Raidbase', address: 'pve.example.com' },
    { name: 'MyRust — White Battlefield & UKN & AimTrain', address: 'white.example.com' },
    { name: 'MyRust — Blue Classic', address: 'blue.example.com' },
  ],
  // How one server line looks. Placeholders: {name} {address} and any {emoji:...}
  serverLine: '{name} | connect {address} {emoji:signal}',

  // ---------------------------------------------------------------------------
  //  EMOJIS — {emoji:NAME} in texts. If you put NAME.png into assets/emojis/,
  //  /setup uploads it as a server emoji and uses it. Otherwise this fallback is used.
  // ---------------------------------------------------------------------------
  emojiFallbacks: {
    online: '🟢',
    store: '🛒',
    vk: '💙',
    discord: '💬',
    tiktok: '🎵',
    site: '🌐',
    servers: '🖥️',
    signal: '📶',
  },

  // ---------------------------------------------------------------------------
  //  IMAGES — file names inside assets/ (extension optional: .png .gif .jpg .jpeg .webp)
  // ---------------------------------------------------------------------------
  assets: {
    logo: 'logo', // server icon, bot avatar, small icon on embeds
    banner: 'banner', // under the info posts (like the ROSE RUST banner) and on the language panel
    welcome: 'welcome', // big picture under every welcome message
  },
  branding: {
    setServerIcon: true, // /setup uses assets/logo as the server icon
    setBotAvatar: true, // the bot uses assets/logo as its own avatar (only updated when the file changes)
  },

  // ---------------------------------------------------------------------------
  //  COMMUNITY MODE
  //  Needed for real announcement channels, the forum and the stage channel.
  //  /setup turns it on automatically (this also sets verification level to
  //  "Low" and the explicit media filter to "all members", as Discord requires).
  //  If false (or if Discord refuses), those channels are created as normal
  //  text / voice channels instead.
  // ---------------------------------------------------------------------------
  community: {
    enable: true,
  },

  // ---------------------------------------------------------------------------
  //  WELCOME MESSAGES (text: content/templates/welcome.ru.md / welcome.en.md)
  // ---------------------------------------------------------------------------
  welcome: {
    enabled: true,
    // Delete Discord's own "X joined the server" messages.
    deleteJoinMessages: true,
    // When to post the custom welcome:
    //  'language' → when the member picks a language (in that language's welcome channel)
    //  'join'     → as soon as they join (in BOTH welcome channels)
    trigger: 'language',
    // Also @mention the member above the embed (mentions inside embeds don't notify).
    pingUser: true,
    // Show the member's avatar in the top-right corner of the welcome embed.
    showAvatar: false,
    // Embed colour; null = brandColor.
    color: null,
  },

  // ---------------------------------------------------------------------------
  //  MODERATION
  // ---------------------------------------------------------------------------
  moderation: {
    // DM members when they are warned / muted / kicked / banned.
    dmUsers: true,
    // Include the moderator's name in that DM.
    showModerator: false,
    // false = command confirmations are only visible to the moderator who used them.
    publicResponses: false,
    // Default /mute length when no duration is given.
    defaultMuteDuration: '1h',
    // Automatic punishment when a member reaches N active warnings.
    // action: 'mute' (needs duration) | 'kick' | 'ban'
    warnThresholds: [
      { warns: 3, action: 'mute', duration: '1h' },
      { warns: 5, action: 'kick' },
      { warns: 7, action: 'ban' },
    ],
  },

  // ---------------------------------------------------------------------------
  //  AUTOMOD (staff are never affected)
  //  action: 'delete' (just remove the message) | 'warn' | 'mute'
  // ---------------------------------------------------------------------------
  automod: {
    enabled: true,
    // Channels where automod is off, by layout key, e.g. 'ru.mediacontent'.
    exemptChannels: [],
    antiInvite: { enabled: true, action: 'delete' }, // invites to OTHER servers
    antiSpam: { enabled: true, maxMessages: 6, perSeconds: 5, action: 'mute', duration: '10m' },
    massMention: { enabled: true, maxMentions: 5, action: 'mute', duration: '30m' },
    blockedWords: { enabled: false, words: [], action: 'delete' },
  },

  // ---------------------------------------------------------------------------
  //  SERVER LOG (staff → server-log channel)
  // ---------------------------------------------------------------------------
  logging: {
    messageDeletes: true,
    messageEdits: true,
    joinsAndLeaves: true,
    memberUpdates: true, // nickname and role changes
    voice: false, // voice joins / leaves / moves (noisy on big servers)
  },

  // ---------------------------------------------------------------------------
  //  TICKETS (panel in the create-ticket channel)
  // ---------------------------------------------------------------------------
  tickets: {
    enabled: true,
    maxOpenPerUser: 1,
    pingStaff: true, // ping the Moderator role when a ticket is opened
    transcriptLimit: 500, // max messages saved to ticket-log when a ticket is closed
  },

  // ---------------------------------------------------------------------------
  //  JOIN-TO-CREATE VOICE ("➕ Create a channel")
  // ---------------------------------------------------------------------------
  tempVoice: {
    enabled: true,
    name: { ru: '🔊│{username}', en: '🔊│{username}' },
    userLimit: 0, // 0 = unlimited
  },
};
