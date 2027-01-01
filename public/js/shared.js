// Shared schema, official Free Fire scoring engine, SVG emblems, and defaults
// Used by both Node.js server (server.js) and browser clients (operator, overlay, hub)

export const MAPS = [
  { id: 'BERMUDA', name: 'Bermuda', theme: '#f59e0b', tag: 'BM' },
  { id: 'PURGATORY', name: 'Purgatory', theme: '#ea580c', tag: 'PG' },
  { id: 'KALAHARI', name: 'Kalahari', theme: '#d97706', tag: 'KH' },
  { id: 'ALPINE', name: 'Alpine', theme: '#38bdf8', tag: 'AP' },
  { id: 'NEXTERRA', name: 'Nexterra', theme: '#10d98c', tag: 'NX' },
  { id: 'SOLARA', name: 'Solara', theme: '#fb7185', tag: 'SL' },
];

export const DEFAULT_PLACEMENT_POINTS = [12, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0, 0];

export const ZONE_PHASES = [
  { id: 0, label: 'DROP IN', duration: 90, status: 'SAFE' },
  { id: 1, label: 'ZONE 1', duration: 150, status: 'MOVING' },
  { id: 2, label: 'ZONE 2', duration: 120, status: 'MOVING' },
  { id: 3, label: 'ZONE 3', duration: 100, status: 'SHRINKING' },
  { id: 4, label: 'ZONE 4', duration: 85, status: 'SHRINKING' },
  { id: 5, label: 'ZONE 5', duration: 70, status: 'CRITICAL' },
  { id: 6, label: 'FINAL ZONE', duration: 60, status: 'FINAL' },
];

export const TEAM_COLORS = [
  '#ff6b00', '#00d4ff', '#ff2e44', '#10d98c',
  '#f5b700', '#38bdf8', '#fb7185', '#22c55e',
  '#f97316', '#14b8a6', '#eab308', '#e11d48',
];

export function createPlayer(id, ign, role = 'RUSHER', kills = 0, status = 'alive', damage = 0, knocks = 0, logoUrl = '') {
  return {
    id,
    ign,
    role,
    logoUrl,
    status, // 'alive' | 'knocked' | 'eliminated'
    kills,
    damage,
    knocks,
    headshots: 0,
  };
}

export function createTeam(slot, tag, name, color, players, logoUrl = '', photoUrl = '') {
  return {
    id: `t${slot}`,
    slot,
    tag: tag.toUpperCase().slice(0, 4),
    name,
    color,
    logoUrl,
    photoUrl,
    placement: 0, // 0 = still playing / unassigned, 1-12 = locked rank
    eliminatedAt: null,
    booyah: false,
    bonusPts: 0,
    players: players.map((p, idx) =>
      typeof p === 'string'
        ? createPlayer(`t${slot}_p${idx + 1}`, p, ['IGL', 'RUSHER', 'SNIPER', 'SUPPORT'][idx] || 'PLAYER')
        : createPlayer(`t${slot}_p${idx + 1}`, p.ign, p.role, p.kills || 0, p.status || 'alive', p.damage || 0, p.knocks || 0, p.logoUrl || '')
    ),
  };
}

export const THEME_SCENE_SLOTS = [
  { id: 'global', label: 'Global Default' },
  { id: 'hud', label: 'In-Match HUD' },
  { id: 'standings', label: 'Standings & Results' },
  { id: 'booyah', label: 'Booyah! Banner' },
  { id: 'mvp', label: 'MVP Spotlight' },
  { id: 'brb', label: 'Starting Soon / BRB' },
  { id: 'clashsquad', label: 'Clash Squad 4v4' },
  { id: 'lowerthird', label: 'Lower Third / H2H' },
];

export function generateThemeId(name = 'theme') {
  const slug = String(name || 'theme')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 20) || 'theme';
  const rand = Math.random().toString(36).slice(2, 8);
  return `${slug}-${rand}`.replace(/[^a-z0-9_-]/g, '').slice(0, 40);
}

export function createEmptySceneSlots() {
  const slots = {};
  for (const s of THEME_SCENE_SLOTS) {
    slots[s.id] = {
      background: '',       // image or looping video (.png/.jpg/.webp/.mp4/.webm)
      characters: [],       // array of character cut-out image URLs
      frame: '',            // frame / border PNG URL
      sideArt: '',          // side art URL
      transitionPanels: [], // array of transition panel image/video URLs
    };
  }
  return slots;
}

export function createDefaultTheme(overrides = {}) {
  const base = {
    id: overrides.id || 'default',
    name: overrides.name || 'Default',
    colors: {
      primary: '#0e131a',
      secondary: '#141b24',
      accent: '#ffaa00',
      text: '#f3f6fa',
      panel: '#0e131a',
      bg: '#070a0e',
      surface: '#0e131a',
      surfaceSoft: '#141b24',
      border: 'rgba(255, 255, 255, 0.1)',
      borderStrong: 'rgba(255, 255, 255, 0.2)',
      textMuted: '#98a4b5',
      textDim: '#627084',
      accentHot: '#ff6b00',
      danger: '#ff2e44',
      alive: '#10d98c',
      knocked: '#ff9d00',
      info: '#00c8f8',
      onAccent: '#0b0e12',
    },
    fonts: {
      heading: "'Teko', 'Rajdhani', 'Arial Narrow', sans-serif",
      body: "'Inter', system-ui, -apple-system, sans-serif",
      display: "'Teko', 'Rajdhani', 'Arial Narrow', sans-serif",
      hud: "'Rajdhani', 'Inter', system-ui, sans-serif",
      displayImportUrl: '',
    },
    branding: {
      orgLogo: '',
      gameLogo: '',
      hashtag: '',
      socials: {
        youtube: '',
        instagram: '',
        discord: '',
        x: '',
      },
    },
    assets: {
      backgroundUrl: '',
      characterUrl: '',
      frameUrl: '',
      logoUrl: '',
      sponsorLogoUrl: '',
    },
    sceneSlots: createEmptySceneSlots(),
    schedule: {
      enabled: false,
      startAt: '',
      endAt: '',
      startIso: '',
      endIso: '',
    },
  };
  return normalizeTheme(overrides, base);
}

export function normalizeTheme(raw, fallback = null) {
  const def = fallback || createDefaultTheme({ id: 'default', name: 'Default' });
  const src = raw && typeof raw === 'object' ? raw : {};
  const srcColors = src.colors && typeof src.colors === 'object' ? src.colors : {};
  const srcFonts = src.fonts && typeof src.fonts === 'object' ? src.fonts : {};
  const srcBranding = src.branding && typeof src.branding === 'object' ? src.branding : {};
  const srcSocials = srcBranding.socials && typeof srcBranding.socials === 'object' ? srcBranding.socials : {};
  const srcAssets = src.assets && typeof src.assets === 'object' ? src.assets : {};
  const srcSlots = src.sceneSlots && typeof src.sceneSlots === 'object' ? src.sceneSlots : {};
  const srcSched = src.schedule && typeof src.schedule === 'object' ? src.schedule : {};

  const safeId = /^[a-z0-9_-]{2,48}$/i.test(String(src.id || '')) ? String(src.id) : def.id;
  const headingFont = srcFonts.heading || srcFonts.display || def.fonts.heading;
  const bodyFont = srcFonts.body || def.fonts.body;
  const primaryCol = srcColors.primary || srcColors.surface || def.colors.primary;
  const secondaryCol = srcColors.secondary || srcColors.surfaceSoft || def.colors.secondary;
  const panelCol = srcColors.panel || primaryCol;
  const orgLogo = srcBranding.orgLogo ?? srcAssets.logoUrl ?? def.branding.orgLogo;

  const sceneSlots = createEmptySceneSlots();
  for (const s of THEME_SCENE_SLOTS) {
    const rs = srcSlots[s.id];
    if (!rs || typeof rs !== 'object') continue;
    sceneSlots[s.id] = {
      background: typeof rs.background === 'string' ? rs.background : '',
      characters: Array.isArray(rs.characters) ? rs.characters.filter((u) => typeof u === 'string' && u) : [],
      frame: typeof rs.frame === 'string' ? rs.frame : '',
      sideArt: typeof rs.sideArt === 'string' ? rs.sideArt : '',
      transitionPanels: Array.isArray(rs.transitionPanels) ? rs.transitionPanels.filter((u) => typeof u === 'string' && u) : [],
    };
  }

  return {
    id: safeId,
    name: typeof src.name === 'string' && src.name.trim() ? src.name.trim().slice(0, 60) : def.name,
    colors: {
      ...def.colors,
      ...srcColors,
      primary: primaryCol,
      secondary: secondaryCol,
      panel: panelCol,
      surface: srcColors.surface || panelCol,
      surfaceSoft: srcColors.surfaceSoft || secondaryCol,
    },
    fonts: {
      heading: headingFont,
      body: bodyFont,
      display: srcFonts.display || headingFont,
      hud: srcFonts.hud || bodyFont,
      displayImportUrl: typeof srcFonts.displayImportUrl === 'string' ? srcFonts.displayImportUrl : def.fonts.displayImportUrl,
    },
    branding: {
      orgLogo: typeof orgLogo === 'string' ? orgLogo : '',
      gameLogo: typeof srcBranding.gameLogo === 'string' ? srcBranding.gameLogo : '',
      hashtag: typeof srcBranding.hashtag === 'string' ? srcBranding.hashtag.slice(0, 80) : '',
      socials: {
        youtube: typeof srcSocials.youtube === 'string' ? srcSocials.youtube.slice(0, 100) : '',
        instagram: typeof srcSocials.instagram === 'string' ? srcSocials.instagram.slice(0, 100) : '',
        discord: typeof srcSocials.discord === 'string' ? srcSocials.discord.slice(0, 100) : '',
        x: typeof srcSocials.x === 'string' ? srcSocials.x.slice(0, 100) : '',
      },
    },
    assets: {
      ...def.assets,
      ...srcAssets,
      logoUrl: typeof orgLogo === 'string' ? orgLogo : (srcAssets.logoUrl || ''),
      backgroundUrl: srcAssets.backgroundUrl || sceneSlots.global.background || '',
      characterUrl: srcAssets.characterUrl || sceneSlots.global.characters[0] || '',
      frameUrl: srcAssets.frameUrl || sceneSlots.global.frame || '',
    },
    sceneSlots,
    schedule: {
      enabled: Boolean(srcSched.enabled),
      startAt: typeof srcSched.startAt === 'string' ? srcSched.startAt : '',
      endAt: typeof srcSched.endAt === 'string' ? srcSched.endAt : '',
      startIso: typeof srcSched.startIso === 'string' ? srcSched.startIso : '',
      endIso: typeof srcSched.endIso === 'string' ? srcSched.endIso : '',
    },
  };
}

export function syncActiveThemeSnapshot(state) {
  if (!state || !Array.isArray(state.themes) || state.themes.length === 0) return state;
  const active = state.themes.find((t) => t.id === state.activeThemeId) || state.themes[0];
  state.activeThemeId = active.id;
  state.theme = JSON.parse(JSON.stringify(active));
  if (state.tournament) {
    state.tournament.accentColor = active.colors.accent;
    state.tournament.dangerColor = active.colors.danger;
    state.tournament.aliveColor = active.colors.alive;
    state.tournament.logoUrl = active.branding?.orgLogo || active.assets?.logoUrl || '';
  }
  return state;
}

