// Clean Viewer / OBS Browser Source Overlay Renderer
// Zero operator controls — receives live state and alerts via WebSocket (<5ms)

import { StudioSyncClient } from './ws-client.js';
import {
  ensureStateDefaults,
  getAliveSummary,
  sortTeamsForHUD,
  computeOverallStandings,
  computeCurrentMatchStandings,
  getMatchTeamStats,
  getPlacementPoints,
  getTeamKills,
  resolveMVP,
  formatClock,
  escapeHtml,
  sanitizeMediaUrl,
  sanitizeFontUrl,
  isVideoUrl,
  neutralPlaceholderMarkup,
  themeMediaMarkup,
  themeImageMarkup,
  teamBadgeMarkup,
  getBroadcastPalette,
} from './shared.js';
import { SceneTransition } from './scene-transition.js';
import { initRtcLiveOverlay } from './rtc-live.js';

let rtcLive = null;

const params = new URLSearchParams(window.location.search);
const MODE = (params.get('mode') || 'master').toLowerCase();
const BG = (params.get('bg') || '').toLowerCase();
const IS_PREVIEW = params.get('preview') === '1';
const PREVIEW_THEME_ID = (params.get('previewTheme') || '').trim();

// Apply optional preview / chroma key background
if (BG === 'green') document.body.classList.add('bg-green');
else if (BG === 'blue') document.body.classList.add('bg-blue');
else if (BG === 'dark') document.body.classList.add('bg-dark');
else if (BG === 'checker') document.body.classList.add('bg-checker');
document.documentElement.dataset.ovMode = MODE === 'scrims' ? 'scrims' : 'tournament';

// Scale 1920x1080 virtual stage cleanly to fit any viewport (OBS, iframe, browser tab)
const stage = document.getElementById('stage');
function fitStage() {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const scale = Math.min(vw / 1920, vh / 1080);
  const left = (vw - 1920 * scale) / 2;
  const top = (vh - 1080 * scale) / 2;
  stage.style.transform = `translate(${left}px, ${top}px) scale(${scale})`;
}
window.addEventListener('resize', fitStage);
fitStage();

// DOM Refs
const el = {
  topBar: document.getElementById('layer-topbar'),
  alerts: document.getElementById('layer-alerts'),
  elimBanner: document.getElementById('layer-elim-banner'),
  sideBoard: document.getElementById('layer-sideboard'),
  topTeams: document.getElementById('layer-topteams'),
  facecam: document.getElementById('layer-facecam'),
  spectate: document.getElementById('layer-spectate'),
  scrimsTable: document.getElementById('layer-scrims-table'),
  scrimsBrand: document.getElementById('layer-scrims-brand'),
  clashSquad: document.getElementById('layer-clashsquad'),
  h2h: document.getElementById('layer-h2h'),
  lowerThird: document.getElementById('layer-lowerthird'),
  mapBadge: document.getElementById('layer-mapbadge'),
  ticker: document.getElementById('layer-ticker'),
  standings: document.getElementById('layer-standings'),
  mvp: document.getElementById('layer-mvp'),
  booyah: document.getElementById('layer-booyah'),
  brb: document.getElementById('layer-brb'),
  banner: document.getElementById('layer-banner'),
};

let currentState = null;
let lastTickerSignature = '';
let lastBrbMediaSig = '';
let lastBannerMediaSig = '';
let hasHydratedState = false;
let lastQueuedSceneSig = '';
let lastQueuedState = null;
const activeAlertTimers = new Map();

const sceneTransition = new SceneTransition({
  container: stage,
  closeMs: 350,
  holdMs: 400,
  openMs: 350,
  getLogoUrl: () => resolveOfficialLogo(lastQueuedState || currentState),
  getFallbackText: () => {
    const t = (lastQueuedState || currentState)?.tournament || {};
    const short = String(t.shortName || '').replace(/\s+/g, '');
    if (short) return short.slice(0, 2);
    const words = String(t.name || 'LF').trim().split(/\s+/);
    return words.length >= 2 ? (words[0][0] + words[1][0]) : (words[0] || 'LF').slice(0, 2);
  },
});

function computeSceneSignature(state) {
  const activeScene = String(state?.overlay?.activeScene || '').toLowerCase();
  if (MODE === 'master' && activeScene && SCENE_REGISTRY.has(activeScene)) {
    return `scene:${activeScene}`;
  }
  const l = state?.overlay?.layers || {};
  const mode = state?.tournament?.mode || 'BR';
  const isHud = Boolean(l.topBar || l.sideBoard || l.facecam);
  if (l.banner) return 'banner';
  if (l.brb) return 'brb';
  if (l.booyah) return 'booyah';
  if (l.mvp) return 'mvp';
  if (l.standings) return 'standings';
  if (l.scrimsTable && state?.overlay?.scrims?.displayMode === 'fullscreen') return 'scrimspt';
  if (l.clashSquad) return `cs:${mode}`;
  if (l.lowerThird && !isHud) return 'lowerthird';
  if (isHud) return 'hud';
  return 'clean';
}

function liveHoleGuideMarkup(label, coords) {
  if (!IS_PREVIEW) return '';
  return `
    <div class="sc-live-hole-guide" aria-hidden="true">
      <div class="sc-live-hole-badge">${escapeHtml(label)}</div>
      <div class="sc-live-hole-meta">${escapeHtml(coords)} · Place live OBS source below</div>
    </div>
  `;
}

// Extensible Custom Scene Registry: register future /overlay?mode=<name> scenes here
const SCENE_REGISTRY = new Map();
function registerScene(mode, renderFn) {
  SCENE_REGISTRY.set(String(mode).toLowerCase(), renderFn);
}

// Replace broken theme images with a clean neutral placeholder (no inline handlers)
function wireImageFallbacks(rootNode) {
  if (!rootNode) return;
  rootNode.querySelectorAll('img[data-theme-img="1"]').forEach((img) => {
    img.addEventListener('error', () => {
      const wrap = img.closest('.theme-media');
      if (!wrap) return;
      let label = 'ASSET';
      try {
        label = decodeURIComponent(wrap.dataset.placeholderLabel || 'ASSET');
      } catch {
        label = 'ASSET';
      }
      wrap.outerHTML = neutralPlaceholderMarkup({ label, className: wrap.className.replace('theme-media', '').trim() });
    }, { once: true });
  });
}

let previewThemeOverride = null; // Used strictly in preview iframe via postMessage

function resolveEffectiveTheme(state) {
  if (previewThemeOverride && typeof previewThemeOverride === 'object') {
    return previewThemeOverride;
  }
  if (PREVIEW_THEME_ID && Array.isArray(state?.themes)) {
    const match = state.themes.find((t) => t.id === PREVIEW_THEME_ID);
    if (match) return match;
  }
  return state?.theme || {};
}

let lastThemeFontUrl = '';
function applyThemeVars(state) {
  const th = resolveEffectiveTheme(state);
  const c = th.colors || {};
  const f = th.fonts || {};
  const t = state?.tournament || {};
  const root = document.documentElement.style;

  const set = (name, val) => {
    if (typeof val === 'string' && val.trim()) root.setProperty(name, val.trim());
  };

  const panelCol = c.panel || c.primary || c.surface;
  const secondaryCol = c.secondary || c.surfaceSoft;
  const headingFont = f.heading || f.display;
  const bodyFont = f.body;

  const isScrimsMode = MODE === 'scrims';
  const palId = isScrimsMode
    ? (state?.overlay?.scrims?.paletteId || 'gold-amber')
    : (state?.overlay?.tournamentPaletteId || 'esports-green');
  const pal = getBroadcastPalette(palId);
  const useCustomThemeOverride = Boolean(previewThemeOverride || PREVIEW_THEME_ID);
  const scrAccent = isScrimsMode && /^#[0-9a-f]{6}$/i.test(String(state?.overlay?.scrims?.accentColor || '').trim())
    ? String(state.overlay.scrims.accentColor).trim().toLowerCase()
    : '';

  const effAccent = useCustomThemeOverride ? (c.accent || pal.accent) : (scrAccent || pal.accent);
  const effAccentHot = useCustomThemeOverride ? (c.accentHot || effAccent) : pal.accentHot;
  const effBg = useCustomThemeOverride ? (c.bg || c.primary || pal.bg) : pal.bg;
  const effPanel = useCustomThemeOverride ? (panelCol || pal.panel) : pal.panel;
  const effSecondary = useCustomThemeOverride ? (secondaryCol || pal.secondary) : pal.secondary;
  const effAlive = useCustomThemeOverride ? (c.alive || pal.alive) : pal.alive;
  const effKnocked = useCustomThemeOverride ? (c.knocked || pal.knocked) : pal.knocked;
  const effDanger = useCustomThemeOverride ? (c.danger || pal.danger) : pal.danger;
  const effText = useCustomThemeOverride ? (c.text || pal.text) : pal.text;
  const effMuted = useCustomThemeOverride ? (c.textMuted || pal.muted) : pal.muted;
  const effOnAccent = useCustomThemeOverride ? (c.onAccent || pal.onAccent) : pal.onAccent;

  set('--th-primary', effBg);
  set('--th-secondary', effSecondary);
  set('--th-panel', effPanel);
  set('--th-bg', effBg);
  set('--th-surface', effPanel);
  set('--th-surface-soft', effSecondary);
  set('--th-border', c.border);
  set('--th-border-strong', c.borderStrong);
  set('--th-text', effText);
  set('--th-text-muted', effMuted);
  set('--th-text-dim', c.textDim);
  set('--th-accent', effAccent);
  set('--th-accent-hot', effAccentHot);
  set('--th-rank-bg', pal.rankBg);
  set('--th-rank-text', pal.rankText);
  set('--th-danger', effDanger);
  set('--th-alive', effAlive);
  set('--th-knocked', effKnocked);
  set('--th-info', c.info);
  set('--th-on-accent', effOnAccent);

  set('--th-font-heading', headingFont);
  set('--th-font-body', bodyFont);
  set('--th-font-display', f.display || headingFont);
  set('--th-font-hud', f.hud || bodyFont);

  // Keep legacy variables synced so existing modes honor theme updates live without refresh
  set('--ff-bg-deep', effBg);
  set('--ff-bg-panel', effPanel);
  set('--ff-bg-elevated', effSecondary);
  set('--ff-accent', effAccent);
  set('--ff-accent-hot', effAccentHot);
  set('--ff-rank-bg', pal.rankBg);
  set('--ff-rank-text', pal.rankText);
  set('--ff-danger', effDanger);
  set('--ff-alive', effAlive);
  set('--ff-knocked', effKnocked);
  set('--ff-info', c.info);
  set('--ff-text', effText);
  set('--ff-text-muted', effMuted);
  set('--ff-text-dim', c.textDim);
  set('--font-display', f.display || headingFont);
  set('--font-hud', f.hud || bodyFont);
  set('--font-body', bodyFont);

  // Global caster cam green screen (chroma key background inside caster slots)
  const gsEnabled = Boolean(state?.overlay?.casterGreenScreen);
  const rawGsColor = String(state?.overlay?.casterGreenScreenColor || '#00b140').trim();
  const gsColor = /^#[0-9a-f]{6}$/i.test(rawGsColor) ? rawGsColor.toLowerCase() : '#00b140';
  document.documentElement.classList.toggle('caster-greenscreen', gsEnabled);
  root.setProperty('--caster-gs-color', gsColor);
  if (rtcLive && typeof rtcLive.syncGreenScreen === 'function') {
    rtcLive.syncGreenScreen();
  }

  // Optional dynamic theme font stylesheet (sanitized https:// only)
  const fontUrl = sanitizeFontUrl(f.displayImportUrl);
  if (fontUrl !== lastThemeFontUrl) {
    lastThemeFontUrl = fontUrl;
    let link = document.getElementById('quill-theme-font');
    if (fontUrl) {
      if (!link) {
        link = document.createElement('link');
        link.id = 'quill-theme-font';
        link.rel = 'stylesheet';
        document.head.appendChild(link);
      }
      link.href = fontUrl;
    } else if (link) {
      link.remove();
    }
  }
}

function shouldShowLayer(key, state) {
  if (SCENE_REGISTRY.has(MODE)) return false;
  const layers = state?.overlay?.layers || {};
  if (MODE === 'master') return Boolean(layers[key]);
  if (MODE === 'scrims') return ['topBar', 'sideBoard', 'topTeams', 'killFeed', 'mapBadge', 'facecam', 'spectateCard', 'ticker', 'scrimsTable'].includes(key) && Boolean(layers[key]);
  if (MODE === 'scrimspt') return key === 'scrimsTable';
  if (MODE === 'hud') return ['topBar', 'sideBoard', 'killFeed', 'mapBadge', 'facecam', 'spectateCard'].includes(key) && Boolean(layers[key]);
  if (MODE === 'gameplay') return ['topBar', 'sideBoard', 'killFeed', 'mapBadge', 'facecam', 'spectateCard', 'ticker'].includes(key) && Boolean(layers[key]);
  if (MODE === 'facecam') return key === 'facecam';
  if (MODE === 'spectate') return key === 'spectateCard';
  if (MODE === 'topbar') return key === 'topBar';
  if (MODE === 'sideboard') return key === 'sideBoard';
  if (MODE === 'topteams') return key === 'topTeams';
  if (MODE === 'alerts' || MODE === 'killfeed') return key === 'killFeed';
  if (MODE === 'standings' || MODE === 'matchresults') return key === 'standings';
  if (MODE === 'booyah') return key === 'booyah';
  if (MODE === 'mvp') return key === 'mvp';
  if (MODE === 'lowerthird') return key === 'lowerThird' || (key === 'ticker' && Boolean(layers.ticker));
  if (MODE === 'ticker') return key === 'ticker';
  if (MODE === 'brb') return key === 'brb';
  if (MODE === 'banner') return key === 'banner';
  if (MODE === 'clashsquad') return key === 'clashSquad';
  if (MODE === 'h2h') return key === 'headToHead';
  return Boolean(layers[key]);
}

function setVisible(node, visible) {
  if (!node) return;
  node.classList.toggle('visible', Boolean(visible));
}

function computeMatchElapsed(match) {
  let secs = Number(match?.matchTimeSec) || 0;
  if (match?.zoneRunning && match?.timerUpdatedAt) {
    const elapsed = (Date.now() - Number(match.timerUpdatedAt)) / 1000;
    secs = Math.max(0, secs + elapsed);
  }
  return secs;
}

function computeZoneTimeRemaining(match) {
  return computeMatchElapsed(match);
}

function computeBrbRemaining(brb) {
  let secs = Number(brb?.countdownSec) || 0;
  if (brb?.countdownRunning && brb?.countdownUpdatedAt) {
    const elapsed = (Date.now() - Number(brb.countdownUpdatedAt)) / 1000;
    secs = Math.max(0, secs - elapsed);
  }
  return secs;
}

let lastSideBoardSig = '';

function getTopBarLayout(state) {
  const ov = state?.overlay || {};
  const tb = ov.topBar || {};
  const positionMode = tb.positionMode === 'manual' ? 'manual' : 'auto';
  const align = ['left', 'center', 'right'].includes(tb.align) ? tb.align : 'center';
  const width = Math.round(Math.min(1920, Math.max(960, Number(tb.width) || 1856)));
  const height = Math.round(Math.min(116, Math.max(44, Number(tb.height) || 68)));
  const scale = Math.min(1.35, Math.max(0.65, Number(tb.scale) || 1));
  const posX = Math.round(Math.min(960, Math.max(0, Number(tb.posX) || 32)));
  const posY = Math.round(Math.min(900, Math.max(0, Number(tb.posY) || 24)));
  const top = positionMode === 'manual' ? posY : 24;
  const bottom = top + Math.round(height * scale);
  const isNearTop = top < 240;
  return { positionMode, align, width, height, scale, posX, posY, top, bottom, isNearTop };
}

function renderTopBar(state) {
  const show = shouldShowLayer('topBar', state) && !(MODE === 'master' && state.tournament?.mode === 'CS' && state.overlay?.layers?.clashSquad);
  setVisible(el.topBar, show);
  if (!show) return;

  const tbLayout = getTopBarLayout(state);
  el.topBar.style.setProperty('--tb-h', `${tbLayout.height}px`);
  el.topBar.style.setProperty('--tb-scale', `${tbLayout.scale}`);
  el.topBar.style.top = `${tbLayout.top}px`;
  el.topBar.style.width = `${tbLayout.width}px`;

  const isCentered = tbLayout.align === 'center' && tbLayout.positionMode === 'auto';
  el.topBar.classList.toggle('is-centered', isCentered);
  el.topBar.classList.toggle('align-left', tbLayout.align === 'left');
  el.topBar.classList.toggle('align-right', tbLayout.align === 'right');

  if (isCentered) {
    el.topBar.style.left = '50%';
    el.topBar.style.right = 'auto';
  } else if (tbLayout.positionMode === 'manual') {
    if (tbLayout.align === 'right') {
      el.topBar.style.left = 'auto';
      el.topBar.style.right = `${tbLayout.posX}px`;
    } else if (tbLayout.align === 'center') {
      el.topBar.style.left = '50%';
      el.topBar.style.right = 'auto';
      el.topBar.classList.add('is-centered');
    } else {
      el.topBar.style.left = `${tbLayout.posX}px`;
      el.topBar.style.right = 'auto';
    }
  } else {
    el.topBar.style.left = tbLayout.align === 'right' ? 'auto' : '32px';
    el.topBar.style.right = tbLayout.align === 'right' ? '32px' : 'auto';
  }

  const t = state.tournament || {};
  const m = state.match || {};
  const summary = getAliveSummary(state.teams);
  const matchSecs = computeMatchElapsed(m);
  const isFinished = m.phase === 'FINISHED';
  const phaseLive = m.phase === 'LIVE';

  const activeTh = resolveEffectiveTheme(state);
  const safeLogoUrl = sanitizeMediaUrl(state.media?.officialLogoUrl || activeTh?.branding?.orgLogo || activeTh?.assets?.logoUrl || t.logoUrl);
  const brandIcon = safeLogoUrl
    ? `<img src="${escapeHtml(safeLogoUrl)}" class="tb-brand-logo" alt="" />`
    : `<div class="tb-brand-mark">${escapeHtml((t.shortName || 'FF').slice(0, 2))}</div>`;

  el.topBar.innerHTML = `
    <div class="tb-left">
      <div class="tb-brand">
        ${brandIcon}
        <div class="tb-brand-text">
          <div class="tb-tournament">${escapeHtml(t.name || 'FREE FIRE TOURNAMENT')}</div>
          <div class="tb-stage">${phaseLive ? '<span class="tb-phase-dot"></span>' : ''}${escapeHtml(t.stage || 'LIVE BROADCAST')}</div>
        </div>
      </div>
      <div class="tb-chip accent">
        <span class="tb-chip-label">MATCH</span>
        <span class="tb-chip-val">${String(m.number || 1).padStart(2, '0')} / ${String(t.totalMatches || 6).padStart(2, '0')}</span>
      </div>
      <div class="tb-chip">
        <span class="tb-chip-label">MAP</span>
        <span class="tb-chip-val">${escapeHtml(m.map || 'BERMUDA')}</span>
      </div>
    </div>
    <div class="tb-right">
      <div class="tb-chip ${isFinished ? 'accent' : ''}">
        <span class="tb-chip-label">${isFinished ? 'FINAL TIME' : 'MATCH TIMER'}</span>
        <span class="tb-chip-val" id="live-zone-clock">${formatClock(matchSecs)}</span>
      </div>
      <div class="tb-stat-group">
        <div class="tb-stat">
          <span class="tb-chip-label">TEAMS</span>
          <span class="tb-chip-val tb-alive-val">${summary.aliveTeams}</span>
        </div>
        <div class="tb-stat-divider"></div>
        <div class="tb-stat">
          <span class="tb-chip-label">ALIVE</span>
          <span class="tb-chip-val">${summary.alivePlayers}</span>
        </div>
        <div class="tb-stat-divider"></div>
        <div class="tb-stat">
          <span class="tb-chip-label">ELIMS</span>
          <span class="tb-chip-val" style="color:var(--ff-accent)">${summary.totalKills}</span>
        </div>
      </div>
    </div>
  `;
}

function getSideBoardMetrics(ov, teamCount = 12) {
  const sbScale = Math.min(Math.max(Number(ov?.boardScale) || 1, 0.72), 1.25);
  const sbWidth = Math.round(Math.min(560, Math.max(220, Number(ov?.sideBoardWidth) || 318)));
  const detailed = ov?.sideBoardMode === 'detailed';
  const rawHeight = Number(ov?.sideBoardHeight) || 0;
  const hasCustomHeight = rawHeight >= 340;
  const sbHeight = hasCustomHeight ? Math.round(Math.min(880, Math.max(340, rawHeight))) : 0;
  const rowCount = Math.max(teamCount || 12, 1);
  const rowH = hasCustomHeight ? Math.max(20, (sbHeight - 52) / rowCount) : (detailed ? 48 : 40);
  return { sbScale, sbWidth, sbHeight, hasCustomHeight, detailed, rowH };
}

let lastTopTeamsSig = '';

function computeWinRates(entries) {
  const n = entries.length;
  if (n === 0) return [];
  const weights = entries.map((s) => {
    const players = s.team?.players || [];
    let w = 0;
    for (const p of players) {
      if (p.status === 'alive') w += 1;
      else if (p.status === 'knocked') w += 0.35;
    }
    return w;
  });
  const totalW = weights.reduce((a, b) => a + b, 0);
  const raw = totalW > 0
    ? weights.map((w) => (w / totalW) * 100)
    : entries.map(() => 100 / n);
  const floored = raw.map((v) => Math.floor(v));
  const rem = 100 - floored.reduce((a, b) => a + b, 0);
  const order = raw
    .map((v, idx) => ({ idx, frac: v - floored[idx], w: weights[idx] }))
    .sort((a, b) => (b.frac !== a.frac ? b.frac - a.frac : b.w - a.w));
  for (let i = 0; i < rem; i++) {
    floored[order[i % n].idx] += 1;
  }
  return floored;
}

function computeTopTeamsStripState(state) {
  const ov = state?.overlay || {};
  const cfg = ov.topTeamsStrip || {};
  const isCsMaster = MODE === 'master' && state?.tournament?.mode === 'CS' && Boolean(ov.layers?.clashSquad);
  const fullscreenCovering = MODE === 'master' && (
    ov.layers?.standings
    || ov.layers?.booyah
    || ov.layers?.mvp
    || ov.layers?.brb
    || ov.layers?.banner
  );
  if (isCsMaster || fullscreenCovering) {
    return { show: false, replaceSideBoard: false, entries: [], aliveCount: 0 };
  }

  const aliveSorted = sortTeamsForHUD(state).filter((s) => !s.eliminated);
  const count = Math.round(Math.min(6, Math.max(2, Number(cfg.maxTeams) || 3)));
  const aliveCount = aliveSorted.length;
  const isExplicitMode = MODE === 'topteams';
  const layerOn = Boolean(ov.layers?.topTeams);
  const autoOn = (cfg.autoSwitch !== false) && aliveCount > 0 && aliveCount <= count;

  const allowedMode = MODE === 'master' || MODE === 'hud' || MODE === 'gameplay' || MODE === 'sideboard';
  const show = isExplicitMode ? aliveCount > 0 : (allowedMode && (layerOn || autoOn) && aliveCount > 0);

  let ordered = aliveSorted;
  if (cfg.sortBy === 'slot') {
    ordered = [...aliveSorted].sort((a, b) => a.team.slot - b.team.slot);
  } else if (cfg.sortBy === 'alive') {
    ordered = [...aliveSorted].sort((a, b) => {
      if (b.active !== a.active) return b.active - a.active;
      if (b.alive !== a.alive) return b.alive - a.alive;
      if (b.kills !== a.kills) return b.kills - a.kills;
      return a.team.slot - b.team.slot;
    });
  }
  const entries = ordered.slice(0, count);
  const replaceSideBoard = show && (cfg.hideSideBoard !== false) && !isExplicitMode;
  return { show, replaceSideBoard, entries, aliveCount };
}

function topTeamLogoMarkup(team, isLight) {
  const safeLogo = sanitizeMediaUrl(team?.logoUrl);
  if (safeLogo) {
    return `<img src="${escapeHtml(safeLogo)}" alt="${escapeHtml(team.tag || '')}" class="tt-logo-img" />`;
  }
  const color = escapeHtml(team?.color || '#f05023');
  const tag = escapeHtml((team?.tag || 'TM').slice(0, 3));
  const textFill = isLight ? '#0e131a' : '#f3f6fa';
  return `<span class="tt-logo-fallback">
    <svg viewBox="0 0 48 48" width="54" height="54" aria-hidden="true">
      <polygon points="24,2 44,12 40,37 24,46 8,37 4,12" fill="${color}" fill-opacity="${isLight ? '0.16' : '0.24'}" stroke="${color}" stroke-width="2.8"/>
      <polygon points="24,8 37,15 34,33 24,39 14,33 11,15" fill="${color}" fill-opacity="0.1"/>
      <text x="24" y="29" text-anchor="middle" fill="${textFill}" font-family="var(--font-display, 'Teko', sans-serif)" font-weight="700" font-size="${tag.length > 2 ? '16' : '19'}" letter-spacing="0.5">${tag}</text>
    </svg>
  </span>`;
}

