/**
 * Tekromancy Sovereign Applications & Utilities Registry
 * 
 * Defines type contracts and metadata for native Android applications,
 * privacy utilities, and software clients published under the Tekromancy banner.
 */

export interface AppSpec {
  label: string;
  value: string;
}

export interface TekromancyApp {
  id: string;
  name: string;
  shortName: string;
  tagline: string;
  description: string;
  category: string;
  version: string;
  status: 'live' | 'beta' | 'preview';
  statusLabel: string;
  accentFrom: string;
  accentTo: string;
  glowColor: string;
  url: string;
  playStoreUrl?: string;
  chromeWebStoreUrl?: string;
  githubUrl?: string;
  sponsored?: boolean;
  betaGroup?: string;
  iconSymbol: string;
  highlights: string[];
  specs: AppSpec[];
  tags: string[];
}

export const TEKROMANCY_APPS: TekromancyApp[] = [
  {
    id: 'sparetank',
    name: 'SpareTank',
    shortName: 'SpareTank',
    tagline: 'Intelligent Battery Longevity & Emergency Power Guard',
    description: 'An intelligent Android battery longevity coach and emergency reserve manager. Prevents electrochemical cycle degradation through proactive 25%–75% charging alerts, and automatically preserves an untouched 15% spare tank for critical emergencies.',
    category: 'Battery Longevity • Power Management',
    version: 'v1.0',
    status: 'beta',
    statusLabel: 'CLOSED BETA',
    accentFrom: '#10b981',
    accentTo: '#06b6d4',
    glowColor: 'rgba(16, 185, 129, 0.35)',
    url: 'https://sparetank.tekromancy.com',
    playStoreUrl: 'https://play.google.com/store/apps/details?id=com.tekromancy.sparetank',
    betaGroup: 'tekromancy@googlegroups.com',
    iconSymbol: '🔋',
    highlights: [
      '25%–75% cycle degradation prevention alerts',
      'Guaranteed 15% emergency reserve power buffer',
      'Electrochemical degradation and capacity retention telemetry',
      '100% on-device battery analytics (Free: AdMob banner; Pro: zero ads)',
    ],
    specs: [
      { label: 'Platform', value: 'Android 10+' },
      { label: 'Telemetry', value: 'On-Device Battery Stats (Ad-Free in Pro)' },
      { label: 'Package ID', value: 'com.tekromancy.sparetank' },
      { label: 'Architecture', value: 'Native Kotlin / Jetpack Compose' },
    ],
    tags: ['Android', 'Battery Health', 'On-Device', 'Power Guard', 'Privacy'],
  },
  {
    id: 'silent-mode-control',
    name: 'Silent Mode Control',
    shortName: 'SMC',
    tagline: 'Custom Android Call Screening & Granular Schedules',
    description: 'Take absolute control over when your smartphone rings or silences. Empowers users with granular ringer, vibration, and mute schedules for individual numbers and contact groups via the native Android Telecom framework. 100% on-device processing.',
    category: 'Telecom Screening • Notification Firewall',
    version: 'v1.0',
    status: 'beta',
    statusLabel: 'CLOSED BETA',
    accentFrom: '#9333ea',
    accentTo: '#6366f1',
    glowColor: 'rgba(147, 51, 234, 0.35)',
    url: 'https://smc.tekromancy.com',
    playStoreUrl: 'https://play.google.com/store/apps/details?id=com.tekromancy.silentmodecontrol',
    betaGroup: 'tekromancy@googlegroups.com',
    iconSymbol: '🛡️',
    highlights: [
      'Native Android Telecom framework call screening',
      'Granular ringer and vibration schedules per contact & group',
      '24-hour visual scheduling timeline matrix',
      '100% on-device processing with zero data collection',
    ],
    specs: [
      { label: 'Platform', value: 'Android 10+' },
      { label: 'Call Engine', value: 'Android Telecom Screening Service' },
      { label: 'Package ID', value: 'com.tekromancy.silentmodecontrol' },
      { label: 'Privacy', value: 'Zero Cloud Sync / Zero Ad SDKs' },
    ],
    tags: ['Android', 'Call Screening', 'Firewall', 'Telecom', 'Zero Tracking'],
  },
  {
    id: 'glyphrig',
    name: 'Glyphrig',
    shortName: 'Glyphrig',
    tagline: 'Local-First Git Bookmark Sync & Static Digital Garden',
    description: 'A Tekromancy-sponsored, MIT-licensed browser extension and static site generator ecosystem for syncing a single chosen bookmark folder across Chrome, Firefox, Firefox for Android, and mobile PWA—backed by a human-editable, data-only Git repository with 4 collaboration modes and zero developer servers.',
    category: 'Git Sync • Browser Extension & SSG',
    version: 'v0.6.2',
    status: 'live',
    statusLabel: 'LIVE • MIT',
    sponsored: true,
    accentFrom: '#f59e0b',
    accentTo: '#d97706',
    glowColor: 'rgba(245, 158, 11, 0.35)',
    url: 'https://glyphrig.github.io/Glyphrig/',
    chromeWebStoreUrl: 'https://chromewebstore.google.com/detail/glyphrig/ennpigbnodfiobgblonmckfeonnagjeg',
    githubUrl: 'https://github.com/Glyphrig/Glyphrig',
    iconSymbol: '🔖',
    highlights: [
      '4 sync modes (Two-Way, Contribute-Only, Subscribe-Only, Propose via PR) across Chrome, Firefox & Android',
      'Built-in public leak guards: blocks LAN/private IPs & strips utm_*, fbclid, gclid',
      'Human-editable bookmarks/<folder>/README.md with Zones, contributor notes & #tags',
      'Multi-forge (GitHub, GitLab, Codeberg/Forgejo) + 1-click glyphrig.json Astro Digital Garden CLI',
    ],
    specs: [
      { label: 'Platform', value: 'Chrome MV3 / Firefox / Android / PWA' },
      { label: 'Git Forges', value: 'GitHub, GitLab, Gitea / Forgejo' },
      { label: 'License', value: 'MIT (Tekromancy Sponsored)' },
      { label: 'Telemetry', value: '100% Local-First / Zero Dev Servers' },
    ],
    tags: ['Browser Extension', 'Git Sync', 'Astro SSG', 'Markdown', 'MIT Open Source'],
  },
  {
    id: 'noctiluca',
    name: 'Noctiluca',
    shortName: 'Noctiluca',
    tagline: 'Wear OS 5 Watch Face Format (WFF v2) Bioluminescent Instrument',
    description: 'A zero-code, XML-only Wear OS 5 Watch Face Format (WFF v2) timepiece built for OLED power efficiency, crisp high-contrast legibility, and zero background telemetry.',
    category: 'Wear OS 5 • Watch Face Format',
    version: 'v1.0',
    status: 'preview',
    statusLabel: 'WEAR OS 5 • WFF V2',
    accentFrom: '#38bdf8',
    accentTo: '#6366f1',
    glowColor: 'rgba(56, 189, 248, 0.35)',
    url: 'https://noctiluca.tekromancy.com',
    playStoreUrl: 'https://play.google.com/apps/testing/com.noctiluca.watchface',
    betaGroup: 'tekromancy@googlegroups.com',
    iconSymbol: '⌚',
    highlights: [
      'Pure Watch Face Format (WFF v2) XML-only bundle (hasCode="false")',
      'Always-on OLED ambient mode optimized for minimal burn-in & draw',
      'High-contrast instrument typography for glanceable wrist legibility',
      'Zero network calls, zero ads, zero telemetry SDKs',
    ],
    specs: [
      { label: 'Platform', value: 'Wear OS 5+ (API 35+)' },
      { label: 'Format', value: 'WFF v2 (XML-only / hasCode="false")' },
      { label: 'Telemetry', value: 'Zero Cloud / Zero Tracking' },
      { label: 'Portal', value: 'noctiluca.tekromancy.com' },
    ],
    tags: ['Wear OS', 'Watch Face Format', 'WFF v2', 'OLED', 'Zero Tracking'],
  },
  {
    id: 'watchtalk',
    name: 'WatchTalk for Wear OS',
    shortName: 'WatchTalk',
    tagline: 'Standalone Wear OS Voice Client & Wrist Approval Cockpit for Eluvix',
    description: 'A standalone Wear OS voice session, complication, and tile client for self-hosted Eluvix and VoxNexus endpoints. Pairs via 6-character code for low-latency Opus voice streaming, pending approval taps, and cluster shield status.',
    category: 'Wear OS • Sovereign AI Voice',
    version: 'v0.1.0',
    status: 'beta',
    statusLabel: 'CLOSED BETA',
    accentFrom: '#22c55e',
    accentTo: '#14b8a6',
    glowColor: 'rgba(34, 197, 94, 0.35)',
    url: 'https://tekromancy.com/watchtalk-privacy/',
    playStoreUrl: 'https://play.google.com/apps/testing/com.watchtalk.wear',
    betaGroup: 'tekromancy@googlegroups.com',
    githubUrl: 'https://github.com/WatchTalk/watchtalk-wearos',
    iconSymbol: '🎙️',
    highlights: [
      'Standalone Wear OS 3.0+ (API 30–35) Opus bidirectional voice engine',
      '6-character VoxNexus pairing flow with EncryptedSharedPreferences token storage',
      'Glanceable Eluvix Status Tile and watch-face complication data source',
      'Zero third-party analytics, zero ad SDKs, user-controlled server endpoint',
    ],
    specs: [
      { label: 'Platform', value: 'Wear OS (API 30–35) / Android (API 28–36)' },
      { label: 'Package ID', value: 'com.watchtalk.wear / com.watchtalk.phone' },
      { label: 'Privacy', value: 'Self-Hosted Endpoint / Zero Ad SDKs' },
      { label: 'Architecture', value: 'Kotlin / Compose / 64-bit Native Opus' },
    ],
    tags: ['Wear OS', 'Pixel Watch', 'Voice AI', 'Self-Hosted', 'Eluvix'],
  },
  {
    id: 'pixie-patrol',
    name: 'Pixie Patrol',
    shortName: 'Pixie Patrol',
    tagline: 'Local-First Godot 4 Tactical Tower Defense for Android & Desktop',
    description: 'A painted, local-first Godot 4 tower defense game with no user account required and adaptive wide-screen/foldable support. Optional opt-in rewarded ads and in-app purchases are designed in but not live in the current build.',
    category: 'Game • Godot 4 Tower Defense',
    version: 'v1.0.0',
    status: 'beta',
    statusLabel: 'CLOSED BETA SOON',
    accentFrom: '#ec4899',
    accentTo: '#8b5cf6',
    glowColor: 'rgba(236, 72, 153, 0.35)',
    url: 'https://tekromancy.com/apps/pixie-patrol/',
    betaGroup: 'tekromancy@googlegroups.com',
    iconSymbol: '🧚',
    highlights: [
      'Local-first gameplay, zero user accounts required',
      'No live ad/Billing plugin in the current build; opt-in rewarded ads only if enabled, never forced interstitials',
      'Adaptive canvas scaling for phones, tablets, and unfolded foldables',
      'Built on Godot 4 with 64-bit arm64-v8a Android App Bundle export',
    ],
    specs: [
      { label: 'Platform', value: 'Android 8.0+ (API 26–36)' },
      { label: 'Package ID', value: 'com.tekromancy.pixiepatrol' },
      { label: 'Privacy', value: 'Local-First / No Account' },
      { label: 'Engine', value: 'Godot 4 / 64-bit ARM64' },
    ],
    tags: ['Android', 'Godot 4', 'Tower Defense', 'Local-First'],
  },
  {
    id: 'ephemeris',
    name: 'Ephemeris',
    shortName: 'Ephemeris',
    tagline: 'Observatory Dark Theme & Multi-Source Picture of the Day Widget for Omarchy',
    description: 'An Observatory Dark desktop theme and native Quickshell bar widget for Omarchy (4.5/4.6+ Quattro) that frames daily 4K/5K Earth, deep-space, and fine-art photography from 10 zero-API-key feeds with an Observatory & Favorites Vault popout panel, ETag caching, and Hyprland shortcuts.',
    category: 'Linux Desktop • Omarchy Theme & Plugin',
    version: 'v1.2.0',
    status: 'live',
    statusLabel: 'LIVE • V1.2.0',
    accentFrom: '#06b6d4',
    accentTo: '#3b82f6',
    glowColor: 'rgba(6, 182, 212, 0.35)',
    url: 'https://github.com/Tekromancy/ephemeris',
    githubUrl: 'https://github.com/Tekromancy/ephemeris',
    iconSymbol: '🔭',
    highlights: [
      '10 zero-API-key daily 4K/5K feeds: Bing UHD, NASA APOD/IOTD/Earth, ESA/Webb, Wikimedia, Art Institute of Chicago, Cleveland Museum of Art & Windows Spotlight',
      'Native Quickshell bar widget & Observatory / Favorites Vault popout panel (Panel.qml) with keyboard hotkeys',
      'Declarative Observatory Dark theme (colors.toml) with optional Aether color tinting & Qt6-safe <=5120px WebP normalization',
      '1-command install via omarchy theme install & omarchy plugin add, plus systemd --user daily sync timers',
    ],
    specs: [
      { label: 'Platform', value: 'Linux (Omarchy 4.5+ / Hyprland / Quickshell)' },
      { label: 'Feeds', value: '10 Daily 4K/5K Sources (Zero API Keys)' },
      { label: 'Marketplace', value: 'themes.omarchy.org/themes/ephemeris' },
      { label: 'Telemetry', value: '100% Local-First / ETag Cached' },
    ],
    tags: ['Omarchy', 'Hyprland', 'Quickshell', 'Linux Theme', 'Astronomy', 'Open Source'],
  },
];