export function createDefaultMedia() {
  return {
    officialLogoUrl: '',
    banners: [], // [{ id, name, url, format, size, createdAt }]
    activeBannerId: '',
    bannerOverlay: {
      url: '',
      loop: true,
      muted: true,
      fit: 'cover', // 'cover' | 'contain'
      dimOpacity: 0.25,
      showLogo: false,
      logoPosition: 'top-left', // 'top-left' | 'top-right' | 'center'
      logoSize: 110,
      headline: '',
      subtext: '',
      showCountdown: false,
    },
  };
}

export function createDefaultStartingScene() {
  return {
    eyebrow: 'STREAM IS',
    headline: 'STARTING',
    countdownLabel: 'ACTION STARTS IN',
    zeroText: 'Starting now',
    orgName: '',
    hashtag: '',
    instagram: '',
    youtube: '',
    bgUrl: '',
    bgLoop: true,
    bgMuted: true,
    dimOpacity: 0.35,
    characterUrl: '',
    logoUrl: '',
    countdownSec: 300,
    countdownRunning: false,
    countdownUpdatedAt: Date.now(),
  };
}

export function createDefaultCasterScene() {
  return {
    casterName: 'CASTER NAME',
    role: '',
    youtube: '',
    instagram1: '',
    instagram2: '',
    hashtag: '',
    gameLogoUrl: '',
    orgLogoUrl: '',
    leftArtUrl: '',
    rightArtUrl: '',
  };
}

export function createDefaultCasterDuoScene() {
  return {
    caster1Name: 'CASTER ONE',
    caster1Handle: '@casterone',
    caster2Name: 'CASTER TWO',
    caster2Handle: '@castertwo',
    topicText: 'NEXT: MATCH 3, BERMUDA',
    showTopic: true,
    youtube: '',
    instagram1: '',
    instagram2: '',
    hashtag: '',
    gameLogoUrl: '',
    orgLogoUrl: '',
  };
}

export function createDefaultMapViewScene() {
  return {
    title: 'MAP VIEW',
    subtitle: '',
    orgName: '',
    bgUrl: '',
    dimOpacity: 0.38,
    characterUrl: '',
    showPoster: false,     // no posters by default in map view
    casterMode: 'auto',    // 'auto' | '0' | '1' | '2'
    showBanner: true,      // show uploaded banner(s) beside map when no casters are live
    bannerFit: 'contain',  // 'contain' | 'cover'
    bannerRotateSec: 8,    // seconds per banner when multiple are uploaded
    bannerUrls: [],        // uploaded banner image/video URLs shown when casters are absent
    cropTop: 0,            // manual map crop % (0..45)
    cropRight: 0,
    cropBottom: 0,
    cropLeft: 0,
    cropZoom: 1,           // zoom multiplier (1..3)
    cropOffsetX: 0,        // pan offset % (-50..50)
    cropOffsetY: 0,
  };
}

export function createDefaultFacecam() {
  return {
    positionMode: 'auto',  // 'auto' | 'manual'
    corner: 'bottom-left', // 'bottom-left' | 'bottom-right' | 'top-left' | 'top-right'
    size: 200,             // legacy fallback px
    width: 200,            // 120..900 px on 1920x1080 canvas
    height: 200,           // 120..760 px on 1920x1080 canvas
    posX: 32,              // 0..1800 px when positionMode === 'manual'
    posY: 822,             // 0..960 px when positionMode === 'manual'
    radius: 10,            // 0..120 px corner radius
    casterMode: 'auto',    // 'auto' | '1' | '2'
    showNameTag: true,
    nameTag: 'CASTER',
    nameTagSub: '',
    showFrame: false,      // off by default so background-removed webcams look natural
    frameStyle: 'corners', // 'corners' | 'minimal'
    showGuideInPreview: true,
  };
}

export function createDefaultTopTeamsStrip() {
  return {
    autoSwitch: true,        // automatically show when alive squads <= maxTeams
    hideSideBoard: true,     // automatically hide Side Team Board while strip is visible
    maxTeams: 3,             // 2..6 cards & auto-switch threshold
    sortBy: 'alive',         // 'alive' | 'kills' | 'slot'
    style: 'winrate',        // 'winrate' | 'light' | 'dark'
    metric: 'wr',            // 'wr' | 'elims' | 'both'
    accentColor: '#f05023',  // WR bar accent color
    leftBgColor: '#1b122e',  // left logo & tag panel color
    panelBgColor: '#e8d5b5', // top player bars panel background
    pipColor: '#9c5f14',     // alive/knocked player bar fill color
    cardWidth: 278,          // 210..460 px
    cardGap: 18,             // 6..40 px
    scale: 1,                // 0.7..1.3
    topOffset: 24,           // px from top when Top Match Bar is hidden
    bannerEnabled: false,    // inbuilt banner toggle
    bannerPosition: 'below', // 'below' | 'above' | 'behind'
    bannerUrl: '',           // uploaded banner image URL
    bannerText: '',          // optional text banner
    bannerHeight: 46,        // 28..120 px
    bannerFit: 'contain',    // 'contain' | 'cover'
    bannerBgColor: '#141022',
  };
}

export function createDefaultTopBar() {
  return {
    positionMode: 'auto', // 'auto' | 'manual'
    align: 'center',      // 'center' | 'left' | 'right'
    width: 1856,          // 960..1920 px
    height: 68,           // 44..116 px
    scale: 1,             // 0.65..1.35
    posX: 32,             // manual X offset px (0..960)
    posY: 24,             // manual Y / top offset px (0..900)
  };
}

export function createDefaultElimBanner() {
  return {
    position: 'top-center', // 'top-center' | 'bottom-center'
    scale: 0.85,            // 0.55..1.25
    offsetY: 16,            // extra px gap from top bar / bottom ticker
  };
}

export function createDefaultSpectateCard() {
  return {
    teamId: 't1',            // currently spectated team ID
    autoNext: true,          // auto-switch to next alive team when current team is wiped
    positionMode: 'auto',    // 'auto' (bottom-left above ticker) | 'manual'
    posX: 28,                // 0..1640 px
    posY: 740,               // 0..940 px
    width: 344,              // 260..580 px
    headerHeight: 44,        // 32..80 px
    rowHeight: 36,           // 26..68 px
    scale: 1,                // 0.7..1.35
    colorMode: 'team',       // 'team' | 'custom'
    customColor: '#e67e22',  // used when colorMode === 'custom'
    knockedColor: '#ff3b30', // highlight color for knocked players
    elimStyle: 'blank',      // 'blank' | 'dimmed'
    showRole: true,          // show alive/knock status icon & badge
    showPhotos: false,       // optional player portrait thumbnail
  };
}

export const BROADCAST_PALETTES = [
  {
    id: 'esports-green',
    name: 'Neon Volt',
    accent: '#00e640',
    accentHot: '#29ff62',
    rankBg: '#f5c400',
    rankText: '#0b0e11',
    alive: '#00e640',
    knocked: '#ffb020',
    danger: '#ff3b4e',
    bg: '#0b0f13',
    panel: '#121820',
    secondary: '#1b2430',
    text: '#f8fafc',
    muted: '#94a3b8',
    onAccent: '#07120a',
  },
  {
    id: 'gold-amber',
    name: 'Champion Gold',
    accent: '#ffaa00',
    accentHot: '#ff6b00',
    rankBg: '#ffaa00',
    rankText: '#0c0e13',
    alive: '#10d98c',
    knocked: '#ff9d00',
    danger: '#ff2e44',
    bg: '#0b0e14',
    panel: '#12161f',
    secondary: '#1b2230',
    text: '#f8fafc',
    muted: '#9aa4b2',
    onAccent: '#0b0e14',
  },
  {
    id: 'crimson-pro',
    name: 'Crimson Fire',
    accent: '#ff2e44',
    accentHot: '#ff7a30',
    rankBg: '#ff2e44',
    rankText: '#ffffff',
    alive: '#22c55e',
    knocked: '#f59e0b',
    danger: '#ef4444',
    bg: '#10080b',
    panel: '#1a0e13',
    secondary: '#26141b',
    text: '#fff5f5',
    muted: '#b59aa2',
    onAccent: '#ffffff',
  },
  {
    id: 'cyber-cyan',
    name: 'Arctic Cyan',
    accent: '#00d4ff',
    accentHot: '#38bdf8',
    rankBg: '#00d4ff',
    rankText: '#05131a',
    alive: '#2dd4bf',
    knocked: '#fbbf24',
    danger: '#f43f5e',
    bg: '#071018',
    panel: '#0e1b26',
    secondary: '#162838',
    text: '#f0f9ff',
    muted: '#90a8bd',
    onAccent: '#05131a',
  },
  {
    id: 'royal-violet',
    name: 'Royal Violet',
    accent: '#a855f7',
    accentHot: '#f59e0b',
    rankBg: '#f59e0b',
    rankText: '#140b03',
    alive: '#10d98c',
    knocked: '#fb923c',
    danger: '#f43f5e',
    bg: '#0d0916',
    panel: '#171126',
    secondary: '#22183a',
    text: '#faf5ff',
    muted: '#aba0bf',
    onAccent: '#ffffff',
  },
  {
    id: 'ice-platinum',
    name: 'Obsidian Ice',
    accent: '#e2e8f0',
    accentHot: '#94a3b8',
    rankBg: '#f8fafc',
    rankText: '#090d12',
    alive: '#34d399',
    knocked: '#fbbf24',
    danger: '#fb7185',
    bg: '#090c10',
    panel: '#12171e',
    secondary: '#1c232d',
    text: '#f8fafc',
    muted: '#94a3b8',
    onAccent: '#090d12',
  },
];

export const TOURNAMENT_SIDEBOARD_STYLES = [
  { id: 'esports-pro', name: 'Pro Esports (Ref)' },
  { id: 'ffws', name: 'Classic FFWS' },
  { id: 'glass-strip', name: 'Glass Minimal' },
  { id: 'neon-edge', name: 'Neon Cyber' },
];

export function getBroadcastPalette(id) {
  return BROADCAST_PALETTES.find((p) => p.id === id) || BROADCAST_PALETTES[0];
}

export function createDefaultScrims() {
  return {
    lobbyName: 'DAILY PAID LOBBY',
    lobbyTag: '₹155 LOBBY',
    matchLabel: 'MATCH 1 POINTS TABLE',
    subtitle: 'DAILY GRINDING SCRIMS',
    footerText: '',
    paletteId: 'gold-amber',     // independent Scrims theme palette
    accentColor: '#ffaa00',
    logoUrl: '',                 // separate Scrims branding logo upload
    brandBannerUrl: '',          // separate Scrims branding board banner upload
    showBrandBoard: true,        // separate Scrims branding board on overlay
    brandBoardPos: 'bottom-left',// 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'
    sideBoardStyle: 'normal',    // 'normal' | 'compact' (normal simple table for scrims)
    displayMode: 'side',         // 'side' | 'fullscreen'
    sidePosition: 'right',       // 'right' | 'left'
    sideWidth: 540,              // 340..860 px
    sideHeight: 680,             // 360..920 px
    imageFit: 'contain',         // 'contain' | 'cover'
    autoShowOnUpload: true,      // auto-show uploaded points table immediately
    hideSideBoardWhenShown: true,// hide live side team board while points table is visible
    activeTableId: '',
    tables: [],                  // [{ id, label, url, uploadedAt }]
  };
}