function topTeamTrianglesSvg(players = []) {
  const count = Math.max(1, Math.min(players.length || 4, 6));
  const width = count * 14 + 10;
  const polys = [];
  for (let i = 0; i < count; i++) {
    const status = players[i]?.status || 'eliminated';
    const cls = status === 'alive' ? 'is-alive' : (status === 'knocked' ? 'is-knocked' : 'is-eliminated');
    const x = i * 14;
    const pts = i % 2 === 0
      ? `${x},20 ${x + 11},2 ${x + 22},20`
      : `${x},2 ${x + 22},2 ${x + 11},20`;
    polys.push(`<polygon class="tt-tri ${cls}" points="${pts}" />`);
  }
  return `<svg class="tt-pips-svg" viewBox="-2 0 ${width + 4} 22" width="${Math.round(width * 1.15)}" height="20" aria-hidden="true">${polys.join('')}</svg>`;
}

function topTeamVerticalBarsHtml(players = []) {
  const count = Math.max(1, Math.min(players.length || 4, 6));
  let out = '';
  for (let i = 0; i < count; i++) {
    const status = players[i]?.status || 'eliminated';
    const cls = status === 'alive' ? 'is-alive' : (status === 'knocked' ? 'is-knocked' : 'is-eliminated');
    out += `<span class="tt-vbar ${cls}"><span class="tt-vbar-fill"></span></span>`;
  }
  return out;
}

function renderTopTeamsStrip(state) {
  if (!el.topTeams) return;
  const stripState = computeTopTeamsStripState(state);
  setVisible(el.topTeams, stripState.show);
  if (!stripState.show) return;

  const ov = state.overlay || {};
  const cfg = ov.topTeamsStrip || {};
  const hexOr = (v, fb) => (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v)) ? v : fb;
  const topBarOn = shouldShowLayer('topBar', state) && !(MODE === 'master' && state.tournament?.mode === 'CS' && ov.layers?.clashSquad);
  const tbLayout = getTopBarLayout(state);
  const offset = Math.round(Math.min(200, Math.max(8, Number(cfg.topOffset) || 24)));
  const topPx = (topBarOn && tbLayout.isNearTop) ? (tbLayout.bottom + Math.min(offset, 48)) : offset;
  const cardW = Math.round(Math.min(460, Math.max(210, Number(cfg.cardWidth) || 278)));
  const gap = Math.round(Math.min(40, Math.max(6, Number(cfg.cardGap) || 18)));
  const scale = Math.min(1.3, Math.max(0.7, Number(cfg.scale) || 1));
  const style = ['winrate', 'light', 'dark'].includes(cfg.style) ? cfg.style : 'winrate';
  const metric = ['wr', 'elims', 'both'].includes(cfg.metric) ? cfg.metric : 'wr';
  const accent = hexOr(cfg.accentColor, '#f05023');
  const leftBg = hexOr(cfg.leftBgColor, '#1b122e');
  const panelBg = hexOr(cfg.panelBgColor, '#e8d5b5');
  const pipColor = hexOr(cfg.pipColor, '#9c5f14');

  const bannerEnabled = Boolean(cfg.bannerEnabled);
  const bannerPosition = ['below', 'above', 'behind'].includes(cfg.bannerPosition) ? cfg.bannerPosition : 'below';
  const bannerUrl = sanitizeMediaUrl(cfg.bannerUrl || '');
  const bannerText = String(cfg.bannerText || '').trim();
  const bannerHeight = Math.round(Math.min(120, Math.max(28, Number(cfg.bannerHeight) || 46)));
  const bannerFit = cfg.bannerFit === 'cover' ? 'cover' : 'contain';
  const bannerBg = hexOr(cfg.bannerBgColor, '#141022');
  const hasBannerContent = bannerEnabled && (Boolean(bannerUrl) || Boolean(bannerText));

  el.topTeams.style.top = `${topPx}px`;

  const winRates = computeWinRates(stripState.entries);

  const sig = JSON.stringify({
    topPx, cardW, gap, scale, style, metric, accent, leftBg, panelBg, pipColor,
    bannerEnabled, bannerPosition, bannerUrl, bannerText, bannerHeight, bannerFit, bannerBg,
    entries: stripState.entries.map((s, idx) => [
      s.team.id, s.team.name, s.team.tag, s.team.color, s.team.logoUrl || '', s.kills, winRates[idx],
      (s.team.players || []).map((p) => p.status || 'alive').join(','),
    ]),
  });
  if (sig === lastTopTeamsSig && el.topTeams.innerHTML) return;
  lastTopTeamsSig = sig;

  const cardsHtml = stripState.entries.map((s, idx) => {
    const t = s.team;
    const wr = winRates[idx] ?? 0;
    const elimText = String(s.kills || 0).padStart(2, '0');
    if (style === 'winrate') {
      const footHtml = metric === 'elims'
        ? `<span class="tt-wr-label">ELIMS</span><span class="tt-wr-val">${elimText}</span>`
        : metric === 'both'
          ? `<span class="tt-wr-label">WR</span><span class="tt-wr-val">${wr}%</span><span class="tt-wr-elim">${elimText}K</span>`
          : `<span class="tt-wr-label">WR</span><span class="tt-wr-val">${wr}%</span>`;
      return `
        <div class="tt-card-wr">
          <div class="tt-wr-left">
            <div class="tt-wr-logo">${topTeamLogoMarkup(t, false)}</div>
            <div class="tt-wr-tag">${escapeHtml((t.tag || t.name || 'TM').trim())}</div>
          </div>
          <div class="tt-wr-right">
            <div class="tt-wr-bars">
              ${topTeamVerticalBarsHtml(t.players || [])}
            </div>
            <div class="tt-wr-foot ${metric === 'both' ? 'is-both' : ''}">
              ${footHtml}
            </div>
          </div>
        </div>
      `;
    }

    const isLight = style === 'light';
    const displayName = (t.name || t.tag || 'TEAM').trim();
    const statLabel = metric === 'wr' ? `WR ${wr}%` : (metric === 'both' ? `WR ${wr}% · ${elimText}K` : `ELIMS ${elimText}`);
    return `
      <div class="tt-card ${isLight ? 'is-light' : 'is-dark'}">
        <div class="tt-logo-box">
          ${topTeamLogoMarkup(t, isLight)}
        </div>
        <div class="tt-body">
          <div class="tt-name-row">
            <div class="tt-name">${escapeHtml(displayName)}</div>
          </div>
          <div class="tt-bar">
            ${topTeamTrianglesSvg(t.players || [])}
            <div class="tt-elims">${statLabel}</div>
          </div>
        </div>
      </div>
    `;
  }).join('');

  const bannerMarkup = hasBannerContent ? `
    <div class="tt-banner ${bannerPosition === 'behind' ? 'is-behind' : ''}" style="--tt-banner-h:${bannerHeight}px;--tt-banner-bg:${escapeHtml(bannerBg)}">
      ${bannerUrl ? `<img class="tt-banner-img" src="${escapeHtml(bannerUrl)}" alt="" style="object-fit:${bannerFit};" />` : ''}
      ${bannerText ? `<span class="tt-banner-text ${bannerUrl ? 'is-overlay' : ''}">${escapeHtml(bannerText)}</span>` : ''}
    </div>
  ` : '';

  const outerVars = [
    `--tt-card-w:${cardW}px`,
    `--tt-gap:${gap}px`,
    `--tt-scale:${scale}`,
    `--tt-accent:${escapeHtml(accent)}`,
    `--tt-left-bg:${escapeHtml(leftBg)}`,
    `--tt-panel-bg:${escapeHtml(panelBg)}`,
    `--tt-pip-color:${escapeHtml(pipColor)}`,
  ].join(';');

  el.topTeams.innerHTML = `
    <div class="tt-outer ${hasBannerContent && bannerPosition === 'behind' ? 'banner-behind' : ''}" style="${outerVars}">
      ${hasBannerContent && (bannerPosition === 'above' || bannerPosition === 'behind') ? bannerMarkup : ''}
      <div class="tt-strip">${cardsHtml}</div>
      ${hasBannerContent && bannerPosition === 'below' ? bannerMarkup : ''}
    </div>
  `;
}

function isScrimsTableVisible(state) {
  const scr = state?.overlay?.scrims || {};
  const tables = Array.isArray(scr.tables) ? scr.tables : [];
  if (!tables.length) return false;
  return shouldShowLayer('scrimsTable', state);
}

function renderSideBoard(state) {
  const stripState = computeTopTeamsStripState(state);
  const scr = state.overlay?.scrims || {};
  const scrimsHidingSb = isScrimsTableVisible(state) && (scr.displayMode === 'fullscreen' || scr.hideSideBoardWhenShown !== false);
  const show = shouldShowLayer('sideBoard', state)
    && !stripState.replaceSideBoard
    && !scrimsHidingSb
    && !(MODE === 'master' && state.tournament?.mode === 'CS' && state.overlay?.layers?.clashSquad);
  setVisible(el.sideBoard, show);
  if (!show) return;

  const ov = state.overlay || {};
  const isScrimsMode = MODE === 'scrims';
  const isLeft = ov.sideBoardPosition === 'left';
  el.sideBoard.classList.toggle('pos-left', isLeft);

  const sorted = sortTeamsForHUD(state);
  const { sbScale: scale, sbWidth, sbHeight, hasCustomHeight, detailed, rowH } = getSideBoardMetrics(ov, sorted.length);
  el.sideBoard.style.width = `${sbWidth}px`;

  const sbStyle = isScrimsMode
    ? (scr.sideBoardStyle === 'compact' ? 'scrims-compact' : 'scrims-normal')
    : (['esports-pro', 'ffws', 'glass-strip', 'neon-edge'].includes(ov.sideBoardStyle) ? ov.sideBoardStyle : 'esports-pro');
  const showPts = !isScrimsMode && ov.sideBoardShowPts !== false;
  const palId = isScrimsMode ? (scr.paletteId || 'gold-amber') : (ov.tournamentPaletteId || 'esports-green');
  const pal = getBroadcastPalette(palId);
  const sbAccent = isScrimsMode && /^#[0-9a-f]{6}$/i.test(String(scr.accentColor || '').trim())
    ? String(scr.accentColor).trim().toLowerCase()
    : pal.accent;

  const badgeSize = hasCustomHeight
    ? Math.round(Math.min(36, Math.max(16, rowH * 0.62)))
    : (sbStyle === 'esports-pro' ? 28 : (detailed ? 30 : 25));

  const sideSig = JSON.stringify({
    isScrimsMode,
    sbStyle,
    showPts,
    palId,
    sbAccent,
    isLeft,
    detailed,
    scale,
    sbWidth,
    sbHeight,
    badgeSize,
    teams: sorted.map((s) => [
      s.team.id, s.team.tag, s.team.name, s.team.color, s.team.logoUrl || '',
      s.eliminated, s.placement, s.kills, s.totalPts,
      (s.team.players || []).map((p) => p.status || 'alive').join(','),
    ]),
  });
  if (sideSig === lastSideBoardSig && el.sideBoard.innerHTML) return;
  lastSideBoardSig = sideSig;

  const wrapCls = [
    'sb-wrap',
    `sb-style-${sbStyle}`,
    hasCustomHeight ? 'is-custom-height' : '',
    sbWidth < 280 ? 'is-narrow' : '',
    sbWidth >= 400 ? 'is-wide' : '',
  ].filter(Boolean).join(' ');
  const wrapStyle = [
    `transform:scale(${scale})`,
    `--sb-row-h:${rowH.toFixed(1)}px`,
    `--sb-accent:${sbAccent}`,
    `--sb-rank-bg:${pal.rankBg}`,
    `--sb-rank-text:${pal.rankText}`,
    `--sb-alive:${pal.alive}`,
    `--sb-knocked:${pal.knocked}`,
    `--sb-panel:${pal.panel}`,
    hasCustomHeight ? `height:${sbHeight}px` : '',
  ].filter(Boolean).join(';');

  // TOURNAMENT PRO ESPORTS STYLE (matches attached reference image!)
  if (sbStyle === 'esports-pro') {
    const proRows = sorted.map((s, idx) => {
      const t = s.team;
      const rankNum = `${idx + 1}`;
      const elimsPad = String(Number(s.kills) || 0).padStart(2, '0');
      const barsHtml = (t.players || []).map((p) => {
        const st = s.eliminated ? 'eliminated' : (p.status || 'alive');
        return `<span class="sbp-bar ${escapeHtml(st)}"></span>`;
      }).join('');
      const displayName = detailed ? t.name : (t.tag || t.name);
      return `
        <div class="sbp-row ${s.eliminated ? 'is-out' : 'is-alive'}" style="--row-color:${escapeHtml(t.color || sbAccent)}">
          <div class="sbp-rank">${rankNum}</div>
          <div class="sbp-body">
            <div class="sbp-logo">${teamBadgeMarkup(t, badgeSize)}</div>
            <div class="sbp-id">
              <div class="sbp-name">${escapeHtml(displayName)}</div>
              ${showPts ? `<div class="sbp-pts">${s.totalPts || 0} PTS</div>` : ''}
            </div>
            <div class="sbp-elims">${elimsPad}</div>
            <div class="sbp-bars">${barsHtml}</div>
          </div>
          <div class="sbp-line"></div>
        </div>
      `;
    }).join('');

    el.sideBoard.innerHTML = `
      <div class="${wrapCls}" style="${wrapStyle}">
        <div class="sbp-top-tab">
          <span>ELIMS</span>
          <span>STATUS</span>
        </div>
        <div class="sbp-list">${proRows}</div>
        <div class="sbp-legend">
          <span><i class="dot-alive"></i>ALIVE</span>
          <span><i class="dot-out"></i>ELIMINATED</span>
        </div>
      </div>
    `;
    return;
  }

  // CLASSIC FFWS / GLASS MINIMAL / NEON CYBER / SCRIMS NORMAL
  const rowsHtml = sorted.map((s, idx) => {
    const t = s.team;
    const rankNum = s.eliminated && s.placement ? `#${s.placement}` : `${idx + 1}`;
    const isLeader = !s.eliminated && idx === 0 && s.kills > 0;
    const pipsHtml = s.eliminated
      ? `<span class="sb-elim-pill">ELIM</span>`
      : (t.players || []).map((p) => `<span class="pip ${escapeHtml(p.status || 'alive')}"></span>`).join('');
    const showSub = detailed || (sbStyle === 'neon-edge' && showPts);
    const subTxt = sbStyle === 'neon-edge' && showPts
      ? `${s.totalPts || 0} PTS`
      : t.name;

    return `
      <div class="sb-row ${detailed ? 'detailed' : ''} ${s.eliminated ? 'is-eliminated' : ''} ${isLeader ? 'is-leader' : ''}" style="--row-color:${escapeHtml(t.color || sbAccent)}">
        <div class="sb-rank">${rankNum}</div>
        <div class="sb-team">
          ${teamBadgeMarkup(t, badgeSize)}
          <div style="min-width:0">
            <div class="sb-tag">${escapeHtml(isScrimsMode && sbStyle === 'scrims-normal' ? t.name : t.tag)}</div>
            ${showSub && !(isScrimsMode && sbStyle === 'scrims-normal') ? `<div class="sb-subname">${escapeHtml(subTxt)}</div>` : ''}
          </div>
        </div>
        <div class="sb-pips">${pipsHtml}</div>
        <div class="sb-kills">${s.kills}</div>
      </div>
    `;
  }).join('');

  el.sideBoard.innerHTML = `
    <div class="${wrapCls}" style="${wrapStyle}">
      <div class="sb-head">
        <span>#</span>
        <span>${isScrimsMode ? 'SQUAD' : 'TEAM'}</span>
        <span>ALIVE</span>
        <span>${sbStyle === 'neon-edge' ? 'ELIMS' : 'KILLS'}</span>
      </div>
      <div class="sb-list">${rowsHtml}</div>
      <div class="sb-legend">
        <span><i style="background:${escapeHtml(pal.alive)}"></i>ALIVE</span>
        <span><i style="background:${escapeHtml(pal.knocked)}"></i>KNOCK</span>
        <span><i style="background:${escapeHtml(pal.danger)}"></i>OUT</span>
      </div>
    </div>
  `;
}

function getActiveRtcSlots() {
  const raw = document.documentElement.dataset.rtcActiveSlots || '';
  return raw ? raw.split(',').filter(Boolean) : [];
}

function resolveFacecamCasterCount(fc) {
  const mode = String(fc?.casterMode || 'auto');
  if (mode === '2') return 2;
  if (mode === '1') return 1;
  const slots = getActiveRtcSlots();
  const hasTop = slots.includes('facecam') || slots.includes('casterA');
  const hasBottom = slots.includes('casterB');
  return hasTop && hasBottom ? 2 : 1;
}

function resolveMapViewCasterMode(mv) {
  const mode = String(mv?.casterMode || 'auto');
  if (mode === '0') return 'none';
  if (mode === '1') return 'solo';
  if (mode === '2') return 'duo';
  const slots = getActiveRtcSlots();
  const hasA = slots.includes('casterA');
  const hasB = slots.includes('casterB');
  const hasFacecam = slots.includes('facecam');
  if (hasA && hasB) return 'duo';
  if (hasFacecam && hasB && !hasA) return 'duo';
  if (hasA || hasB || hasFacecam) return 'solo';
  return 'none';
}

function computeFacecamLayout(state) {
  const ov = state.overlay || {};
  const fc = ov.facecam || {};
  const validCorners = ['bottom-left', 'bottom-right', 'top-left', 'top-right'];
  const corner = validCorners.includes(fc.corner) ? fc.corner : 'bottom-left';
  const positionMode = fc.positionMode === 'manual' ? 'manual' : 'auto';
  const legacySize = Math.round(Math.min(900, Math.max(120, Number(fc.size) || 200)));
  const width = Number.isFinite(Number(fc.width))
    ? Math.round(Math.min(900, Math.max(120, Number(fc.width))))
    : legacySize;
  const baseHeight = Number.isFinite(Number(fc.height))
    ? Math.round(Math.min(760, Math.max(120, Number(fc.height))))
    : Math.min(760, legacySize);
  const radius = Number.isFinite(Number(fc.radius))
    ? Math.round(Math.min(120, Math.max(0, Number(fc.radius))))
    : 10;
  const casterCount = resolveFacecamCasterCount(fc);
  const gap = 6;
  const height = baseHeight;
  const cellHeight = casterCount === 2
    ? Math.max(54, Math.round((height - gap) / 2))
    : height;
  const isLeft = corner.endsWith('-left');
  const isTop = corner.startsWith('top-');

  const isCsMaster = MODE === 'master' && state.tournament?.mode === 'CS' && Boolean(ov.layers?.clashSquad);
  const stripState = computeTopTeamsStripState(state);
  const topBarOn = shouldShowLayer('topBar', state) && !isCsMaster;
  const tbLayout = getTopBarLayout(state);
  const sideBoardOn = shouldShowLayer('sideBoard', state) && !isCsMaster && !stripState.replaceSideBoard;
  const tickerOn = shouldShowLayer('ticker', state);
  const sbOnLeft = ov.sideBoardPosition === 'left';
  const { sbScale, sbWidth: rawSbWidth } = getSideBoardMetrics(ov, state.teams?.length || 12);
  const sbWidth = Math.round(rawSbWidth * sbScale);

  const edgePadX = 32;
  const sameSideAsBoard = sideBoardOn && (isLeft === sbOnLeft);
  const padX = sameSideAsBoard ? edgePadX + sbWidth + 20 : edgePadX;
  const topPad = (topBarOn && tbLayout.isNearTop) ? (tbLayout.bottom + 20) : 28;
  const tkH = Math.round(Math.min(96, Math.max(30, Number(ov.ticker?.height) || 44)));
  const bottomPad = tickerOn ? tkH + 14 : 28;

  let left = isLeft ? padX : null;
  let right = isLeft ? null : padX;
  let top = isTop ? topPad : null;
  let bottom = isTop ? null : bottomPad;

  if (positionMode === 'manual') {
    const rawX = Number.isFinite(Number(fc.posX)) ? Number(fc.posX) : 32;
    const rawY = Number.isFinite(Number(fc.posY)) ? Number(fc.posY) : 822;
    left = Math.round(Math.min(1920 - width, Math.max(0, rawX)));
    top = Math.round(Math.min(1080 - height, Math.max(0, rawY)));
    right = null;
    bottom = null;
  }

  const effectiveLeft = left !== null ? left : (1920 - right - width);
  const effectiveTop = top !== null ? top : (1080 - bottom - height);

  return {
    positionMode,
    corner,
    size: width,
    width,
    height,
    radius,
    cellHeight,
    gap,
    casterCount,
    isLeft: positionMode === 'manual' ? effectiveLeft < 960 : isLeft,
    isTop: positionMode === 'manual' ? effectiveTop < 540 : isTop,
    left,
    right,
    top,
    bottom,
    effectiveLeft,
    effectiveTop,
    padX,
    topPad,
    bottomPad,
    sbWidth,
    sbOnLeft,
    sideBoardOn,
    topBarOn,
    tickerOn,
    edgePadX,
  };
}

function positionAlertsBelowSideBoard(state) {
  if (!el.alerts) return;
  const stripState = computeTopTeamsStripState(state);
  const sbOn = shouldShowLayer('sideBoard', state)
    && !stripState.replaceSideBoard
    && !(MODE === 'master' && state.tournament?.mode === 'CS' && state.overlay?.layers?.clashSquad);
  const sbLeft = state.overlay?.sideBoardPosition === 'left';
  const { sbScale, sbWidth: rawSbWidth, sbHeight: customSbH, hasCustomHeight } = getSideBoardMetrics(state.overlay, state.teams?.length || 12);
  const sbWidth = Math.round(rawSbWidth * sbScale);

  el.alerts.classList.toggle('align-left', Boolean(sbOn && sbLeft));
  el.alerts.classList.toggle('align-right', !(sbOn && sbLeft));

  const topBarOn = shouldShowLayer('topBar', state) && !(MODE === 'master' && state.tournament?.mode === 'CS' && state.overlay?.layers?.clashSquad);
  const ttCfg = state.overlay?.topTeamsStrip || {};
  const ttBannerExtra = (stripState.show && ttCfg.bannerEnabled && ttCfg.bannerPosition !== 'behind' && (ttCfg.bannerUrl || (ttCfg.bannerText || '').trim()))
    ? Math.round(Math.min(120, Math.max(28, Number(ttCfg.bannerHeight) || 46))) + 10
    : 0;
  let sbBottom = stripState.show ? ((topBarOn ? 236 : 148) + ttBannerExtra) : (topBarOn ? 118 : 28);
  if (sbOn && el.sideBoard) {
    const sbWrap = el.sideBoard.querySelector('.sb-wrap');
    const rawH = hasCustomHeight ? customSbH : (sbWrap ? sbWrap.offsetHeight : 0);
    const sbHeight = rawH > 0 ? Math.round(rawH * sbScale) : Math.round(520 * sbScale);
    sbBottom = 118 + sbHeight;
  }

  const badgeOn = shouldShowLayer('mapBadge', state) && !shouldShowLayer('brb', state);
  const tickerOn = shouldShowLayer('ticker', state);
  const tkH = Math.round(Math.min(96, Math.max(30, Number(state.overlay?.ticker?.height) || 44)));
  const badgeBottomOffset = tickerOn ? tkH + 12 : 24;
  const badgeH = (badgeOn && el.mapBadge && el.mapBadge.offsetHeight > 0) ? el.mapBadge.offsetHeight : (badgeOn ? 44 : 0);
  const gapBottom = badgeOn ? (1080 - badgeBottomOffset - badgeH) : (tickerOn ? 1080 - (tkH + 12) : 1080 - 24);

  const gapTop = sbBottom + 10;
  const gapEnd = gapBottom - 10;
  const gapHeight = Math.max(84, gapEnd - gapTop);

  el.alerts.style.top = `${Math.min(gapTop, Math.max(118, gapEnd - gapHeight))}px`;
  el.alerts.style.height = `${gapHeight}px`;
  el.alerts.style.bottom = 'auto';

  if (sbOn && sbLeft) {
    el.alerts.style.left = '32px';
    el.alerts.style.right = 'auto';
  } else {
    el.alerts.style.left = 'auto';
    el.alerts.style.right = '32px';
  }
  el.alerts.style.width = `${sbWidth}px`;
}

function syncHudCoordination(state, fcVisible, layout) {
  positionAlertsBelowSideBoard(state);

  const autoMode = layout.positionMode !== 'manual';

  // Keep Lower-Third clear of bottom-left facecam (only in Auto mode)
  if (el.lowerThird) {
    if (fcVisible && autoMode && layout.corner === 'bottom-left') {
      el.lowerThird.style.left = `${layout.padX + layout.width + 20}px`;
    } else {
      el.lowerThird.style.left = '';
    }
  }

  // Keep Bottom-Right Match # & Map Name Badge clear of ticker and bottom-right facecam (only in Auto mode)
  if (el.mapBadge) {
    const tickerOn = shouldShowLayer('ticker', state);
    const tkH = Math.round(Math.min(96, Math.max(30, Number(state.overlay?.ticker?.height) || 44)));
    el.mapBadge.style.bottom = tickerOn ? `${tkH + 12}px` : '24px';
    if (fcVisible && autoMode && layout.corner === 'bottom-right') {
      el.mapBadge.style.right = 'auto';
      el.mapBadge.style.left = `${layout.edgePadX}px`;
      el.mapBadge.classList.add('flipped-left');
    } else {
      el.mapBadge.style.right = '32px';
      el.mapBadge.style.left = 'auto';
      el.mapBadge.classList.remove('flipped-left');
    }
  }
}

let fcDragState = null;

