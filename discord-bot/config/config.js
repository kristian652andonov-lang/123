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
  // Plaque Rust slime green (sampled from the logo).
  brandColor: '#7DF022',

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
    // Picture shown above the selection panel: a name from `assets` below (e.g. 'bannerWide')
    // or a file name in assets/ (see assets/README.md). null = no picture.
    panelImage: 'banner-wide',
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
  //  LINKS — used in the posts as {link:NAME}, and by /wipe.
  //  A link set to '' (empty) is hidden: the whole line that uses it disappears.
  // ---------------------------------------------------------------------------
  links: {
    store: 'https://plaquerust.xyz/', // your website / store (shown by /wipe too)
    site: 'https://plaquerust.xyz/',
    siteMirror: '', // e.g. a mirror for Russia — empty = line hidden
    vk: '', // e.g. 'https://vk.com/plaquerust' — empty = line hidden
    tiktok: '', // e.g. 'https://www.tiktok.com/@plaquerust' — empty = line hidden
    // Your Discord invite / vanity link. Leave empty ('') to use the permanent
    // invite the bot creates automatically during /setup.
    discord: '',
  },

  // ---------------------------------------------------------------------------
  //  GAME SERVERS — listed in the info posts ("How to connect?") by {servers}.
  //  A server without an address is not shown. Add as many as you like:
  //    { name: 'Plaque Rust — Build', address: '123.45.67.89:28016' },
  // ---------------------------------------------------------------------------
  servers: [
    // ⚠ Put your server's IP (or domain) and port here, e.g. '123.45.67.89:28015'.
    { name: 'Plaque Rust', address: '' },
  ],
  // How one server line looks. Placeholders: {name} {address} and any {emoji:...}
  serverLine: '{name} | connect {address} {emoji:signal}',

  // ---------------------------------------------------------------------------
  //  WIPE ANNOUNCEMENTS — /wipe promocode:… (admins only)
  //  Posts in every language's wipe channel. Text: content/templates/wipe.ru.md / wipe.en.md
  //  The post shows: the promocode, the server IP, the store link (links.store) and
  //  the Discord link (links.discord, or the invite made by /setup).
  // ---------------------------------------------------------------------------
  wipe: {
    // Server IP shown in the wipe post. Empty = the address of the first server above.
    // (Admins can also type a different IP in /wipe for one post.)
    serverIp: '',
    // Who gets pinged: 'everyone' (everyone who can see that wipe channel), 'here' (only
    // people online) or 'none'.
    ping: 'everyone',
    // Picture under the post: a name from `assets` below (or a file in assets/); null = none.
    image: 'bannerWide',
  },

  // ---------------------------------------------------------------------------
  //  EMOJIS — {emoji:NAME} in texts. If you put NAME.png into assets/emojis/,
  //  /setup uploads it as a server emoji and uses it. Otherwise this fallback is used.
  // ---------------------------------------------------------------------------
  emojiFallbacks: {
    plaque: '☣️', // the PR logo (assets/emojis/plaque.png)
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
    logo: 'logo', // PR monogram → server icon, bot avatar, small icon on embeds
    banner: 'banner', // PLAQUE RUST banner under the info posts
    bannerWide: 'banner-wide', // wide PR + PLAQUE RUST banner (used by /wipe posts via wipe.image; the language panel uses language.panelImage)
    welcome: 'welcome', // slim PLAQUE RUST banner under every welcome message
    welcomeThumbnail: 'backpack', // small picture in the top-right corner of welcome messages (null = none)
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
    //  'language' → when the member picks a language, in that language's welcome channel (recommended:
    //               the member sees it right away and gets the ping)
    //  'join'     → as soon as they join, in BOTH welcome channels. New members can't see those
    //               channels until they pick a language, so they see it later and get no ping.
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
    // Channels where automod is off, by layout key, e.g. 'ru.mediacontent' (their threads too).
    // Ticket channels are always exempt.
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
    memberUpdates: true, // nickname and role changes (language switches are not logged)
    voice: false, // voice joins / leaves / moves (noisy on big servers)
  },

  // ---------------------------------------------------------------------------
  //  TICKETS (panel in the create-ticket channel)
  // ---------------------------------------------------------------------------
  tickets: {
    enabled: true,
    maxOpenPerUser: 1,
    pingStaff: true, // ping the Moderator role when a ticket is opened (at most once per member every 10 minutes)
    // Messages kept when a ticket is closed (max 5000). They go to #ticket-log and data/transcripts/;
    // the files posted in the ticket (up to 8 MB each) follow in #ticket-log. The channel is only
    // deleted once the transcript is in #ticket-log (or, without a #ticket-log channel, in
    // data/transcripts/). 0 = keep nothing.
    transcriptLimit: 500,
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