export function createDefaultSlotListScene() {
  return {
    orgName: '',
    eyebrow: '',
    casterName: 'HOST NAME',
    instagram: '',
    title: 'SLOT LIST',
    posterBadge: 'SLOT LIST',
    posterSubtitle: '',
    footerHandle: '',
    contactNumber: '',
    bgUrl: '',
    dimOpacity: 0.42,
    characterUrl: '',
    logoUrl: '',
    revealedCount: 12,
    revealFrom: 0,
    revealSeq: 1,
  };
}

export function createDefaultStandingsOverlay() {
  return {
    title: 'POINT TABLE',
    posterHeading: 'OVERALL STANDING',
    weekDay: '',
    sideText: '',
    char1Url: '',
    char2Url: '',
    showPosters: false,    // no character posters by default beside points table
    casterMode: 'auto',    // 'auto' | '0' | '1' | '2'
    bgUrl: '',
    dimOpacity: 0.44,
    youtube: '',
    instagram: '',
    discord: '',
    replaySeq: 1,
  };
}

export function createDefaultBooyahOverlay() {
  return {
    teamId: 't1',
    customTitle: 'BOOYAH!',
    customSubtitle: 'MATCH 3 WINNER',
    showTeam: true,
    bgUrl: '',
    dimOpacity: 0.48,
    blurPx: 18,
    replaySeq: 1,
  };
}

export const CUSTOM_SCENE_MODES = ['starting', 'caster', 'caster2', 'mapview', 'slotlist'];

export function createDefaultScenes() {
  return {
    starting: createDefaultStartingScene(),
    caster: createDefaultCasterScene(),
    caster2: createDefaultCasterDuoScene(),
    mapview: createDefaultMapViewScene(),
    slotlist: createDefaultSlotListScene(),
  };
}