function ensureFacecamPreviewDrag() {
  if (!IS_PREVIEW || !el.facecam || el.facecam.dataset.dragBound === '1') return;
  el.facecam.dataset.dragBound = '1';
  el.facecam.classList.add('is-draggable');

  const getStageScale = () => Math.max(0.05, Math.min(window.innerWidth / 1920, window.innerHeight / 1080));

  const postFacecamPatch = (patch, commit = false) => {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: 'facecam_update', patch, commit }, window.location.origin);
      }
    } catch { /* ignore cross-origin */ }
  };

  el.facecam.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    if (!currentState) return;
    const isResize = Boolean(e.target.closest?.('.fc-resize-handle'));
    const layout = computeFacecamLayout(currentState);
    fcDragState = {
      mode: isResize ? 'resize' : 'move',
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startLeft: layout.effectiveLeft,
      startTop: layout.effectiveTop,
      startWidth: layout.width,
      startHeight: layout.height,
      lastPatch: null,
    };
    el.facecam.classList.add('is-fc-dragging');
    try { el.facecam.setPointerCapture(e.pointerId); } catch {}
    e.preventDefault();
    e.stopPropagation();
  });

  el.facecam.addEventListener('pointermove', (e) => {
    if (!fcDragState || e.pointerId !== fcDragState.pointerId) return;
    const scale = getStageScale();
    const dx = (e.clientX - fcDragState.startClientX) / scale;
    const dy = (e.clientY - fcDragState.startClientY) / scale;

    if (fcDragState.mode === 'move') {
      const nextX = Math.round(Math.min(1920 - fcDragState.startWidth, Math.max(0, fcDragState.startLeft + dx)));
      const nextY = Math.round(Math.min(1080 - fcDragState.startHeight, Math.max(0, fcDragState.startTop + dy)));
      el.facecam.style.left = `${nextX}px`;
      el.facecam.style.top = `${nextY}px`;
      el.facecam.style.right = 'auto';
      el.facecam.style.bottom = 'auto';
      fcDragState.lastPatch = { positionMode: 'manual', posX: nextX, posY: nextY };
      postFacecamPatch(fcDragState.lastPatch, false);
    } else {
      const maxW = Math.min(900, 1920 - fcDragState.startLeft);
      const maxH = Math.min(760, 1080 - fcDragState.startTop);
      const nextW = Math.round(Math.min(maxW, Math.max(120, fcDragState.startWidth + dx)));
      const nextH = Math.round(Math.min(maxH, Math.max(120, fcDragState.startHeight + dy)));
      el.facecam.style.left = `${fcDragState.startLeft}px`;
      el.facecam.style.top = `${fcDragState.startTop}px`;
      el.facecam.style.right = 'auto';
      el.facecam.style.bottom = 'auto';
      el.facecam.style.width = `${nextW}px`;
      el.facecam.style.height = `${nextH}px`;
      fcDragState.lastPatch = {
        positionMode: 'manual',
        posX: Math.round(fcDragState.startLeft),
        posY: Math.round(fcDragState.startTop),
        width: nextW,
        height: nextH,
        size: nextW,
      };
      const guideLbl = el.facecam.querySelector('.fc-guide-label');
      if (guideLbl) guideLbl.textContent = `CAM · ${nextW}×${nextH}`;
      postFacecamPatch(fcDragState.lastPatch, false);
    }
  });

  const finishDrag = (e) => {
    if (!fcDragState || e.pointerId !== fcDragState.pointerId) return;
    const finalPatch = fcDragState.lastPatch;
    fcDragState = null;
    el.facecam.classList.remove('is-fc-dragging');
    try { el.facecam.releasePointerCapture(e.pointerId); } catch {}
    if (finalPatch) {
      if (currentState?.overlay?.facecam) {
        Object.assign(currentState.overlay.facecam, finalPatch);
      }
      postFacecamPatch(finalPatch, true);
    }
  };
  el.facecam.addEventListener('pointerup', finishDrag);
  el.facecam.addEventListener('pointercancel', finishDrag);
}

function renderFacecam(state) {
  const isCsMaster = MODE === 'master' && state.tournament?.mode === 'CS' && Boolean(state.overlay?.layers?.clashSquad);
  const fullscreenCovering = (MODE === 'master' && (
    state.overlay?.layers?.standings
    || state.overlay?.layers?.booyah
    || state.overlay?.layers?.mvp
    || state.overlay?.layers?.brb
    || state.overlay?.layers?.banner
  )) || (isScrimsTableVisible(state) && state.overlay?.scrims?.displayMode === 'fullscreen');
  const show = shouldShowLayer('facecam', state) && !isCsMaster && !fullscreenCovering;
  const layout = computeFacecamLayout(state);

  syncHudCoordination(state, show, layout);
  setVisible(el.facecam, show);
  if (!show || !el.facecam) return;

  ensureFacecamPreviewDrag();

  const fc = state.overlay?.facecam || {};
  const showFrame = Boolean(fc.showFrame);
  const frameStyle = fc.frameStyle === 'minimal' ? 'minimal' : 'corners';
  const showNameTag = fc.showNameTag !== false;
  const c2 = state.scenes?.caster2 || {};
  const nameTag = (fc.nameTag || '').trim();
  const nameTagSub = (fc.nameTagSub || '').trim();
  const duoName1 = (c2.caster1Name || nameTag || 'CASTER 1').trim();
  const duoName2 = (c2.caster2Name || 'CASTER 2').trim();
  const hasTag = showNameTag && (Boolean(nameTag) || Boolean(nameTagSub));
  const showPreviewGuide = IS_PREVIEW && !showFrame && fc.showGuideInPreview !== false;

  el.facecam.dataset.corner = layout.corner;
  el.facecam.dataset.mode = layout.positionMode;
  el.facecam.dataset.casters = String(layout.casterCount);
  el.facecam.style.setProperty('--fc-radius', `${layout.radius}px`);
  if (!fcDragState) {
    el.facecam.style.width = `${layout.width}px`;
    el.facecam.style.height = `${layout.height}px`;
    el.facecam.style.left = layout.left !== null ? `${layout.left}px` : 'auto';
    el.facecam.style.right = layout.right !== null ? `${layout.right}px` : 'auto';
    el.facecam.style.top = layout.top !== null ? `${layout.top}px` : 'auto';
    el.facecam.style.bottom = layout.bottom !== null ? `${layout.bottom}px` : 'auto';
  }

  const domSig = [
    layout.casterCount,
    layout.width,
    layout.height,
    layout.radius,
    layout.isLeft ? 'L' : 'R',
    showFrame ? 1 : 0,
    frameStyle,
    showNameTag ? 1 : 0,
    nameTag,
    nameTagSub,
    duoName1,
    duoName2,
    showPreviewGuide ? 1 : 0,
    IS_PREVIEW ? 1 : 0,
  ].join('|');

  if (el.facecam.dataset.sig === domSig) return;
  el.facecam.dataset.sig = domSig;

  const resizeHandleMarkup = IS_PREVIEW ? `<div class="fc-resize-handle" title="Drag to resize caster cam"></div>` : '';

  const frameMarkup = showFrame
    ? (frameStyle === 'minimal'
      ? `<div class="fc-frame fc-frame-minimal" aria-hidden="true"></div>`
      : `<div class="fc-frame fc-frame-corners" aria-hidden="true">
          <span class="fc-tick tl"></span>
          <span class="fc-tick tr"></span>
          <span class="fc-tick bl"></span>
          <span class="fc-tick br"></span>
        </div>`)
    : '';

  if (layout.casterCount === 2) {
    const alignCls = layout.isLeft ? 'left' : 'right';
    el.facecam.innerHTML = `
      <div class="fc-stack fc-stack-duo" style="gap:${layout.gap}px;">
        <div class="fc-slot fc-cell obs-hole" style="height:${layout.cellHeight}px;">
          <div class="rtc-slot-mount rtc-clip-facecam" data-rtc-slot="facecam" data-rtc-fallback="casterA"></div>
          ${showPreviewGuide ? `<div class="fc-preview-guide" aria-hidden="true"><span class="fc-guide-label">CAM 1 · ${layout.width}&times;${layout.cellHeight}</span></div>` : ''}
          ${frameMarkup}
          ${showNameTag ? `<div class="fc-nametag fc-nametag-compact align-${alignCls}"><span class="fc-nt-accent" aria-hidden="true"></span><div class="fc-nt-text"><div class="fc-nt-name">${escapeHtml(duoName1)}</div></div></div>` : ''}
        </div>
        <div class="fc-slot fc-cell obs-hole" style="height:${layout.cellHeight}px;">
          <div class="rtc-slot-mount rtc-clip-facecam" data-rtc-slot="casterB"></div>
          ${showPreviewGuide ? `<div class="fc-preview-guide" aria-hidden="true"><span class="fc-guide-label">CAM 2 · ${layout.width}&times;${layout.cellHeight}</span></div>` : ''}
          ${frameMarkup}
          ${showNameTag ? `<div class="fc-nametag fc-nametag-compact align-${alignCls}"><span class="fc-nt-accent" aria-hidden="true"></span><div class="fc-nt-text"><div class="fc-nt-name">${escapeHtml(duoName2)}</div></div></div>` : ''}
        </div>
      </div>
      ${resizeHandleMarkup}
    `;
  } else {
    const guideMarkup = showPreviewGuide
      ? `<div class="fc-preview-guide" aria-hidden="true">
          <span class="fc-guide-label">CAM · ${layout.width}&times;${layout.height}</span>
        </div>`
      : '';

    const tagMarkup = hasTag
      ? `<div class="fc-nametag fc-nametag-compact align-${layout.isLeft ? 'left' : 'right'}">
          <span class="fc-nt-accent" aria-hidden="true"></span>
          <div class="fc-nt-text">
            ${nameTag ? `<div class="fc-nt-name">${escapeHtml(nameTag)}</div>` : ''}
            ${nameTagSub ? `<div class="fc-nt-sub">${escapeHtml(nameTagSub)}</div>` : ''}
          </div>
        </div>`
      : '';

    el.facecam.innerHTML = `
      <div class="fc-slot obs-hole">
        <div class="rtc-slot-mount rtc-clip-facecam" data-rtc-slot="facecam" data-rtc-fallback="casterA"></div>
        ${guideMarkup}
        ${frameMarkup}
        ${tagMarkup}
      </div>
      ${resizeHandleMarkup}
    `;
  }
  rtcLive?.syncMounts?.();
}

function renderSpectateCard(state) {
  if (!el.spectate) return;
  const ov = state.overlay || {};
  const isCsMaster = MODE === 'master' && state.tournament?.mode === 'CS' && Boolean(ov.layers?.clashSquad);
  const fullscreenCovering = (MODE === 'master' && (
    ov.layers?.standings
    || ov.layers?.booyah
    || ov.layers?.mvp
    || ov.layers?.brb
    || ov.layers?.banner
  )) || (isScrimsTableVisible(state) && ov.scrims?.displayMode === 'fullscreen');
  const show = shouldShowLayer('spectateCard', state) && !isCsMaster && !fullscreenCovering;
  setVisible(el.spectate, show);
  if (!show) return;

  const cfg = ov.spectateCard || {};
  const teams = Array.isArray(state.teams) ? state.teams : [];
  if (!teams.length) {
    setVisible(el.spectate, false);
    return;
  }

  const isTeamAlive = (t) => (t?.players || []).some((p) => p && p.status !== 'eliminated');
  let teamIdx = teams.findIndex((t) => t.id === cfg.teamId);
  if (teamIdx === -1) teamIdx = 0;
  let team = teams[teamIdx];

  const autoNext = cfg.autoNext !== false;
  if (autoNext && !isTeamAlive(team)) {
    let found = null;
    for (let step = 1; step <= teams.length; step++) {
      const cand = teams[(teamIdx + step) % teams.length];
      if (isTeamAlive(cand)) {
        found = cand;
        break;
      }
    }
    if (!found) {
      setVisible(el.spectate, false);
      return;
    }
    team = found;
  }

  const width = Math.round(Math.min(580, Math.max(260, Number(cfg.width) || 344)));
  const headerHeight = Math.round(Math.min(80, Math.max(32, Number(cfg.headerHeight) || 44)));
  const rowHeight = Math.round(Math.min(68, Math.max(26, Number(cfg.rowHeight) || 36)));
  const scale = Math.min(1.35, Math.max(0.7, Number(cfg.scale) || 1));
  const positionMode = cfg.positionMode === 'manual' ? 'manual' : 'auto';
  const color = cfg.colorMode === 'custom'
    ? (cfg.customColor || '#e67e22')
    : (team.color || '#e67e22');
  const knockedColor = cfg.knockedColor || '#ff3b30';
  const elimStyle = cfg.elimStyle === 'dimmed' ? 'dimmed' : 'blank';
  const showRole = cfg.showRole !== false;
  const showPhotos = Boolean(cfg.showPhotos);

  const tickerOn = shouldShowLayer('ticker', state);
  const tkH = Math.round(Math.min(96, Math.max(30, Number(ov.ticker?.height) || 44)));
  const sbOn = shouldShowLayer('sideBoard', state) && !computeTopTeamsStripState(state).replaceSideBoard && !isCsMaster;
  const sbLeft = ov.sideBoardPosition === 'left';
  const { sbScale, sbWidth: rawSbWidth } = getSideBoardMetrics(ov, teams.length || 12);
  const autoLeft = (sbOn && sbLeft) ? (32 + Math.round(rawSbWidth * sbScale) + 20) : 28;
  const autoBottom = tickerOn ? (tkH + 16) : 24;

  el.spectate.classList.toggle('is-manual', positionMode === 'manual');
  el.spectate.style.setProperty('--spc-w', `${width}px`);
  el.spectate.style.setProperty('--spc-head-h', `${headerHeight}px`);
  el.spectate.style.setProperty('--spc-row-h', `${rowHeight}px`);
  el.spectate.style.setProperty('--spc-scale', `${scale}`);
  el.spectate.style.setProperty('--spc-color', color);
  el.spectate.style.setProperty('--spc-knocked', knockedColor);

  if (positionMode === 'manual') {
    const px = Math.round(Math.min(1640, Math.max(0, Number(cfg.posX) || 28)));
    const py = Math.round(Math.min(940, Math.max(0, Number(cfg.posY) || 740)));
    el.spectate.style.left = `${px}px`;
    el.spectate.style.top = `${py}px`;
    el.spectate.style.bottom = 'auto';
    el.spectate.style.right = 'auto';
  } else {
    el.spectate.style.left = `${autoLeft}px`;
    el.spectate.style.bottom = `${autoBottom}px`;
    el.spectate.style.top = 'auto';
    el.spectate.style.right = 'auto';
  }

  const totalElims = getTeamKills(team);
  const safeLogo = sanitizeMediaUrl(team.logoUrl || '');
  const logoHtml = safeLogo
    ? `<img src="${escapeHtml(safeLogo)}" alt="${escapeHtml(team.tag || '')}" />`
    : teamBadgeMarkup(team, 54);

  const players = (team.players || []).slice(0, 4);
  while (players.length < 4) {
    players.push({ ign: '', role: '', status: 'eliminated', kills: 0, logoUrl: '' });
  }

  const rowsHtml = players.map((p, idx) => {
    const status = p.status || 'alive';
    const isKnocked = status === 'knocked';
    const isElim = status === 'eliminated';
    const rowCls = [
      'spc-row',
      isKnocked ? 'is-knocked' : '',
      isElim ? `is-elim ${elimStyle === 'dimmed' ? 'is-dimmed' : 'is-blank'}` : '',
    ].filter(Boolean).join(' ');

    const pPhoto = showPhotos ? sanitizeMediaUrl(p.logoUrl || '') : '';
    let statusHtml = '';
    if (isKnocked) {
      statusHtml = `<span class="spc-knock-badge">KNOCK</span>`;
    } else if (!isElim && showRole) {
      statusHtml = `<span class="spc-dot-alive" aria-hidden="true"></span>${p.role ? `<span class="spc-role-txt">${escapeHtml(p.role)}</span>` : ''}`;
    }

    return `
      <div class="${rowCls}">
        <div class="spc-num">${idx + 1}</div>
        <div class="spc-player-main">
          ${pPhoto ? `<img class="spc-photo" src="${escapeHtml(pPhoto)}" alt="" />` : ''}
          <span class="spc-ign">${escapeHtml(p.ign || '')}</span>
        </div>
        <div class="spc-status">${statusHtml}</div>
        <div class="spc-kills">${Number(p.kills) || 0}</div>
      </div>
    `;
  }).join('');

  el.spectate.innerHTML = `
    <div class="spc-wrap">
      <div class="spc-head-row">
        <div class="spc-logo-box">${logoHtml}</div>
        <div class="spc-header-bar">
          <div class="spc-team-tag">${escapeHtml(team.tag || 'TEAM')}</div>
          <div class="spc-elim-total">
            <span class="spc-elim-lbl">Elim</span>
            <span class="spc-elim-val">${totalElims}</span>
          </div>
        </div>
      </div>
      <div class="spc-rows">${rowsHtml}</div>
    </div>
  `;
}

function renderScrimsTable(state) {
  if (!el.scrimsTable) return;
  const ov = state.overlay || {};
  const scr = ov.scrims || {};
  const tables = Array.isArray(scr.tables) ? scr.tables : [];
  const active = tables.find((t) => t.id === scr.activeTableId) || tables[0] || null;
  const fullscreenCovering = MODE === 'master' && (
    ov.layers?.standings
    || ov.layers?.booyah
    || ov.layers?.mvp
    || ov.layers?.brb
    || ov.layers?.banner
  );
  const show = shouldShowLayer('scrimsTable', state) && Boolean(active && active.url) && !fullscreenCovering;
  setVisible(el.scrimsTable, show);
  if (!show) return;

  const displayMode = scr.displayMode === 'fullscreen' ? 'fullscreen' : 'side';
  const sidePosition = scr.sidePosition === 'left' ? 'left' : 'right';
  const sideWidth = Math.round(Math.min(860, Math.max(340, Number(scr.sideWidth) || 540)));
  const sideHeight = Math.round(Math.min(920, Math.max(360, Number(scr.sideHeight) || 680)));
  const imageFit = scr.imageFit === 'cover' ? 'cover' : 'contain';
  const accent = /^#[0-9a-f]{6}$/i.test(String(scr.accentColor || '').trim())
    ? String(scr.accentColor).trim().toLowerCase()
    : '#ffaa00';

  const topBarOn = shouldShowLayer('topBar', state) && !(MODE === 'master' && state.tournament?.mode === 'CS' && ov.layers?.clashSquad);
  const tbLayout = getTopBarLayout(state);
  const topOffset = displayMode === 'side'
    ? (topBarOn && tbLayout.isNearTop ? Math.min(260, tbLayout.bottom + 20) : 34)
    : 0;

  const logoUrl = sanitizeMediaUrl(scr.logoUrl) || '';
  const safeImgUrl = sanitizeMediaUrl(active.url);
  if (!safeImgUrl) {
    setVisible(el.scrimsTable, false);
    return;
  }

  const title = (active.label || scr.matchLabel || 'POINTS TABLE').toUpperCase();
  const kicker = (scr.lobbyName || state.tournament?.name || 'DAILY PAID LOBBY').toUpperCase();
  const badge = (scr.lobbyTag || 'SCRIMS').toUpperCase();
  const footerLeft = scr.footerText || scr.subtitle || state.tournament?.sponsorText || 'DAILY GRINDING SCRIMS';
  const footerRight = `${tables.length} ${tables.length === 1 ? 'TABLE' : 'TABLES'} · LIVE`;

  const sig = JSON.stringify({
    url: safeImgUrl,
    title,
    kicker,
    badge,
    footerLeft,
    footerRight,
    displayMode,
    sidePosition,
    sideWidth,
    sideHeight,
    imageFit,
    accent,
    topOffset,
    logoUrl,
  });
  if (renderScrimsTable._lastSig === sig && el.scrimsTable.innerHTML) return;
  renderScrimsTable._lastSig = sig;

  const wrapCls = displayMode === 'fullscreen'
    ? 'scr-pt-wrap is-fullscreen'
    : `scr-pt-wrap is-side-${sidePosition}`;

  el.scrimsTable.innerHTML = `
    <div class="${wrapCls}" style="--scr-accent:${escapeHtml(accent)};--scr-w:${sideWidth}px;--scr-h:${sideHeight}px;--scr-top:${topOffset}px;">
      <div class="scr-pt-card">
        <div class="scr-pt-head">
          <div class="scr-pt-head-left">
            ${logoUrl ? `<img class="scr-pt-logo" src="${escapeHtml(logoUrl)}" alt="" />` : ''}
            <div class="scr-pt-titles">
              <div class="scr-pt-kicker">${escapeHtml(kicker)}</div>
              <div class="scr-pt-title">${escapeHtml(title)}</div>
            </div>
          </div>
          <div class="scr-pt-badge">${escapeHtml(badge)}</div>
        </div>
        <div class="scr-pt-img-box">
          <img class="scr-pt-img ${imageFit === 'cover' ? 'fit-cover' : ''}" src="${escapeHtml(safeImgUrl)}" alt="${escapeHtml(title)}" />
        </div>
        <div class="scr-pt-foot">
          <span class="scr-pt-foot-live"><span class="scr-pt-foot-dot"></span>${escapeHtml(footerLeft)}</span>
          <span>${escapeHtml(footerRight)}</span>
        </div>
      </div>
    </div>
  `;
}

function renderScrimsBrandBoard(state) {
  if (!el.scrimsBrand) return;
  const scr = state.overlay?.scrims || {};
  const isFullPt = isScrimsTableVisible(state) && scr.displayMode === 'fullscreen';
  const show = MODE === 'scrims' && scr.showBrandBoard !== false && !isFullPt;
  setVisible(el.scrimsBrand, show);
  if (!show) return;

  const pal = getBroadcastPalette(scr.paletteId || 'gold-amber');
  const accent = /^#[0-9a-f]{6}$/i.test(String(scr.accentColor || '').trim())
    ? String(scr.accentColor).trim().toLowerCase()
    : pal.accent;
  const logoUrl = sanitizeMediaUrl(scr.logoUrl) || '';
  const bannerUrl = sanitizeMediaUrl(scr.brandBannerUrl) || '';
  const pos = ['top-left', 'top-right', 'bottom-left', 'bottom-right'].includes(scr.brandBoardPos)
    ? scr.brandBoardPos
    : 'bottom-left';
  const tag = (scr.lobbyTag || 'SCRIMS').trim().toUpperCase();
  const name = (scr.lobbyName || 'DAILY PAID LOBBY').trim().toUpperCase();
  const sub = (scr.footerText || scr.subtitle || 'DAILY GRINDING SCRIMS').trim();

  const sig = JSON.stringify({ accent, panel: pal.panel, logoUrl, bannerUrl, pos, tag, name, sub, matchNum: state.match?.number || 1 });
  if (renderScrimsBrandBoard._lastSig === sig && el.scrimsBrand.innerHTML) return;
  renderScrimsBrandBoard._lastSig = sig;

  el.scrimsBrand.dataset.pos = pos;
  el.scrimsBrand.innerHTML = `
    <div class="scr-brand-card ${bannerUrl ? 'has-banner' : ''}" style="--sb-b-accent:${escapeHtml(accent)};--sb-b-panel:${escapeHtml(pal.panel)};--sb-b-on:${escapeHtml(pal.onAccent)};">
      ${bannerUrl ? `<img class="scr-brand-bg" src="${escapeHtml(bannerUrl)}" alt="" />` : ''}
      <div class="scr-brand-inner">
        ${logoUrl ? `<img class="scr-brand-logo" src="${escapeHtml(logoUrl)}" alt="" />` : `<div class="scr-brand-logo-fallback">${escapeHtml(tag.slice(0, 3))}</div>`}
        <div class="scr-brand-copy">
          <div class="scr-brand-top">
            <span class="scr-brand-pill">${escapeHtml(tag)}</span>
            <span class="scr-brand-match">M${state.match?.number || 1}</span>
          </div>
          <div class="scr-brand-name">${escapeHtml(name)}</div>
          <div class="scr-brand-sub">${escapeHtml(sub)}</div>
        </div>
      </div>
    </div>
  `;
}

function renderClashSquad(state) {
  const show = shouldShowLayer('clashSquad', state) && (MODE === 'clashsquad' || state.tournament?.mode === 'CS');
  setVisible(el.clashSquad, show);
  if (!show) return;

  const cs = state.clashSquad || {};
  const a = cs.teamA || { tag: 'A', name: 'TEAM A', color: '#ff6b00', score: 0, players: [] };
  const b = cs.teamB || { tag: 'B', name: 'TEAM B', color: '#00d4ff', score: 0, players: [] };
  const pips = (team) => (team.players || []).map((p) => `<span class="pip ${escapeHtml(p.status || 'alive')}"></span>`).join('');

  el.clashSquad.innerHTML = `
    <div class="cs-bar">
      <div class="cs-team a" style="--cs-color:${escapeHtml(a.color)}">
        <div class="cs-team-info">
          ${teamBadgeMarkup(a, 46)}
          <div>
            <div class="cs-name">${escapeHtml(a.tag)}</div>
            <div class="cs-pips">${pips(a)}</div>
          </div>
        </div>
        <div class="cs-score">${a.score ?? 0}</div>
      </div>
      <div class="cs-center">
        <div class="cs-round-label">ROUND</div>
        <div class="cs-round-val">${cs.currentRound ?? 1}</div>
        <div class="cs-map">${escapeHtml(cs.map || 'BERMUDA')}</div>
      </div>
      <div class="cs-team b" style="--cs-color:${escapeHtml(b.color)}">
        <div class="cs-team-info">
          ${teamBadgeMarkup(b, 46)}
          <div>
            <div class="cs-name">${escapeHtml(b.tag)}</div>
            <div class="cs-pips">${pips(b)}</div>
          </div>
        </div>
        <div class="cs-score">${b.score ?? 0}</div>
      </div>
    </div>
  `;
}

function renderHeadToHead(state) {
  const show = shouldShowLayer('headToHead', state);
  setVisible(el.h2h, show);
  if (!show) return;

  const cfg = state.overlay?.headToHead || {};
  const teams = state.teams || [];
  const tA = teams.find((t) => t.id === cfg.teamAId) || teams[0];
  const tB = teams.find((t) => t.id === cfg.teamBId) || teams[1];
  if (!tA || !tB) return;

  const sA = getMatchTeamStats(tA, state.tournament);
  const sB = getMatchTeamStats(tB, state.tournament);

  el.h2h.innerHTML = `
    <div class="h2h-card">
      <div class="h2h-side">
        ${teamBadgeMarkup(tA, 62)}
        <div>
          <div class="h2h-team-name">${escapeHtml(tA.name)}</div>
          <div class="h2h-metrics"><strong>${sA.kills}</strong> KILLS • <strong>${sA.alive}/4</strong> ALIVE • ${sA.damage} DMG</div>
        </div>
      </div>
      <div class="h2h-vs">VS</div>
      <div class="h2h-side right">
        ${teamBadgeMarkup(tB, 62)}
        <div>
          <div class="h2h-team-name">${escapeHtml(tB.name)}</div>
          <div class="h2h-metrics"><strong>${sB.kills}</strong> KILLS • <strong>${sB.alive}/4</strong> ALIVE • ${sB.damage} DMG</div>
        </div>
      </div>
    </div>
  `;
}

function renderLowerThird(state) {
  const show = shouldShowLayer('lowerThird', state);
  setVisible(el.lowerThird, show);
  if (!show) return;
  const lt = state.overlay?.lowerThird || {};
  el.lowerThird.innerHTML = `
    <div class="lt-box">
      <div class="lt-bar"></div>
      <div class="lt-content">
        <div class="lt-eyebrow">${escapeHtml(lt.eyebrow || 'LIVE BROADCAST')}</div>
        <div class="lt-title">${escapeHtml(lt.title || state.tournament?.name || 'TOURNAMENT')}</div>
        <div class="lt-subtitle">${escapeHtml(lt.subtitle || '')}</div>
      </div>
    </div>
  `;
}

function renderMapBadge(state) {
  const show = shouldShowLayer('mapBadge', state) && !shouldShowLayer('brb', state);
  setVisible(el.mapBadge, show);
  if (!show) return;
  const m = state.match || {};
  const t = state.tournament || {};
  const scr = state.scrims || {};
  const activeTh = resolveEffectiveTheme(state);
  const isScrims = MODE === 'scrims';
  const matchNum = Number(m.number) || 1;
  const mapName = String(m.map || 'BERMUDA').toUpperCase();
  const logoUrl = sanitizeMediaUrl(
    isScrims
      ? (scr.logoUrl || '')
      : (state.media?.officialLogoUrl || activeTh?.branding?.orgLogo || activeTh?.assets?.logoUrl || t.logoUrl || '')
  );
  const fallbackShort = escapeHtml((isScrims ? (scr.title || 'SC') : (t.shortName || t.name || 'FF')).slice(0, 4).toUpperCase());
  const logoMarkup = logoUrl
    ? `<img src="${escapeHtml(logoUrl)}" class="mb-logo-img" alt="" />`
    : `<div class="mb-logo-emblem" aria-hidden="true">
        <svg viewBox="0 0 64 56" width="52" height="46" fill="none">
          <path d="M32 3L55 15L58 31L46 47L32 53L18 47L6 31L9 15L32 3Z" stroke="currentColor" stroke-width="3.5" stroke-linejoin="round"/>
          <path d="M32 10L48 19L50 30L41 42L32 46L23 42L14 30L16 19L32 10Z" fill="currentColor" fill-opacity="0.16"/>
        </svg>
        <span class="mb-logo-short">${fallbackShort}</span>
      </div>`;

  el.mapBadge.innerHTML = `
    <div class="map-badge" data-map="${escapeHtml(mapName)}">
      <div class="mb-wedge-left" aria-hidden="true"></div>
      <div class="mb-wedge-right" aria-hidden="true"></div>
      <div class="mb-body">
        <div class="mb-logo-slot">${logoMarkup}</div>
        <div class="mb-text-slot">
          <span class="mb-match-text">Match ${matchNum}</span>
        </div>
      </div>
      <div class="mb-bottom-glow" aria-hidden="true"></div>
    </div>
  `;
}

function renderTicker(state) {
  const show = shouldShowLayer('ticker', state);
  setVisible(el.ticker, show);
  if (!show) return;
  const tk = state.overlay?.ticker || {};
  const items = (tk.items || []).filter(Boolean);
  const speed = Math.max(12, Math.min(Number(tk.speed) || 45, 150));
  const fontSize = Math.round(Math.min(44, Math.max(12, Number(tk.fontSize) || 19)));
  const height = Math.round(Math.min(96, Math.max(30, Number(tk.height) || 44)));
  const width = Math.round(Math.min(1920, Math.max(500, Number(tk.width) || 1920)));
  const isBoxed = width < 1920;

  el.ticker.style.setProperty('--tk-font-size', `${fontSize}px`);
  el.ticker.style.setProperty('--tk-height', `${height}px`);
  el.ticker.style.width = isBoxed ? `${width}px` : '100%';
  el.ticker.classList.toggle('is-boxed', isBoxed);

  const sig = JSON.stringify({ items, speed, short: state.tournament?.shortName });
  if (sig === lastTickerSignature && el.ticker.innerHTML) return;
  lastTickerSignature = sig;

  const list = items.length > 0 ? items : [state.tournament?.name || 'LIVE TOURNAMENT'];
  const itemsMarkup = list.map((txt) => `<span class="tk-item">${escapeHtml(txt)}</span>`).join('');
  el.ticker.innerHTML = `
    <div class="tk-label">${escapeHtml(state.tournament?.shortName || 'LIVE')}</div>
    <div class="tk-viewport">
      <div class="tk-track" style="--tk-duration:${speed}s">
        ${itemsMarkup}${itemsMarkup}
      </div>
    </div>
  `;
}

let lastStandingsVisible = false;
let lastStandingsReplaySeq = null;
let lastStandingsBgSig = '';
let lastStandingsChar1Sig = '';
let lastStandingsChar2Sig = '';
let lastStandingsLogoSig = '';

function renderStandings(state) {
  const show = shouldShowLayer('standings', state);
  setVisible(el.standings, show);
  if (!show) {
    lastStandingsVisible = false;
    pauseLayerVideos(el.standings);
    return;
  }

  const th = resolveEffectiveTheme(state);
  const st = state.overlay?.standings || {};
  const globalSlot = th.sceneSlots?.global || {};
  const brbSlot = th.sceneSlots?.brb || {};
  const standingsSlot = th.sceneSlots?.standings || {};
  const socials = th.branding?.socials || {};
  const isMatchOnly = MODE === 'matchresults';

  // Keep existing official scoring logic 100% intact
  const rows = isMatchOnly
    ? computeCurrentMatchStandings(state).map((s, i) => ({
        rank: s.placement || i + 1,
        team: s.team,
        matches: state.match?.number || 1,
        booyahs: s.booyah || s.placement === 1 ? 1 : 0,
        placementPts: s.placementPts,
        kills: s.kills,
        killPts: s.killPts,
        totalPts: s.totalPts,
      }))
    : computeOverallStandings(state, false).map((s, i) => ({
        rank: i + 1,
        team: s.team,
        matches: s.matches,
        booyahs: s.booyahs,
        placementPts: s.placementPts,
        kills: s.kills,
        killPts: s.killPts,
        totalPts: s.totalPts,
      }));

  // Build persistent DOM shell so background video & reveal animations behave smoothly
  let wrap = el.standings.querySelector('.st2-scene');
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.className = 'st2-scene';
    wrap.innerHTML = `
      <div class="st2-bg">
        <div class="st2-bg-media"></div>
        <div class="st2-bg-scrim"></div>
      </div>

      <!-- Left Third: POINT TABLE title + optional character posters + 0/1/2 caster cam slots -->
      <aside class="st2-left">
        <div class="st2-point-title-wrap">
          <div class="st2-point-accent" aria-hidden="true"></div>
          <h1 class="st2-point-title"></h1>
        </div>
        <div class="st2-chars">
          <div class="st2-char st2-char-back" data-st-char="2"></div>
          <div class="st2-char st2-char-front" data-st-char="1"></div>
        </div>
        <div class="st2-cam st2-cam-a obs-hole" aria-hidden="true">
          <div class="rtc-slot-mount rtc-clip-st-cam" data-rtc-slot="casterA"></div>
          <div class="sc-mv-cam-frame"></div>
          <div class="sc-mv-cam-tag st2-cam-tag-a"></div>
          ${liveHoleGuideMarkup('CASTER 1 CAM', '')}
        </div>
        <div class="st2-cam st2-cam-b obs-hole" aria-hidden="true">
          <div class="rtc-slot-mount rtc-clip-st-cam" data-rtc-slot="casterB"></div>
          <div class="sc-mv-cam-frame"></div>
          <div class="sc-mv-cam-tag st2-cam-tag-b"></div>
          ${liveHoleGuideMarkup('CASTER 2 CAM', '')}
        </div>
      </aside>

      <!-- Vertical side text -->
      <div class="st2-side-text" aria-hidden="true">
        <span class="st2-side-line"></span>
        <span class="st2-side-label"></span>
        <span class="st2-side-line"></span>
      </div>

      <!-- Right: Theme-bordered poster -->
      <section class="st2-poster">
        <div class="st2-poster-inner">
          <header class="st2-poster-head">
            <div class="st2-logo"></div>
            <div class="st2-head-copy">
              <div class="st2-event-name"></div>
              <div class="st2-heading"></div>
            </div>
            <div class="st2-week-pill">
              <div class="st2-week-label"></div>
              <div class="st2-match-meta"></div>
            </div>
          </header>

          <!-- Highlighted 1st Place Champion Card -->
          <div class="st2-champ-slot"></div>

          <!-- Ranks 2–12 Table -->
          <div class="st2-table-wrap">
            <div class="st2-table-head">
              <span>RANK</span>
              <span class="col-team">TEAM</span>
              <span>BOOYAH</span>
              <span>POSITION PTS</span>
              <span>KILLS</span>
              <span>TOTAL</span>
            </div>
            <div class="st2-rows"></div>
          </div>

          <!-- Poster Footer with social handles -->
          <footer class="st2-poster-foot"></footer>
        </div>
      </section>
    `;
    el.standings.innerHTML = '';
    el.standings.appendChild(wrap);
    lastStandingsBgSig = '';
    lastStandingsChar1Sig = '';
    lastStandingsChar2Sig = '';
    lastStandingsLogoSig = '';
  }

  // 1. Background art (image or looping video)
  const bgUrl = sanitizeMediaUrl(
    st.bgUrl
    || standingsSlot.background
    || globalSlot.background
    || brbSlot.background
    || th.assets?.backgroundUrl
    || ''
  );
  const bgMedia = wrap.querySelector('.st2-bg-media');
  if (bgUrl !== lastStandingsBgSig) {
    lastStandingsBgSig = bgUrl;
    bgMedia.innerHTML = '';
    if (bgUrl) {
      if (isVideoUrl(bgUrl)) {
        const video = document.createElement('video');
        video.src = bgUrl;
        video.autoplay = true;
        video.loop = true;
        video.muted = true;
        video.playsInline = true;
        video.preload = 'auto';
        bgMedia.appendChild(video);
        video.play().catch(() => {});
      } else {
        const img = document.createElement('img');
        img.src = bgUrl;
        img.alt = '';
        bgMedia.appendChild(img);
      }
    }
  }
  const dim = Number.isFinite(Number(st.dimOpacity)) ? Math.min(0.85, Math.max(0, Number(st.dimOpacity))) : 0.44;
  wrap.querySelector('.st2-bg-scrim').style.opacity = bgUrl ? String(dim) : '0';

  // 2. Left "POINT TABLE" title (splits last word into accent color)
  const rawTitle = (st.title || 'POINT TABLE').trim() || 'POINT TABLE';
  const tWords = rawTitle.split(/\s+/);
  wrap.querySelector('.st2-point-title').innerHTML = tWords.length > 1
    ? `<span class="line-top">${escapeHtml(tWords.slice(0, -1).join(' '))}</span><span class="line-accent">${escapeHtml(tWords[tWords.length - 1])}</span>`
    : `<span class="line-accent">${escapeHtml(rawTitle)}</span>`;

  // 3. Left caster layout (0/1/2) & optional character posters (OFF by default)
  const stCasterMode = resolveMapViewCasterMode(st); // 'none' | 'solo' | 'duo'
  const showPosters = Boolean(st.showPosters) && stCasterMode !== 'duo';
  wrap.classList.toggle('st-mode-none', stCasterMode === 'none');
  wrap.classList.toggle('st-mode-solo', stCasterMode === 'solo');
  wrap.classList.toggle('st-mode-duo', stCasterMode === 'duo');
  wrap.classList.toggle('st-has-posters', showPosters);

  const c1 = state.scenes?.caster || {};
  const c2 = state.scenes?.caster2 || {};
  const tagA = wrap.querySelector('.st2-cam-tag-a');
  const tagB = wrap.querySelector('.st2-cam-tag-b');
  if (tagA) tagA.textContent = (stCasterMode === 'duo' ? c2.caster1Name : (c1.casterName || c2.caster1Name) || 'CASTER 1').trim();
  if (tagB) tagB.textContent = (c2.caster2Name || 'CASTER 2').trim();

  // Keep Points Table caster preview guides matched pixel-for-pixel
  const stCamAMeta = wrap.querySelector('.st2-cam-a .sc-live-hole-meta');
  if (stCamAMeta) {
    stCamAMeta.textContent = stCasterMode === 'duo'
      ? 'X:56  Y:274  W:520  H:300 · Place live OBS source below'
      : (showPosters ? 'X:242  Y:430  W:378  H:240 · Place live OBS source below' : 'X:56  Y:380  W:520  H:320 · Place live OBS source below');
  }
  const stCamBMeta = wrap.querySelector('.st2-cam-b .sc-live-hole-meta');
  if (stCamBMeta) {
    stCamBMeta.textContent = 'X:56  Y:594  W:520  H:300 · Place live OBS source below';
  }

  const char1Url = showPosters ? sanitizeMediaUrl(
    st.char1Url
    || (Array.isArray(standingsSlot.characters) && standingsSlot.characters[0])
    || (Array.isArray(brbSlot.characters) && brbSlot.characters[0])
    || (Array.isArray(globalSlot.characters) && globalSlot.characters[0])
    || th.assets?.characterUrl
    || ''
  ) : '';
  const char2Url = showPosters ? sanitizeMediaUrl(
    st.char2Url
    || (Array.isArray(standingsSlot.characters) && standingsSlot.characters[1])
    || (Array.isArray(brbSlot.characters) && brbSlot.characters[1])
    || (Array.isArray(globalSlot.characters) && globalSlot.characters[1])
    || ''
  ) : '';
  const char1El = wrap.querySelector('[data-st-char="1"]');
  const char2El = wrap.querySelector('[data-st-char="2"]');
  const c1Sig = `${showPosters ? 1 : 0}|${char1Url}`;
  const c2Sig = `${showPosters ? 1 : 0}|${char2Url}`;
  if (c1Sig !== lastStandingsChar1Sig || !char1El.dataset.hydrated) {
    char1El.dataset.hydrated = '1';
    lastStandingsChar1Sig = c1Sig;
    char1El.innerHTML = showPosters && char1Url
      ? `<img src="${escapeHtml(char1Url)}" data-theme-img="1" alt="" />`
      : (showPosters && IS_PREVIEW ? neutralPlaceholderMarkup({ label: 'CHARACTER 1' }) : '');
  }
  if (c2Sig !== lastStandingsChar2Sig || !char2El.dataset.hydrated) {
    char2El.dataset.hydrated = '1';
    lastStandingsChar2Sig = c2Sig;
    char2El.innerHTML = showPosters && char2Url
      ? `<img src="${escapeHtml(char2Url)}" data-theme-img="1" alt="" />`
      : (showPosters && IS_PREVIEW ? neutralPlaceholderMarkup({ label: 'CHARACTER 2' }) : '');
    char2El.classList.toggle('is-empty', !showPosters || (!char2Url && Boolean(char1Url)));
  }

  rtcLive?.syncMounts?.();

  // 4. Vertical side text
  const sideText = (st.sideText || state.tournament?.shortName || state.tournament?.name || 'OVERALL STANDING').trim();
  wrap.querySelector('.st2-side-label').textContent = sideText;

  // 5. Poster Header: Logo, Event Name, OVERALL STANDING, Week/Day
  const logoUrl = resolveOfficialLogo(state);
  if (logoUrl !== lastStandingsLogoSig || !wrap.querySelector('.st2-logo').innerHTML) {
    lastStandingsLogoSig = logoUrl;
    wrap.querySelector('.st2-logo').innerHTML = logoUrl
      ? `<img src="${escapeHtml(logoUrl)}" data-theme-img="1" alt="" />`
      : neutralPlaceholderMarkup({ label: 'LOGO' });
  }

  wrap.querySelector('.st2-event-name').textContent = (state.tournament?.name || 'TOURNAMENT').trim();
  const headingText = isMatchOnly
    ? `MATCH ${String(state.match?.number || 1).padStart(2, '0')} RESULTS`
    : ((st.posterHeading || 'OVERALL STANDING').trim() || 'OVERALL STANDING');
  wrap.querySelector('.st2-heading').textContent = headingText;

  const weekDayText = (st.weekDay || state.tournament?.stage || (isMatchOnly ? (state.match?.map || 'BERMUDA') : 'GRAND FINALS')).trim();
  wrap.querySelector('.st2-week-label').textContent = weekDayText;
  const completedCount = (state.matchHistory || []).length;
  wrap.querySelector('.st2-match-meta').textContent = isMatchOnly
    ? `${state.match?.map || 'BERMUDA'} • MATCH ${String(state.match?.number || 1).padStart(2, '0')}`
    : `AFTER ${completedCount} MATCH${completedCount === 1 ? '' : 'ES'}`;

  // 6. Decide whether to trigger the bottom-up reveal cascade
  const replaySeq = Number.isFinite(Number(st.replaySeq)) ? Number(st.replaySeq) : 1;
  const shouldReplay = !lastStandingsVisible || (lastStandingsReplaySeq !== null && replaySeq !== lastStandingsReplaySeq);
  lastStandingsVisible = true;
  lastStandingsReplaySeq = replaySeq;

  const champ = rows[0] || null;
  const others = rows.slice(1, 12);
  const maxRank = others.length ? Math.max(...others.map((r) => r.rank)) : 12;
  const champDelay = others.length ? ((Math.max(0, maxRank - 2) * 0.15) + 0.24) : 0;
  const shineDelay = champDelay + 0.36;

  // 7. Highlighted 1st Place Champion Card with players & stats
  const champSlot = wrap.querySelector('.st2-champ-slot');
  if (champ) {
    const playersHtml = (champ.team.players || []).slice(0, 4).map((p) => {
      const pLogo = sanitizeMediaUrl(p.logoUrl || '');
      return `
      <span class="st2-champ-player">
        ${pLogo ? `<img class="st2-champ-player-logo" src="${escapeHtml(pLogo)}" alt="" />` : ''}
        <strong>${escapeHtml(p.ign)}</strong>
        <em>${Number(p.kills) || 0}K</em>
      </span>
    `;
    }).join('');

    champSlot.innerHTML = `
      <article class="st2-champ-card ${shouldReplay ? 'is-animating' : 'is-static'}"
        style="--row-color:${escapeHtml(champ.team.color || 'var(--th-accent)')};--st-champ-delay:${champDelay.toFixed(2)}s;--st-shine-delay:${shineDelay.toFixed(2)}s">
        <div class="st2-champ-shine" aria-hidden="true"></div>
        <div class="st2-champ-rank">
          <span class="st2-champ-crown" aria-hidden="true">★</span>
          <span class="st2-champ-num">#01</span>
          <span class="st2-champ-tag">LEADER</span>
        </div>
        <div class="st2-champ-main">
          <div class="st2-champ-team-row">
            ${teamBadgeMarkup(champ.team, 64)}
            <div style="min-width:0;">
              <div class="st2-champ-name">${escapeHtml(champ.team.name)}</div>
              <div class="st2-champ-sub">${escapeHtml(champ.team.tag)}${champ.matches ? ` • ${champ.matches} MATCH${champ.matches === 1 ? '' : 'ES'}` : ''}</div>
            </div>
          </div>
          ${playersHtml ? `<div class="st2-champ-players">${playersHtml}</div>` : ''}
        </div>
        <div class="st2-champ-stats">
          <div class="st2-cs-box">
            <span class="st2-cs-label">BOOYAH</span>
            <span class="st2-cs-val accent">${champ.booyahs > 0 ? `★${champ.booyahs}` : '0'}</span>
          </div>
          <div class="st2-cs-box">
            <span class="st2-cs-label">POS PTS</span>
            <span class="st2-cs-val">${champ.placementPts}</span>
          </div>
          <div class="st2-cs-box">
            <span class="st2-cs-label">KILLS</span>
            <span class="st2-cs-val">${champ.kills}</span>
          </div>
          <div class="st2-cs-box is-total">
            <span class="st2-cs-label">TOTAL</span>
            <span class="st2-cs-val">${champ.totalPts}</span>
          </div>
        </div>
      </article>
    `;
  } else {
    champSlot.innerHTML = '';
  }

  // 8. Ranks 2–12 Table (reveal from rank 12 up to rank 2, 0.15s apart)
  const rowsWrap = wrap.querySelector('.st2-rows');
  rowsWrap.innerHTML = others.map((r) => {
    const delaySec = Math.max(0, maxRank - r.rank) * 0.15;
    return `
      <div class="st2-row rank-${r.rank} ${shouldReplay ? 'is-animating' : 'is-static'}"
        style="--row-color:${escapeHtml(r.team.color || 'var(--th-accent)')};--st-delay:${delaySec.toFixed(2)}s">
        <div class="st2-rank">#${String(r.rank).padStart(2, '0')}</div>
        <div class="st2-team-cell">
          ${teamBadgeMarkup(r.team, 30)}
          <div class="st2-team-copy">
            <div class="st2-team-name">${escapeHtml(r.team.name)}</div>
            <div class="st2-team-tag">${escapeHtml(r.team.tag)}</div>
          </div>
        </div>
        <div class="st2-num booyah-cell">${r.booyahs > 0 ? `★${r.booyahs}` : '—'}</div>
        <div class="st2-num">${r.placementPts}</div>
        <div class="st2-num">${r.kills}</div>
        <div class="st2-num total-cell">${r.totalPts}</div>
      </div>
    `;
  }).join('');

  // Force reflow cleanly if replaying
  if (shouldReplay) {
    void wrap.offsetWidth;
  }

  // 9. Poster Footer with social handles
  const ytIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="4"/><path d="M10 9.5l5 2.5-5 2.5V9.5z" fill="currentColor" stroke="none"/></svg>';
  const igIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2" width="20" height="20" rx="5"/><circle cx="12" cy="12" r="4"/><circle cx="17.5" cy="6.5" r="1" fill="currentColor" stroke="none"/></svg>';
  const dcIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8.5 14.5A1.5 1.5 0 1 0 10 13a1.5 1.5 0 0 0-1.5 1.5zm7 0A1.5 1.5 0 1 0 17 13a1.5 1.5 0 0 0-1.5 1.5z"/><path d="M7 6.5c3-1 7-1 10 0l2 3.5c1 2.8 1 6.2-.5 8.5-1.5 1-3.3 1.4-4.5 1.5l-1-1.5h-2l-1 1.5c-1.2-.1-3-.5-4.5-1.5-1.5-2.3-1.5-5.7-.5-8.5l2-3.5z"/></svg>';

  const yt = (st.youtube || socials.youtube || '').trim();
  const ig = (st.instagram || socials.instagram || '').trim();
  const dc = (st.discord || socials.discord || '').trim();
  const hashtag = (th.branding?.hashtag || '').trim();

  const footItems = [];
  if (yt) footItems.push(`<span class="st2-foot-item">${ytIcon}<span>${escapeHtml(yt)}</span></span>`);
  if (ig) footItems.push(`<span class="st2-foot-item">${igIcon}<span>${escapeHtml(ig)}</span></span>`);
  if (dc) footItems.push(`<span class="st2-foot-item">${dcIcon}<span>${escapeHtml(dc)}</span></span>`);
  if (!footItems.length && state.tournament?.sponsorText) {
    footItems.push(`<span class="st2-foot-item">${escapeHtml(state.tournament.sponsorText)}</span>`);
  }
  const footEl = wrap.querySelector('.st2-poster-foot');
  footEl.innerHTML = `
    <div class="st2-foot-handles">${footItems.join('<span class="st2-foot-sep" aria-hidden="true"></span>')}</div>
    ${hashtag ? `<div class="st2-foot-hash">${escapeHtml(hashtag)}</div>` : ''}
  `;
}

let lastBooyahVisible = false;
let lastBooyahReplaySeq = null;
let lastBooyahBgSig = '';
let lastBooyahLogoSig = '';
let lastBooyahTitleSig = '';