export function ensureStateDefaults(candidate) {
  if (!candidate || typeof candidate !== 'object') return null;
  if (!candidate.tournament || !Array.isArray(candidate.teams) || !candidate.overlay) {
    return null;
  }

  const next = JSON.parse(JSON.stringify(candidate));
  next.version = 1;
  if (!next.updatedAt) next.updatedAt = Date.now();
  if (!Array.isArray(next.matchHistory)) next.matchHistory = [];
  if (!Array.isArray(next.recentAlerts)) next.recentAlerts = [];
  if (!next.overlay.layers || typeof next.overlay.layers !== 'object') next.overlay.layers = {};
  if (typeof next.overlay.layers.banner !== 'boolean') next.overlay.layers.banner = false;
  if (typeof next.overlay.layers.facecam !== 'boolean') next.overlay.layers.facecam = false;
  if (typeof next.overlay.layers.topTeams !== 'boolean') next.overlay.layers.topTeams = false;
  if (typeof next.overlay.layers.spectateCard !== 'boolean') next.overlay.layers.spectateCard = false;
  if (typeof next.overlay.layers.scrimsTable !== 'boolean') next.overlay.layers.scrimsTable = false;
  const rawActiveScene = String(next.overlay.activeScene || '').toLowerCase();
  next.overlay.activeScene = CUSTOM_SCENE_MODES.includes(rawActiveScene) ? rawActiveScene : '';

  // Ensure transparent gameplay facecam defaults & safe bounds
  const defFacecam = createDefaultFacecam();
  const rawFacecam = next.overlay.facecam && typeof next.overlay.facecam === 'object' ? next.overlay.facecam : {};
  const validCorners = ['bottom-left', 'bottom-right', 'top-left', 'top-right'];
  const validFcModes = ['auto', '1', '2'];
  const legacyFcSize = Number.isFinite(Number(rawFacecam.size))
    ? Math.round(Math.min(900, Math.max(120, Number(rawFacecam.size))))
    : defFacecam.size;
  const fcWidth = Number.isFinite(Number(rawFacecam.width))
    ? Math.round(Math.min(900, Math.max(120, Number(rawFacecam.width))))
    : legacyFcSize;
  const fcHeight = Number.isFinite(Number(rawFacecam.height))
    ? Math.round(Math.min(760, Math.max(120, Number(rawFacecam.height))))
    : Math.min(760, legacyFcSize);
  next.overlay.facecam = {
    ...defFacecam,
    ...rawFacecam,
    positionMode: rawFacecam.positionMode === 'manual' ? 'manual' : 'auto',
    corner: validCorners.includes(rawFacecam.corner) ? rawFacecam.corner : defFacecam.corner,
    size: fcWidth,
    width: fcWidth,
    height: fcHeight,
    posX: Number.isFinite(Number(rawFacecam.posX))
      ? Math.round(Math.min(1800, Math.max(0, Number(rawFacecam.posX))))
      : defFacecam.posX,
    posY: Number.isFinite(Number(rawFacecam.posY))
      ? Math.round(Math.min(960, Math.max(0, Number(rawFacecam.posY))))
      : defFacecam.posY,
    radius: Number.isFinite(Number(rawFacecam.radius))
      ? Math.round(Math.min(120, Math.max(0, Number(rawFacecam.radius))))
      : defFacecam.radius,
    casterMode: validFcModes.includes(String(rawFacecam.casterMode)) ? String(rawFacecam.casterMode) : defFacecam.casterMode,
    showNameTag: rawFacecam.showNameTag !== false,
    nameTag: typeof rawFacecam.nameTag === 'string' ? rawFacecam.nameTag.slice(0, 32) : defFacecam.nameTag,
    nameTagSub: typeof rawFacecam.nameTagSub === 'string' ? rawFacecam.nameTagSub.slice(0, 40) : '',
    showFrame: Boolean(rawFacecam.showFrame),
    frameStyle: rawFacecam.frameStyle === 'minimal' ? 'minimal' : 'corners',
    showGuideInPreview: rawFacecam.showGuideInPreview !== false,
  };

  // Side Team Board independent width/height & global caster cam green screen
  next.overlay.sideBoardWidth = Number.isFinite(Number(next.overlay.sideBoardWidth))
    ? Math.round(Math.min(560, Math.max(220, Number(next.overlay.sideBoardWidth))))
    : 318;
  const rawSbHeight = Number(next.overlay.sideBoardHeight);
  next.overlay.sideBoardHeight = Number.isFinite(rawSbHeight) && rawSbHeight >= 340
    ? Math.round(Math.min(880, Math.max(340, rawSbHeight)))
    : 0;
  const validPaletteIds = BROADCAST_PALETTES.map((p) => p.id);
  const validSbStyles = TOURNAMENT_SIDEBOARD_STYLES.map((s) => s.id);
  next.overlay.tournamentPaletteId = validPaletteIds.includes(String(next.overlay.tournamentPaletteId || ''))
    ? String(next.overlay.tournamentPaletteId)
    : 'esports-green';
  next.overlay.sideBoardStyle = validSbStyles.includes(String(next.overlay.sideBoardStyle || ''))
    ? String(next.overlay.sideBoardStyle)
    : 'esports-pro';
  next.overlay.sideBoardShowPts = next.overlay.sideBoardShowPts !== false;
  next.overlay.casterGreenScreen = Boolean(next.overlay.casterGreenScreen);
  next.overlay.casterGreenScreenColor = (
    typeof next.overlay.casterGreenScreenColor === 'string'
    && /^#[0-9a-f]{6}$/i.test(next.overlay.casterGreenScreenColor.trim())
  ) ? next.overlay.casterGreenScreenColor.trim().toLowerCase() : '#00b140';

  // Top Alive Strip (horizontal last-teams broadcast cards with Win Rate & inbuilt banner)
  const defTt = createDefaultTopTeamsStrip();
  const rawTt = next.overlay.topTeamsStrip && typeof next.overlay.topTeamsStrip === 'object' ? next.overlay.topTeamsStrip : {};
  const hexOr = (val, fb) => (typeof val === 'string' && /^#[0-9a-f]{6}$/i.test(val.trim())) ? val.trim().toLowerCase() : fb;
  const hasNewPalette = typeof rawTt.leftBgColor === 'string';
  const rawStyle = String(rawTt.style || '');
  const safeStyle = hasNewPalette
    ? (['winrate', 'light', 'dark'].includes(rawStyle) ? rawStyle : defTt.style)
    : 'winrate';
  next.overlay.topTeamsStrip = {
    autoSwitch: rawTt.autoSwitch !== false,
    hideSideBoard: rawTt.hideSideBoard !== false,
    maxTeams: Number.isFinite(Number(rawTt.maxTeams)) ? Math.round(Math.min(6, Math.max(2, Number(rawTt.maxTeams)))) : defTt.maxTeams,
    sortBy: ['alive', 'kills', 'slot'].includes(String(rawTt.sortBy)) ? String(rawTt.sortBy) : defTt.sortBy,
    style: safeStyle,
    metric: ['wr', 'elims', 'both'].includes(String(rawTt.metric)) ? String(rawTt.metric) : defTt.metric,
    accentColor: hasNewPalette ? hexOr(rawTt.accentColor, defTt.accentColor) : defTt.accentColor,
    leftBgColor: hexOr(rawTt.leftBgColor, defTt.leftBgColor),
    panelBgColor: hexOr(rawTt.panelBgColor, defTt.panelBgColor),
    pipColor: hexOr(rawTt.pipColor, defTt.pipColor),
    cardWidth: Number.isFinite(Number(rawTt.cardWidth)) ? Math.round(Math.min(460, Math.max(210, Number(rawTt.cardWidth)))) : defTt.cardWidth,
    cardGap: Number.isFinite(Number(rawTt.cardGap)) ? Math.round(Math.min(40, Math.max(6, Number(rawTt.cardGap)))) : defTt.cardGap,
    scale: Number.isFinite(Number(rawTt.scale)) ? Math.round(Math.min(1.3, Math.max(0.7, Number(rawTt.scale))) * 100) / 100 : defTt.scale,
    topOffset: Number.isFinite(Number(rawTt.topOffset)) ? Math.round(Math.min(200, Math.max(8, Number(rawTt.topOffset)))) : defTt.topOffset,
    bannerEnabled: Boolean(rawTt.bannerEnabled),
    bannerPosition: ['below', 'above', 'behind'].includes(String(rawTt.bannerPosition)) ? String(rawTt.bannerPosition) : defTt.bannerPosition,
    bannerUrl: typeof rawTt.bannerUrl === 'string' ? rawTt.bannerUrl : '',
    bannerText: typeof rawTt.bannerText === 'string' ? rawTt.bannerText.slice(0, 120) : '',
    bannerHeight: Number.isFinite(Number(rawTt.bannerHeight)) ? Math.round(Math.min(120, Math.max(28, Number(rawTt.bannerHeight)))) : defTt.bannerHeight,
    bannerFit: rawTt.bannerFit === 'cover' ? 'cover' : 'contain',
    bannerBgColor: hexOr(rawTt.bannerBgColor, defTt.bannerBgColor),
  };

  // Top Match Bar separate layout & Auto/Manual positioning
  const defTb = createDefaultTopBar();
  const rawTb = next.overlay.topBar && typeof next.overlay.topBar === 'object' ? next.overlay.topBar : {};
  next.overlay.topBar = {
    positionMode: rawTb.positionMode === 'manual' ? 'manual' : 'auto',
    align: ['left', 'center', 'right'].includes(String(rawTb.align)) ? String(rawTb.align) : defTb.align,
    width: Number.isFinite(Number(rawTb.width)) ? Math.round(Math.min(1920, Math.max(960, Number(rawTb.width)))) : defTb.width,
    height: Number.isFinite(Number(rawTb.height)) ? Math.round(Math.min(116, Math.max(44, Number(rawTb.height)))) : defTb.height,
    scale: Number.isFinite(Number(rawTb.scale)) ? Math.round(Math.min(1.35, Math.max(0.65, Number(rawTb.scale))) * 100) / 100 : defTb.scale,
    posX: Number.isFinite(Number(rawTb.posX)) ? Math.round(Math.min(960, Math.max(0, Number(rawTb.posX)))) : defTb.posX,
    posY: Number.isFinite(Number(rawTb.posY)) ? Math.round(Math.min(900, Math.max(0, Number(rawTb.posY)))) : defTb.posY,
  };

  // Team Eliminated spotlight banner position & scale (Top Middle default)
  const defEb = createDefaultElimBanner();
  const rawEb = next.overlay.elimBanner && typeof next.overlay.elimBanner === 'object' ? next.overlay.elimBanner : {};
  next.overlay.elimBanner = {
    position: rawEb.position === 'bottom-center' ? 'bottom-center' : 'top-center',
    scale: Number.isFinite(Number(rawEb.scale)) ? Math.round(Math.min(1.25, Math.max(0.55, Number(rawEb.scale))) * 100) / 100 : defEb.scale,
    offsetY: Number.isFinite(Number(rawEb.offsetY)) ? Math.round(Math.min(180, Math.max(0, Number(rawEb.offsetY)))) : defEb.offsetY,
  };

  // Bottom-left Spectated Team Squad Card (normal spectate view)
  const defSpc = createDefaultSpectateCard();
  const rawSpc = next.overlay.spectateCard && typeof next.overlay.spectateCard === 'object' ? next.overlay.spectateCard : {};
  next.overlay.spectateCard = {
    teamId: typeof rawSpc.teamId === 'string' && rawSpc.teamId.trim() ? rawSpc.teamId.trim() : (next.teams[0]?.id || 't1'),
    autoNext: rawSpc.autoNext !== false,
    positionMode: rawSpc.positionMode === 'manual' ? 'manual' : 'auto',
    posX: Number.isFinite(Number(rawSpc.posX)) ? Math.round(Math.min(1640, Math.max(0, Number(rawSpc.posX)))) : defSpc.posX,
    posY: Number.isFinite(Number(rawSpc.posY)) ? Math.round(Math.min(940, Math.max(0, Number(rawSpc.posY)))) : defSpc.posY,
    width: Number.isFinite(Number(rawSpc.width)) ? Math.round(Math.min(580, Math.max(260, Number(rawSpc.width)))) : defSpc.width,
    headerHeight: Number.isFinite(Number(rawSpc.headerHeight)) ? Math.round(Math.min(80, Math.max(32, Number(rawSpc.headerHeight)))) : defSpc.headerHeight,
    rowHeight: Number.isFinite(Number(rawSpc.rowHeight)) ? Math.round(Math.min(68, Math.max(26, Number(rawSpc.rowHeight)))) : defSpc.rowHeight,
    scale: Number.isFinite(Number(rawSpc.scale)) ? Math.round(Math.min(1.35, Math.max(0.7, Number(rawSpc.scale))) * 100) / 100 : defSpc.scale,
    colorMode: rawSpc.colorMode === 'custom' ? 'custom' : 'team',
    customColor: hexOr(rawSpc.customColor, defSpc.customColor),
    knockedColor: hexOr(rawSpc.knockedColor, defSpc.knockedColor),
    elimStyle: rawSpc.elimStyle === 'dimmed' ? 'dimmed' : 'blank',
    showRole: rawSpc.showRole !== false,
    showPhotos: Boolean(rawSpc.showPhotos),
  };

  // Daily Grinding Scrims / Paid Lobbies single-operator points table frame
  const defScr = createDefaultScrims();
  const rawScr = next.overlay.scrims && typeof next.overlay.scrims === 'object' ? next.overlay.scrims : {};
  const cleanTables = Array.isArray(rawScr.tables)
    ? rawScr.tables
      .filter((item) => item && typeof item === 'object' && sanitizeMediaUrl(item.url))
      .slice(0, 24)
      .map((item, idx) => ({
        id: /^[a-z0-9_-]{2,48}$/i.test(String(item.id || '')) ? String(item.id) : `pt-${idx + 1}`,
        label: typeof item.label === 'string' && item.label.trim() ? item.label.trim().slice(0, 48) : `MATCH ${idx + 1}`,
        url: sanitizeMediaUrl(item.url),
        uploadedAt: Number.isFinite(Number(item.uploadedAt)) ? Number(item.uploadedAt) : Date.now(),
      }))
    : [];
  const requestedActivePt = typeof rawScr.activeTableId === 'string' ? rawScr.activeTableId.trim() : '';
  const activeTableId = cleanTables.some((t) => t.id === requestedActivePt)
    ? requestedActivePt
    : (cleanTables[0]?.id || '');
  const validBrandPos = ['top-left', 'top-right', 'bottom-left', 'bottom-right'];
  next.overlay.scrims = {
    lobbyName: typeof rawScr.lobbyName === 'string' ? rawScr.lobbyName.slice(0, 60) : defScr.lobbyName,
    lobbyTag: typeof rawScr.lobbyTag === 'string' ? rawScr.lobbyTag.slice(0, 28) : defScr.lobbyTag,
    matchLabel: typeof rawScr.matchLabel === 'string' ? rawScr.matchLabel.slice(0, 48) : defScr.matchLabel,
    subtitle: typeof rawScr.subtitle === 'string' ? rawScr.subtitle.slice(0, 60) : defScr.subtitle,
    footerText: typeof rawScr.footerText === 'string' ? rawScr.footerText.slice(0, 90) : defScr.footerText,
    paletteId: validPaletteIds.includes(String(rawScr.paletteId || '')) ? String(rawScr.paletteId) : defScr.paletteId,
    accentColor: hexOr(rawScr.accentColor, defScr.accentColor),
    logoUrl: sanitizeMediaUrl(rawScr.logoUrl) || '',
    brandBannerUrl: sanitizeMediaUrl(rawScr.brandBannerUrl) || '',
    showBrandBoard: rawScr.showBrandBoard !== false,
    brandBoardPos: validBrandPos.includes(String(rawScr.brandBoardPos || '')) ? String(rawScr.brandBoardPos) : defScr.brandBoardPos,
    sideBoardStyle: rawScr.sideBoardStyle === 'compact' ? 'compact' : 'normal',
    displayMode: rawScr.displayMode === 'fullscreen' ? 'fullscreen' : 'side',
    sidePosition: rawScr.sidePosition === 'left' ? 'left' : 'right',
    sideWidth: Number.isFinite(Number(rawScr.sideWidth)) ? Math.round(Math.min(860, Math.max(340, Number(rawScr.sideWidth)))) : defScr.sideWidth,
    sideHeight: Number.isFinite(Number(rawScr.sideHeight)) ? Math.round(Math.min(920, Math.max(360, Number(rawScr.sideHeight)))) : defScr.sideHeight,
    imageFit: rawScr.imageFit === 'cover' ? 'cover' : 'contain',
    autoShowOnUpload: rawScr.autoShowOnUpload !== false,
    hideSideBoardWhenShown: rawScr.hideSideBoardWhenShown !== false,
    activeTableId,
    tables: cleanTables,
  };

  // Bottom ticker sizing defaults & bounds
  const rawTk = next.overlay.ticker && typeof next.overlay.ticker === 'object' ? next.overlay.ticker : {};
  next.overlay.ticker = {
    speed: Number.isFinite(Number(rawTk.speed)) ? Math.round(Math.min(150, Math.max(12, Number(rawTk.speed)))) : 45,
    fontSize: Number.isFinite(Number(rawTk.fontSize)) ? Math.round(Math.min(44, Math.max(12, Number(rawTk.fontSize)))) : 19,
    height: Number.isFinite(Number(rawTk.height)) ? Math.round(Math.min(96, Math.max(30, Number(rawTk.height)))) : 44,
    width: Number.isFinite(Number(rawTk.width)) ? Math.round(Math.min(1920, Math.max(500, Number(rawTk.width)))) : 1920,
    items: Array.isArray(rawTk.items) ? rawTk.items : [],
  };

  // Ensure standings poster presentation & replay trigger defaults (scoring untouched)
  const defStandings = createDefaultStandingsOverlay();
  const rawStandings = next.overlay.standings && typeof next.overlay.standings === 'object' ? next.overlay.standings : {};
  next.overlay.standings = {
    ...defStandings,
    ...rawStandings,
    title: typeof rawStandings.title === 'string' ? rawStandings.title.slice(0, 40) : defStandings.title,
    posterHeading: typeof rawStandings.posterHeading === 'string' ? rawStandings.posterHeading.slice(0, 48) : defStandings.posterHeading,
    weekDay: typeof rawStandings.weekDay === 'string' ? rawStandings.weekDay.slice(0, 60) : '',
    sideText: typeof rawStandings.sideText === 'string' ? rawStandings.sideText.slice(0, 60) : '',
    char1Url: typeof rawStandings.char1Url === 'string' ? rawStandings.char1Url : '',
    char2Url: typeof rawStandings.char2Url === 'string' ? rawStandings.char2Url : '',
    showPosters: Boolean(rawStandings.showPosters),
    casterMode: ['auto', '0', '1', '2'].includes(String(rawStandings.casterMode))
      ? String(rawStandings.casterMode)
      : defStandings.casterMode,
    bgUrl: typeof rawStandings.bgUrl === 'string' ? rawStandings.bgUrl : '',
    dimOpacity: Number.isFinite(Number(rawStandings.dimOpacity))
      ? Math.min(0.85, Math.max(0, Number(rawStandings.dimOpacity)))
      : defStandings.dimOpacity,
    youtube: typeof rawStandings.youtube === 'string' ? rawStandings.youtube.slice(0, 80) : '',
    instagram: typeof rawStandings.instagram === 'string' ? rawStandings.instagram.slice(0, 80) : '',
    discord: typeof rawStandings.discord === 'string' ? rawStandings.discord.slice(0, 80) : '',
    replaySeq: Number.isFinite(Number(rawStandings.replaySeq))
      ? Math.max(0, Math.round(Number(rawStandings.replaySeq)))
      : 1,
  };

  // Ensure Booyah celebration presentation & replay trigger defaults
  const defBooyah = createDefaultBooyahOverlay();
  const rawBooyah = next.overlay.booyah && typeof next.overlay.booyah === 'object' ? next.overlay.booyah : {};
  next.overlay.booyah = {
    ...defBooyah,
    ...rawBooyah,
    teamId: typeof rawBooyah.teamId === 'string' ? rawBooyah.teamId : defBooyah.teamId,
    customTitle: typeof rawBooyah.customTitle === 'string' ? rawBooyah.customTitle.slice(0, 24) : defBooyah.customTitle,
    customSubtitle: typeof rawBooyah.customSubtitle === 'string' ? rawBooyah.customSubtitle.slice(0, 60) : defBooyah.customSubtitle,
    showTeam: rawBooyah.showTeam !== false,
    bgUrl: typeof rawBooyah.bgUrl === 'string' ? rawBooyah.bgUrl : '',
    dimOpacity: Number.isFinite(Number(rawBooyah.dimOpacity))
      ? Math.min(0.85, Math.max(0, Number(rawBooyah.dimOpacity)))
      : defBooyah.dimOpacity,
    blurPx: Number.isFinite(Number(rawBooyah.blurPx))
      ? Math.min(40, Math.max(0, Math.round(Number(rawBooyah.blurPx))))
      : defBooyah.blurPx,
    replaySeq: Number.isFinite(Number(rawBooyah.replaySeq))
      ? Math.max(0, Math.round(Number(rawBooyah.replaySeq)))
      : 1,
  };

  // Ensure BRB Starting Soon / Be Ready extended banner & logo fields
  const rawBrb = next.overlay.brb && typeof next.overlay.brb === 'object' ? next.overlay.brb : {};
  next.overlay.brb = {
    headline: 'NEXT MATCH STARTING SOON',
    subtext: '',
    countdownSec: 180,
    countdownRunning: false,
    countdownUpdatedAt: Date.now(),
    showTopStandings: false,
    ...rawBrb,
    showTopStandings: false,
    bgUrl: typeof rawBrb.bgUrl === 'string' ? rawBrb.bgUrl : '',
    bgLoop: rawBrb.bgLoop !== false,
    bgMuted: rawBrb.bgMuted !== false,
    bgFit: rawBrb.bgFit === 'contain' ? 'contain' : 'cover',
    dimOpacity: Number.isFinite(Number(rawBrb.dimOpacity)) ? Math.min(0.85, Math.max(0, Number(rawBrb.dimOpacity))) : 0.45,
    showLogo: rawBrb.showLogo !== false,
    logoSize: Number.isFinite(Number(rawBrb.logoSize)) ? Math.min(300, Math.max(48, Number(rawBrb.logoSize))) : 150,
    showTimer: rawBrb.showTimer !== false,
    showText: rawBrb.showText !== false,
    eyebrow: typeof rawBrb.eyebrow === 'string' ? rawBrb.eyebrow : '',
    preset: typeof rawBrb.preset === 'string' ? rawBrb.preset : 'starting',
  };

  // Ensure media library & live fullscreen banner defaults
  const defMedia = createDefaultMedia();
  const rawMedia = next.media && typeof next.media === 'object' ? next.media : {};
  const rawBannerOv = rawMedia.bannerOverlay && typeof rawMedia.bannerOverlay === 'object' ? rawMedia.bannerOverlay : {};
  next.media = {
    officialLogoUrl: typeof rawMedia.officialLogoUrl === 'string'
      ? rawMedia.officialLogoUrl
      : (next.tournament.logoUrl || ''),
    banners: Array.isArray(rawMedia.banners)
      ? rawMedia.banners.filter((b) => b && typeof b === 'object' && typeof b.url === 'string')
      : [],
    activeBannerId: typeof rawMedia.activeBannerId === 'string' ? rawMedia.activeBannerId : '',
    bannerOverlay: {
      ...defMedia.bannerOverlay,
      ...rawBannerOv,
      fit: rawBannerOv.fit === 'contain' ? 'contain' : 'cover',
      dimOpacity: Number.isFinite(Number(rawBannerOv.dimOpacity))
        ? Math.min(0.85, Math.max(0, Number(rawBannerOv.dimOpacity)))
        : defMedia.bannerOverlay.dimOpacity,
      logoSize: Number.isFinite(Number(rawBannerOv.logoSize))
        ? Math.min(320, Math.max(48, Number(rawBannerOv.logoSize)))
        : defMedia.bannerOverlay.logoSize,
    },
  };
  if (next.media.officialLogoUrl && !next.tournament.logoUrl) {
    next.tournament.logoUrl = next.media.officialLogoUrl;
  }

  // Migrate single theme object -> themes[] array cleanly while preserving legacy colors/logo
  const legacyBase = createDefaultTheme({
    id: 'default',
    name: next.theme?.name || 'Default',
    colors: {
      ...(next.tournament.accentColor ? { accent: next.tournament.accentColor } : {}),
      ...(next.tournament.dangerColor ? { danger: next.tournament.dangerColor } : {}),
      ...(next.tournament.aliveColor ? { alive: next.tournament.aliveColor } : {}),
      ...(next.theme?.colors || {}),
    },
    fonts: next.theme?.fonts || {},
    branding: next.theme?.branding || { orgLogo: next.tournament.logoUrl || '' },
    assets: {
      ...(next.tournament.logoUrl ? { logoUrl: next.tournament.logoUrl } : {}),
      ...(next.theme?.assets || {}),
    },
    sceneSlots: next.theme?.sceneSlots || {},
    schedule: next.theme?.schedule || {},
  });

  if (Array.isArray(next.themes) && next.themes.length > 0) {
    const seen = new Set();
    next.themes = next.themes.map((item, idx) => {
      const normalized = normalizeTheme(item, createDefaultTheme({ id: `theme-${idx + 1}`, name: item?.name || `Theme ${idx + 1}` }));
      if (seen.has(normalized.id)) {
        normalized.id = generateThemeId(normalized.name);
      }
      seen.add(normalized.id);
      return normalized;
    });
  } else {
    next.themes = [legacyBase];
  }

  if (typeof next.activeThemeId !== 'string' || !next.themes.some((t) => t.id === next.activeThemeId)) {
    next.activeThemeId = next.themes[0].id;
  }
  next.themeScheduleLock = Boolean(next.themeScheduleLock);
  syncActiveThemeSnapshot(next);

  const defScenes = createDefaultScenes();
  const rawScenes = next.scenes && typeof next.scenes === 'object' && !Array.isArray(next.scenes) ? next.scenes : {};
  const rawStarting = rawScenes.starting && typeof rawScenes.starting === 'object' ? rawScenes.starting : {};
  const rawCaster = rawScenes.caster && typeof rawScenes.caster === 'object' ? rawScenes.caster : {};
  const rawCaster2 = rawScenes.caster2 && typeof rawScenes.caster2 === 'object' ? rawScenes.caster2 : {};
  const rawMapView = rawScenes.mapview && typeof rawScenes.mapview === 'object' ? rawScenes.mapview : {};
  const rawSlotList = rawScenes.slotlist && typeof rawScenes.slotlist === 'object' ? rawScenes.slotlist : {};
  next.scenes = {
    ...defScenes,
    ...rawScenes,
    starting: {
      ...defScenes.starting,
      ...rawStarting,
      dimOpacity: Number.isFinite(Number(rawStarting.dimOpacity))
        ? Math.min(0.85, Math.max(0, Number(rawStarting.dimOpacity)))
        : defScenes.starting.dimOpacity,
      countdownSec: Number.isFinite(Number(rawStarting.countdownSec))
        ? Math.max(0, Number(rawStarting.countdownSec))
        : defScenes.starting.countdownSec,
      bgLoop: rawStarting.bgLoop !== false,
      bgMuted: rawStarting.bgMuted !== false,
      countdownRunning: Boolean(rawStarting.countdownRunning),
    },
    caster: {
      ...defScenes.caster,
      ...rawCaster,
      casterName: typeof rawCaster.casterName === 'string' ? rawCaster.casterName.slice(0, 60) : defScenes.caster.casterName,
      role: typeof rawCaster.role === 'string' ? rawCaster.role.slice(0, 60) : '',
      youtube: typeof rawCaster.youtube === 'string' ? rawCaster.youtube.slice(0, 80) : '',
      instagram1: typeof rawCaster.instagram1 === 'string' ? rawCaster.instagram1.slice(0, 80) : '',
      instagram2: typeof rawCaster.instagram2 === 'string' ? rawCaster.instagram2.slice(0, 80) : '',
      hashtag: typeof rawCaster.hashtag === 'string' ? rawCaster.hashtag.slice(0, 80) : '',
      gameLogoUrl: typeof rawCaster.gameLogoUrl === 'string' ? rawCaster.gameLogoUrl : '',
      orgLogoUrl: typeof rawCaster.orgLogoUrl === 'string' ? rawCaster.orgLogoUrl : '',
      leftArtUrl: typeof rawCaster.leftArtUrl === 'string' ? rawCaster.leftArtUrl : '',
      rightArtUrl: typeof rawCaster.rightArtUrl === 'string' ? rawCaster.rightArtUrl : '',
    },
    caster2: {
      ...defScenes.caster2,
      ...rawCaster2,
      caster1Name: typeof rawCaster2.caster1Name === 'string' ? rawCaster2.caster1Name.slice(0, 60) : defScenes.caster2.caster1Name,
      caster1Handle: typeof rawCaster2.caster1Handle === 'string' ? rawCaster2.caster1Handle.slice(0, 60) : defScenes.caster2.caster1Handle,
      caster2Name: typeof rawCaster2.caster2Name === 'string' ? rawCaster2.caster2Name.slice(0, 60) : defScenes.caster2.caster2Name,
      caster2Handle: typeof rawCaster2.caster2Handle === 'string' ? rawCaster2.caster2Handle.slice(0, 60) : defScenes.caster2.caster2Handle,
      topicText: typeof rawCaster2.topicText === 'string' ? rawCaster2.topicText.slice(0, 120) : defScenes.caster2.topicText,
      showTopic: rawCaster2.showTopic !== false,
      youtube: typeof rawCaster2.youtube === 'string' ? rawCaster2.youtube.slice(0, 80) : '',
      instagram1: typeof rawCaster2.instagram1 === 'string' ? rawCaster2.instagram1.slice(0, 80) : '',
      instagram2: typeof rawCaster2.instagram2 === 'string' ? rawCaster2.instagram2.slice(0, 80) : '',
      hashtag: typeof rawCaster2.hashtag === 'string' ? rawCaster2.hashtag.slice(0, 80) : '',
      gameLogoUrl: typeof rawCaster2.gameLogoUrl === 'string' ? rawCaster2.gameLogoUrl : '',
      orgLogoUrl: typeof rawCaster2.orgLogoUrl === 'string' ? rawCaster2.orgLogoUrl : '',
    },
    mapview: {
      ...defScenes.mapview,
      ...rawMapView,
      title: typeof rawMapView.title === 'string' ? rawMapView.title.slice(0, 40) : defScenes.mapview.title,
      subtitle: typeof rawMapView.subtitle === 'string' ? rawMapView.subtitle.slice(0, 60) : '',
      orgName: typeof rawMapView.orgName === 'string' ? rawMapView.orgName.slice(0, 60) : '',
      bgUrl: typeof rawMapView.bgUrl === 'string' ? rawMapView.bgUrl : '',
      dimOpacity: Number.isFinite(Number(rawMapView.dimOpacity))
        ? Math.min(0.85, Math.max(0, Number(rawMapView.dimOpacity)))
        : defScenes.mapview.dimOpacity,
      characterUrl: typeof rawMapView.characterUrl === 'string' ? rawMapView.characterUrl : '',
      showPoster: Boolean(rawMapView.showPoster),
      casterMode: ['auto', '0', '1', '2'].includes(String(rawMapView.casterMode))
        ? String(rawMapView.casterMode)
        : defScenes.mapview.casterMode,
      showBanner: rawMapView.showBanner !== false,
      bannerFit: rawMapView.bannerFit === 'cover' ? 'cover' : 'contain',
      bannerRotateSec: Number.isFinite(Number(rawMapView.bannerRotateSec))
        ? Math.min(60, Math.max(3, Math.round(Number(rawMapView.bannerRotateSec))))
        : defScenes.mapview.bannerRotateSec,
      bannerUrls: Array.isArray(rawMapView.bannerUrls)
        ? rawMapView.bannerUrls.filter((u) => typeof u === 'string' && u.trim()).slice(0, 12)
        : [],
      cropTop: Number.isFinite(Number(rawMapView.cropTop)) ? Math.min(90, Math.max(0, Math.round(Number(rawMapView.cropTop)))) : 0,
      cropRight: Number.isFinite(Number(rawMapView.cropRight)) ? Math.min(90, Math.max(0, Math.round(Number(rawMapView.cropRight)))) : 0,
      cropBottom: Number.isFinite(Number(rawMapView.cropBottom)) ? Math.min(90, Math.max(0, Math.round(Number(rawMapView.cropBottom)))) : 0,
      cropLeft: Number.isFinite(Number(rawMapView.cropLeft)) ? Math.min(90, Math.max(0, Math.round(Number(rawMapView.cropLeft)))) : 0,
      cropZoom: Number.isFinite(Number(rawMapView.cropZoom)) ? Math.min(3, Math.max(1, Number(Number(rawMapView.cropZoom).toFixed(2)))) : 1,
      cropOffsetX: Number.isFinite(Number(rawMapView.cropOffsetX)) ? Math.min(50, Math.max(-50, Math.round(Number(rawMapView.cropOffsetX)))) : 0,
      cropOffsetY: Number.isFinite(Number(rawMapView.cropOffsetY)) ? Math.min(50, Math.max(-50, Math.round(Number(rawMapView.cropOffsetY)))) : 0,
    },
    slotlist: {
      ...defScenes.slotlist,
      ...rawSlotList,
      orgName: typeof rawSlotList.orgName === 'string' ? rawSlotList.orgName.slice(0, 60) : '',
      eyebrow: typeof rawSlotList.eyebrow === 'string' ? rawSlotList.eyebrow.slice(0, 60) : '',
      casterName: typeof rawSlotList.casterName === 'string' ? rawSlotList.casterName.slice(0, 48) : defScenes.slotlist.casterName,
      instagram: typeof rawSlotList.instagram === 'string' ? rawSlotList.instagram.slice(0, 80) : '',
      title: typeof rawSlotList.title === 'string' ? rawSlotList.title.slice(0, 40) : defScenes.slotlist.title,
      posterBadge: typeof rawSlotList.posterBadge === 'string' ? rawSlotList.posterBadge.slice(0, 32) : defScenes.slotlist.posterBadge,
      posterSubtitle: typeof rawSlotList.posterSubtitle === 'string' ? rawSlotList.posterSubtitle.slice(0, 60) : '',
      footerHandle: typeof rawSlotList.footerHandle === 'string' ? rawSlotList.footerHandle.slice(0, 80) : '',
      contactNumber: typeof rawSlotList.contactNumber === 'string' ? rawSlotList.contactNumber.slice(0, 40) : '',
      bgUrl: typeof rawSlotList.bgUrl === 'string' ? rawSlotList.bgUrl : '',
      dimOpacity: Number.isFinite(Number(rawSlotList.dimOpacity))
        ? Math.min(0.85, Math.max(0, Number(rawSlotList.dimOpacity)))
        : defScenes.slotlist.dimOpacity,
      characterUrl: typeof rawSlotList.characterUrl === 'string' ? rawSlotList.characterUrl : '',
      logoUrl: typeof rawSlotList.logoUrl === 'string' ? rawSlotList.logoUrl : '',
      revealedCount: Number.isFinite(Number(rawSlotList.revealedCount))
        ? Math.round(Math.min(12, Math.max(0, Number(rawSlotList.revealedCount))))
        : defScenes.slotlist.revealedCount,
      revealFrom: Number.isFinite(Number(rawSlotList.revealFrom))
        ? Math.round(Math.min(12, Math.max(0, Number(rawSlotList.revealFrom))))
        : 0,
      revealSeq: Number.isFinite(Number(rawSlotList.revealSeq))
        ? Math.max(0, Math.round(Number(rawSlotList.revealSeq)))
        : 1,
    },
  };

  if (!next.overlay.layers || typeof next.overlay.layers !== 'object') {
    next.overlay.layers = {};
  }

  return next;
}

export function createDefaultState() {
  const teams = [
    createTeam(1, 'FLX', 'FALCON X ESPORTS', '#ff6b00', [
      { ign: 'FLX·RYZEN', role: 'IGL', kills: 3, damage: 1240, knocks: 3 },
      { ign: 'FLX·VIPER', role: 'RUSHER', kills: 4, damage: 1580, knocks: 4 },
      { ign: 'FLX·KARMA', role: 'SNIPER', kills: 2, damage: 980, knocks: 2 },
      { ign: 'FLX·ZEN', role: 'SUPPORT', kills: 1, damage: 640, knocks: 1 },
    ]),
    createTeam(2, 'APX', 'APEX SYNDICATE', '#00d4ff', [
      { ign: 'APX·NOVA', role: 'IGL', kills: 2, damage: 890, knocks: 2 },
      { ign: 'APX·DRAKE', role: 'RUSHER', kills: 3, damage: 1120, knocks: 4 },
      { ign: 'APX·KAI', role: 'SNIPER', kills: 1, damage: 740, knocks: 1, status: 'knocked' },
      { ign: 'APX·SORA', role: 'SUPPORT', kills: 0, damage: 410, knocks: 0, status: 'eliminated' },
    ]),
    createTeam(3, 'VTX', 'VORTEX GAMING', '#ff2e44', [
      { ign: 'VTX·BLADE', role: 'IGL', kills: 1, damage: 620, knocks: 1 },
      { ign: 'VTX·RAGE', role: 'RUSHER', kills: 2, damage: 930, knocks: 2 },
      { ign: 'VTX·AXE', role: 'SNIPER', kills: 1, damage: 580, knocks: 1, status: 'eliminated' },
      { ign: 'VTX·ECHO', role: 'SUPPORT', kills: 0, damage: 300, knocks: 0 },
    ]),
    createTeam(4, 'RGN', 'REIGN DOMINANCE', '#10d98c', [
      { ign: 'RGN·SHIN', role: 'IGL', kills: 2, damage: 840, knocks: 2 },
      { ign: 'RGN·BOLT', role: 'RUSHER', kills: 2, damage: 790, knocks: 2 },
      { ign: 'RGN·FANG', role: 'SNIPER', kills: 1, damage: 650, knocks: 1 },
      { ign: 'RGN·HEX', role: 'SUPPORT', kills: 0, damage: 420, knocks: 1 },
    ]),
    createTeam(5, 'SLX', 'SOLARIS X', '#f5b700', [
      { ign: 'SLX·REX', role: 'IGL', kills: 1, damage: 510, knocks: 1 },
      { ign: 'SLX·LYNX', role: 'RUSHER', kills: 2, damage: 810, knocks: 2 },
      { ign: 'SLX·ORIN', role: 'SNIPER', kills: 0, damage: 390, knocks: 0, status: 'eliminated' },
      { ign: 'SLX·VOLT', role: 'SUPPORT', kills: 1, damage: 460, knocks: 1 },
    ]),
    createTeam(6, 'KRN', 'KRONOS ELITE', '#38bdf8', [
      { ign: 'KRN·ZERO', role: 'IGL', kills: 1, damage: 540, knocks: 1 },
      { ign: 'KRN·ACE', role: 'RUSHER', kills: 1, damage: 480, knocks: 1 },
      { ign: 'KRN·ASH', role: 'SNIPER', kills: 0, damage: 290, knocks: 0, status: 'eliminated' },
      { ign: 'KRN·LUX', role: 'SUPPORT', kills: 0, damage: 320, knocks: 0, status: 'eliminated' },
    ]),
    createTeam(7, 'IGN', 'IGNITION SQUAD', '#fb7185', [
      { ign: 'IGN·PYRO', role: 'IGL', kills: 1, damage: 450, knocks: 1, status: 'eliminated' },
      { ign: 'IGN·FLARE', role: 'RUSHER', kills: 2, damage: 720, knocks: 2 },
      { ign: 'IGN·EMBER', role: 'SNIPER', kills: 0, damage: 260, knocks: 0, status: 'eliminated' },
      { ign: 'IGN·SPARK', role: 'SUPPORT', kills: 0, damage: 340, knocks: 0, status: 'eliminated' },
    ]),
    createTeam(8, 'TDR', 'THUNDER UNIT', '#22c55e', [
      { ign: 'TDR·ZEUS', role: 'IGL', kills: 1, damage: 490, knocks: 1, status: 'eliminated' },
      { ign: 'TDR·STORM', role: 'RUSHER', kills: 1, damage: 420, knocks: 1, status: 'eliminated' },
      { ign: 'TDR·GALE', role: 'SNIPER', kills: 0, damage: 210, knocks: 0, status: 'eliminated' },
      { ign: 'TDR·FROST', role: 'SUPPORT', kills: 0, damage: 180, knocks: 0, status: 'eliminated' },
    ]),
    createTeam(9, 'OBL', 'OBLIVION CREW', '#f97316', [
      { ign: 'OBL·DUSK', role: 'IGL', kills: 1, damage: 410, knocks: 1, status: 'eliminated' },
      { ign: 'OBL·RIFT', role: 'RUSHER', kills: 0, damage: 280, knocks: 0, status: 'eliminated' },
      { ign: 'OBL·VOID', role: 'SNIPER', kills: 1, damage: 390, knocks: 1, status: 'eliminated' },
      { ign: 'OBL·NYX', role: 'SUPPORT', kills: 0, damage: 150, knocks: 0, status: 'eliminated' },
    ]),
    createTeam(10, 'PHX', 'PHOENIX RISE', '#14b8a6', [
      { ign: 'PHX·BLAZE', role: 'IGL', kills: 0, damage: 320, knocks: 0, status: 'eliminated' },
      { ign: 'PHX·WING', role: 'RUSHER', kills: 1, damage: 460, knocks: 1, status: 'eliminated' },
      { ign: 'PHX·TALON', role: 'SNIPER', kills: 0, damage: 220, knocks: 0, status: 'eliminated' },
      { ign: 'PHX·CREST', role: 'SUPPORT', kills: 0, damage: 170, knocks: 0, status: 'eliminated' },
    ]),
    createTeam(11, 'HYP', 'HYPERION PRO', '#eab308', [
      { ign: 'HYP·TITAN', role: 'IGL', kills: 1, damage: 370, knocks: 1, status: 'eliminated' },
      { ign: 'HYP·OMNI', role: 'RUSHER', kills: 0, damage: 240, knocks: 0, status: 'eliminated' },
      { ign: 'HYP·AURA', role: 'SNIPER', kills: 0, damage: 190, knocks: 0, status: 'eliminated' },
      { ign: 'HYP·CORE', role: 'SUPPORT', kills: 0, damage: 120, knocks: 0, status: 'eliminated' },
    ]),
    createTeam(12, 'ZTH', 'ZENITH ESPORTS', '#e11d48', [
      { ign: 'ZTH·APEX', role: 'IGL', kills: 0, damage: 190, knocks: 0, status: 'eliminated' },
      { ign: 'ZTH·PULSE', role: 'RUSHER', kills: 0, damage: 140, knocks: 0, status: 'eliminated' },
      { ign: 'ZTH·SHADE', role: 'SNIPER', kills: 0, damage: 110, knocks: 0, status: 'eliminated' },
      { ign: 'ZTH·EDGE', role: 'SUPPORT', kills: 0, damage: 90, knocks: 0, status: 'eliminated' },
    ]),
  ];

  // Assign locked placements for eliminated demo teams (8..12)
  teams[7].placement = 8;
  teams[8].placement = 9;
  teams[9].placement = 10;
  teams[10].placement = 11;
  teams[11].placement = 12;

  // Seed 2 completed matches so overall standings & Booyah badges are populated out of the box
  const matchHistory = [
    {
      matchNumber: 1,
      map: 'BERMUDA',
      completedAt: new Date(Date.now() - 3600000 * 2).toISOString(),
      results: [
        { teamId: 't1', placement: 1, kills: 12, placementPts: 12, killPts: 12, totalPts: 24, booyah: true },
        { teamId: 't4', placement: 2, kills: 9, placementPts: 9, killPts: 9, totalPts: 18, booyah: false },
        { teamId: 't2', placement: 3, kills: 8, placementPts: 8, killPts: 8, totalPts: 16, booyah: false },
        { teamId: 't5', placement: 4, kills: 6, placementPts: 7, killPts: 6, totalPts: 13, booyah: false },
        { teamId: 't3', placement: 5, kills: 7, placementPts: 6, killPts: 7, totalPts: 13, booyah: false },
        { teamId: 't6', placement: 6, kills: 5, placementPts: 5, killPts: 5, totalPts: 10, booyah: false },
        { teamId: 't7', placement: 7, kills: 4, placementPts: 4, killPts: 4, totalPts: 8, booyah: false },
        { teamId: 't8', placement: 8, kills: 4, placementPts: 3, killPts: 4, totalPts: 7, booyah: false },
        { teamId: 't9', placement: 9, kills: 3, placementPts: 2, killPts: 3, totalPts: 5, booyah: false },
        { teamId: 't10', placement: 10, kills: 2, placementPts: 1, killPts: 2, totalPts: 3, booyah: false },
        { teamId: 't11', placement: 11, kills: 1, placementPts: 0, killPts: 1, totalPts: 1, booyah: false },
        { teamId: 't12', placement: 12, kills: 0, placementPts: 0, killPts: 0, totalPts: 0, booyah: false },
      ],
    },
    {
      matchNumber: 2,
      map: 'PURGATORY',
      completedAt: new Date(Date.now() - 3600000).toISOString(),
      results: [
        { teamId: 't2', placement: 1, kills: 11, placementPts: 12, killPts: 11, totalPts: 23, booyah: true },
        { teamId: 't3', placement: 2, kills: 10, placementPts: 9, killPts: 10, totalPts: 19, booyah: false },
        { teamId: 't1', placement: 3, kills: 7, placementPts: 8, killPts: 7, totalPts: 15, booyah: false },
        { teamId: 't6', placement: 4, kills: 6, placementPts: 7, killPts: 6, totalPts: 13, booyah: false },
        { teamId: 't4', placement: 5, kills: 5, placementPts: 6, killPts: 5, totalPts: 11, booyah: false },
        { teamId: 't7', placement: 6, kills: 4, placementPts: 5, killPts: 4, totalPts: 9, booyah: false },
        { teamId: 't5', placement: 7, kills: 3, placementPts: 4, killPts: 3, totalPts: 7, booyah: false },
        { teamId: 't9', placement: 8, kills: 2, placementPts: 3, killPts: 2, totalPts: 5, booyah: false },
        { teamId: 't10', placement: 9, kills: 3, placementPts: 2, killPts: 3, totalPts: 5, booyah: false },
        { teamId: 't8', placement: 10, kills: 1, placementPts: 1, killPts: 1, totalPts: 2, booyah: false },
        { teamId: 't12', placement: 11, kills: 1, placementPts: 0, killPts: 1, totalPts: 1, booyah: false },
        { teamId: 't11', placement: 12, kills: 0, placementPts: 0, killPts: 0, totalPts: 0, booyah: false },
      ],
    },
  ];

  return {
    version: 1,
    updatedAt: Date.now(),
    tournament: {
      name: 'FREE FIRE WORLD CHAMPIONSHIP',
      shortName: 'FFWC 2026',
      stage: 'GRAND FINALS • DAY 1',
      sponsorText: 'LIVEFRAME.OBS STUDIO',
      logoUrl: '',
      accentColor: '#ffaa00',
      dangerColor: '#ff2e44',
      aliveColor: '#10d98c',
      totalMatches: 6,
      mode: 'BR', // 'BR' (Battle Royale 12 teams) | 'CS' (Clash Squad 4v4)
      mapRotation: ['BERMUDA', 'PURGATORY', 'KALAHARI', 'ALPINE', 'NEXTERRA', 'BERMUDA'],
      placementPoints: [...DEFAULT_PLACEMENT_POINTS],
      killPoints: 1,
    },
    match: {
      number: 3,
      map: 'KALAHARI',
      phase: 'LIVE', // 'PREMATCH' | 'LIVE' | 'PAUSED' | 'FINISHED'
      zoneIndex: 4,
      zoneLabel: 'ZONE 4',
      zoneStatus: 'SHRINKING',
      zoneTimerSec: 0,
      zoneRunning: false,
      timerUpdatedAt: Date.now(),
      matchTimeSec: 0,
      totalAliveOverride: null,
      showTopBar: true,
      showSideBoard: true,
    },
    teams,
    matchHistory,
    clashSquad: {
      bestOf: 13,
      firstTo: 7,
      currentRound: 9,
      map: 'BERMUDA',
      teamA: {
        tag: 'FLX',
        name: 'FALCON X ESPORTS',
        color: '#ff6b00',
        score: 5,
        players: [
          createPlayer('csa1', 'FLX·RYZEN', 'IGL', 6, 'alive', 2450),
          createPlayer('csa2', 'FLX·VIPER', 'RUSHER', 8, 'alive', 3120),
          createPlayer('csa3', 'FLX·KARMA', 'SNIPER', 4, 'knocked', 1900),
          createPlayer('csa4', 'FLX·ZEN', 'SUPPORT', 3, 'eliminated', 1240),
        ],
      },
      teamB: {
        tag: 'APX',
        name: 'APEX SYNDICATE',
        color: '#00d4ff',
        score: 3,
        players: [
          createPlayer('csb1', 'APX·NOVA', 'IGL', 5, 'alive', 2100),
          createPlayer('csb2', 'APX·DRAKE', 'RUSHER', 6, 'eliminated', 2650),
          createPlayer('csb3', 'APX·KAI', 'SNIPER', 3, 'alive', 1480),
          createPlayer('csb4', 'APX·SORA', 'SUPPORT', 2, 'eliminated', 1100),
        ],
      },
      lastRoundWinner: 'A',
    },
    overlay: {
      // Which layers are actively shown to viewers on /overlay
      activeScene: '',
      layers: {
        topBar: true,
        sideBoard: true,
        topTeams: false,
        killFeed: true,
        lowerThird: false,
        ticker: true,
        standings: false,
        booyah: false,
        mvp: false,
        brb: false,
        banner: false,
        clashSquad: false,
        headToHead: false,
        mapBadge: true,
        facecam: false,
        spectateCard: false,
        scrimsTable: false,
      },
      facecam: createDefaultFacecam(),
      topBar: createDefaultTopBar(),
      elimBanner: createDefaultElimBanner(),
      spectateCard: createDefaultSpectateCard(),
      scrims: createDefaultScrims(),
      topTeamsStrip: createDefaultTopTeamsStrip(),
      standings: createDefaultStandingsOverlay(),
      sideBoardMode: 'compact', // 'compact' | 'detailed'
      sideBoardStyle: 'esports-pro', // 'esports-pro' | 'ffws' | 'glass-strip' | 'neon-edge'
      sideBoardShowPts: true,
      tournamentPaletteId: 'esports-green', // independent Tournament overlay palette
      sideBoardPosition: 'right', // 'right' | 'left'
      sideBoardWidth: 318, // 220..560 px
      sideBoardHeight: 0, // 0 = auto, or 340..880 px
      boardScale: 1,
      casterGreenScreen: false,
      casterGreenScreenColor: '#00b140',
      lowerThird: {
        eyebrow: 'LIVE COMMENTARY',
        title: 'CASTERS: ARJUN & RAVI',
        subtitle: 'GRAND FINALS • MATCH 3 • KALAHARI',
      },
      ticker: {
        speed: 45,
        fontSize: 19,
        height: 44,
        width: 1920,
        items: [
          'FREE FIRE WORLD CHAMPIONSHIP 2026 • GRAND FINALS DAY 1',
          'MAP ROTATION: BERMUDA → PURGATORY → KALAHARI → ALPINE → NEXTERRA',
          'OFFICIAL SCORING: 1ST = 12 PTS • 2ND = 9 PTS • 3RD = 8 PTS • +1 PT PER ELIMINATION',
          'MATCH 3 LIVE NOW — 7 SQUADS REMAINING IN KALAHARI',
        ],
      },
      brb: {
        headline: 'STARTING SOON',
        subtext: 'KALAHARI • MATCH 03 OF 06',
        eyebrow: '',
        preset: 'starting',
        countdownSec: 180,
        countdownRunning: false,
        countdownUpdatedAt: Date.now(),
        showTopStandings: false,
        bgUrl: '',
        bgLoop: true,
        bgMuted: true,
        bgFit: 'cover',
        dimOpacity: 0.45,
        showLogo: true,
        logoSize: 150,
        showTimer: true,
        showText: true,
      },
      booyah: createDefaultBooyahOverlay(),
      mvp: {
        autoSelect: true,
        teamId: 't1',
        playerId: 't1_p2',
        headline: 'MATCH MVP',
        customNote: 'DOMINANT ENTRY FRAGGER',
      },
      headToHead: {
        teamAId: 't1',
        teamBId: 't2',
      },
      alertDurationMs: 4200,
    },
    recentAlerts: [],
    media: createDefaultMedia(),
    themes: [createDefaultTheme()],
    activeThemeId: 'default',
    themeScheduleLock: false,
    theme: createDefaultTheme(),
    scenes: createDefaultScenes(),
  };
}

// ---------- Scoring & Analytics ----------

export function getTeamKills(team) {
  return (team.players || []).reduce((sum, p) => sum + (Number(p.kills) || 0), 0);
}

export function getTeamDamage(team) {
  return (team.players || []).reduce((sum, p) => sum + (Number(p.damage) || 0), 0);
}

export function getTeamAliveCount(team) {
  return (team.players || []).filter((p) => p.status === 'alive' || p.status === 'knocked').length;
}

export function getTeamStandingAliveCount(team) {
  return (team.players || []).filter((p) => p.status === 'alive').length;
}

export function getTeamKnockedCount(team) {
  return (team.players || []).filter((p) => p.status === 'knocked').length;
}

export function isTeamEliminated(team) {
  return getTeamAliveCount(team) === 0 || (team.placement > 1 && team.placement <= 12 && getTeamAliveCount(team) === 0);
}

export function getPlacementPoints(placement, config) {
  const table = config?.placementPoints || DEFAULT_PLACEMENT_POINTS;
  if (!placement || placement < 1) return 0;
  return Number(table[placement - 1] ?? 0);
}

export function getKillPoints(kills, config) {
  const mult = Number(config?.killPoints ?? 1);
  return (Number(kills) || 0) * mult;
}

export function getMatchTeamStats(team, config) {
  const kills = getTeamKills(team);
  const damage = getTeamDamage(team);
  const alive = getTeamAliveCount(team);
  const knocked = getTeamKnockedCount(team);
  const active = getTeamStandingAliveCount(team);
  const placement = Number(team.placement) || 0;
  const placementPts = getPlacementPoints(placement, config);
  const killPts = getKillPoints(kills, config);
  const bonusPts = Number(team.bonusPts) || 0;
  const totalPts = placementPts + killPts + bonusPts;
  return {
    team,
    kills,
    damage,
    alive,
    active,
    knocked,
    eliminated: alive === 0,
    placement,
    placementPts,
    killPts,
    bonusPts,
    totalPts,
  };
}

export function getAliveSummary(teams) {
  let aliveTeams = 0;
  let alivePlayers = 0;
  let totalKills = 0;
  for (const t of teams || []) {
    const alive = getTeamAliveCount(t);
    if (alive > 0) aliveTeams++;
    alivePlayers += alive;
    totalKills += getTeamKills(t);
  }
  return {
    aliveTeams,
    totalTeams: (teams || []).length,
    alivePlayers,
    totalPlayers: (teams || []).reduce((s, t) => s + (t.players?.length || 0), 0),
    totalKills,
  };
}

// Live sorting for HUD side-board: active squads first (by kills desc, alive desc), then eliminated squads (by placement asc)
export function sortTeamsForHUD(state) {
  const cfg = state.tournament;
  const stats = (state.teams || []).map((t) => getMatchTeamStats(t, cfg));
  return stats.sort((a, b) => {
    if (a.eliminated !== b.eliminated) return a.eliminated ? 1 : -1;
    if (!a.eliminated) {
      if (b.kills !== a.kills) return b.kills - a.kills;
      if (b.alive !== a.alive) return b.alive - a.alive;
      return a.team.slot - b.team.slot;
    }
    const pa = a.placement || 99;
    const pb = b.placement || 99;
    if (pa !== pb) return pa - pb;
    return b.kills - a.kills;
  });
}

// Overall standings combining archived matchHistory + optionally live current match
export function computeOverallStandings(state, includeCurrentMatch = false) {
  const cfg = state.tournament;
  const byTeam = new Map();

  for (const t of state.teams || []) {
    byTeam.set(t.id, {
      team: t,
      matches: 0,
      booyahs: 0,
      placementPts: 0,
      killPts: 0,
      kills: 0,
      bonusPts: Number(t.bonusPts) || 0,
      totalPts: Number(t.bonusPts) || 0,
      lastPlacement: 0,
    });
  }

  for (const m of state.matchHistory || []) {
    for (const r of m.results || []) {
      const entry = byTeam.get(r.teamId);
      if (!entry) continue;
      entry.matches += 1;
      if (r.booyah || r.placement === 1) entry.booyahs += 1;
      entry.placementPts += Number(r.placementPts) || 0;
      entry.killPts += Number(r.killPts) || 0;
      entry.kills += Number(r.kills) || 0;
      entry.totalPts = entry.placementPts + entry.killPts + entry.bonusPts;
      entry.lastPlacement = r.placement || entry.lastPlacement;
    }
  }

  if (includeCurrentMatch) {
    for (const t of state.teams || []) {
      const entry = byTeam.get(t.id);
      if (!entry) continue;
      const kills = getTeamKills(t);
      const pPts = getPlacementPoints(t.placement, cfg);
      const kPts = getKillPoints(kills, cfg);
      if (t.placement > 0 || kills > 0) {
        entry.matches += 1;
        if (t.booyah || t.placement === 1) entry.booyahs += 1;
        entry.placementPts += pPts;
        entry.killPts += kPts;
        entry.kills += kills;
        entry.totalPts = entry.placementPts + entry.killPts + entry.bonusPts;
        if (t.placement > 0) entry.lastPlacement = t.placement;
      }
    }
  }

  return Array.from(byTeam.values()).sort((a, b) => {
    if (b.totalPts !== a.totalPts) return b.totalPts - a.totalPts;
    if (b.booyahs !== a.booyahs) return b.booyahs - a.booyahs;
    if (b.placementPts !== a.placementPts) return b.placementPts - a.placementPts;
    if (b.kills !== a.kills) return b.kills - a.kills;
    return a.team.slot - b.team.slot;
  });
}

// Compute current match standings (for Match Results screen)
export function computeCurrentMatchStandings(state) {
  const cfg = state.tournament;
  const stats = (state.teams || []).map((t) => getMatchTeamStats(t, cfg));
  return stats.sort((a, b) => {
    if (a.placement && b.placement) return a.placement - b.placement;
    if (a.placement && !b.placement) return -1;
    if (!a.placement && b.placement) return 1;
    if (b.totalPts !== a.totalPts) return b.totalPts - a.totalPts;
    if (b.kills !== a.kills) return b.kills - a.kills;
    return b.alive - a.alive;
  });
}

// Find MVP (auto or manual override)
export function resolveMVP(state) {
  const mvpCfg = state.overlay?.mvp || {};
  const teams = state.teams || [];
  let best = null;

  if (!mvpCfg.autoSelect && mvpCfg.teamId && mvpCfg.playerId) {
    const team = teams.find((t) => t.id === mvpCfg.teamId);
    const player = team?.players?.find((p) => p.id === mvpCfg.playerId);
    if (team && player) {
      best = { team, player };
    }
  }

  if (!best) {
    for (const team of teams) {
      for (const player of team.players || []) {
        if (
          !best ||
          (player.kills || 0) > (best.player.kills || 0) ||
          ((player.kills || 0) === (best.player.kills || 0) && (player.damage || 0) > (best.player.damage || 0))
        ) {
          best = { team, player };
        }
      }
    }
  }
  return best;
}

export function formatClock(totalSeconds) {
  const s = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const mins = Math.floor(s / 60);
  const secs = s % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function sanitizeMediaUrl(url) {
  const raw = String(url ?? '').trim();
  if (!raw) return '';
  if (/^(https?:\/\/|\/|data:image\/(png|jpeg|jpg|gif|webp|svg\+xml);)/i.test(raw)) {
    return raw;
  }
  return '';
}

export function sanitizeFontUrl(url) {
  const raw = String(url ?? '').trim();
  if (!raw) return '';
  if (/^https:\/\/fonts\.googleapis\.com\//i.test(raw) || /^https:\/\//i.test(raw)) {
    return raw;
  }
  return '';
}

export function neutralPlaceholderMarkup({ label = 'MEDIA', className = '' } = {}) {
  const safeLabel = escapeHtml(label);
  const safeClass = escapeHtml(className);
  return `<div class="theme-placeholder ${safeClass}" role="img" aria-label="${safeLabel}">
    <svg viewBox="0 0 64 48" width="44" height="33" aria-hidden="true">
      <rect x="3" y="3" width="58" height="42" rx="4" fill="none" stroke="currentColor" stroke-width="2" stroke-dasharray="5 4" opacity="0.55"/>
      <circle cx="22" cy="18" r="5" fill="currentColor" opacity="0.4"/>
      <path d="M9 38 L25 24 L36 33 L45 25 L55 38 Z" fill="currentColor" opacity="0.3"/>
    </svg>
    ${safeLabel ? `<span class="theme-placeholder-label">${safeLabel}</span>` : ''}
  </div>`;
}

export function isVideoUrl(url) {
  return /\.(mp4|webm)(\?.*)?$/i.test(String(url || '').trim());
}

export function themeMediaMarkup(url, { className = '', alt = '', label = 'ASSET', fit = 'cover' } = {}) {
  const safeUrl = sanitizeMediaUrl(url);
  if (!safeUrl) {
    return neutralPlaceholderMarkup({ label, className });
  }
  const safeClass = escapeHtml(className);
  const safeFit = fit === 'contain' ? 'contain' : 'cover';
  if (isVideoUrl(safeUrl)) {
    return `<div class="theme-media ${safeClass}">
      <video src="${escapeHtml(safeUrl)}" autoplay loop muted playsinline style="width:100%;height:100%;object-fit:${safeFit};display:block;"></video>
    </div>`;
  }
  const safeAlt = escapeHtml(alt || label);
  const fallbackEncoded = encodeURIComponent(label);
  return `<div class="theme-media ${safeClass}" data-placeholder-label="${escapeHtml(fallbackEncoded)}">
    <img src="${escapeHtml(safeUrl)}" alt="${safeAlt}" style="object-fit:${safeFit};" data-theme-img="1" />
  </div>`;
}

export const themeImageMarkup = themeMediaMarkup;

export function teamBadgeMarkup(team, size = 34) {
  const safeLogo = sanitizeMediaUrl(team?.logoUrl);
  if (safeLogo) {
    return `<img src="${escapeHtml(safeLogo)}" alt="${escapeHtml(team.tag)}" class="team-badge-img" style="width:${size}px;height:${size}px;object-fit:contain;" />`;
  }
  const color = escapeHtml(team?.color || 'var(--th-accent)');
  const tag = escapeHtml((team?.tag || 'TM').slice(0, 3));
  return `<span class="team-badge-svg" style="width:${size}px;height:${size}px;--badge-color:${color};">
    <svg viewBox="0 0 40 40" width="${size}" height="${size}" aria-hidden="true">
      <polygon points="20,2 37,10 34,31 20,38 6,31 3,10" fill="${color}" fill-opacity="0.18" stroke="${color}" stroke-width="2.4"/>
      <polygon points="20,7 31,13 29,28 20,33 11,28 9,13" fill="${color}" fill-opacity="0.12"/>
      <text x="20" y="24" text-anchor="middle" fill="var(--th-text)" font-family="var(--th-font-display)" font-weight="700" font-size="${tag.length > 2 ? '13' : '15'}" letter-spacing="0.5">${tag}</text>
    </svg>
  </span>`;
}