function renderBooyah(state) {
  const show = shouldShowLayer('booyah', state);
  setVisible(el.booyah, show);
  if (!show) {
    lastBooyahVisible = false;
    pauseLayerVideos(el.booyah);
    return;
  }

  const th = resolveEffectiveTheme(state);
  const by = state.overlay?.booyah || {};
  const booyahSlot = th.sceneSlots?.booyah || {};
  const globalSlot = th.sceneSlots?.global || {};
  const brbSlot = th.sceneSlots?.brb || {};

  // Build persistent shell so background video & continuous smoke never stutter
  let wrap = el.booyah.querySelector('.by2-scene');
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.className = 'by2-scene';
    wrap.innerHTML = `
      <div class="by2-bg">
        <div class="by2-bg-media"></div>
        <div class="by2-bg-scrim"></div>
      </div>

      <!-- Flowing theme-accent smoke & subtle embers -->
      <div class="by2-smoke" aria-hidden="true">
        <div class="by2-smoke-plume by2-smoke-p1"></div>
        <div class="by2-smoke-plume by2-smoke-p2"></div>
        <div class="by2-smoke-plume by2-smoke-p3"></div>
        <div class="by2-smoke-plume by2-smoke-p4"></div>
        <div class="by2-smoke-band"></div>
        <div class="by2-sparks">
          <span class="by2-spark"></span>
          <span class="by2-spark"></span>
          <span class="by2-spark"></span>
          <span class="by2-spark"></span>
          <span class="by2-spark"></span>
          <span class="by2-spark"></span>
        </div>
      </div>

      <!-- Top-left organization logo -->
      <div class="by2-logo"></div>

      <!-- Act 1 celebration shockwave & gold confetti burst -->
      <div class="by2-burst" aria-hidden="true">
        <div class="by2-ring"></div>
        <div class="by2-confetti-wrap"></div>
      </div>

      <!-- Centered BOOYAH hero -> glides up after celebration to reveal winning team & members -->
      <div class="by2-stage">
        <div class="by2-title-stage">
          <div class="by2-flare" aria-hidden="true"></div>
          <div class="by2-word-wrap">
            <h1 class="by2-word"></h1>
            <div class="by2-sweep-word" aria-hidden="true"></div>
          </div>
        </div>
        <div class="by2-team-block"></div>
      </div>
    `;
    el.booyah.innerHTML = '';
    el.booyah.appendChild(wrap);
    lastBooyahBgSig = '';
    lastBooyahLogoSig = '';
    lastBooyahTitleSig = '';
  }

  // 1. Blurred theme background (image or looping muted video)
  const bgUrl = sanitizeMediaUrl(
    by.bgUrl
    || booyahSlot.background
    || globalSlot.background
    || brbSlot.background
    || th.assets?.backgroundUrl
    || ''
  );
  const bgMedia = wrap.querySelector('.by2-bg-media');
  if (bgUrl !== lastBooyahBgSig) {
    lastBooyahBgSig = bgUrl;
    bgMedia.innerHTML = '';
    if (bgUrl) {
      if (isVideoUrl(bgUrl)) {
        const video = document.createElement('video');
        video.src = bgUrl;
        video.autoplay = true;
        video.loop = true;
        video.muted = true;
        video.playsInline = true;
        video.preload = 'auto';
        bgMedia.appendChild(video);
        video.play().catch(() => {});
      } else {
        const img = document.createElement('img');
        img.src = bgUrl;
        img.alt = '';
        bgMedia.appendChild(img);
      }
    }
  }
  const dim = Number.isFinite(Number(by.dimOpacity)) ? Math.min(0.85, Math.max(0, Number(by.dimOpacity))) : 0.48;
  const blurPx = Number.isFinite(Number(by.blurPx)) ? Math.min(40, Math.max(0, Math.round(Number(by.blurPx)))) : 18;
  wrap.style.setProperty('--by-blur', `${blurPx}px`);
  wrap.style.setProperty('--by-dim', String(dim));
  wrap.classList.toggle('has-bg', Boolean(bgUrl));

  // 2. Top-left logo
  const logoUrl = resolveOfficialLogo(state);
  const logoEl = wrap.querySelector('.by2-logo');
  if (logoUrl !== lastBooyahLogoSig || !logoEl.innerHTML) {
    lastBooyahLogoSig = logoUrl;
    logoEl.innerHTML = logoUrl
      ? `<img src="${escapeHtml(logoUrl)}" data-theme-img="1" alt="" />`
      : '';
    logoEl.classList.toggle('is-empty', !logoUrl);
  }

  // 3. Determine whether to replay the flip -> scale -> white sweep -> team fade sequence
  const replaySeq = Number.isFinite(Number(by.replaySeq)) ? Number(by.replaySeq) : 1;
  const shouldReplay = !lastBooyahVisible || (lastBooyahReplaySeq !== null && replaySeq !== lastBooyahReplaySeq);
  lastBooyahVisible = true;
  lastBooyahReplaySeq = replaySeq;

  // 4. Huge centered accent title with per-letter flip, scale-up, and clipped white light sweep
  const titleText = String(by.customTitle || 'BOOYAH!').trim() || 'BOOYAH!';
  const chars = Array.from(titleText);
  const nonSpaceCount = chars.filter((c) => !/\s/.test(c)).length || 1;
  const len = chars.length;
  const fontSize = len <= 6
    ? 296
    : len <= 7
      ? 268
      : len <= 9
        ? 220
        : len <= 12
          ? 172
          : Math.max(104, Math.round(1680 / (len * 0.82)));

  // Choreography: flip in one by one -> scale up -> white light sweep crosses letters -> winning team at 1.2s
  const stepDelay = len <= 8 ? 0.085 : Math.max(0.04, 0.56 / Math.max(1, nonSpaceCount - 1));
  const lastFlipEnd = 0.08 + Math.max(0, nonSpaceCount - 1) * stepDelay + 0.36;
  const scaleDelay = Math.max(0.35, lastFlipEnd - 0.08);
  const sweepDelay = scaleDelay + 0.24;

  const titleStage = wrap.querySelector('.by2-title-stage');
  const wordEl = wrap.querySelector('.by2-word');
  const sweepEl = wrap.querySelector('.by2-sweep-word');

  titleStage.style.setProperty('--by-font-size', `${fontSize}px`);
  titleStage.style.setProperty('--by-scale-delay', `${scaleDelay.toFixed(2)}s`);
  titleStage.style.setProperty('--by-sweep-delay', `${sweepDelay.toFixed(2)}s`);

  const titleChanged = titleText !== lastBooyahTitleSig;
  if (titleChanged || shouldReplay) {
    lastBooyahTitleSig = titleText;
    let letterIdx = 0;
    const lettersHtml = chars.map((ch) => {
      if (/\s/.test(ch)) {
        return '<span class="by2-letter is-space">&nbsp;</span>';
      }
      const d = (0.08 + letterIdx * stepDelay).toFixed(3);
      letterIdx += 1;
      return `<span class="by2-letter" style="--by-l-delay:${d}s">${escapeHtml(ch)}</span>`;
    }).join('');
    wordEl.innerHTML = lettersHtml;
    sweepEl.textContent = titleText;
  }

  // Build lightweight GPU confetti burst pieces once per mount
  const confettiWrap = wrap.querySelector('.by2-confetti-wrap');
  if (confettiWrap && (!confettiWrap.children.length || shouldReplay)) {
    const pieces = [];
    const total = 30;
    for (let i = 0; i < total; i += 1) {
      const angle = ((i / total) * 360 + (i % 3) * 7) * (Math.PI / 180);
      const dist = 340 + (i % 5) * 115;
      const dx = Math.round(Math.cos(angle) * dist);
      const dy = Math.round(Math.sin(angle) * (dist * 0.62) - 40);
      const rot = (i % 2 === 0 ? 1 : -1) * (180 + (i % 6) * 65);
      const delay = (0.35 + (i % 6) * 0.05).toFixed(2);
      const sizeW = i % 3 === 0 ? 14 : 10;
      const sizeH = i % 3 === 0 ? 6 : 16;
      const cls = i % 3 === 0 ? 'is-white' : (i % 3 === 1 ? 'is-gold' : 'is-amber');
      pieces.push(`<span class="by2-confetti ${cls}" style="--cx:${dx}px;--cy:${dy}px;--cr:${rot}deg;--cd:${delay}s;width:${sizeW}px;height:${sizeH}px;"></span>`);
    }
    confettiWrap.innerHTML = pieces.join('');
  }

  // 5. Act 2: Winning team name & members with their logos reveal after the Booyah! celebration (2.55s+)
  const showTeam = by.showTeam !== false;
  const team = (state.teams || []).find((t) => t.id === by.teamId) || state.teams?.[0] || null;
  const teamBlock = wrap.querySelector('.by2-team-block');

  if (showTeam && team) {
    const subText = String(by.customSubtitle ?? '').trim();
    const teamLogo = sanitizeMediaUrl(team.logoUrl || '');
    const players = Array.isArray(team.players) ? team.players : [];
    const rosterHtml = players.length
      ? `<div class="by2-roster">
          ${players.map((p, idx) => {
            const pName = (p.ign || p.name || `PLAYER ${idx + 1}`).trim();
            const pLogo = sanitizeMediaUrl(p.logoUrl || teamLogo || '');
            const pKills = Number(p.kills) || 0;
            const initial = escapeHtml((pName[0] || 'P').toUpperCase());
            return `
              <div class="by2-player-card" style="--by-p-delay:${(2.9 + idx * 0.12).toFixed(2)}s">
                <div class="by2-player-avatar">
                  ${pLogo
                    ? `<img src="${escapeHtml(pLogo)}" alt="" />`
                    : `<span>${initial}</span>`}
                </div>
                <div class="by2-player-meta">
                  <div class="by2-player-ign">${escapeHtml(pName)}</div>
                  <div class="by2-player-kills">${pKills} ${pKills === 1 ? 'KILL' : 'KILLS'}</div>
                </div>
              </div>
            `;
          }).join('')}
        </div>`
      : '';

    wrap.classList.toggle('has-team', true);
    teamBlock.hidden = false;
    teamBlock.innerHTML = `
      <div class="by2-team-rule" aria-hidden="true"></div>
      <div class="by2-team-lockup">
        ${teamBadgeMarkup(team, 76)}
        <div class="by2-team-name">${escapeHtml(team.name)}</div>
      </div>
      ${subText ? `<div class="by2-team-sub">${escapeHtml(subText)}</div>` : ''}
      ${rosterHtml}
    `;
  } else {
    wrap.classList.toggle('has-team', false);
    teamBlock.hidden = true;
    teamBlock.innerHTML = '';
  }

  if (shouldReplay) {
    wrap.classList.remove('is-animating', 'is-static');
    void wrap.offsetWidth;
    wrap.classList.add('is-animating');
  } else if (titleChanged || !wrap.classList.contains('is-animating')) {
    wrap.classList.remove('is-animating');
    wrap.classList.add('is-static');
  }
}

function renderMVP(state) {
  const show = shouldShowLayer('mvp', state);
  setVisible(el.mvp, show);
  if (!show) return;

  const mvp = resolveMVP(state);
  if (!mvp) return;
  const cfg = state.overlay?.mvp || {};

  const mvpLogo = sanitizeMediaUrl(mvp.player.logoUrl || '');
  el.mvp.innerHTML = `
    <div class="mvp-card">
      <div class="mvp-left">
        ${mvpLogo
          ? `<img class="mvp-player-logo" src="${escapeHtml(mvpLogo)}" alt="" />
             <div style="margin-top:12px;">${teamBadgeMarkup(mvp.team, 54)}</div>`
          : teamBadgeMarkup(mvp.team, 148)}
        <div style="margin-top:${mvpLogo ? '8px' : '20px'};font-family:var(--font-display);font-size:38px;color:#fff;letter-spacing:1.5px;">${escapeHtml(mvp.team.tag)}</div>
        <div style="font-size:13px;font-weight:700;color:var(--ff-accent);letter-spacing:2px;text-transform:uppercase;">${escapeHtml(mvp.player.role || 'PLAYER')}</div>
      </div>
      <div class="mvp-right">
        <div class="mvp-kicker">${escapeHtml(cfg.headline || 'MATCH MVP')} • ${escapeHtml(state.match?.map || 'BERMUDA')}</div>
        <div class="mvp-ign">${escapeHtml(mvp.player.ign)}</div>
        <div class="mvp-team">${escapeHtml(mvp.team.name)}</div>
        <div class="mvp-stats">
          <div class="mvp-stat-box">
            <div class="mvp-stat-val">${mvp.player.kills || 0}</div>
            <div class="mvp-stat-label">KILLS</div>
          </div>
          <div class="mvp-stat-box">
            <div class="mvp-stat-val">${mvp.player.damage || 0}</div>
            <div class="mvp-stat-label">DAMAGE</div>
          </div>
          <div class="mvp-stat-box">
            <div class="mvp-stat-val">${mvp.player.knocks || 0}</div>
            <div class="mvp-stat-label">KNOCKS</div>
          </div>
        </div>
        <div class="mvp-note">${escapeHtml(cfg.customNote || 'TOP FRAGGER OF THE MATCH')}</div>
      </div>
    </div>
  `;
}

function syncLayerMedia(container, bgClass, safeUrl, opts, prevSig) {
  const loop = opts.loop !== false;
  const muted = opts.muted !== false;
  const fit = opts.fit === 'contain' ? 'contain' : 'cover';
  const sig = safeUrl ? `${safeUrl}|${loop ? 1 : 0}|${muted ? 1 : 0}|${fit}` : '';

  let mediaWrap = container.querySelector(`.${bgClass}`);
  if (!safeUrl) {
    if (mediaWrap) mediaWrap.remove();
    return '';
  }

  if (sig === prevSig && mediaWrap) {
    const vid = mediaWrap.querySelector('video');
    if (vid && vid.paused) vid.play().catch(() => {});
    return sig;
  }

  if (!mediaWrap) {
    mediaWrap = document.createElement('div');
    mediaWrap.className = bgClass;
    container.prepend(mediaWrap);
  }
  mediaWrap.innerHTML = '';

  if (isVideoUrl(safeUrl)) {
    const video = document.createElement('video');
    video.src = safeUrl;
    video.autoplay = true;
    video.loop = loop;
    video.muted = muted;
    video.playsInline = true;
    video.preload = 'auto';
    video.style.objectFit = fit;
    mediaWrap.appendChild(video);
    video.play().catch(() => {});
  } else {
    const img = document.createElement('img');
    img.src = safeUrl;
    img.alt = '';
    img.style.objectFit = fit;
    mediaWrap.appendChild(img);
  }
  return sig;
}

function pauseLayerVideos(container) {
  if (!container) return;
  container.querySelectorAll('video').forEach((v) => {
    try { v.pause(); } catch {}
  });
}

function resolveOfficialLogo(state) {
  const activeTh = resolveEffectiveTheme(state);
  return sanitizeMediaUrl(
    state?.media?.officialLogoUrl
    || activeTh?.branding?.orgLogo
    || activeTh?.assets?.logoUrl
    || state?.tournament?.logoUrl
    || ''
  );
}

function renderBRB(state) {
  const show = shouldShowLayer('brb', state);
  setVisible(el.brb, show);
  if (!show) {
    pauseLayerVideos(el.brb);
    return;
  }

  const brb = state.overlay?.brb || {};
  const secs = computeBrbRemaining(brb);
  const safeBg = sanitizeMediaUrl(brb.bgUrl || '');
  const safeLogo = resolveOfficialLogo(state);
  const dim = Number.isFinite(Number(brb.dimOpacity)) ? Math.min(0.85, Math.max(0, Number(brb.dimOpacity))) : 0.45;
  const logoSize = Number.isFinite(Number(brb.logoSize)) ? Math.min(300, Math.max(48, Number(brb.logoSize))) : 150;

  // Keep looping video element intact across text/timer/dim edits
  lastBrbMediaSig = syncLayerMedia(
    el.brb,
    'brb-bg-media',
    safeBg,
    { loop: brb.bgLoop, muted: brb.bgMuted, fit: brb.bgFit },
    lastBrbMediaSig
  );

  let scrim = el.brb.querySelector('.brb-scrim');
  if (safeBg) {
    if (!scrim) {
      scrim = document.createElement('div');
      scrim.className = 'brb-scrim';
      el.brb.appendChild(scrim);
    }
    scrim.style.background = `rgba(5, 8, 12, ${dim})`;
  } else if (scrim) {
    scrim.remove();
  }

  let inner = el.brb.querySelector('.brb-inner');
  if (!inner) {
    inner = document.createElement('div');
    inner.className = 'brb-inner';
    el.brb.appendChild(inner);
  }

  const showLogo = brb.showLogo !== false && Boolean(safeLogo);
  const showText = brb.showText !== false;
  const showTimer = brb.showTimer !== false;
  const eyebrowText = (brb.eyebrow || '').trim()
    || `${state.tournament?.name || 'FREE FIRE TOURNAMENT'}${state.tournament?.stage ? ` • ${state.tournament.stage}` : ''}`;

  inner.innerHTML = `
    ${showLogo ? `<img class="brb-logo" src="${escapeHtml(safeLogo)}" style="height:${logoSize}px" alt="" />` : ''}
    ${showText ? `
      <div class="brb-kicker">${escapeHtml(eyebrowText)}</div>
      <div class="brb-title">${escapeHtml(brb.headline || 'STARTING SOON')}</div>
      ${brb.subtext ? `<div class="brb-sub">${escapeHtml(brb.subtext)}</div>` : ''}
    ` : ''}
    ${showTimer ? `<div class="brb-timer" id="live-brb-clock">${formatClock(secs)}</div>` : ''}
  `;
}

function renderBanner(state) {
  const show = shouldShowLayer('banner', state);
  setVisible(el.banner, show);
  if (!show) {
    pauseLayerVideos(el.banner);
    return;
  }

  const bn = state.media?.bannerOverlay || {};
  const safeUrl = sanitizeMediaUrl(bn.url || '');
  const safeLogo = resolveOfficialLogo(state);
  const dim = Number.isFinite(Number(bn.dimOpacity)) ? Math.min(0.85, Math.max(0, Number(bn.dimOpacity))) : 0.25;
  const logoSize = Number.isFinite(Number(bn.logoSize)) ? Math.min(320, Math.max(48, Number(bn.logoSize))) : 110;
  const logoPos = ['top-left', 'top-right', 'center'].includes(bn.logoPosition) ? bn.logoPosition : 'top-left';
  const showLogo = Boolean(bn.showLogo && safeLogo);
  const headline = (bn.headline || '').trim();
  const subtext = (bn.subtext || '').trim();
  const showCountdown = Boolean(bn.showCountdown);
  const secs = computeBrbRemaining(state.overlay?.brb);

  lastBannerMediaSig = syncLayerMedia(
    el.banner,
    'bn-media',
    safeUrl,
    { loop: bn.loop, muted: bn.muted, fit: bn.fit },
    lastBannerMediaSig
  );

  // Manage empty state without destroying live video element
  let emptyEl = el.banner.querySelector('.bn-empty');
  if (!safeUrl) {
    if (!emptyEl) {
      emptyEl = document.createElement('div');
      emptyEl.className = 'bn-empty';
      emptyEl.textContent = 'No live banner selected — upload an MP4 or JPG in Banners & Media';
      el.banner.appendChild(emptyEl);
    }
  } else if (emptyEl) {
    emptyEl.remove();
  }

  let scrim = el.banner.querySelector('.bn-scrim');
  if (safeUrl && (dim > 0 || headline || subtext || showCountdown)) {
    if (!scrim) {
      scrim = document.createElement('div');
      scrim.className = 'bn-scrim';
      el.banner.appendChild(scrim);
    }
    scrim.style.background = `rgba(5, 8, 12, ${dim})`;
  } else if (scrim) {
    scrim.remove();
  }

  let logoWrap = el.banner.querySelector('.bn-logo-wrap');
  if (showLogo) {
    if (!logoWrap) {
      logoWrap = document.createElement('div');
      el.banner.appendChild(logoWrap);
    }
    logoWrap.className = `bn-logo-wrap pos-${logoPos}`;
    logoWrap.innerHTML = `<img src="${escapeHtml(safeLogo)}" style="height:${logoSize}px" alt="" />`;
  } else if (logoWrap) {
    logoWrap.remove();
  }

  let textWrap = el.banner.querySelector('.bn-text-wrap');
  if (headline || subtext || showCountdown) {
    if (!textWrap) {
      textWrap = document.createElement('div');
      textWrap.className = 'bn-text-wrap';
      el.banner.appendChild(textWrap);
    }
    textWrap.innerHTML = `
      ${headline ? `<div class="bn-headline">${escapeHtml(headline)}</div>` : ''}
      ${subtext ? `<div class="bn-subtext">${escapeHtml(subtext)}</div>` : ''}
      ${showCountdown ? `<div class="bn-timer" id="live-banner-clock">${formatClock(secs)}</div>` : ''}
    `;
  } else if (textWrap) {
    textWrap.remove();
  }
}

let lastStartingBgSig = '';
let lastStartingCharSig = '';
let lastStartingStripSig = '';

function computeStartingRemaining(sc) {
  let secs = Number(sc?.countdownSec) || 0;
  if (sc?.countdownRunning && sc?.countdownUpdatedAt) {
    const elapsed = (Date.now() - Number(sc.countdownUpdatedAt)) / 1000;
    secs = Math.max(0, secs - elapsed);
  }
  return secs;
}

function updateStartingClockDom(sc) {
  const clockEl = document.getElementById('sc-starting-clock');
  if (!clockEl) return;
  const secs = computeStartingRemaining(sc);
  const zeroLabel = (sc?.zeroText || 'Starting now').trim() || 'Starting now';
  if (secs <= 0.05) {
    clockEl.textContent = zeroLabel;
    clockEl.classList.add('is-zero');
  } else {
    clockEl.textContent = formatClock(secs);
    clockEl.classList.remove('is-zero');
  }
}

function renderStartingScene(root, state, h) {
  const th = state.theme || {};
  const sc = state.scenes?.starting || {};
  const slots = th.sceneSlots || {};
  const brbSlot = slots.brb || {};
  const globalSlot = slots.global || {};
  const socials = th.branding?.socials || {};

  // Build persistent structure once so slide-in animation plays on load and MP4 stays smooth
  let wrap = root.querySelector('.sc-starting');
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.className = 'sc-starting';
    wrap.innerHTML = `
      <div class="sc-st-bg"></div>
      <div class="sc-st-scrim"></div>
      <div class="sc-st-topbar">
        <div class="sc-st-logo"></div>
        <div class="sc-st-hashtag"></div>
      </div>
      <div class="sc-st-character"></div>
      <div class="sc-st-heading-wrap">
        <div class="sc-st-eyebrow"></div>
        <div class="sc-st-title"></div>
        <div class="sc-st-heading-accent"></div>
      </div>
      <div class="sc-st-bottombar">
        <div class="sc-st-socials"></div>
        <div class="sc-st-countdown-group">
          <div class="sc-st-tab"></div>
          <div class="sc-st-timer-box" id="sc-starting-clock">05:00</div>
        </div>
      </div>
      <div class="sc-st-strip">
        <div class="sc-st-strip-track"></div>
      </div>
    `;
    root.innerHTML = '';
    root.appendChild(wrap);
    lastStartingBgSig = '';
    lastStartingCharSig = '';
    lastStartingStripSig = '';
  }

  // 1. Background image or looping video with slow drift
  const bgUrl = h.sanitizeMediaUrl(
    sc.bgUrl
    || brbSlot.background
    || globalSlot.background
    || th.assets?.backgroundUrl
    || state.overlay?.brb?.bgUrl
    || ''
  );
  const bgWrap = wrap.querySelector('.sc-st-bg');
  const bgSig = `${bgUrl}|${sc.bgLoop !== false ? 1 : 0}|${sc.bgMuted !== false ? 1 : 0}`;
  if (bgSig !== lastStartingBgSig) {
    lastStartingBgSig = bgSig;
    bgWrap.innerHTML = '';
    if (bgUrl) {
      const mediaDiv = document.createElement('div');
      mediaDiv.className = 'sc-st-bg-media';
      if (isVideoUrl(bgUrl)) {
        const video = document.createElement('video');
        video.src = bgUrl;
        video.autoplay = true;
        video.loop = sc.bgLoop !== false;
        video.muted = sc.bgMuted !== false;
        video.playsInline = true;
        video.preload = 'auto';
        mediaDiv.appendChild(video);
        video.play().catch(() => {});
      } else {
        const img = document.createElement('img');
        img.src = bgUrl;
        img.alt = '';
        mediaDiv.appendChild(img);
      }
      bgWrap.appendChild(mediaDiv);
    } else {
      bgWrap.innerHTML = '';
    }
  }
  const scrim = wrap.querySelector('.sc-st-scrim');
  const dim = Number.isFinite(Number(sc.dimOpacity)) ? Math.min(0.85, Math.max(0, Number(sc.dimOpacity))) : 0.35;
  scrim.style.opacity = bgUrl ? String(dim) : '0';

  // 2. Logo top-left
  const logoUrl = h.sanitizeMediaUrl(
    sc.logoUrl
    || state.media?.officialLogoUrl
    || th.branding?.orgLogo
    || th.assets?.logoUrl
    || state.tournament?.logoUrl
    || ''
  );
  const logoEl = wrap.querySelector('.sc-st-logo');
  logoEl.innerHTML = logoUrl
    ? `<img src="${h.escapeHtml(logoUrl)}" alt="" />`
    : (h.isPreview ? h.neutralPlaceholderMarkup({ label: 'ORG LOGO' }) : '');
  logoEl.style.visibility = logoUrl || h.isPreview ? 'visible' : 'hidden';

  // 3. Script hashtag top-right
  const hashtag = (sc.hashtag || th.branding?.hashtag || '').trim();
  const tagEl = wrap.querySelector('.sc-st-hashtag');
  tagEl.textContent = hashtag;
  tagEl.style.display = hashtag ? '' : 'none';

  // 4. Left half: large character cut-out PNG with gentle float
  const charUrl = h.sanitizeMediaUrl(
    sc.characterUrl
    || (Array.isArray(brbSlot.characters) && brbSlot.characters[0])
    || (Array.isArray(globalSlot.characters) && globalSlot.characters[0])
    || th.assets?.characterUrl
    || ''
  );
  const charEl = wrap.querySelector('.sc-st-character');
  if (charUrl !== lastStartingCharSig || !charEl.dataset.hydrated) {
    charEl.dataset.hydrated = '1';
    lastStartingCharSig = charUrl;
    charEl.innerHTML = charUrl
      ? `<img src="${h.escapeHtml(charUrl)}" data-theme-img="1" alt="" />`
      : (h.isPreview ? h.neutralPlaceholderMarkup({ label: 'CHARACTER PNG' }) : '');
  }

  // 5. Right half: small eyebrow above huge heading
  wrap.querySelector('.sc-st-eyebrow').textContent = sc.eyebrow || 'STREAM IS';
  wrap.querySelector('.sc-st-title').textContent = sc.headline || 'STARTING';

  // 6. Bottom bar at y=915: IG + YT handles, accent tab, countdown
  const ig = (sc.instagram || socials.instagram || '').trim();
  const yt = (sc.youtube || socials.youtube || '').trim();
  const socialsEl = wrap.querySelector('.sc-st-socials');
  const igIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2" width="20" height="20" rx="5"/><circle cx="12" cy="12" r="4"/><circle cx="17.5" cy="6.5" r="1" fill="currentColor" stroke="none"/></svg>';
  const ytIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="4"/><path d="M10 9.5l5 2.5-5 2.5V9.5z" fill="currentColor" stroke="none"/></svg>';
  const socialItems = [];
  if (ig) socialItems.push(`<div class="sc-st-social">${igIcon}<span>${h.escapeHtml(ig)}</span></div>`);
  if (yt) socialItems.push(`<div class="sc-st-social">${ytIcon}<span>${h.escapeHtml(yt)}</span></div>`);
  socialsEl.innerHTML = socialItems.join('');

  wrap.querySelector('.sc-st-tab').textContent = sc.countdownLabel || 'ACTION STARTS IN';
  updateStartingClockDom(sc);

  // 7. Scrolling strip repeating the org name
  const orgName = (sc.orgName || state.tournament?.name || 'TOURNAMENT').trim() || 'TOURNAMENT';
  if (orgName !== lastStartingStripSig) {
    lastStartingStripSig = orgName;
    const chunk = Array.from({ length: 8 })
      .map(() => `<span class="sc-st-strip-item">${h.escapeHtml(orgName)}</span><span class="sc-st-strip-sep" aria-hidden="true"></span>`)
      .join('');
    wrap.querySelector('.sc-st-strip-track').innerHTML = `${chunk}${chunk}`;
  }
}

registerScene('starting', renderStartingScene);

let lastCasterLeftSig = '';
let lastCasterRightSig = '';
let lastCasterGameLogoSig = '';
let lastCasterOrgLogoSig = '';

function renderCasterSidePanelMedia(container, url, label, prevSig, h) {
  const safeUrl = h.sanitizeMediaUrl(url || '');
  if (safeUrl === prevSig && container.dataset.hydrated === '1') return safeUrl;
  container.dataset.hydrated = '1';
  container.innerHTML = '';
  if (!safeUrl) {
    container.innerHTML = h.isPreview
      ? `<div class="sc-cd-side-empty">${h.neutralPlaceholderMarkup({ label })}</div>`
      : '<div class="sc-cd-side-clean" aria-hidden="true"></div>';
    return '';
  }
  if (isVideoUrl(safeUrl)) {
    const video = document.createElement('video');
    video.src = safeUrl;
    video.autoplay = true;
    video.loop = true;
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    container.appendChild(video);
    video.play().catch(() => {});
  } else {
    const img = document.createElement('img');
    img.src = safeUrl;
    img.alt = '';
    img.setAttribute('data-theme-img', '1');
    container.appendChild(img);
  }
  return safeUrl;
}

function renderCasterScene(root, state, h) {
  const th = state.theme || {};
  const cd = state.scenes?.caster || {};
  const globalSlot = th.sceneSlots?.global || {};
  const socials = th.branding?.socials || {};

  let wrap = root.querySelector('.sc-caster');
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.className = 'sc-caster';
    wrap.innerHTML = `
      <!-- 4 surround bands leaving x=270 y=130 w=1380 h=690 100% transparent for OBS webcam -->
      <div class="sc-cd-band sc-cd-band-top"></div>
      <div class="sc-cd-band sc-cd-band-bottom"></div>

      <!-- Side scenery art panels (left x=0..270, right x=1650..1920, y=130..820) -->
      <div class="sc-cd-side sc-cd-side-left">
        <div class="sc-cd-side-media" data-cd-side="left"></div>
        <div class="sc-cd-side-vignette"></div>
      </div>
      <div class="sc-cd-side sc-cd-side-right">
        <div class="sc-cd-side-media" data-cd-side="right"></div>
        <div class="sc-cd-side-vignette"></div>
      </div>

      <!-- Top Header: game logo left, "CASTER DESK" centered between thin lines, org logo right -->
      <header class="sc-cd-header">
        <div class="sc-cd-logo sc-cd-game-logo" data-cd-logo="game"></div>
        <div class="sc-cd-title-bar">
          <span class="sc-cd-line left" aria-hidden="true"></span>
          <h1 class="sc-cd-title">CASTER <span class="accent">DESK</span></h1>
          <span class="sc-cd-line right" aria-hidden="true"></span>
        </div>
        <div class="sc-cd-logo sc-cd-org-logo" data-cd-logo="org"></div>
      </header>

      <!-- Transparent Chamfered Webcam Hole Frame (x=270, y=130, w=1380, h=690) -->
      <div class="sc-cd-frame obs-hole" aria-hidden="true">
        <div class="rtc-slot-mount rtc-clip-cd1" data-rtc-slot="casterA"></div>
        <svg class="sc-cd-frame-svg" viewBox="0 0 1380 690" width="1380" height="690" preserveAspectRatio="none">
          <!-- Outer chamfer corner wedges match theme background cleanly without obstructing center camera -->
          <polygon class="sc-cd-corner-mask" points="0,0 36,0 0,36" />
          <polygon class="sc-cd-corner-mask" points="1344,0 1380,0 1380,36" />
          <polygon class="sc-cd-corner-mask" points="1380,654 1380,690 1344,690" />
          <polygon class="sc-cd-corner-mask" points="0,654 36,690 0,690" />

          <!-- Subtle inner depth frame -->
          <polygon class="sc-cd-frame-inner" pathLength="1000"
            points="40,8 1340,8 1372,40 1372,650 1340,682 40,682 8,650 8,40" />

          <!-- Main chamfered draw-in border -->
          <polygon class="sc-cd-frame-draw" pathLength="1000"
            points="36,2 1344,2 1378,36 1378,654 1344,688 36,688 2,654 2,36" />

          <!-- Glowing corner accent brackets -->
          <polyline class="sc-cd-corner-bracket" points="6,112 6,38 38,6 132,6" />
          <polyline class="sc-cd-corner-bracket" points="1248,6 1342,6 1374,38 1374,112" />
          <polyline class="sc-cd-corner-bracket" points="1374,578 1374,652 1342,684 1248,684" />
          <polyline class="sc-cd-corner-bracket" points="132,684 38,684 6,652 6,578" />
        </svg>

        <!-- Animated accent light streaks running vertically along both sides -->
        <div class="sc-cd-streak-rail left">
          <span class="sc-cd-streak primary"></span>
          <span class="sc-cd-streak secondary"></span>
        </div>
        <div class="sc-cd-streak-rail right">
          <span class="sc-cd-streak primary"></span>
          <span class="sc-cd-streak secondary"></span>
        </div>
        ${h.liveHoleGuideMarkup('LIVE CASTER WEBCAM', 'X:270  Y:130  W:1380  H:690')}
      </div>

      <!-- Overlapping Caster Name Plate centered at y=850 (slides up after frame draws in) -->
      <div class="sc-cd-nameplate">
        <div class="sc-cd-np-wing left" aria-hidden="true"></div>
        <div class="sc-cd-np-body">
          <div class="sc-cd-np-role"></div>
          <div class="sc-cd-np-name"></div>
        </div>
        <div class="sc-cd-np-wing right" aria-hidden="true"></div>
      </div>

      <!-- Footer: YouTube, two Instagram handles, script hashtag -->
      <footer class="sc-cd-footer">
        <div class="sc-cd-socials"></div>
        <div class="sc-cd-hashtag"></div>
      </footer>
    `;
    root.innerHTML = '';
    root.appendChild(wrap);
    lastCasterLeftSig = '';
    lastCasterRightSig = '';
    lastCasterGameLogoSig = '';
    lastCasterOrgLogoSig = '';
  }

  // 1. Game Logo (top-left)
  const gameLogoUrl = h.sanitizeMediaUrl(cd.gameLogoUrl || th.branding?.gameLogo || '');
  const gameEl = wrap.querySelector('[data-cd-logo="game"]');
  if (gameLogoUrl !== lastCasterGameLogoSig || !gameEl.dataset.hydrated) {
    gameEl.dataset.hydrated = '1';
    lastCasterGameLogoSig = gameLogoUrl;
    gameEl.innerHTML = gameLogoUrl
      ? `<img src="${h.escapeHtml(gameLogoUrl)}" data-theme-img="1" alt="" />`
      : (h.isPreview ? h.neutralPlaceholderMarkup({ label: 'GAME LOGO' }) : '');
  }

  // 2. Org Logo (top-right)
  const orgLogoUrl = h.sanitizeMediaUrl(
    cd.orgLogoUrl
    || state.media?.officialLogoUrl
    || th.branding?.orgLogo
    || th.assets?.logoUrl
    || state.tournament?.logoUrl
    || ''
  );
  const orgEl = wrap.querySelector('[data-cd-logo="org"]');
  if (orgLogoUrl !== lastCasterOrgLogoSig || !orgEl.dataset.hydrated) {
    orgEl.dataset.hydrated = '1';
    lastCasterOrgLogoSig = orgLogoUrl;
    orgEl.innerHTML = orgLogoUrl
      ? `<img src="${h.escapeHtml(orgLogoUrl)}" data-theme-img="1" alt="" />`
      : (h.isPreview ? h.neutralPlaceholderMarkup({ label: 'ORG LOGO' }) : '');
  }

  // 3. Side scenery art panels
  const leftFallback = cd.leftArtUrl || globalSlot.sideArt || '';
  const rightFallback = cd.rightArtUrl || globalSlot.sideArt || '';
  lastCasterLeftSig = renderCasterSidePanelMedia(
    wrap.querySelector('[data-cd-side="left"]'),
    leftFallback,
    'LEFT ART',
    lastCasterLeftSig,
    h
  );
  lastCasterRightSig = renderCasterSidePanelMedia(
    wrap.querySelector('[data-cd-side="right"]'),
    rightFallback,
    'RIGHT ART',
    lastCasterRightSig,
    h
  );

  // 4. Caster Name Plate at y=850
  const nameEl = wrap.querySelector('.sc-cd-np-name');
  nameEl.textContent = (cd.casterName || 'CASTER NAME').trim() || 'CASTER NAME';
  const roleEl = wrap.querySelector('.sc-cd-np-role');
  const roleTxt = (cd.role || '').trim();
  roleEl.textContent = roleTxt;
  roleEl.style.display = roleTxt ? '' : 'none';

  // 5. Footer socials (YouTube, 2x Instagram) & script hashtag
  const ytIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="4"/><path d="M10 9.5l5 2.5-5 2.5V9.5z" fill="currentColor" stroke="none"/></svg>';
  const igIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2" width="20" height="20" rx="5"/><circle cx="12" cy="12" r="4"/><circle cx="17.5" cy="6.5" r="1" fill="currentColor" stroke="none"/></svg>';

  const yt = (cd.youtube || socials.youtube || '').trim();
  const ig1 = (cd.instagram1 || socials.instagram || '').trim();
  const ig2 = (cd.instagram2 || '').trim();

  const items = [];
  if (yt) items.push(`<div class="sc-cd-social">${ytIcon}<span>${h.escapeHtml(yt)}</span></div>`);
  if (ig1) items.push(`<div class="sc-cd-social">${igIcon}<span>${h.escapeHtml(ig1)}</span></div>`);
  if (ig2) items.push(`<div class="sc-cd-social">${igIcon}<span>${h.escapeHtml(ig2)}</span></div>`);
  wrap.querySelector('.sc-cd-socials').innerHTML = items.join('');

  const hashtag = (cd.hashtag || th.branding?.hashtag || '').trim();
  const hashEl = wrap.querySelector('.sc-cd-hashtag');
  hashEl.textContent = hashtag;
  hashEl.style.display = hashtag ? '' : 'none';
}

registerScene('caster', renderCasterScene);

let lastDuoGameLogoSig = '';
let lastDuoOrgLogoSig = '';
let lastDuoDividerLogoSig = '';

function buildDuoFrameSvg() {
  return `
    <svg class="sc-cd2-frame-svg" viewBox="0 0 860 600" width="860" height="600" preserveAspectRatio="none">
      <polygon class="sc-cd-corner-mask" points="0,0 28,0 0,28" />
      <polygon class="sc-cd-corner-mask" points="832,0 860,0 860,28" />
      <polygon class="sc-cd-corner-mask" points="860,572 860,600 832,600" />
      <polygon class="sc-cd-corner-mask" points="0,572 28,600 0,600" />
      <polygon class="sc-cd2-frame-inner" pathLength="1000"
        points="32,8 828,8 852,32 852,568 828,592 32,592 8,568 8,32" />
      <polygon class="sc-cd2-frame-draw" pathLength="1000"
        points="28,2 832,2 858,28 858,572 832,598 28,598 2,572 2,28" />
      <polyline class="sc-cd2-corner-bracket" points="6,96 6,30 30,6 106,6" />
      <polyline class="sc-cd2-corner-bracket" points="754,6 830,6 854,30 854,96" />
      <polyline class="sc-cd2-corner-bracket" points="854,504 854,570 830,594 754,594" />
      <polyline class="sc-cd2-corner-bracket" points="106,594 30,594 6,570 6,504" />
    </svg>
    <div class="sc-cd-streak-rail left">
      <span class="sc-cd-streak primary"></span>
      <span class="sc-cd-streak secondary"></span>
    </div>
    <div class="sc-cd-streak-rail right">
      <span class="sc-cd-streak primary"></span>
      <span class="sc-cd-streak secondary"></span>
    </div>
  `;
}

function renderCasterDuoScene(root, state, h) {
  const th = state.theme || {};
  const cd1 = state.scenes?.caster || {};
  const cd2 = state.scenes?.caster2 || {};
  const socials = th.branding?.socials || {};

  let wrap = root.querySelector('.sc-caster2');
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.className = 'sc-caster2';
    wrap.innerHTML = `
      <!-- 5 surround bands keeping BOTH webcam holes (x=70 y=170 w=860 h=600 and x=990 y=170 w=860 h=600) 100% transparent -->
      <div class="sc-cd-band sc-cd2-band-top"></div>
      <div class="sc-cd-band sc-cd2-band-bottom"></div>
      <div class="sc-cd2-margin sc-cd2-margin-left"></div>
      <div class="sc-cd2-margin sc-cd2-margin-right"></div>

      <!-- Shared Header (matches solo caster desk) -->
      <header class="sc-cd-header sc-cd2-header">
        <div class="sc-cd-logo sc-cd-game-logo" data-cd2-logo="game"></div>
        <div class="sc-cd-title-bar">
          <span class="sc-cd-line left" aria-hidden="true"></span>
          <h1 class="sc-cd-title">CASTER <span class="accent">DESK</span></h1>
          <span class="sc-cd-line right" aria-hidden="true"></span>
        </div>
        <div class="sc-cd-logo sc-cd-org-logo" data-cd2-logo="org"></div>
      </header>

      <!-- Center slim accent divider with org logo between the two webcam holes -->
      <div class="sc-cd2-divider" aria-hidden="true">
        <span class="sc-cd2-divider-line top"></span>
        <div class="sc-cd2-divider-badge" data-cd2-logo="divider"></div>
        <span class="sc-cd2-divider-line bottom"></span>
      </div>

      <!-- Left webcam hole frame (x=70, y=170, w=860, h=600) enters from left -->
      <div class="sc-cd2-frame left obs-hole" aria-hidden="true">
        <div class="rtc-slot-mount rtc-clip-cd2" data-rtc-slot="casterA"></div>
        ${buildDuoFrameSvg()}
        ${h.liveHoleGuideMarkup('LIVE CAM A', 'X:70  Y:170  W:860  H:600')}
      </div>

      <!-- Right webcam hole frame (x=990, y=170, w=860, h=600) enters from right -->
      <div class="sc-cd2-frame right obs-hole" aria-hidden="true">
        <div class="rtc-slot-mount rtc-clip-cd2" data-rtc-slot="casterB"></div>
        ${buildDuoFrameSvg()}
        ${h.liveHoleGuideMarkup('LIVE CAM B', 'X:990  Y:170  W:860  H:600')}
      </div>

      <!-- Left caster name plate + social handle -->
      <div class="sc-cd2-nameplate left">
        <div class="sc-cd-np-wing left" aria-hidden="true"></div>
        <div class="sc-cd2-np-body">
          <div class="sc-cd2-np-name" data-cd2-field="name1"></div>
          <div class="sc-cd2-np-handle" data-cd2-field="handle1"></div>
        </div>
        <div class="sc-cd-np-wing right" aria-hidden="true"></div>
      </div>

      <!-- Right caster name plate + social handle -->
      <div class="sc-cd2-nameplate right">
        <div class="sc-cd-np-wing left" aria-hidden="true"></div>
        <div class="sc-cd2-np-body">
          <div class="sc-cd2-np-name" data-cd2-field="name2"></div>
          <div class="sc-cd2-np-handle" data-cd2-field="handle2"></div>
        </div>
        <div class="sc-cd-np-wing right" aria-hidden="true"></div>
      </div>

      <!-- Optional topic strip above footer -->
      <div class="sc-cd2-topic" data-cd2-topic>
        <div class="sc-cd2-topic-inner">
          <span class="sc-cd2-topic-dot" aria-hidden="true"></span>
          <span class="sc-cd2-topic-text" data-cd2-field="topic"></span>
          <span class="sc-cd2-topic-dot" aria-hidden="true"></span>
        </div>
      </div>

      <!-- Shared Footer (YouTube, 2x Instagram, script hashtag) -->
      <footer class="sc-cd-footer">
        <div class="sc-cd-socials"></div>
        <div class="sc-cd-hashtag"></div>
      </footer>
    `;
    root.innerHTML = '';
    root.appendChild(wrap);
    lastDuoGameLogoSig = '';
    lastDuoOrgLogoSig = '';
    lastDuoDividerLogoSig = '';
  }

  // Shared Game Logo (top-left)
  const gameLogoUrl = h.sanitizeMediaUrl(cd2.gameLogoUrl || cd1.gameLogoUrl || th.branding?.gameLogo || '');
  const duoGameEl = wrap.querySelector('[data-cd2-logo="game"]');
  if (gameLogoUrl !== lastDuoGameLogoSig || !duoGameEl.dataset.hydrated) {
    duoGameEl.dataset.hydrated = '1';
    lastDuoGameLogoSig = gameLogoUrl;
    duoGameEl.innerHTML = gameLogoUrl
      ? `<img src="${h.escapeHtml(gameLogoUrl)}" data-theme-img="1" alt="" />`
      : (h.isPreview ? h.neutralPlaceholderMarkup({ label: 'GAME LOGO' }) : '');
  }

  // Shared Org Logo (top-right + center divider badge)
  const orgLogoUrl = h.sanitizeMediaUrl(
    cd2.orgLogoUrl
    || cd1.orgLogoUrl
    || state.media?.officialLogoUrl
    || th.branding?.orgLogo
    || th.assets?.logoUrl
    || state.tournament?.logoUrl
    || ''
  );
  const duoOrgEl = wrap.querySelector('[data-cd2-logo="org"]');
  if (orgLogoUrl !== lastDuoOrgLogoSig || !duoOrgEl.dataset.hydrated) {
    duoOrgEl.dataset.hydrated = '1';
    lastDuoOrgLogoSig = orgLogoUrl;
    duoOrgEl.innerHTML = orgLogoUrl
      ? `<img src="${h.escapeHtml(orgLogoUrl)}" data-theme-img="1" alt="" />`
      : (h.isPreview ? h.neutralPlaceholderMarkup({ label: 'ORG LOGO' }) : '');
  }

  const orgFallback = String(state.tournament?.shortName || state.tournament?.name || 'LF')
    .replace(/\s+/g, '').slice(0, 2).toUpperCase() || 'LF';
  const divSig = `${orgLogoUrl}|${orgFallback}`;
  if (divSig !== lastDuoDividerLogoSig || !wrap.querySelector('[data-cd2-logo="divider"]').innerHTML) {
    lastDuoDividerLogoSig = divSig;
    wrap.querySelector('[data-cd2-logo="divider"]').innerHTML = orgLogoUrl
      ? `<img src="${h.escapeHtml(orgLogoUrl)}" data-theme-img="1" alt="" />`
      : `<span class="sc-cd2-divider-mono">${h.escapeHtml(orgFallback)}</span>`;
  }

  // Per-caster name plates & handles
  const igIconSm = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2" width="20" height="20" rx="5"/><circle cx="12" cy="12" r="4"/><circle cx="17.5" cy="6.5" r="1" fill="currentColor" stroke="none"/></svg>';
  wrap.querySelector('[data-cd2-field="name1"]').textContent = (cd2.caster1Name || 'CASTER ONE').trim() || 'CASTER ONE';
  wrap.querySelector('[data-cd2-field="name2"]').textContent = (cd2.caster2Name || 'CASTER TWO').trim() || 'CASTER TWO';

  const h1 = (cd2.caster1Handle || '').trim();
  const h1El = wrap.querySelector('[data-cd2-field="handle1"]');
  h1El.innerHTML = h1 ? `${igIconSm}<span>${h.escapeHtml(h1)}</span>` : '';
  h1El.style.display = h1 ? '' : 'none';

  const h2 = (cd2.caster2Handle || '').trim();
  const h2El = wrap.querySelector('[data-cd2-field="handle2"]');
  h2El.innerHTML = h2 ? `${igIconSm}<span>${h.escapeHtml(h2)}</span>` : '';
  h2El.style.display = h2 ? '' : 'none';

  // Optional topic strip above footer
  const topicText = (cd2.topicText || '').trim();
  const topicWrap = wrap.querySelector('[data-cd2-topic]');
  const showTopic = cd2.showTopic !== false && Boolean(topicText);
  topicWrap.style.display = showTopic ? '' : 'none';
  if (showTopic) {
    wrap.querySelector('[data-cd2-field="topic"]').textContent = topicText;
  }

  // Shared Footer (YouTube, 2x Instagram, script hashtag)
  const ytIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="4"/><path d="M10 9.5l5 2.5-5 2.5V9.5z" fill="currentColor" stroke="none"/></svg>';
  const igIcon = igIconSm;
  const yt = (cd2.youtube || cd1.youtube || socials.youtube || '').trim();
  const ig1 = (cd2.instagram1 || cd1.instagram1 || socials.instagram || '').trim();
  const ig2 = (cd2.instagram2 || cd1.instagram2 || '').trim();
  const items = [];
  if (yt) items.push(`<div class="sc-cd-social">${ytIcon}<span>${h.escapeHtml(yt)}</span></div>`);
  if (ig1) items.push(`<div class="sc-cd-social">${igIcon}<span>${h.escapeHtml(ig1)}</span></div>`);
  if (ig2) items.push(`<div class="sc-cd-social">${igIcon}<span>${h.escapeHtml(ig2)}</span></div>`);
  wrap.querySelector('.sc-cd-socials').innerHTML = items.join('');

  const hashtag = (cd2.hashtag || cd1.hashtag || th.branding?.hashtag || '').trim();
  const hashEl = wrap.querySelector('.sc-cd-hashtag');
  hashEl.textContent = hashtag;
  hashEl.style.display = hashtag ? '' : 'none';
}

registerScene('caster2', renderCasterDuoScene);

let lastMapViewBgSig = '';
let lastMapViewCharSig = '';
let lastMapViewBannerSig = '';
let mapViewBannerTimer = null;
let mapViewBannerIdx = 0;

function stopMapViewBannerTimer() {
  if (mapViewBannerTimer) {
    clearInterval(mapViewBannerTimer);
    mapViewBannerTimer = null;
  }
}

function renderMapViewScene(root, state, h) {
  const th = state.theme || {};
  const mv = state.scenes?.mapview || {};
  const c1 = state.scenes?.caster || {};
  const c2 = state.scenes?.caster2 || {};
  const globalSlot = th.sceneSlots?.global || {};
  const brbSlot = th.sceneSlots?.brb || {};

  const casterMode = resolveMapViewCasterMode(mv); // 'none' | 'solo' | 'duo'
  const bannerUrls = Array.isArray(mv.bannerUrls)
    ? mv.bannerUrls.map((u) => h.sanitizeMediaUrl(u)).filter(Boolean)
    : [];
  const showBanner = casterMode === 'none' && mv.showBanner !== false && bannerUrls.length > 0;
  const showPoster = Boolean(mv.showPoster) && casterMode !== 'duo' && !showBanner;

  let wrap = root.querySelector('.sc-mapview');
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.className = 'sc-mapview';
    wrap.innerHTML = `
      <!-- Background clipped cleanly around map window and active caster holes -->
      <div class="sc-mv-bg-shell">
        <div class="sc-mv-bg-media"></div>
        <div class="sc-mv-scrim"></div>
        <div class="sc-mv-watermark" aria-hidden="true"></div>
      </div>

      <!-- Optional left character poster (hidden by default — no posters in map view) -->
      <div class="sc-mv-character"></div>

      <!-- Optional left banner panel shown when no casters are live -->
      <div class="sc-mv-banner" aria-hidden="true">
        <div class="sc-mv-banner-stage"></div>
        <div class="sc-mv-banner-dots"></div>
      </div>

      <!-- Caster cam slot A (used in solo beside poster/map, and top box in duo) -->
      <div class="sc-mv-cam sc-mv-cam-a obs-hole" aria-hidden="true">
        <div class="rtc-slot-mount rtc-clip-mv-cam" data-rtc-slot="casterA"></div>
        <div class="sc-mv-cam-frame"></div>
        <div class="sc-mv-cam-tag sc-mv-cam-tag-a"></div>
        ${h.liveHoleGuideMarkup('CASTER 1 CAM', '')}
      </div>

      <!-- Caster cam slot B (bottom box in duo — stacked upside and down) -->
      <div class="sc-mv-cam sc-mv-cam-b obs-hole" aria-hidden="true">
        <div class="rtc-slot-mount rtc-clip-mv-cam" data-rtc-slot="casterB"></div>
        <div class="sc-mv-cam-frame"></div>
        <div class="sc-mv-cam-tag sc-mv-cam-tag-b"></div>
        ${h.liveHoleGuideMarkup('CASTER 2 CAM', '')}
      </div>

      <!-- Right: transparent chamfered map capture window (x=1030, y=75, w=840, h=800) -->
      <div class="sc-mv-frame obs-hole" aria-hidden="true">
        <div class="rtc-slot-mount rtc-clip-mv" data-rtc-slot="map"></div>
        <svg class="sc-mv-frame-svg" viewBox="0 0 840 800" width="840" height="800" preserveAspectRatio="none">
          <polygon class="sc-mv-frame-inner"
            points="42,10 798,10 830,42 830,758 798,790 42,790 10,758 10,42" />
          <polygon class="sc-mv-frame-border"
            points="36,2 804,2 838,36 838,764 804,798 36,798 2,764 2,36" />
          <polyline class="sc-mv-corner-bracket" points="6,118 6,38 38,6 128,6" />
          <polyline class="sc-mv-corner-bracket" points="712,6 802,6 834,38 834,118" />
          <polyline class="sc-mv-corner-bracket" points="834,682 834,762 802,794 712,794" />
          <polyline class="sc-mv-corner-bracket" points="128,794 38,794 6,762 6,682" />
        </svg>
        ${h.liveHoleGuideMarkup('LIVE MAP CAPTURE', 'X:1030  Y:75  W:840  H:800')}
      </div>

      <!-- Below capture window: big accent editable MAP VIEW title rising up -->
      <div class="sc-mv-title-wrap">
        <div class="sc-mv-title-accent" aria-hidden="true"></div>
        <h1 class="sc-mv-title"></h1>
        <div class="sc-mv-subtitle"></div>
      </div>
    `;
    root.innerHTML = '';
    root.appendChild(wrap);
    lastMapViewBgSig = '';
    lastMapViewCharSig = '';
    lastMapViewBannerSig = '';
  }

  // Update layout modifier classes for 0 / 1 / 2 casters, optional banner & optional poster
  wrap.classList.toggle('mv-mode-none', casterMode === 'none');
  wrap.classList.toggle('mv-mode-solo', casterMode === 'solo');
  wrap.classList.toggle('mv-mode-duo', casterMode === 'duo');
  wrap.classList.toggle('mv-has-poster', showPoster);
  wrap.classList.toggle('mv-has-banner', showBanner);

  // Fallback mapping so solo casterB or facecam always appears beside the map
  const activeRtcSlots = getActiveRtcSlots();
  const hasRtcA = activeRtcSlots.includes('casterA');
  const hasRtcB = activeRtcSlots.includes('casterB');
  const hasRtcFacecam = activeRtcSlots.includes('facecam');
  const camAMount = wrap.querySelector('.sc-mv-cam-a [data-rtc-slot="casterA"]');
  if (camAMount) {
    if (casterMode === 'duo') {
      if (!hasRtcA && hasRtcFacecam) camAMount.dataset.rtcFallback = 'facecam';
      else delete camAMount.dataset.rtcFallback;
    } else if (casterMode === 'solo') {
      if (!hasRtcA && hasRtcB) camAMount.dataset.rtcFallback = 'casterB';
      else if (!hasRtcA && hasRtcFacecam) camAMount.dataset.rtcFallback = 'facecam';
      else delete camAMount.dataset.rtcFallback;
    } else {
      delete camAMount.dataset.rtcFallback;
    }
  }

  // Apply manual map snip/crop & auto-fit inside the chamfered live map capture window
  const mvFrame = wrap.querySelector('.sc-mv-frame');
  if (mvFrame) {
    const ct = Math.min(90, Math.max(0, Number(mv.cropTop) || 0));
    const cr = Math.min(90, Math.max(0, Number(mv.cropRight) || 0));
    const cb = Math.min(90, Math.max(0, Number(mv.cropBottom) || 0));
    const cl = Math.min(90, Math.max(0, Number(mv.cropLeft) || 0));
    const zm = Math.min(3, Math.max(1, Number(mv.cropZoom) || 1));
    const ox = Math.min(50, Math.max(-50, Number(mv.cropOffsetX) || 0));
    const oy = Math.min(50, Math.max(-50, Number(mv.cropOffsetY) || 0));
    const isWide = casterMode === 'none' && !showPoster && !showBanner;
    const targetW = isWide ? 1600 : 840;
    const targetH = isWide ? 900 : 800;
    const targetAR = targetW / targetH;
    const srcAR = 16 / 9;

    const visW = Math.max(5, 100 - cl - cr);
    const visH = Math.max(5, 100 - ct - cb);
    const cx = cl + visW / 2;
    const cy = ct + visH / 2;
    const tx = 50 - cx;
    const ty = 50 - cy;
    const fitScale = Math.min(100 / visW, (srcAR / targetAR) * (100 / visH));
    const totalScale = fitScale * zm;

    const hasCrop = ct > 0 || cr > 0 || cb > 0 || cl > 0 || zm > 1 || ox !== 0 || oy !== 0;
    mvFrame.classList.toggle('has-map-crop', hasCrop);
    mvFrame.style.setProperty('--mv-ct', `${ct}%`);
    mvFrame.style.setProperty('--mv-cr', `${cr}%`);
    mvFrame.style.setProperty('--mv-cb', `${cb}%`);
    mvFrame.style.setProperty('--mv-cl', `${cl}%`);
    mvFrame.style.setProperty('--mv-tx', `${tx.toFixed(3)}%`);
    mvFrame.style.setProperty('--mv-ty', `${ty.toFixed(3)}%`);
    mvFrame.style.setProperty('--mv-scale', `${totalScale.toFixed(4)}`);
    mvFrame.style.setProperty('--mv-ox', `${ox}%`);
    mvFrame.style.setProperty('--mv-oy', `${oy}%`);

    const coordsText = isWide
      ? 'X:160  Y:48  W:1600  H:900'
      : 'X:1030  Y:75  W:840  H:800';
    const mvMeta = mvFrame.querySelector('.sc-live-hole-meta');
    if (mvMeta) {
      mvMeta.textContent = hasCrop
        ? `SNIP ${Math.round(visW)}%×${Math.round(visH)}% · ZOOM ${zm.toFixed(1)}x · ${coordsText}`
        : coordsText;
    }
  }

  // Hydrate left-side no-caster banner(s)
  const bannerBox = wrap.querySelector('.sc-mv-banner');
  const bannerStage = wrap.querySelector('.sc-mv-banner-stage');
  const bannerDots = wrap.querySelector('.sc-mv-banner-dots');
  if (bannerBox && bannerStage && bannerDots) {
    bannerBox.classList.toggle('fit-cover', mv.bannerFit === 'cover');
    const rotateSec = Number.isFinite(Number(mv.bannerRotateSec))
      ? Math.min(60, Math.max(3, Math.round(Number(mv.bannerRotateSec))))
      : 8;
    const bannerSig = `${showBanner ? 1 : 0}|${rotateSec}|${bannerUrls.join('|')}`;
    if (bannerSig !== lastMapViewBannerSig) {
      lastMapViewBannerSig = bannerSig;
      stopMapViewBannerTimer();
      mapViewBannerIdx = 0;
      bannerStage.innerHTML = '';
      bannerDots.innerHTML = '';
      if (showBanner) {
        bannerUrls.forEach((url, idx) => {
          const slide = document.createElement('div');
          slide.className = `sc-mv-banner-slide${idx === 0 ? ' active' : ''}`;
          if (isVideoUrl(url)) {
            const v = document.createElement('video');
            v.src = url;
            v.autoplay = true;
            v.loop = true;
            v.muted = true;
            v.playsInline = true;
            v.preload = 'auto';
            slide.appendChild(v);
            v.play().catch(() => {});
          } else {
            const img = document.createElement('img');
            img.src = url;
            img.alt = '';
            slide.appendChild(img);
          }
          bannerStage.appendChild(slide);
        });
        if (bannerUrls.length > 1) {
          bannerDots.style.display = 'flex';
          bannerUrls.forEach((_, idx) => {
            const dot = document.createElement('span');
            dot.className = `sc-mv-banner-dot${idx === 0 ? ' active' : ''}`;
            bannerDots.appendChild(dot);
          });
          mapViewBannerTimer = setInterval(() => {
            const slides = bannerStage.querySelectorAll('.sc-mv-banner-slide');
            const dots = bannerDots.querySelectorAll('.sc-mv-banner-dot');
            if (slides.length < 2) return;
            mapViewBannerIdx = (mapViewBannerIdx + 1) % slides.length;
            slides.forEach((s, i) => s.classList.toggle('active', i === mapViewBannerIdx));
            dots.forEach((d, i) => d.classList.toggle('active', i === mapViewBannerIdx));
          }, rotateSec * 1000);
        } else {
          bannerDots.style.display = 'none';
        }
      } else {
        bannerDots.style.display = 'none';
      }
    }
  }

  // Keep caster cam preview guides accurate
  const camAMeta = wrap.querySelector('.sc-mv-cam-a .sc-live-hole-meta');
  if (camAMeta) {
    camAMeta.textContent = casterMode === 'duo'
      ? 'X:310  Y:103  W:640  H:360 · Place live OBS source below'
      : (showPoster ? 'X:430  Y:310  W:520  H:294 · Place live OBS source below' : 'X:250  Y:270  W:700  H:394 · Place live OBS source below');
  }
  const camBMeta = wrap.querySelector('.sc-mv-cam-b .sc-live-hole-meta');
  if (camBMeta) {
    camBMeta.textContent = 'X:310  Y:487  W:640  H:360 · Place live OBS source below';
  }

  // Caster name tags
  const tagA = wrap.querySelector('.sc-mv-cam-tag-a');
  const tagB = wrap.querySelector('.sc-mv-cam-tag-b');
  if (tagA) {
    const onlyB = casterMode === 'solo' && !hasRtcA && hasRtcB;
    tagA.textContent = (
      onlyB
        ? (c2.caster2Name || 'CASTER 2')
        : (casterMode === 'duo' ? c2.caster1Name : (c1.casterName || c2.caster1Name)) || 'CASTER 1'
    ).trim();
  }
  if (tagB) tagB.textContent = (c2.caster2Name || 'CASTER 2').trim();

  // 1. Theme art background (image or looping video)
  const bgUrl = h.sanitizeMediaUrl(
    mv.bgUrl
    || globalSlot.background
    || brbSlot.background
    || th.assets?.backgroundUrl
    || ''
  );
  const bgMedia = wrap.querySelector('.sc-mv-bg-media');
  if (bgUrl !== lastMapViewBgSig) {
    lastMapViewBgSig = bgUrl;
    bgMedia.innerHTML = '';
    if (bgUrl) {
      if (isVideoUrl(bgUrl)) {
        const video = document.createElement('video');
        video.src = bgUrl;
        video.autoplay = true;
        video.loop = true;
        video.muted = true;
        video.playsInline = true;
        video.preload = 'auto';
        bgMedia.appendChild(video);
        video.play().catch(() => {});
      } else {
        const img = document.createElement('img');
        img.src = bgUrl;
        img.alt = '';
        bgMedia.appendChild(img);
      }
    }
  }

  const dim = Number.isFinite(Number(mv.dimOpacity)) ? Math.min(0.85, Math.max(0, Number(mv.dimOpacity))) : 0.38;
  wrap.querySelector('.sc-mv-scrim').style.opacity = bgUrl ? String(dim) : '0';

  // 2. Huge faded org name watermark
  const orgName = (mv.orgName || state.tournament?.name || 'LIVEFRAME').trim() || 'LIVEFRAME';
  wrap.querySelector('.sc-mv-watermark').textContent = orgName;

  // 3. Optional left character poster (OFF by default — no posters in map view)
  const charUrl = showPoster ? h.sanitizeMediaUrl(
    mv.characterUrl
    || (Array.isArray(brbSlot.characters) && brbSlot.characters[0])
    || (Array.isArray(globalSlot.characters) && globalSlot.characters[0])
    || th.assets?.characterUrl
    || ''
  ) : '';
  const charEl = wrap.querySelector('.sc-mv-character');
  const charSig = `${showPoster ? 1 : 0}|${charUrl}`;
  if (charSig !== lastMapViewCharSig || !charEl.dataset.hydrated) {
    charEl.dataset.hydrated = '1';
    lastMapViewCharSig = charSig;
    if (showPoster && charUrl) {
      charEl.innerHTML = `<img src="${h.escapeHtml(charUrl)}" data-theme-img="1" alt="" />`;
    } else if (showPoster && h.isPreview) {
      charEl.innerHTML = h.neutralPlaceholderMarkup({ label: 'POSTER PNG' });
    } else {
      charEl.innerHTML = '';
    }
  }

  // Keep chamfered SVG border crisp and unstretched for wide 16:9 (0 casters, no banner, no poster) vs split mode
  const isWideMap = casterMode === 'none' && !showPoster && !showBanner;
  const mvSvg = wrap.querySelector('.sc-mv-frame-svg');
  if (mvSvg && mvSvg.dataset.wide !== (isWideMap ? '1' : '0')) {
    mvSvg.dataset.wide = isWideMap ? '1' : '0';
    if (isWideMap) {
      mvSvg.setAttribute('viewBox', '0 0 1600 900');
      mvSvg.setAttribute('width', '1600');
      mvSvg.setAttribute('height', '900');
      const innerPoly = mvSvg.querySelector('.sc-mv-frame-inner');
      const borderPoly = mvSvg.querySelector('.sc-mv-frame-border');
      const brackets = mvSvg.querySelectorAll('.sc-mv-corner-bracket');
      if (innerPoly) innerPoly.setAttribute('points', '42,10 1558,10 1590,42 1590,858 1558,890 42,890 10,858 10,42');
      if (borderPoly) borderPoly.setAttribute('points', '36,2 1564,2 1598,36 1598,864 1564,898 36,898 2,864 2,36');
      if (brackets[0]) brackets[0].setAttribute('points', '6,118 6,38 38,6 128,6');
      if (brackets[1]) brackets[1].setAttribute('points', '1472,6 1562,6 1594,38 1594,118');
      if (brackets[2]) brackets[2].setAttribute('points', '1594,782 1594,862 1562,894 1472,894');
      if (brackets[3]) brackets[3].setAttribute('points', '128,894 38,894 6,862 6,782');
    } else {
      mvSvg.setAttribute('viewBox', '0 0 840 800');
      mvSvg.setAttribute('width', '840');
      mvSvg.setAttribute('height', '800');
      const innerPoly = mvSvg.querySelector('.sc-mv-frame-inner');
      const borderPoly = mvSvg.querySelector('.sc-mv-frame-border');
      const brackets = mvSvg.querySelectorAll('.sc-mv-corner-bracket');
      if (innerPoly) innerPoly.setAttribute('points', '42,10 798,10 830,42 830,758 798,790 42,790 10,758 10,42');
      if (borderPoly) borderPoly.setAttribute('points', '36,2 804,2 838,36 838,764 804,798 36,798 2,764 2,36');
      if (brackets[0]) brackets[0].setAttribute('points', '6,118 6,38 38,6 128,6');
      if (brackets[1]) brackets[1].setAttribute('points', '712,6 802,6 834,38 834,118');
      if (brackets[2]) brackets[2].setAttribute('points', '834,682 834,762 802,794 712,794');
      if (brackets[3]) brackets[3].setAttribute('points', '128,794 38,794 6,762 6,682');
    }
  }

  // Keep preview alignment guide accurate for wide 16:9 (0 casters, no poster) vs split mode
  const mvGuideMeta = wrap.querySelector('.sc-mv-frame .sc-live-hole-meta');
  if (mvGuideMeta) {
    mvGuideMeta.textContent = isWideMap
      ? 'X:160  Y:48  W:1600  H:900 · Place live OBS source below'
      : 'X:1030  Y:75  W:840  H:800 · Place live OBS source below';
  }

  // 4. Big accent editable title below capture window
  const titleText = (mv.title || 'MAP VIEW').trim() || 'MAP VIEW';
  wrap.querySelector('.sc-mv-title').textContent = titleText;
  const subText = (mv.subtitle || '').trim();
  const subEl = wrap.querySelector('.sc-mv-subtitle');
  subEl.textContent = subText;
  subEl.style.display = subText ? '' : 'none';

  rtcLive?.syncMounts?.();
}

registerScene('mapview', renderMapViewScene);

let lastSlotListBgSig = '';
let lastSlotListCharSig = '';
let lastSlotListLogoSig = '';
let lastSlotListTeamsSig = '';
let lastSlotListRevealSeq = null;
let lastSlotListRevealedCount = null;

function buildSlotListItemMarkup(slotNum, team, h) {
  const numStr = String(slotNum).padStart(2, '0');
  const name = team ? (team.name || team.tag || `TEAM ${numStr}`) : 'TBD';
  const tag = team ? (team.tag || '') : '';
  const color = team?.color || 'var(--th-accent)';
  const badge = team ? h.teamBadgeMarkup(team, 30) : `<span class="sc-sl-tbd-dot" aria-hidden="true"></span>`;
  return `
    <div class="sc-sl-slot-shell" data-sl-slot="${slotNum}">
      <div class="sc-sl-slot-ghost" aria-hidden="true">
        <span class="sc-sl-ghost-num">${numStr}</span>
        <span class="sc-sl-ghost-bar"></span>
      </div>
      <div class="sc-sl-slot" style="--slot-team-color:${h.escapeHtml(color)}">
        <div class="sc-sl-num">${numStr}</div>
        <div class="sc-sl-namebar">
          <div class="sc-sl-badge">${badge}</div>
          <div class="sc-sl-team-text">
            <div class="sc-sl-team-name ${team ? '' : 'is-tbd'}">${h.escapeHtml(name)}</div>
            ${tag && tag.toUpperCase() !== name.toUpperCase() ? `<div class="sc-sl-team-tag">${h.escapeHtml(tag)}</div>` : ''}
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderSlotListScene(root, state, h) {
  const th = state.theme || {};
  const sl = state.scenes?.slotlist || {};
  const globalSlot = th.sceneSlots?.global || {};
  const brbSlot = th.sceneSlots?.brb || {};
  const socials = th.branding?.socials || {};

  let wrap = root.querySelector('.sc-slotlist');
  const justCreated = !wrap;
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.className = 'sc-slotlist';
    wrap.innerHTML = `
      <!-- Theme art background punched cleanly around the transparent webcam hole (x=235, y=330, w=530, h=500) -->
      <div class="sc-sl-bg-shell">
        <div class="sc-sl-bg-media"></div>
        <div class="sc-sl-scrim"></div>
      </div>

      <!-- LEFT COLUMN: Large org name in accent color, transparent webcam hole, hexagonal name plate, IG handle -->
      <div class="sc-sl-left-org">
        <div class="sc-sl-org-eyebrow"></div>
        <div class="sc-sl-org-name"></div>
      </div>

      <div class="sc-sl-cam-frame obs-hole" aria-hidden="true">
        <div class="rtc-slot-mount rtc-clip-sl" data-rtc-slot="casterA"></div>
        <svg class="sc-sl-cam-svg" viewBox="0 0 530 500" width="530" height="500" preserveAspectRatio="none">
          <polygon class="sc-sl-cam-inner"
            points="34,9 496,9 521,34 521,466 496,491 34,491 9,466 9,34" />
          <polygon class="sc-sl-cam-border"
            points="30,2 500,2 528,30 528,470 500,498 30,498 2,470 2,30" />
          <polyline class="sc-sl-cam-bracket" points="6,92 6,32 32,6 96,6" />
          <polyline class="sc-sl-cam-bracket" points="434,6 498,6 524,32 524,92" />
          <polyline class="sc-sl-cam-bracket" points="524,408 524,468 498,494 434,494" />
          <polyline class="sc-sl-cam-bracket" points="96,494 32,494 6,468 6,408" />
        </svg>
        ${h.liveHoleGuideMarkup('LIVE HOST WEBCAM', 'X:235  Y:330  W:530  H:500')}
      </div>

      <div class="sc-sl-hex-wrap">
        <div class="sc-sl-hex-outer">
          <div class="sc-sl-hex-inner">
            <span class="sc-sl-caster-name"></span>
          </div>
        </div>
      </div>

      <div class="sc-sl-left-ig"></div>

      <!-- RIGHT COLUMN: "SLOT LIST" title + theme-bordered poster -->
      <div class="sc-sl-right-title">
        <span class="sc-sl-title-line left" aria-hidden="true"></span>
        <h1 class="sc-sl-title"></h1>
        <span class="sc-sl-title-line right" aria-hidden="true"></span>
      </div>

      <section class="sc-sl-poster">
        <div class="sc-sl-poster-inner">
          <!-- Atmospheric poster character art -->
          <div class="sc-sl-poster-char" aria-hidden="true"></div>

          <!-- Poster header: org logo + SLOT LIST badge -->
          <header class="sc-sl-poster-head">
            <div class="sc-sl-poster-logo"></div>
            <div class="sc-sl-poster-meta">
              <div class="sc-sl-badge-pill"></div>
              <div class="sc-sl-poster-sub"></div>
            </div>
          </header>

          <!-- 12 Slots in two columns (1-6, 7-12) -->
          <div class="sc-sl-grid">
            <div class="sc-sl-col" data-sl-col="left"></div>
            <div class="sc-sl-col" data-sl-col="right"></div>
          </div>

          <!-- Poster footer: handle and contact number -->
          <footer class="sc-sl-poster-foot">
            <div class="sc-sl-foot-item sc-sl-foot-handle"></div>
            <div class="sc-sl-foot-divider" aria-hidden="true"></div>
            <div class="sc-sl-foot-item sc-sl-foot-contact"></div>
          </footer>
        </div>
      </section>
    `;
    root.innerHTML = '';
    root.appendChild(wrap);
    lastSlotListBgSig = '';
    lastSlotListCharSig = '';
    lastSlotListLogoSig = '';
    lastSlotListTeamsSig = '';
    lastSlotListRevealSeq = null;
    lastSlotListRevealedCount = null;
  }

  // 1. Background art (image or looping video)
  const bgUrl = h.sanitizeMediaUrl(
    sl.bgUrl
    || globalSlot.background
    || brbSlot.background
    || th.assets?.backgroundUrl
    || ''
  );
  const bgMedia = wrap.querySelector('.sc-sl-bg-media');
  if (bgUrl !== lastSlotListBgSig) {
    lastSlotListBgSig = bgUrl;
    bgMedia.innerHTML = '';
    if (bgUrl) {
      if (isVideoUrl(bgUrl)) {
        const video = document.createElement('video');
        video.src = bgUrl;
        video.autoplay = true;
        video.loop = true;
        video.muted = true;
        video.playsInline = true;
        video.preload = 'auto';
        bgMedia.appendChild(video);
        video.play().catch(() => {});
      } else {
        const img = document.createElement('img');
        img.src = bgUrl;
        img.alt = '';
        bgMedia.appendChild(img);
      }
    }
  }
  const dim = Number.isFinite(Number(sl.dimOpacity)) ? Math.min(0.85, Math.max(0, Number(sl.dimOpacity))) : 0.42;
  wrap.querySelector('.sc-sl-scrim').style.opacity = bgUrl ? String(dim) : '0';

  // 2. Left org name large in accent color
  const orgName = (sl.orgName || state.tournament?.name || 'LIVEFRAME ESPORTS').trim() || 'LIVEFRAME ESPORTS';
  const eyebrow = (sl.eyebrow || state.tournament?.stage || '').trim();
  const orgEyebrowEl = wrap.querySelector('.sc-sl-org-eyebrow');
  orgEyebrowEl.textContent = eyebrow;
  orgEyebrowEl.style.display = eyebrow ? '' : 'none';
  const orgNameEl = wrap.querySelector('.sc-sl-org-name');
  orgNameEl.textContent = orgName;
  orgNameEl.classList.toggle('is-long', orgName.length > 16);
  orgNameEl.classList.toggle('is-xlong', orgName.length > 26);

  // 3. Left hexagonal name plate & IG handle
  wrap.querySelector('.sc-sl-caster-name').textContent = (sl.casterName || 'HOST NAME').trim() || 'HOST NAME';
  const igIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2" width="20" height="20" rx="5"/><circle cx="12" cy="12" r="4"/><circle cx="17.5" cy="6.5" r="1" fill="currentColor" stroke="none"/></svg>';
  const phoneIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg>';

  const leftIg = (sl.instagram || socials.instagram || '').trim();
  const leftIgEl = wrap.querySelector('.sc-sl-left-ig');
  leftIgEl.innerHTML = leftIg ? `${igIcon}<span>${h.escapeHtml(leftIg)}</span>` : '';
  leftIgEl.style.display = leftIg ? '' : 'none';

  // 4. Right title ("SLOT LIST" with last word highlighted in accent color)
  const rawTitle = (sl.title || 'SLOT LIST').trim() || 'SLOT LIST';
  const titleWords = rawTitle.split(/\s+/);
  const titleHtml = titleWords.length > 1
    ? `${h.escapeHtml(titleWords.slice(0, -1).join(' '))} <span class="accent">${h.escapeHtml(titleWords[titleWords.length - 1])}</span>`
    : `<span class="accent">${h.escapeHtml(rawTitle)}</span>`;
  wrap.querySelector('.sc-sl-title').innerHTML = titleHtml;

  // 5. Poster character art, org logo, badge & subtitle
  const charUrl = h.sanitizeMediaUrl(
    sl.characterUrl
    || (Array.isArray(brbSlot.characters) && brbSlot.characters[0])
    || (Array.isArray(globalSlot.characters) && globalSlot.characters[0])
    || th.assets?.characterUrl
    || ''
  );
  if (charUrl !== lastSlotListCharSig) {
    lastSlotListCharSig = charUrl;
    const charEl = wrap.querySelector('.sc-sl-poster-char');
    charEl.innerHTML = charUrl ? `<img src="${h.escapeHtml(charUrl)}" data-theme-img="1" alt="" />` : '';
  }

  const logoUrl = h.sanitizeMediaUrl(
    sl.logoUrl
    || state.media?.officialLogoUrl
    || th.branding?.orgLogo
    || th.assets?.logoUrl
    || state.tournament?.logoUrl
    || ''
  );
  const slLogoEl = wrap.querySelector('.sc-sl-poster-logo');
  if (logoUrl !== lastSlotListLogoSig || !slLogoEl.dataset.hydrated) {
    slLogoEl.dataset.hydrated = '1';
    lastSlotListLogoSig = logoUrl;
    slLogoEl.innerHTML = logoUrl
      ? `<img src="${h.escapeHtml(logoUrl)}" data-theme-img="1" alt="" />`
      : (h.isPreview ? h.neutralPlaceholderMarkup({ label: 'LOGO' }) : '');
    slLogoEl.style.display = logoUrl || h.isPreview ? '' : 'none';
  }

  wrap.querySelector('.sc-sl-badge-pill').textContent = (sl.posterBadge || 'SLOT LIST').trim() || 'SLOT LIST';
  const matchNum = String(state.match?.number || 1).padStart(2, '0');
  const posterSub = (sl.posterSubtitle || `${state.match?.map || 'BERMUDA'} • MATCH ${matchNum}`).trim();
  wrap.querySelector('.sc-sl-poster-sub').textContent = posterSub;

  // 6. Populate 12 slots in two columns (1-6, 7-12) from existing teams data
  const bySlot = new Map();
  for (const t of state.teams || []) {
    const s = Number(t?.slot) || 0;
    if (s >= 1 && s <= 12) bySlot.set(s, t);
  }
  const slotsData = Array.from({ length: 12 }, (_, i) => bySlot.get(i + 1) || (state.teams || [])[i] || null);
  const teamsSig = JSON.stringify(slotsData.map((t) => (t ? [t.id, t.slot, t.name, t.tag, t.color, t.logoUrl] : null)));

  const revealedCount = Math.round(Math.min(12, Math.max(0, Number.isFinite(Number(sl.revealedCount)) ? Number(sl.revealedCount) : 12)));
  const revealFrom = Math.round(Math.min(12, Math.max(0, Number.isFinite(Number(sl.revealFrom)) ? Number(sl.revealFrom) : 0)));
  const revealSeq = Number.isFinite(Number(sl.revealSeq)) ? Number(sl.revealSeq) : 1;

  const teamsChanged = teamsSig !== lastSlotListTeamsSig;
  if (teamsChanged) {
    lastSlotListTeamsSig = teamsSig;
    const leftCol = wrap.querySelector('[data-sl-col="left"]');
    const rightCol = wrap.querySelector('[data-sl-col="right"]');
    leftCol.innerHTML = slotsData.slice(0, 6).map((t, i) => buildSlotListItemMarkup(i + 1, t, h)).join('');
    rightCol.innerHTML = slotsData.slice(6, 12).map((t, i) => buildSlotListItemMarkup(i + 7, t, h)).join('');
  }

  // Apply flip-in reveal cleanly without re-animating unrelated text edits
  const revealChanged = justCreated || teamsChanged || revealSeq !== lastSlotListRevealSeq || revealedCount !== lastSlotListRevealedCount;
  if (revealChanged) {
    const isInitialMount = lastSlotListRevealSeq === null;
    const effectiveFrom = (isInitialMount || revealedCount === 0) ? 0 : (revealSeq !== lastSlotListRevealSeq ? revealFrom : Math.min(revealedCount, lastSlotListRevealedCount ?? 0));
    const slotNodes = wrap.querySelectorAll('[data-sl-slot]');
    slotNodes.forEach((shell, idx) => {
      const card = shell.querySelector('.sc-sl-slot');
      if (!card) return;
      if (idx < revealedCount) {
        if (!teamsChanged && !isInitialMount && idx < effectiveFrom && card.classList.contains('is-revealed')) {
          // Already revealed earlier — keep steady
          card.style.animationDelay = '';
          card.classList.remove('is-flipping');
          card.classList.add('is-revealed', 'is-static');
        } else if (teamsChanged && !isInitialMount && revealSeq === lastSlotListRevealSeq) {
          // Team name edited while shown — keep steady
          card.style.animationDelay = '';
          card.classList.remove('is-flipping');
          card.classList.add('is-revealed', 'is-static');
        } else {
          // Flip in staggered 0.25s apart!
          const delayIdx = Math.max(0, idx - effectiveFrom);
          card.classList.remove('is-flipping', 'is-static', 'is-revealed');
          card.style.animationDelay = `${(delayIdx * 0.25).toFixed(2)}s`;
          // Force reflow so repeat Reveal All replays crisply
          void card.offsetWidth;
          card.classList.add('is-revealed', 'is-flipping');
        }
      } else {
        card.style.animationDelay = '';
        card.classList.remove('is-revealed', 'is-flipping', 'is-static');
      }
    });
    lastSlotListRevealSeq = revealSeq;
    lastSlotListRevealedCount = revealedCount;
  }

  // 7. Poster footer: handle and contact number
  const footHandle = (sl.footerHandle || leftIg || socials.instagram || '').trim();
  const footContact = (sl.contactNumber || '').trim();
  const handleEl = wrap.querySelector('.sc-sl-foot-handle');
  const contactEl = wrap.querySelector('.sc-sl-foot-contact');
  const dividerEl = wrap.querySelector('.sc-sl-foot-divider');

  handleEl.innerHTML = footHandle ? `${igIcon}<span>${h.escapeHtml(footHandle)}</span>` : '';
  handleEl.style.display = footHandle ? '' : 'none';
  contactEl.innerHTML = footContact ? `${phoneIcon}<span>${h.escapeHtml(footContact)}</span>` : '';
  contactEl.style.display = footContact ? '' : 'none';
  dividerEl.style.display = (footHandle && footContact) ? '' : 'none';
}

registerScene('slotlist', renderSlotListScene);

function renderCustomScene(state) {
  const activeMode = SCENE_REGISTRY.has(MODE)
    ? MODE
    : (MODE === 'master' ? String(state?.overlay?.activeScene || '').toLowerCase() : '');

  // Hide and pause any other mounted custom scene layers so cameras/CPU stay clean
  stage.querySelectorAll('.scene-layer').forEach((layerNode) => {
    const keep = activeMode && SCENE_REGISTRY.has(activeMode) && layerNode.id === `layer-scene-${activeMode}`;
    if (!keep) {
      layerNode.classList.remove('visible');
      pauseLayerVideos(layerNode);
    }
  });

  if (!activeMode || !SCENE_REGISTRY.has(activeMode)) return false;
  const renderer = SCENE_REGISTRY.get(activeMode);
  const layerId = `layer-scene-${activeMode}`;
  let node = document.getElementById(layerId);
  if (!node) {
    node = document.createElement('div');
    node.id = layerId;
    node.className = 'ov-layer scene-layer visible';
    stage.appendChild(node);
  } else {
    node.classList.add('visible');
  }
  renderer(node, { ...state, theme: resolveEffectiveTheme(state) }, {
    isPreview: IS_PREVIEW,
    liveHoleGuideMarkup,
    escapeHtml,
    sanitizeMediaUrl,
    neutralPlaceholderMarkup,
    themeMediaMarkup,
    themeImageMarkup,
    teamBadgeMarkup,
    formatClock,
    computeZoneTimeRemaining,
    computeBrbRemaining,
    getAliveSummary,
    sortTeamsForHUD,
    computeOverallStandings,
    computeCurrentMatchStandings,
    getMatchTeamStats,
    resolveMVP,
  });
  wireImageFallbacks(node);
  return true;
}

function renderAll(state) {
  const normalized = ensureStateDefaults(state);
  if (!normalized) return;
  currentState = normalized;
  applyThemeVars(normalized);
  if (renderCustomScene(normalized)) {
    if ((MODE === 'live' ? normalized.overlay?.activeScene : MODE) !== 'mapview') {
      stopMapViewBannerTimer();
    }
    Object.values(el).forEach((node) => {
      setVisible(node, false);
      pauseLayerVideos(node);
    });
    clearAlerts();
    if (rtcLive) rtcLive.syncMounts();
    return;
  }
  stopMapViewBannerTimer();
  renderTopBar(normalized);
  renderTopTeamsStrip(normalized);
  renderSideBoard(normalized);
  renderFacecam(normalized);
  renderSpectateCard(normalized);
  renderScrimsTable(normalized);
  renderScrimsBrandBoard(normalized);
  renderClashSquad(normalized);
  renderHeadToHead(normalized);
  renderLowerThird(normalized);
  renderMapBadge(normalized);
  renderTicker(normalized);
  renderStandings(normalized);
  renderMVP(normalized);
  renderBooyah(normalized);
  renderBRB(normalized);
  renderBanner(normalized);
  wireImageFallbacks(stage);
  if (rtcLive) rtcLive.syncMounts();
}

const elimBannerQueue = [];
let elimBannerActive = false;
let elimBannerTimer = null;

function drainElimBannerQueue() {
  if (elimBannerActive || !elimBannerQueue.length || !el.elimBanner) return;
  const alert = elimBannerQueue.shift();
  elimBannerActive = true;

  const ebCfg = currentState?.overlay?.elimBanner || {};
  const ebPos = ebCfg.position === 'bottom-center' ? 'bottom-center' : 'top-center';
  const ebScale = Math.min(1.25, Math.max(0.55, Number(ebCfg.scale) || 0.85));
  const ebOffsetY = Math.round(Math.min(180, Math.max(0, Number(ebCfg.offsetY) ?? 16)));
  const isBottom = ebPos === 'bottom-center';

  el.elimBanner.classList.toggle('is-bottom', isBottom);
  if (isBottom) {
    const tickerOn = currentState && shouldShowLayer('ticker', currentState);
    const tkH = Math.round(Math.min(96, Math.max(30, Number(currentState?.overlay?.ticker?.height) || 44)));
    el.elimBanner.style.top = 'auto';
    el.elimBanner.style.bottom = tickerOn ? `${tkH + ebOffsetY}px` : `${Math.max(16, ebOffsetY)}px`;
  } else {
    const topBarOn = currentState && shouldShowLayer('topBar', currentState) && !(MODE === 'master' && currentState?.tournament?.mode === 'CS' && currentState?.overlay?.layers?.clashSquad);
    const tbLayout = getTopBarLayout(currentState);
    const stripActive = currentState && computeTopTeamsStripState(currentState).show;
    const ttCfg = currentState?.overlay?.topTeamsStrip || {};
    const ttScale = Math.min(1.3, Math.max(0.7, Number(ttCfg.scale) || 1));
    const ttBannerExtra = (stripActive && ttCfg.bannerEnabled && ttCfg.bannerPosition !== 'behind' && (ttCfg.bannerUrl || (ttCfg.bannerText || '').trim()))
      ? Math.round(Math.min(120, Math.max(28, Number(ttCfg.bannerHeight) || 46))) + 10
      : 0;
    const tbBottom = (topBarOn && tbLayout.isNearTop) ? tbLayout.bottom : 0;
    const stripTop = (topBarOn && tbLayout.isNearTop) ? (tbBottom + Math.min(Number(ttCfg.topOffset) || 24, 48)) : (Number(ttCfg.topOffset) || 24);
    const baseTop = stripActive
      ? stripTop + Math.round(((ttCfg.style === 'winrate' ? 108 : 92) + ttBannerExtra) * ttScale) + ebOffsetY
      : (tbBottom > 0 ? tbBottom + ebOffsetY : Math.max(18, ebOffsetY));
    el.elimBanner.style.top = `${baseTop}px`;
    el.elimBanner.style.bottom = 'auto';
  }

  const matchedTeam = alert.teamId && Array.isArray(currentState?.teams)
    ? currentState.teams.find((t) => t.id === alert.teamId)
    : null;
  const teamName = (alert.teamName || matchedTeam?.name || alert.title?.replace(/\s*ELIMINATED$/i, '') || 'TEAM').trim();
  const teamTag = (matchedTeam?.tag || teamName.slice(0, 4)).toUpperCase();
  const teamLogo = sanitizeMediaUrl(alert.teamLogo || matchedTeam?.logoUrl || '');
  const accentColor = (typeof matchedTeam?.color === 'string' && /^#[0-9a-f]{6}$/i.test(matchedTeam.color.trim()))
    ? matchedTeam.color.trim()
    : '#df8532';

  const rawPlace = Number(alert.placement) || Number(matchedTeam?.placement) || Number(String(alert.teamTag || '').replace(/\D+/g, '')) || 0;
  const posText = rawPlace > 0 ? `#${String(rawPlace).padStart(2, '0')}` : 'OUT';
  const posPts = Number.isFinite(Number(alert.posPts))
    ? Number(alert.posPts)
    : getPlacementPoints(rawPlace, currentState?.tournament);
  const elims = Number.isFinite(Number(alert.elims))
    ? Number(alert.elims)
    : (matchedTeam ? getTeamKills(matchedTeam) : 0);
  const duration = Math.min(Math.max(Number(alert.durationMs) || 5000, 1800), 10000);

  // Squad group photo takes priority; otherwise render individual player portraits in a centered line-up
  const groupPhoto = sanitizeMediaUrl(alert.teamPhoto || matchedTeam?.photoUrl || '');
  const playerPhotos = Array.isArray(alert.playerPhotos) && alert.playerPhotos.length
    ? alert.playerPhotos.map((u) => sanitizeMediaUrl(u)).filter(Boolean)
    : (matchedTeam?.players || []).map((p) => sanitizeMediaUrl(p?.logoUrl || '')).filter(Boolean);

  let mediaHtml = '';
  if (groupPhoto) {
    mediaHtml = `
      <div class="elim-spot-media">
        <img class="elim-spot-group-img" src="${escapeHtml(groupPhoto)}" alt="" />
      </div>
    `;
  } else if (playerPhotos.length > 0) {
    const shown = playerPhotos.slice(0, 5);
    const centerIdx = Math.floor(shown.length / 2);
    const itemsHtml = shown.map((url, idx) => {
      const dist = Math.abs(idx - centerIdx);
      const cls = dist === 0 ? 'is-center' : (dist === 1 ? 'is-mid' : 'is-outer');
      return `<div class="elim-spot-player ${cls}"><img src="${escapeHtml(url)}" alt="" /></div>`;
    }).join('');
    mediaHtml = `
      <div class="elim-spot-media">
        <div class="elim-spot-lineup">${itemsHtml}</div>
      </div>
    `;
  }

  const shieldInner = teamLogo
    ? `<img src="${escapeHtml(teamLogo)}" alt="" />`
    : `<span class="elim-spot-shield-fallback">${escapeHtml(teamTag)}</span>`;

  const banner = document.createElement('div');
  banner.className = 'elim-spot';
  banner.style.setProperty('--elim-dur', `${duration}ms`);
  banner.style.setProperty('--elim-accent', accentColor);
  banner.style.setProperty('--elim-scale', String(ebScale));
  banner.innerHTML = `
    ${mediaHtml}
    <div class="elim-spot-bar-wrap">
      <div class="elim-spot-shield">${shieldInner}</div>
      <div class="elim-spot-bar">
        <div class="elim-spot-kicker">ELIMINATED</div>
        <div class="elim-spot-stats">
          <div class="elim-spot-stat">
            <span class="elim-spot-num is-pos">${escapeHtml(posText)}</span>
            <span class="elim-spot-lbl">POS</span>
          </div>
          <span class="elim-spot-sep" aria-hidden="true"></span>
          <div class="elim-spot-stat">
            <span class="elim-spot-num is-pts">${String(posPts).padStart(2, '0')}</span>
            <span class="elim-spot-lbl">PTS</span>
          </div>
          <span class="elim-spot-sep" aria-hidden="true"></span>
          <div class="elim-spot-stat">
            <span class="elim-spot-num">${String(elims).padStart(2, '0')}</span>
            <span class="elim-spot-lbl">ELIMS</span>
          </div>
        </div>
        <div class="elim-spot-team">${escapeHtml(teamName)}</div>
        <div class="elim-spot-timer"></div>
      </div>
    </div>
  `;
  el.elimBanner.innerHTML = '';
  el.elimBanner.appendChild(banner);
  el.elimBanner.classList.add('visible');

  elimBannerTimer = setTimeout(() => {
    banner.classList.add('exiting');
    setTimeout(() => {
      el.elimBanner.classList.remove('visible');
      el.elimBanner.innerHTML = '';
      elimBannerActive = false;
      elimBannerTimer = null;
      drainElimBannerQueue();
    }, 340);
  }, duration);
}

// Transient Animated Kill / Wipe / Booyah Alerts
function showAlert(alert) {
  if (!currentState || !shouldShowLayer('killFeed', currentState)) return;
  const kind = alert.kind || 'kill';

  // Route full team eliminations to the top-of-screen banner
  if (kind === 'wiped') {
    elimBannerQueue.push(alert);
    drainElimBannerQueue();
    return;
  }

  positionAlertsBelowSideBoard(currentState);
  const card = document.createElement('div');
  card.className = `alert-card kind-${escapeHtml(kind)}`;
  card.style.setProperty('--al-color', alert.teamColor || '#ffaa00');

  const badgeText = alert.teamTag || (kind === 'knock' ? 'KNK' : kind === 'booyah' ? 'WIN' : 'KILL');
  card.innerHTML = `
    <div class="alert-badge">${escapeHtml(badgeText)}</div>
    <div class="alert-body">
      <div class="alert-title">${escapeHtml(alert.title || 'ELIMINATION')}</div>
      ${alert.subtitle ? `<div class="alert-subtitle">${escapeHtml(alert.subtitle)}</div>` : ''}
    </div>
  `;

  el.alerts.prepend(card);

  // Keep max 2 compact stacked alerts cleanly below the teams & points board
  while (el.alerts.children.length > 2) {
    el.alerts.lastElementChild.remove();
  }

  const duration = Math.min(Math.max(Number(alert.durationMs) || 4200, 1500), 12000);
  const timer = setTimeout(() => {
    card.classList.add('exiting');
    setTimeout(() => card.remove(), 340);
    activeAlertTimers.delete(alert.id);
  }, duration);
  activeAlertTimers.set(alert.id, timer);
}

function clearAlerts() {
  for (const t of activeAlertTimers.values()) clearTimeout(t);
  activeAlertTimers.clear();
  el.alerts.innerHTML = '';
  elimBannerQueue.length = 0;
  if (elimBannerTimer) {
    clearTimeout(elimBannerTimer);
    elimBannerTimer = null;
  }
  elimBannerActive = false;
  if (el.elimBanner) {
    el.elimBanner.classList.remove('visible');
    el.elimBanner.innerHTML = '';
  }
}

// Smooth 1s local clock ticks so zone & BRB timers count down effortlessly inside OBS
setInterval(() => {
  if (!currentState) return;
  const zoneEl = document.getElementById('live-zone-clock');
  if (zoneEl) zoneEl.textContent = formatClock(computeMatchElapsed(currentState.match));
  const brbEl = document.getElementById('live-brb-clock');
  if (brbEl) brbEl.textContent = formatClock(computeBrbRemaining(currentState.overlay?.brb));
  const bnEl = document.getElementById('live-banner-clock');
  if (bnEl) bnEl.textContent = formatClock(computeBrbRemaining(currentState.overlay?.brb));
  updateStartingClockDom(currentState.scenes?.starting);
}, 500);

// Connect WebSocket sync client
const sync = new StudioSyncClient({
  role: IS_PREVIEW ? 'preview' : 'overlay',
  mode: MODE,
});
rtcLive = initRtcLiveOverlay(sync, {
  isPreview: IS_PREVIEW,
  mode: MODE,
  getGreenScreenConfig: () => ({
    enabled: Boolean(currentState?.overlay?.casterGreenScreen),
    color: currentState?.overlay?.casterGreenScreenColor || '#00b140',
  }),
});

const cached = sync.loadCachedState();
if (cached) {
  const norm = ensureStateDefaults(cached);
  if (norm) {
    lastQueuedSceneSig = computeSceneSignature(norm);
    lastQueuedState = norm;
    renderAll(norm);
  }
}

function handleIncomingState(state, { sourceId = '', transition = false } = {}) {
  const normalized = ensureStateDefaults(state);
  if (!normalized) return;

  const nextSig = computeSceneSignature(normalized);
  const isInitial = !hasHydratedState || sourceId === 'init';

  // Always hydrate first load immediately with no stinger
  if (isInitial) {
    hasHydratedState = true;
    lastQueuedSceneSig = nextSig;
    lastQueuedState = normalized;
    renderAll(normalized);
    return;
  }

  const sceneChanged = nextSig !== lastQueuedSceneSig;
  const shouldPlayStinger = Boolean(transition) || sceneChanged;

  if (shouldPlayStinger) {
    // Capture a clean snapshot so rapid repeat scene clicks queue in exact order
    const snapshot = JSON.parse(JSON.stringify(normalized));
    lastQueuedSceneSig = nextSig;
    lastQueuedState = snapshot;
    sceneTransition.run(() => {
      renderAll(snapshot);
    }, {
      logoUrl: resolveOfficialLogo(snapshot),
    });
    return;
  }

  // Non-scene live data edit (kills, clock, ticker, theme)
  lastQueuedState = normalized;
  if (sceneTransition.isBusy()) {
    // Keep non-scene data fresh without prematurely flipping scene layers mid-wipe
    currentState = normalized;
    applyThemeVars(normalized);
    return;
  }
  renderAll(normalized);
}

sync.on('state', ({ state, sourceId, transition }) => {
  handleIncomingState(state, { sourceId, transition });
});
sync.on('transition', (meta) => {
  const snapshot = lastQueuedState ? JSON.parse(JSON.stringify(lastQueuedState)) : (currentState ? JSON.parse(JSON.stringify(currentState)) : null);
  sceneTransition.run(() => {
    if (snapshot) renderAll(snapshot);
  }, {
    logoUrl: meta?.logoUrl || (snapshot ? resolveOfficialLogo(snapshot) : ''),
  });
});
sync.on('alert', (alert) => showAlert(alert));
sync.on('clearAlerts', () => clearAlerts());

// Auto-switch Map View, Points Table (0/1/2 casters), and Gameplay Facecam (1/2 casters) when live casters join or leave
document.addEventListener('lf-rtc-slots', () => {
  if (!currentState) return;
  if (currentState.overlay?.activeScene === 'mapview' || MODE === 'mapview') {
    renderCustomScene(currentState);
    rtcLive?.syncMounts?.();
  } else {
    renderFacecam(currentState);
    if (shouldShowLayer('standings', currentState)) {
      renderStandings(currentState);
    }
    rtcLive?.syncMounts?.();
  }
});

// Same-origin live theme preview from /operator (works in Staged mode without touching OBS)
window.addEventListener('message', (ev) => {
  if (ev.origin !== window.location.origin) return;
  const msg = ev.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'preview_theme' && msg.theme && typeof msg.theme === 'object') {
    previewThemeOverride = msg.theme;
    if (currentState) renderAll(currentState);
  } else if (msg.type === 'clear_preview_theme') {
    previewThemeOverride = null;
    if (currentState) renderAll(currentState);
  }
});
