// Quill Free Fire Tournament Operator Control Studio
// Manages draft/staged vs instant live WebSocket syncing, 12-team scoring, alerts, graphics, & OBS v5 control

import { StudioSyncClient } from './ws-client.js';
import { OBSClient } from './obs-client.js';
import { animateTitleSwap } from './fx.js';
import {
  MAPS,
  ZONE_PHASES,
  THEME_SCENE_SLOTS,
  createDefaultTheme,
  generateThemeId,
  normalizeTheme,
  syncActiveThemeSnapshot,
  ensureStateDefaults,
  isVideoUrl,
  sanitizeMediaUrl,
  getAliveSummary,
  getMatchTeamStats,
  getPlacementPoints,
  computeOverallStandings,
  computeCurrentMatchStandings,
  resolveMVP,
  formatClock,
  escapeHtml,
  teamBadgeMarkup,
} from './shared.js';

// Extensible custom scene entries shown automatically in OBS & Links:
// { mode: 'intermission', name: 'Intermission', desc: '1920x1080 themed scene' }
const CUSTOM_SCENES = [
  { mode: 'starting', name: 'Starting Soon Scene (Character + Countdown)', desc: '1920x1080 scene with drifting background, floating PNG character, slide-in heading, y=915 bottom bar & org ticker.' },
  { mode: 'caster', name: 'Solo Caster Desk (Webcam Frame)', desc: '1920x1080 transparent webcam hole frame with animated light streaks, side scenery art, name plate & socials footer.' },
  { mode: 'caster2', name: 'Duo Caster Desk (Dual Webcam Frames)', desc: 'Two equal transparent webcam holes with center org divider, individual name plates/handles, topic strip & shared footer.' },
  { mode: 'mapview', name: 'Map View Scene (Capture Window)', desc: '1920x1080 scene with faded org name watermark, floating character PNG, transparent cut-corner capture window & rising MAP VIEW title.' },
  { mode: 'slotlist', name: 'Slot List Scene (Webcam + 12-Slot Reveal)', desc: '1920x1080 scene with large accent org name, transparent webcam hole, hexagonal nameplate, 2-column 12-team poster filled from live teams & staggered flip reveal.' },
];

let selectedThemeId = null;
let selectedThemeSceneSlot = 'global';
let previewThemeId = null;
let pendingDeleteThemeId = null;
let pendingDeleteTimer = null;
let pendingDeleteBannerId = null;
let pendingDeleteBannerTimer = null;
let pendingResetAction = null;
let pendingResetTimer = null;

function clearPendingReset() {
  pendingResetAction = null;
  if (pendingResetTimer) {
    clearTimeout(pendingResetTimer);
    pendingResetTimer = null;
  }
}

function armPendingReset(key, rerenderFn, message) {
  pendingResetAction = key;
  if (pendingResetTimer) clearTimeout(pendingResetTimer);
  pendingResetTimer = setTimeout(() => {
    pendingResetAction = null;
    pendingResetTimer = null;
    rerenderFn();
  }, 5000);
  rerenderFn();
  if (message) toast(message, 'info');
}

async function runTeamReset(mode, opts = {}) {
  try {
    const res = await fetch('/api/reset-teams', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, ...opts }),
    });
    const data = await res.json();
    if (!data.ok) {
      toast(data.error || 'Failed to reset teams', 'err');
      return false;
    }
    clearPendingReset();
    return true;
  } catch {
    toast('Failed to reach server for reset', 'err');
    return false;
  }
}

function advanceSpectateToNextAlive(fromTeamId = null, { onlyIfCurrent = false, forceEnable = false } = {}) {
  if (!workState?.overlay || !Array.isArray(workState.teams) || !workState.teams.length) return null;
  const ov = workState.overlay;
  if (!ov.spectateCard) ov.spectateCard = {};
  const spc = ov.spectateCard;
  const curId = spc.teamId || workState.teams[0].id;
  if (onlyIfCurrent) {
    if (spc.autoNext === false) return null;
    if (!fromTeamId || curId !== fromTeamId) return null;
  }
  const teams = workState.teams;
  let startIdx = teams.findIndex((t) => t.id === (fromTeamId || curId));
  if (startIdx === -1) startIdx = 0;
  const isAlive = (t) => (t?.players || []).some((p) => p && p.status !== 'eliminated');
  let nextTeam = null;
  for (let step = 1; step <= teams.length; step++) {
    const cand = teams[(startIdx + step) % teams.length];
    if (cand.id === fromTeamId && onlyIfCurrent) continue;
    if (isAlive(cand)) {
      nextTeam = cand;
      break;
    }
  }
  if (!nextTeam) {
    if (onlyIfCurrent && ov.layers?.spectateCard) {
      ov.layers.spectateCard = false;
      toast('All teams eliminated — Spectate Card hidden', 'info');
    }
    return null;
  }
  spc.teamId = nextTeam.id;
  if (forceEnable) ov.layers.spectateCard = true;
  return nextTeam;
}

function deepClone(x) {
  return JSON.parse(JSON.stringify(x));
}

// App State
let liveState = null;     // Last confirmed live state from server
let workState = null;     // Operator editable state (equals liveState in LIVE mode; diverges in STAGED mode)
let syncMode = 'live';    // 'live' | 'staged'
let isDirty = false;
let autoAlerts = true;
let activeTab = 'live';
let selectedTeamEditId = 't1';
let obsScenes = [];
let obsCurrentScene = '';
let obsStreaming = false;
let obsRecording = false;
let healthInfo = { lanUrls: [] };
let rtcPeers = [];

const sync = new StudioSyncClient({ role: 'operator', mode: 'console' });
const obs = new OBSClient();

// Toast Notifications
function toast(msg, kind = 'info') {
  const wrap = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  wrap.appendChild(el);
  setTimeout(() => el.remove(), 2600);
}

// Copy helper
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('Copied URL to clipboard', 'ok');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    toast('Copied URL to clipboard', 'ok');
  }
}

// Commit helper: pushes immediately in LIVE mode, or marks dirty in STAGED mode
function getSceneKey(state) {
  const l = state?.overlay?.layers || {};
  const mode = state?.tournament?.mode || 'BR';
  const isHud = Boolean(l.topBar || l.sideBoard || l.facecam);
  if (l.banner) return 'banner';
  if (l.brb) return 'brb';
  if (l.booyah) return 'booyah';
  if (l.mvp) return 'mvp';
  if (l.standings) return 'standings';
  if (l.clashSquad) return `cs:${mode}`;
  if (l.lowerThird && !isHud) return 'lowerthird';
  if (isHud) return 'hud';
  return 'clean';
}

function commitChange({ recordUndo = true, reRender = true, skipPanels = false, transition = false } = {}) {
  if (!workState) return;
  syncActiveThemeSnapshot(workState);
  workState.updatedAt = Date.now();
  if (syncMode === 'live') {
    liveState = deepClone(workState);
    isDirty = false;
    sync.pushLive(workState, { recordUndo, transition });
  } else {
    isDirty = true;
  }
  updateStagedBanner();
  syncPreviewThemeOverride();
  if (reRender) {
    renderLayerToggles();
    if (!skipPanels) renderActivePanel();
  }
}

function pushStagedLive() {
  if (!workState) return;
  const sceneChanged = liveState ? getSceneKey(workState) !== getSceneKey(liveState) : false;
  syncActiveThemeSnapshot(workState);
  liveState = deepClone(workState);
  isDirty = false;
  sync.pushLive(workState, { recordUndo: true, transition: sceneChanged });
  updateStagedBanner();
  syncPreviewThemeOverride();
  toast('Pushed live to OBS overlays', 'ok');
}

function discardDraft() {
  if (!liveState) return;
  workState = deepClone(liveState);
  isDirty = false;
  updateStagedBanner();
  renderAll();
  toast('Draft discarded — synced back to live', 'info');
}

function updateStagedBanner() {
  const banner = document.getElementById('staged-banner');
  banner.classList.toggle('visible', syncMode === 'staged' && isDirty);
  const pushBtn = document.getElementById('btn-push-live');
  pushBtn.textContent = isDirty ? 'Push Live •' : 'Push Live';
  pushBtn.disabled = syncMode === 'live' && !isDirty;
}

// Find next lowest available placement rank for auto-wiping squads
function nextOpenPlacement() {
  const taken = new Set(
    (workState.teams || [])
      .filter((t) => t.placement > 0)
      .map((t) => Number(t.placement))
  );
  const total = (workState.teams || []).length || 12;
  for (let r = total; r >= 1; r--) {
    if (!taken.has(r)) return r;
  }
  return 0;
}

// Compute live running timer value
function currentZoneSecs(match) {
  let s = Number(match?.zoneTimerSec) || 0;
  if (match?.zoneRunning && match?.timerUpdatedAt) {
    s = Math.max(0, s - (Date.now() - Number(match.timerUpdatedAt)) / 1000);
  }
  return Math.round(s);
}

function currentBrbSecs(brb) {
  let s = Number(brb?.countdownSec) || 0;
  if (brb?.countdownRunning && brb?.countdownUpdatedAt) {
    s = Math.max(0, s - (Date.now() - Number(brb.countdownUpdatedAt)) / 1000);
  }
  return Math.round(s);
}

function ensureStartingSceneState() {
  if (!workState.scenes || typeof workState.scenes !== 'object') workState.scenes = {};
  if (!workState.scenes.starting || typeof workState.scenes.starting !== 'object') {
    workState.scenes.starting = {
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
  return workState.scenes.starting;
}

// Keep the BRB slate timer and the Starting Soon scene timer in sync so any control drives both
function syncCountdownTimers(patch) {
  const targets = [workState?.overlay?.brb, ensureStartingSceneState()].filter(Boolean);
  targets.forEach((t) => {
    if (patch.countdownSec !== undefined) t.countdownSec = patch.countdownSec;
    if (patch.countdownRunning !== undefined) t.countdownRunning = patch.countdownRunning;
    if (patch.countdownUpdatedAt !== undefined) t.countdownUpdatedAt = patch.countdownUpdatedAt;
  });
}

// ============ SIDEBAR LAYER TOGGLES ============
const LAYER_DEFS = [
  { key: 'topBar', label: 'Top Match Bar' },
  { key: 'sideBoard', label: 'Side Team Board' },
  { key: 'topTeams', label: 'Top Alive Strip' },
  { key: 'facecam', label: 'Facecam Overlay' },
  { key: 'killFeed', label: 'Kill Alerts' },
  { key: 'ticker', label: 'Ticker Bar' },
  { key: 'lowerThird', label: 'Lower Third' },
  { key: 'mapBadge', label: 'Sponsor Badge' },
  { key: 'headToHead', label: 'Head-to-Head' },
  { key: 'standings', label: 'Standings Table', danger: false },
  { key: 'mvp', label: 'MVP Spotlight' },
  { key: 'booyah', label: 'Booyah! Banner', danger: true },
  { key: 'brb', label: 'Starting / Be Ready', danger: true },
  { key: 'banner', label: 'Live Banner / MP4', danger: true },
  { key: 'clashSquad', label: 'Clash Squad HUD' },
];

function updatePresetHighlights() {
  const activeScene = String(workState?.overlay?.activeScene || '').toLowerCase();
  document.querySelectorAll('#scene-presets [data-preset]').forEach((btn) => {
    const p = btn.dataset.preset || '';
    const isActiveScene = p.startsWith('scene:') && p.slice(6) === activeScene;
    btn.classList.toggle('btn-primary', isActiveScene);
  });
}

function renderLayerToggles() {
  const wrap = document.getElementById('layer-toggles');
  if (!wrap || !workState) return;
  const layers = workState.overlay.layers;
  wrap.innerHTML = LAYER_DEFS.map((d) => {
    const on = Boolean(layers[d.key]);
    return `
      <button type="button" class="layer-btn ${on ? 'on' : ''} ${d.danger && on ? 'danger-on' : ''}" data-layer="${d.key}">
        <span>${d.label}</span>
        <span class="l-state">${on ? 'On' : 'Off'}</span>
      </button>
    `;
  }).join('');

  wrap.querySelectorAll('[data-layer]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const k = btn.dataset.layer;
      workState.overlay.activeScene = '';
      workState.overlay.layers[k] = !workState.overlay.layers[k];
      if (k === 'clashSquad' && workState.overlay.layers.clashSquad) {
        workState.tournament.mode = 'CS';
      }
      commitChange({ recordUndo: false });
    });
  });
  updatePresetHighlights();
}

// Scene Presets
function applyPreset(preset) {
  if (!workState) return;
  const l = workState.overlay.layers;
  Object.keys(l).forEach((k) => { l[k] = false; });

  if (preset.startsWith('scene:')) {
    const mode = preset.slice(6).toLowerCase();
    workState.overlay.activeScene = mode;
    commitChange({ recordUndo: true, transition: true });
    toast(`Live Scene: ${mode.toUpperCase()}`, 'ok');
    return;
  }

  workState.overlay.activeScene = '';
  if (preset === 'hud') {
    workState.tournament.mode = 'BR';
    l.topBar = true; l.sideBoard = true; l.killFeed = true; l.ticker = true; l.mapBadge = true;
  } else if (preset === 'standings') {
    l.standings = true; l.ticker = true;
  } else if (preset === 'booyah') {
    l.booyah = true; l.ticker = true;
  } else if (preset === 'mvp') {
    l.mvp = true; l.ticker = true;
  } else if (preset === 'brb') {
    l.brb = true; l.ticker = true;
  } else if (preset === 'banner') {
    l.banner = true;
  } else if (preset === 'cs') {
    workState.tournament.mode = 'CS';
    l.clashSquad = true; l.killFeed = true; l.ticker = true; l.mapBadge = true;
  } else if (preset === 'lowerthird') {
    l.topBar = true; l.sideBoard = true; l.lowerThird = true; l.ticker = true;
  } else if (preset === 'clean') {
    // all false
  }
  commitChange({ recordUndo: true, transition: true });
  toast(`Scene preset: ${preset.toUpperCase()}`, 'ok');
}

// ============ TAB 1: LIVE MATCH (BR) ============
function renderLivePanel() {
  const el = document.getElementById('panel-live');
  if (!el || !workState) return;
  const m = workState.match;
  const t = workState.tournament;
  const summary = getAliveSummary(workState.teams);

  const mapOptions = MAPS.map((mp) => `<option value="${mp.id}" ${m.map === mp.id ? 'selected' : ''}>${mp.name}</option>`).join('');
  const zoneButtons = ZONE_PHASES.map((z) => {
    const shortLabel = z.id === 0 ? 'Drop' : (z.id === 6 ? 'Final' : `Zone ${z.id}`);
    const isCritical = z.status === 'CRITICAL' || z.status === 'FINAL';
    return `<button class="zone-btn ${Number(m.zoneIndex) === z.id ? 'active' : ''} ${isCritical ? 'critical' : ''}" data-zone-btn="${z.id}" type="button" title="${z.label} (${z.status}) — Press ${z.id}"><span>${shortLabel}</span><span class="btn-kbd">${z.id}</span></button>`;
  }).join('');

  const allTeamEntries = (workState.teams || []).map((team) => ({
    team,
    stats: getMatchTeamStats(team, t),
  }));
  const activeEntries = allTeamEntries
    .filter((entry) => !entry.stats.eliminated)
    .sort((a, b) => (Number(a.team.slot) || 0) - (Number(b.team.slot) || 0));
  const eliminatedEntries = allTeamEntries
    .filter((entry) => entry.stats.eliminated)
    .sort((a, b) => {
      const pa = Number(a.team.placement) || 0;
      const pb = Number(b.team.placement) || 0;
      if (pa && pb) return pa - pb;
      if (pa && !pb) return -1;
      if (!pa && pb) return 1;
      const ea = Number(a.team.eliminatedAt) || 0;
      const eb = Number(b.team.eliminatedAt) || 0;
      if (ea !== eb) return eb - ea;
      return (Number(a.team.slot) || 0) - (Number(b.team.slot) || 0);
    });

  const nextElimSet = new Set(eliminatedEntries.map((entry) => entry.team.id));
  const hadPrevElim = renderLivePanel._lastElimSet instanceof Set;
  const prevElimSet = hadPrevElim ? renderLivePanel._lastElimSet : nextElimSet;
  renderLivePanel._lastElimSet = nextElimSet;

  const renderTeamCard = ({ team, stats }) => {
    const placeOpts = [`<option value="0" ${!team.placement ? 'selected' : ''}>Rank</option>`]
      .concat(Array.from({ length: workState.teams.length }, (_, i) => {
        const rank = i + 1;
        return `<option value="${rank}" ${Number(team.placement) === rank ? 'selected' : ''}>#${rank}</option>`;
      })).join('');
    const justMoved = hadPrevElim && prevElimSet.has(team.id) !== stats.eliminated;

    return `
      <div class="team-ctrl ${stats.eliminated ? 'is-eliminated' : ''} ${team.booyah ? 'is-booyah' : ''} ${justMoved ? (stats.eliminated ? 'is-just-eliminated' : 'is-just-revived') : ''}" style="--tc-color:${escapeHtml(team.color || '#f0b429')}">
        <div class="tc-head">
          <div class="tc-identity">
            ${teamBadgeMarkup(team, 30)}
            <div class="tc-name-wrap">
              <div class="tc-tag-row">
                <span class="tc-slot">${team.slot}</span>
                <span class="tc-name">${escapeHtml(team.tag)}</span>
                ${stats.eliminated && team.placement ? `<span class="tc-elim-badge">#${team.placement} OUT</span>` : ''}
              </div>
              <div class="tc-meta">${stats.alive}/4 alive · ${stats.kills} kills · <strong>${stats.totalPts} pts</strong></div>
            </div>
          </div>
          <div class="tc-quick">
            <button class="btn btn-sm ${workState.overlay.layers?.spectateCard && workState.overlay.spectateCard?.teamId === team.id ? 'btn-live' : ''}" data-spectate-team="${team.id}" type="button" style="padding:0 7px;" title="Show/hide this team's bottom-left spectate squad card">
              ${workState.overlay.layers?.spectateCard && workState.overlay.spectateCard?.teamId === team.id ? 'ON' : 'Spec'}
            </button>
            <button class="btn btn-sm btn-danger" data-wipe-team="${team.id}" type="button" title="Eliminate squad">Wipe</button>
            <button class="btn btn-sm btn-primary" data-booyah-team="${team.id}" type="button" title="Booyah winner">Win</button>
          </div>
        </div>

        <div class="player-rows">
          ${(team.players || []).map((p) => `
            <div class="p-row ${escapeHtml(p.status)}">
              <div class="p-ign">${escapeHtml(p.ign)}</div>
              <div class="p-status-group">
                <button class="p-st-btn alive ${p.status === 'alive' ? 'active' : ''}" data-pstat="${team.id}:${p.id}:alive" type="button" title="Alive">A</button>
                <button class="p-st-btn knocked ${p.status === 'knocked' ? 'active' : ''}" data-pstat="${team.id}:${p.id}:knocked" type="button" title="Knocked">K</button>
                <button class="p-st-btn eliminated ${p.status === 'eliminated' ? 'active' : ''}" data-pstat="${team.id}:${p.id}:eliminated" type="button" title="Eliminated">X</button>
              </div>
              <div class="p-kill-group">
                <button class="btn btn-sm btn-icon" data-pkill="${team.id}:${p.id}:-1" type="button">−</button>
                <span class="p-kill-val">${p.kills || 0}</span>
                <button class="btn btn-sm btn-icon" data-pkill="${team.id}:${p.id}:1" type="button">+</button>
              </div>
            </div>
          `).join('')}
        </div>

        <div style="display:flex;justify-content:space-between;align-items:center;padding-top:4px;border-top:1px solid var(--ui-border);">
          <select class="tc-placement-select" data-place-team="${team.id}" title="Match placement">${placeOpts}</select>
          <button class="btn btn-ghost btn-sm" style="height:26px;padding:0 8px;font-size:11px;" data-revive-team="${team.id}" type="button">Revive</button>
        </div>
      </div>
    `;
  };

  el.innerHTML = `
    <div class="match-toolbar">
      <div class="match-toolbar-row">
        <div class="mt-stat">
          <span class="mt-stat-label">Teams</span>
          <span class="mt-stat-val alive" id="lm-stat-teams">${summary.aliveTeams}/${summary.totalTeams}</span>
        </div>
        <div class="mt-stat">
          <span class="mt-stat-label">Alive</span>
          <span class="mt-stat-val" id="lm-stat-players">${summary.alivePlayers}</span>
        </div>
        <div class="mt-stat">
          <span class="mt-stat-label">Kills</span>
          <span class="mt-stat-val accent" id="lm-stat-kills">${summary.totalKills}</span>
        </div>

        <div class="field" style="width:68px;">
          <label>Match</label>
          <input class="input" id="lm-number" type="number" min="1" max="99" value="${m.number || 1}" />
        </div>
        <div class="field" style="width:128px;">
          <label>Map</label>
          <select class="select" id="lm-map">${mapOptions}</select>
        </div>

        <div style="margin-left:auto;display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
          <label style="font-size:12px;display:flex;align-items:center;gap:5px;color:var(--ui-text-secondary);cursor:pointer;">
            <input type="checkbox" id="lm-auto-alerts" ${autoAlerts ? 'checked' : ''} /> Alerts
          </label>
          <button class="btn btn-sm btn-primary" id="lm-archive" type="button" title="Save match points & start next match">Next Match</button>
          <button class="btn btn-sm btn-ghost" id="lm-reset" type="button">Reset</button>
        </div>
      </div>

      <div class="match-toolbar-row zone-row">
        <div class="zone-strip" role="group" aria-label="Zone Phase">
          <span class="zone-strip-label">Zone</span>
          ${zoneButtons}
        </div>
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-left:auto;margin-right:10px;">
          <span style="font-size:10px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:var(--ui-text-dim);">Top Strip:</span>
          ${[3, 4, 5].map((n) => {
            const tt = workState.overlay.topTeamsStrip || {};
            const active = Boolean(workState.overlay.layers?.topTeams) && Number(tt.maxTeams || 3) === n;
            return `<button class="btn btn-sm ${active ? 'btn-primary' : ''}" data-live-tt="${n}" type="button" style="height:24px;padding:0 8px;font-size:11px;">${n}T</button>`;
          }).join('')}
          <button class="btn btn-sm ${workState.overlay.layers?.topTeams ? 'btn-danger' : ''}" data-live-tt="off" type="button" style="height:24px;padding:0 8px;font-size:11px;">${workState.overlay.layers?.topTeams ? 'Off' : 'Auto'}</button>
          <span style="font-size:10px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:var(--ui-text-dim);margin-left:6px;">Spec:</span>
          <button class="btn btn-sm ${workState.overlay.layers?.spectateCard ? 'btn-live' : ''}" id="lm-spec-toggle" type="button" style="height:24px;padding:0 8px;font-size:11px;" title="Turn bottom-left Spectated Team Squad Card ON or OFF">
            ${workState.overlay.layers?.spectateCard ? `ON (${escapeHtml((workState.teams.find((x) => x.id === workState.overlay.spectateCard?.teamId) || workState.teams[0])?.tag || '')})` : 'OFF'}
          </button>
          <button class="btn btn-sm" id="lm-spec-next" type="button" style="height:24px;padding:0 7px;font-size:11px;" title="Switch Spectated Team Card to the next alive team">Next &rarr;</button>
        </div>
        <div class="zone-clock-box">
          <span id="op-zone-clock" class="zone-clock-val">${formatClock(currentZoneSecs(m))}</span>
          <button class="btn btn-sm ${m.zoneRunning ? 'btn-danger' : 'btn-live'}" id="lm-timer-toggle" type="button" title="Start or pause timer (Space)">${m.zoneRunning ? 'Pause' : 'Start'}</button>
        </div>
      </div>
    </div>

    ${eliminatedEntries.length > 0 ? `
      <div class="teams-section-head">
        <span class="teams-section-dot is-live"></span>
        <span>Active Squads</span>
        <span class="teams-section-count">${activeEntries.length}</span>
      </div>
    ` : ''}

    <div class="teams-grid">
      ${activeEntries.map(renderTeamCard).join('')}
    </div>

    ${eliminatedEntries.length > 0 ? `
      <div class="teams-section-head is-eliminated">
        <span class="teams-section-dot is-out"></span>
        <span>Eliminated</span>
        <span class="teams-section-count">${eliminatedEntries.length}</span>
      </div>
      <div class="teams-grid is-eliminated-grid">
        ${eliminatedEntries.map(renderTeamCard).join('')}
      </div>
    ` : ''}
  `;

  // Wire toolbar controls (targeted DOM updates only — NEVER re-renders teams/players!)
  el.querySelector('#lm-number').addEventListener('change', (e) => {
    workState.match.number = Math.max(1, Number(e.target.value) || 1);
    commitChange({ reRender: false });
  });
  el.querySelector('#lm-map').addEventListener('change', (e) => {
    workState.match.map = e.target.value;
    commitChange({ reRender: false });
  });
  el.querySelectorAll('[data-zone-btn]').forEach((btn) => {
    btn.addEventListener('click', () => setZonePhase(Number(btn.dataset.zoneBtn)));
  });
  el.querySelector('#lm-timer-toggle').addEventListener('click', () => {
    toggleZoneTimer();
  });
  el.querySelector('#lm-auto-alerts').addEventListener('change', (e) => {
    autoAlerts = e.target.checked;
  });

  el.querySelector('#lm-archive').addEventListener('click', async () => {
    if (!confirm(`Archive Match #${workState.match.number} (${workState.match.map}) into Overall Standings and prepare Match #${workState.match.number + 1}?`)) return;
    try {
      await fetch('/api/state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ state: workState }),
      });
      const res = await fetch('/api/archive-match', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prepareNext: true }),
      });
      const data = await res.json();
      if (data.ok) toast(`Match archived! Ready for Match #${data.state.match.number}`, 'ok');
    } catch {
      toast('Failed to archive match', 'err');
    }
  });

  el.querySelector('#lm-reset').addEventListener('click', async () => {
    if (!confirm('Reset all kills, knocks, and eliminations in the current match?')) return;
    await fetch('/api/reset-match', { method: 'POST' });
    toast('Current match reset', 'info');
  });

  // Quick Top Strip (3T / 4T / 5T / Auto-Off) inside Live Control
  el.querySelectorAll('[data-live-tt]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const val = btn.dataset.liveTt;
      const ov = workState.overlay;
      const tt = ov.topTeamsStrip || (ov.topTeamsStrip = { autoSwitch: true, hideSideBoard: true, maxTeams: 3 });
      if (val === 'off') {
        ov.layers.topTeams = false;
        tt.autoSwitch = true;
        toast('Top Alive Strip set to Auto', 'info');
      } else {
        const n = Number(val) || 3;
        const wasSameOn = Boolean(ov.layers.topTeams) && Number(tt.maxTeams) === n;
        if (wasSameOn) {
          ov.layers.topTeams = false;
          toast('Top Alive Strip turned off (Auto active)', 'info');
        } else {
          tt.maxTeams = n;
          ov.layers.topTeams = true;
          toast(`Top Alive Strip ON (${n} Teams · 100% WR)`, 'ok');
        }
      }
      commitChange();
    });
  });

  // Spectated Team Squad Card (Bottom-Left) ON/OFF & per-team quick switch
  el.querySelector('#lm-spec-toggle')?.addEventListener('click', () => {
    const ov = workState.overlay;
    ov.layers.spectateCard = !ov.layers.spectateCard;
    if (ov.layers.spectateCard && !ov.spectateCard?.teamId && workState.teams[0]) {
      ov.spectateCard = { ...(ov.spectateCard || {}), teamId: workState.teams[0].id };
    }
    const tName = (workState.teams.find((x) => x.id === ov.spectateCard?.teamId) || workState.teams[0])?.tag || 'Team';
    toast(ov.layers.spectateCard ? `Spectate Card ON (${tName})` : 'Spectate Card OFF', ov.layers.spectateCard ? 'ok' : 'info');
    commitChange();
  });
  el.querySelector('#lm-spec-next')?.addEventListener('click', () => {
    const nextTeam = advanceSpectateToNextAlive(null, { forceEnable: true });
    if (nextTeam) {
      toast(`Spectating ${nextTeam.tag} (next alive team)`, 'ok');
      commitChange();
    } else {
      toast('No alive teams remaining', 'info');
    }
  });
  el.querySelectorAll('[data-spectate-team]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tid = btn.dataset.spectateTeam;
      const ov = workState.overlay;
      if (!ov.spectateCard) ov.spectateCard = {};
      const wasActiveSame = Boolean(ov.layers.spectateCard) && ov.spectateCard.teamId === tid;
      if (wasActiveSame) {
        ov.layers.spectateCard = false;
        toast('Spectate Card OFF', 'info');
      } else {
        ov.spectateCard.teamId = tid;
        ov.layers.spectateCard = true;
        const tm = workState.teams.find((x) => x.id === tid);
        toast(`Spectating ${tm?.tag || 'Team'} live (Bottom-Left)`, 'ok');
      }
      commitChange();
    });
  });

  // Placement dropdown
  el.querySelectorAll('[data-place-team]').forEach((sel) => {
    sel.addEventListener('change', () => {
      const team = workState.teams.find((x) => x.id === sel.dataset.placeTeam);
      if (!team) return;
      team.placement = Number(sel.value) || 0;
      team.booyah = team.placement === 1;
      commitChange();
    });
  });

  // Wipe Squad
  el.querySelectorAll('[data-wipe-team]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const team = workState.teams.find((x) => x.id === btn.dataset.wipeTeam);
      if (!team) return;
      team.players.forEach((p) => { p.status = 'eliminated'; });
      if (!team.placement) team.placement = nextOpenPlacement();
      team.booyah = false;
      team.eliminatedAt = Date.now();
      const autoSwitched = advanceSpectateToNextAlive(team.id, { onlyIfCurrent: true });
      commitChange();
      if (autoAlerts) {
        const stats = getMatchTeamStats(team, workState.tournament);
        sync.sendAlert({
          kind: 'wiped',
          title: `${team.name} ELIMINATED`,
          subtitle: `${team.tag} · FINISHED #${team.placement}`,
          teamId: team.id,
          teamName: team.name,
          teamLogo: team.logoUrl || '',
          teamPhoto: team.photoUrl || '',
          playerPhotos: (team.players || []).map((p) => p.logoUrl || '').filter(Boolean),
          placement: team.placement,
          posPts: stats.placementPts,
          elims: stats.kills,
          teamTag: `#${team.placement}`,
          teamColor: team.color || '#df8532',
          durationMs: 5200,
        });
      }
      toast(autoSwitched ? `${team.tag} wiped (#${team.placement}) → Spec switched to ${autoSwitched.tag}` : `${team.tag} wiped (#${team.placement})`, 'info');
    });
  });

  // Revive Squad
  el.querySelectorAll('[data-revive-team]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const team = workState.teams.find((x) => x.id === btn.dataset.reviveTeam);
      if (!team) return;
      team.players.forEach((p) => { p.status = 'alive'; });
      team.placement = 0;
      team.booyah = false;
      team.eliminatedAt = null;
      commitChange();
    });
  });

  // Declare Booyah
  el.querySelectorAll('[data-booyah-team]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const team = workState.teams.find((x) => x.id === btn.dataset.booyahTeam);
      if (!team) return;
      workState.teams.forEach((x) => { x.booyah = false; if (x.placement === 1) x.placement = 0; });
      team.placement = 1;
      team.booyah = true;
      workState.overlay.activeScene = '';
      workState.overlay.booyah.teamId = team.id;
      workState.overlay.booyah.customSubtitle = `MATCH ${workState.match.number} WINNER`;
      workState.overlay.booyah.replaySeq = (Number(workState.overlay.booyah.replaySeq) || 0) + 1;
      workState.overlay.layers.booyah = true;
      workState.match.phase = 'FINISHED';
      commitChange();
      sync.sendAlert({
        kind: 'booyah',
        title: `BOOYAH! ${team.tag}`,
        subtitle: `${team.name} wins Match ${workState.match.number}`,
        teamTag: 'WIN',
        teamColor: '#ffaa00',
        durationMs: 6000,
      });
      toast(`BOOYAH! ${team.name} set live!`, 'ok');
    });
  });

  // Player Status Buttons
  el.querySelectorAll('[data-pstat]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const [tid, pid, status] = btn.dataset.pstat.split(':');
      const team = workState.teams.find((x) => x.id === tid);
      const player = team?.players?.find((p) => p.id === pid);
      if (!team || !player) return;
      const prev = player.status;
      player.status = status;

      const aliveLeft = team.players.filter((p) => p.status !== 'eliminated').length;
      if (aliveLeft === 0) {
        if (!team.placement) {
          team.placement = nextOpenPlacement();
          team.eliminatedAt = Date.now();
        }
        const autoSwitched = advanceSpectateToNextAlive(team.id, { onlyIfCurrent: true });
        if (autoSwitched) toast(`${team.tag} wiped → Spec switched to ${autoSwitched.tag}`, 'info');
        if (autoAlerts && prev !== 'eliminated') {
          const stats = getMatchTeamStats(team, workState.tournament);
          sync.sendAlert({
            kind: 'wiped',
            title: `${team.name} ELIMINATED`,
            subtitle: `${team.tag} · FINISHED #${team.placement}`,
            teamId: team.id,
            teamName: team.name,
            teamLogo: team.logoUrl || '',
            teamPhoto: team.photoUrl || '',
            playerPhotos: (team.players || []).map((p) => p.logoUrl || '').filter(Boolean),
            placement: team.placement,
            posPts: stats.placementPts,
            elims: stats.kills,
            teamTag: `#${team.placement}`,
            teamColor: team.color || '#df8532',
            durationMs: 5200,
          });
        }
      } else if (prev !== 'eliminated' && status === 'eliminated' && autoAlerts) {
        sync.sendAlert({
          kind: 'kill',
          title: `ELIMINATED • ${player.ign}`,
          subtitle: `${team.name} (${aliveLeft} left)`,
          teamTag: 'OUT',
          teamColor: '#ff2e44',
          durationMs: 3600,
        });
      } else if (prev === 'eliminated' && status !== 'eliminated' && team.placement > 1) {
        team.placement = 0;
        team.eliminatedAt = null;
      } else if (prev !== 'knocked' && status === 'knocked' && autoAlerts) {
        sync.sendAlert({
          kind: 'knock',
          title: `KNOCKED • ${player.ign}`,
          subtitle: `${team.name} (${aliveLeft} up)`,
          teamTag: 'KNK',
          teamColor: '#ffaa00',
          durationMs: 3600,
        });
      }
      commitChange();
    });
  });

  // Player Kill Buttons
  el.querySelectorAll('[data-pkill]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const [tid, pid, deltaStr] = btn.dataset.pkill.split(':');
      const delta = Number(deltaStr);
      const team = workState.teams.find((x) => x.id === tid);
      const player = team?.players?.find((p) => p.id === pid);
      if (!team || !player) return;
      const prevTotalKills = getAliveSummary(workState.teams).totalKills;
      player.kills = Math.max(0, (Number(player.kills) || 0) + delta);
      if (delta > 0) player.damage = (Number(player.damage) || 0) + 180;
      commitChange();
      if (delta > 0 && autoAlerts) {
        const isFirstBlood = prevTotalKills === 0;
        sync.sendAlert({
          kind: isFirstBlood ? 'firstblood' : 'kill',
          title: isFirstBlood ? `FIRST BLOOD • ${player.ign}` : `KILL • ${player.ign} (${player.kills}K)`,
          subtitle: `${team.name} scored a kill`,
          teamTag: isFirstBlood ? 'FB' : 'KILL',
          teamColor: isFirstBlood ? '#ff6b00' : '#ff2e44',
          durationMs: 3600,
        });
      }
    });
  });
}

function syncZoneStripDom() {
  if (!workState) return;
  const m = workState.match;
  document.querySelectorAll('[data-zone-btn]').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.zoneBtn) === Number(m.zoneIndex));
  });
  const clk = document.getElementById('op-zone-clock');
  if (clk) clk.textContent = formatClock(currentZoneSecs(m));
  const toggleBtn = document.getElementById('lm-timer-toggle');
  if (toggleBtn) {
    toggleBtn.className = `btn btn-sm ${m.zoneRunning ? 'btn-danger' : 'btn-live'}`;
    toggleBtn.textContent = m.zoneRunning ? 'Pause' : 'Start';
  }
}

function setZonePhase(zoneId) {
  if (!workState) return;
  const z = ZONE_PHASES.find((x) => x.id === Number(zoneId));
  if (!z) return;
  workState.match.zoneIndex = z.id;
  workState.match.zoneLabel = z.label;
  workState.match.zoneStatus = z.status;
  workState.match.zoneTimerSec = z.duration;
  workState.match.timerUpdatedAt = Date.now();
  // Never re-render teams/players when switching Zone phase
  commitChange({ reRender: false });
  syncZoneStripDom();
}

function toggleZoneTimer() {
  if (!workState) return;
  const m = workState.match;
  if (m.zoneRunning) {
    m.zoneTimerSec = currentZoneSecs(m);
    m.zoneRunning = false;
  } else {
    m.zoneRunning = true;
    m.timerUpdatedAt = Date.now();
  }
  // Never re-render teams/players when starting/pausing Zone timer
  commitChange({ recordUndo: false, reRender: false });
  syncZoneStripDom();
}

// ============ TAB 2: CLASH SQUAD (4v4) ============
function renderClashSquadPanel() {
  const el = document.getElementById('panel-cs');
  if (!el || !workState) return;
  const cs = workState.clashSquad;
  const mapOptions = MAPS.map((mp) => `<option value="${mp.id}" ${cs.map === mp.id ? 'selected' : ''}>${mp.name}</option>`).join('');

  const renderTeamBox = (side, team) => `
    <div class="card" style="border-left:4px solid ${escapeHtml(team.color)}">
      <div class="card-title">
        <span>Team ${side}: ${escapeHtml(team.tag)}</span>
        <span style="font-family:var(--font-display);font-size:30px;color:${escapeHtml(team.color)}">${team.score}</span>
      </div>
      <div class="grid-3" style="margin-bottom:10px;">
        <div class="field"><label>Tag</label><input class="input" data-cs-field="${side}:tag" value="${escapeHtml(team.tag)}" /></div>
        <div class="field"><label>Name</label><input class="input" data-cs-field="${side}:name" value="${escapeHtml(team.name)}" /></div>
        <div class="field"><label>Color</label><input class="input" type="color" data-cs-field="${side}:color" value="${escapeHtml(team.color)}" style="height:34px;padding:2px;" /></div>
      </div>
      <div style="display:flex;gap:6px;margin-bottom:10px;">
        <button class="btn btn-live" data-cs-win="${side}" type="button">Round Win +1</button>
        <button class="btn btn-sm" data-cs-score="${side}:-1" type="button">Score −1</button>
        <button class="btn btn-sm" data-cs-revive="${side}" type="button">Revive Squad</button>
      </div>
      <div class="player-rows">
        ${(team.players || []).map((p, idx) => `
          <div class="p-row ${escapeHtml(p.status)}">
            <input class="input" style="padding:3px 6px;font-size:12px;" data-cs-ign="${side}:${idx}" value="${escapeHtml(p.ign)}" />
            <div class="p-status-group">
              <button class="p-st-btn alive ${p.status === 'alive' ? 'active' : ''}" data-cs-pstat="${side}:${idx}:alive" type="button">A</button>
              <button class="p-st-btn knocked ${p.status === 'knocked' ? 'active' : ''}" data-cs-pstat="${side}:${idx}:knocked" type="button">K</button>
              <button class="p-st-btn eliminated ${p.status === 'eliminated' ? 'active' : ''}" data-cs-pstat="${side}:${idx}:eliminated" type="button">X</button>
            </div>
            <div class="p-kill-group">
              <button class="btn btn-sm btn-icon" data-cs-pkill="${side}:${idx}:-1" type="button">−</button>
              <span class="p-kill-val">${p.kills || 0}</span>
              <button class="btn btn-sm btn-icon" data-cs-pkill="${side}:${idx}:1" type="button">+</button>
            </div>
          </div>
        `).join('')}
      </div>
    </div>
  `;

  el.innerHTML = `
    <div class="card">
      <div class="card-title">Clash Squad 4v4 Controller <span class="meta">Activate via preset or layer toggle</span></div>
      <div class="grid-4">
        <div class="field"><label>Round #</label><input class="input" id="cs-round" type="number" min="1" value="${cs.currentRound || 1}" /></div>
        <div class="field"><label>Map</label><select class="select" id="cs-map">${mapOptions}</select></div>
        <div class="field"><label>Display Mode</label>
          <button class="btn ${workState.overlay.layers.clashSquad ? 'btn-live' : 'btn-primary'}" id="cs-toggle-hud" type="button">
            ${workState.overlay.layers.clashSquad ? 'CS HUD is LIVE' : 'Switch OBS to CS HUD'}
          </button>
        </div>
        <div class="field"><label>Actions</label><button class="btn btn-danger" id="cs-reset" type="button">Reset CS Match</button></div>
      </div>
    </div>
    <div class="grid-2">
      ${renderTeamBox('A', cs.teamA)}
      ${renderTeamBox('B', cs.teamB)}
    </div>
  `;

  el.querySelector('#cs-round').addEventListener('change', (e) => {
    workState.clashSquad.currentRound = Math.max(1, Number(e.target.value) || 1);
    commitChange();
  });
  el.querySelector('#cs-map').addEventListener('change', (e) => {
    workState.clashSquad.map = e.target.value;
    commitChange();
  });
  el.querySelector('#cs-toggle-hud').addEventListener('click', () => {
    applyPreset('cs');
  });
  el.querySelector('#cs-reset').addEventListener('click', () => {
    if (!confirm('Reset Clash Squad round scores to 0–0?')) return;
    workState.clashSquad.currentRound = 1;
    ['teamA', 'teamB'].forEach((k) => {
      workState.clashSquad[k].score = 0;
      workState.clashSquad[k].players.forEach((p) => { p.status = 'alive'; p.kills = 0; });
    });
    commitChange();
  });

  el.querySelectorAll('[data-cs-field]').forEach((inp) => {
    inp.addEventListener('change', () => {
      const [side, field] = inp.dataset.csField.split(':');
      const team = side === 'A' ? workState.clashSquad.teamA : workState.clashSquad.teamB;
      team[field] = field === 'tag' ? inp.value.toUpperCase().slice(0, 4) : inp.value;
      commitChange();
    });
  });

  el.querySelectorAll('[data-cs-win]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const side = btn.dataset.csWin;
      const team = side === 'A' ? workState.clashSquad.teamA : workState.clashSquad.teamB;
      team.score += 1;
      workState.clashSquad.currentRound += 1;
      workState.clashSquad.teamA.players.forEach((p) => { p.status = 'alive'; });
      workState.clashSquad.teamB.players.forEach((p) => { p.status = 'alive'; });
      commitChange();
      sync.sendAlert({
        kind: 'booyah',
        title: `ROUND WON • ${team.tag}`,
        subtitle: `${team.name} leads ${workState.clashSquad.teamA.score} - ${workState.clashSquad.teamB.score}`,
        teamTag: team.tag,
        teamColor: team.color,
      });
    });
  });

  el.querySelectorAll('[data-cs-score]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const [side, d] = btn.dataset.csScore.split(':');
      const team = side === 'A' ? workState.clashSquad.teamA : workState.clashSquad.teamB;
      team.score = Math.max(0, team.score + Number(d));
      commitChange();
    });
  });

  el.querySelectorAll('[data-cs-revive]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const team = btn.dataset.csRevive === 'A' ? workState.clashSquad.teamA : workState.clashSquad.teamB;
      team.players.forEach((p) => { p.status = 'alive'; });
      commitChange();
    });
  });

  el.querySelectorAll('[data-cs-ign]').forEach((inp) => {
    inp.addEventListener('change', () => {
      const [side, idx] = inp.dataset.csIgn.split(':');
      const team = side === 'A' ? workState.clashSquad.teamA : workState.clashSquad.teamB;
      team.players[Number(idx)].ign = inp.value;
      commitChange();
    });
  });

  el.querySelectorAll('[data-cs-pstat]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const [side, idx, status] = btn.dataset.csPstat.split(':');
      const team = side === 'A' ? workState.clashSquad.teamA : workState.clashSquad.teamB;
      team.players[Number(idx)].status = status;
      commitChange();
    });
  });

  el.querySelectorAll('[data-cs-pkill]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const [side, idx, d] = btn.dataset.csPkill.split(':');
      const team = side === 'A' ? workState.clashSquad.teamA : workState.clashSquad.teamB;
      const p = team.players[Number(idx)];
      p.kills = Math.max(0, (p.kills || 0) + Number(d));
      commitChange();
    });
  });
}

// ============ TAB 3: GRAPHICS & ALERTS ============
function renderGraphicsPanel() {
  const el = document.getElementById('panel-graphics');
  if (!el || !workState) return;
  const ov = workState.overlay;
  const tb = ov.topBar || (ov.topBar = { positionMode: 'auto', align: 'center', width: 1856, height: 68, scale: 1, posX: 32, posY: 24 });
  const eb = ov.elimBanner || (ov.elimBanner = { position: 'top-center', scale: 0.85, offsetY: 16 });
  const tt = ov.topTeamsStrip || (ov.topTeamsStrip = {
    autoSwitch: true, hideSideBoard: true, maxTeams: 3, sortBy: 'alive', style: 'winrate', metric: 'wr',
    accentColor: '#f05023', leftBgColor: '#1b122e', panelBgColor: '#e8d5b5', pipColor: '#9c5f14',
    cardWidth: 278, cardGap: 18, scale: 1, topOffset: 24,
    bannerEnabled: false, bannerPosition: 'below', bannerUrl: '', bannerText: '', bannerHeight: 46, bannerFit: 'contain', bannerBgColor: '#141022',
  });
  const fc = ov.facecam || (ov.facecam = { corner: 'bottom-left', size: 400, showNameTag: true, nameTag: 'PLAYER', nameTagSub: '', showFrame: false, frameStyle: 'corners', showGuideInPreview: true });
  const spc = ov.spectateCard || (ov.spectateCard = {
    teamId: workState.teams[0]?.id || 't1', positionMode: 'auto', posX: 28, posY: 740,
    width: 344, scale: 1, colorMode: 'team', customColor: '#e67e22',
    knockedColor: '#ff3b30', elimStyle: 'blank', showRole: true, showPhotos: false,
  });
  const by = ov.booyah || (ov.booyah = { teamId: 't1', customTitle: 'BOOYAH!', customSubtitle: 'MATCH 3 WINNER', showTeam: true, bgUrl: '', dimOpacity: 0.48, blurPx: 18, replaySeq: 1 });
  const byShowTeam = by.showTeam !== false;
  const byDim = Number.isFinite(Number(by.dimOpacity)) ? Math.min(0.85, Math.max(0, Number(by.dimOpacity))) : 0.48;
  const byBlur = Number.isFinite(Number(by.blurPx)) ? Math.min(40, Math.max(0, Math.round(Number(by.blurPx)))) : 18;
  const teamOpts = (selId) => workState.teams.map((t) => `<option value="${t.id}" ${t.id === selId ? 'selected' : ''}>${escapeHtml(t.tag)} — ${escapeHtml(t.name)}</option>`).join('');
  const allPlayers = workState.teams.flatMap((t) => t.players.map((p) => ({ teamId: t.id, teamTag: t.tag, id: p.id, ign: p.ign })));
  const playerOpts = allPlayers.map((p) => `<option value="${p.teamId}:${p.id}" ${p.id === ov.mvp.playerId ? 'selected' : ''}>${escapeHtml(p.ign)} (${escapeHtml(p.teamTag)})</option>`).join('');

  el.innerHTML = `
    <div class="card">
      <div class="card-title">Live Alert Fire Deck <span class="meta">Triggers animated banner on OBS immediately</span></div>
      <div class="grid-3" style="margin-bottom:10px;">
        <div class="field">
          <label>Alert Type</label>
          <select class="select" id="al-kind">
            <option value="firstblood">First Blood</option>
            <option value="kill">Elimination</option>
            <option value="wiped">Squad Wiped</option>
            <option value="booyah">Booyah / Winner</option>
            <option value="info">Broadcast Notice</option>
          </select>
        </div>
        <div class="field">
          <label>Team Tag / Badge</label>
          <select class="select" id="al-team">${teamOpts(workState.teams[0]?.id)}</select>
        </div>
        <div class="field">
          <label>Headline</label>
          <input class="input" id="al-title" value="FIRST BLOOD!" />
        </div>
      </div>
      <div style="display:flex;gap:8px;align-items:flex-end;">
        <div class="field" style="flex:1;">
          <label>Subtitle</label>
          <input class="input" id="al-sub" value="Massive opening fight near Refinery!" />
        </div>
        <button class="btn btn-primary" id="al-fire" type="button">Fire Alert Live</button>
        <button class="btn btn-danger" id="al-clear" type="button">Clear Alerts</button>
      </div>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-title">Lower-Third Banner</div>
        <div class="field" style="margin-bottom:8px;"><label>Eyebrow</label><input class="input" id="lt-eye" value="${escapeHtml(ov.lowerThird.eyebrow)}" /></div>
        <div class="field" style="margin-bottom:8px;"><label>Title</label><input class="input" id="lt-title" value="${escapeHtml(ov.lowerThird.title)}" /></div>
        <div class="field" style="margin-bottom:10px;"><label>Subtitle</label><input class="input" id="lt-sub" value="${escapeHtml(ov.lowerThird.subtitle)}" /></div>
        <button class="btn ${ov.layers.lowerThird ? 'btn-danger' : 'btn-live'}" id="lt-toggle" type="button">
          ${ov.layers.lowerThird ? 'Hide Lower-Third' : 'Show Lower-Third'}
        </button>
      </div>

      <div class="card">
        <div class="card-title">
          <span>Side Team Board Layout</span>
          <button class="btn btn-sm" id="sb-size-reset" type="button">Reset Size</button>
        </div>
        <div class="grid-2" style="margin-bottom:10px;">
          <div class="field"><label>Position</label>
            <select class="select" id="sb-pos">
              <option value="right" ${ov.sideBoardPosition === 'right' ? 'selected' : ''}>Right Edge</option>
              <option value="left" ${ov.sideBoardPosition === 'left' ? 'selected' : ''}>Left Edge</option>
            </select>
          </div>
          <div class="field"><label>Density</label>
            <select class="select" id="sb-mode">
              <option value="compact" ${ov.sideBoardMode === 'compact' ? 'selected' : ''}>Compact (FFWS)</option>
              <option value="detailed" ${ov.sideBoardMode === 'detailed' ? 'selected' : ''}>Detailed (Full Name)</option>
            </select>
          </div>
        </div>
        <div class="grid-2" style="margin-bottom:10px;">
          <div class="field">
            <label>Width: <span id="sb-width-val">${Math.round(Number(ov.sideBoardWidth) || 318)} px</span></label>
            <input type="range" id="sb-width" min="220" max="560" step="2" value="${Math.round(Number(ov.sideBoardWidth) || 318)}" />
          </div>
          <div class="field">
            <label style="display:flex;justify-content:space-between;align-items:center;">
              <span>Height: <span id="sb-height-val">${Number(ov.sideBoardHeight) >= 340 ? `${Math.round(Number(ov.sideBoardHeight))} px` : 'Auto'}</span></span>
              <button class="btn btn-sm" id="sb-height-auto" type="button" style="padding:1px 6px;font-size:10px;line-height:1.4;">Auto</button>
            </label>
            <input type="range" id="sb-height" min="340" max="880" step="2" value="${Number(ov.sideBoardHeight) >= 340 ? Math.round(Number(ov.sideBoardHeight)) : (ov.sideBoardMode === 'detailed' ? 628 : 532)}" />
          </div>
        </div>
        <div class="field">
          <label>Board Scale: <span id="sb-scale-val">${Math.round((ov.boardScale || 1) * 100)}%</span></label>
          <input type="range" id="sb-scale" min="0.75" max="1.2" step="0.05" value="${ov.boardScale || 1}" />
        </div>
      </div>

      <div class="card" style="grid-column:span 2;">
        <div class="card-title">
          <span>Top Match Bar Layout</span>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button class="btn btn-sm" id="tb-full-width" type="button">Full Width</button>
            <button class="btn btn-sm" id="tb-reset" type="button">Reset</button>
            <button class="btn btn-sm ${ov.layers.topBar ? 'btn-danger' : 'btn-live'}" id="tb-toggle" type="button">
              ${ov.layers.topBar ? 'Hide Top Bar' : 'Show Top Bar'}
            </button>
          </div>
        </div>
        <div class="grid-4" style="margin-bottom:10px;">
          <div class="field">
            <label>Position Mode</label>
            <select class="select" id="tb-pos-mode">
              <option value="auto" ${(tb.positionMode || 'auto') === 'auto' ? 'selected' : ''}>Auto (Top Edge)</option>
              <option value="manual" ${tb.positionMode === 'manual' ? 'selected' : ''}>Manual (X / Y)</option>
            </select>
          </div>
          <div class="field">
            <label>Horizontal Align</label>
            <select class="select" id="tb-align">
              <option value="center" ${(tb.align || 'center') === 'center' ? 'selected' : ''}>Center</option>
              <option value="left" ${tb.align === 'left' ? 'selected' : ''}>Left</option>
              <option value="right" ${tb.align === 'right' ? 'selected' : ''}>Right</option>
            </select>
          </div>
          <div class="field">
            <label>Width: <span id="tb-width-val">${Math.round(Number(tb.width) || 1856)} px</span></label>
            <input type="range" id="tb-width" min="960" max="1920" step="8" value="${Math.round(Number(tb.width) || 1856)}" />
          </div>
          <div class="field">
            <label>Height: <span id="tb-height-val">${Math.round(Number(tb.height) || 68)} px</span></label>
            <input type="range" id="tb-height" min="44" max="116" step="2" value="${Math.round(Number(tb.height) || 68)}" />
          </div>
        </div>
        <div class="grid-3" style="margin-bottom:12px;">
          <div class="field">
            <label>Bar Scale: <span id="tb-scale-val">${Math.round((Number(tb.scale) || 1) * 100)}%</span></label>
            <input type="range" id="tb-scale" min="0.65" max="1.35" step="0.05" value="${Number(tb.scale) || 1}" />
          </div>
          <div class="field">
            <label>Manual X Offset: <span id="tb-x-val">${Math.round(Number(tb.posX) || 32)} px</span></label>
            <input type="range" id="tb-x" min="0" max="960" step="4" value="${Math.round(Number(tb.posX) || 32)}" ${tb.positionMode !== 'manual' ? 'disabled' : ''} />
          </div>
          <div class="field">
            <label>Manual Y / Top: <span id="tb-y-val">${Math.round(Number(tb.posY) || 24)} px</span></label>
            <input type="range" id="tb-y" min="0" max="900" step="4" value="${Math.round(Number(tb.posY) || 24)}" ${tb.positionMode !== 'manual' ? 'disabled' : ''} />
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap;padding:9px 12px;border:1px solid var(--ui-border-strong);border-radius:8px;background:rgba(255,255,255,0.02);">
          <span style="font-size:11.5px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:var(--ui-text-secondary);white-space:nowrap;">Eliminated Card:</span>
          <select class="select" id="eb-pos" style="width:170px;">
            <option value="top-center" ${(eb.position || 'top-center') === 'top-center' ? 'selected' : ''}>Top Middle</option>
            <option value="bottom-center" ${eb.position === 'bottom-center' ? 'selected' : ''}>Bottom Center</option>
          </select>
          <label style="display:flex;align-items:center;gap:6px;font-size:12px;">
            <span>Scale <strong id="eb-scale-val">${Math.round((Number(eb.scale) || 0.85) * 100)}%</strong></span>
            <input type="range" id="eb-scale" min="0.55" max="1.25" step="0.05" value="${Number(eb.scale) || 0.85}" style="width:110px;" />
          </label>
          <label style="display:flex;align-items:center;gap:6px;font-size:12px;">
            <span>Gap <strong id="eb-offset-val">${Math.round(Number(eb.offsetY) ?? 16)}px</strong></span>
            <input type="range" id="eb-offset" min="0" max="180" step="4" value="${Math.round(Number(eb.offsetY) ?? 16)}" style="width:100px;" />
          </label>
          <button class="btn btn-sm btn-primary" id="eb-preview" type="button" style="margin-left:auto;">Preview Elim Card</button>
        </div>
      </div>

      <div class="card" style="grid-column:span 2;">
        <div class="card-title">
          <span>Top Alive Strip (Win Rate · Last Teams Cards)</span>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button class="btn btn-sm" id="tt-copy-url" type="button">Copy Strip URL</button>
            <button class="btn btn-sm" id="tt-reset" type="button">Reset</button>
            <button class="btn btn-sm ${ov.layers.topTeams ? 'btn-danger' : 'btn-live'}" id="tt-toggle" type="button">
              ${ov.layers.topTeams ? 'Hide Strip Now' : 'Show Strip Now'}
            </button>
          </div>
        </div>

        <div style="display:flex;gap:14px;flex-wrap:wrap;margin-bottom:10px;align-items:center;justify-content:space-between;">
          <div style="display:flex;gap:16px;flex-wrap:wrap;align-items:center;">
            <label style="display:flex;align-items:center;gap:6px;font-size:12.5px;font-weight:600;cursor:pointer;">
              <input type="checkbox" id="tt-auto" ${tt.autoSwitch !== false ? 'checked' : ''} />
              <span>Auto-show at ≤ <strong>${Number(tt.maxTeams) || 3}</strong> teams</span>
            </label>
            <label style="display:flex;align-items:center;gap:6px;font-size:12.5px;font-weight:600;cursor:pointer;">
              <input type="checkbox" id="tt-hide-sb" ${tt.hideSideBoard !== false ? 'checked' : ''} />
              <span>Replace Side Team Board</span>
            </label>
          </div>
          <div style="display:flex;gap:5px;align-items:center;flex-wrap:wrap;">
            <span style="font-size:11px;color:var(--ff-text-dim);font-weight:600;">Quick Force:</span>
            ${[2, 3, 4, 5, 6].map((n) => `
              <button class="btn btn-sm ${Number(tt.maxTeams || 3) === n && ov.layers.topTeams ? 'btn-primary' : ''}" data-tt-quick="${n}" type="button">${n} Teams</button>
            `).join('')}
          </div>
        </div>

        <div class="grid-4" style="margin-bottom:10px;">
          <div class="field">
            <label>Card Style</label>
            <select class="select" id="tt-style">
              <option value="winrate" ${(tt.style || 'winrate') === 'winrate' ? 'selected' : ''}>Win Rate Bars (Default)</option>
              <option value="light" ${tt.style === 'light' ? 'selected' : ''}>Light (Triangles)</option>
              <option value="dark" ${tt.style === 'dark' ? 'selected' : ''}>Dark (Triangles)</option>
            </select>
          </div>
          <div class="field">
            <label>Bottom Stat (Auto 100%)</label>
            <select class="select" id="tt-metric">
              <option value="wr" ${(tt.metric || 'wr') === 'wr' ? 'selected' : ''}>Win Rate (WR %)</option>
              <option value="both" ${tt.metric === 'both' ? 'selected' : ''}>WR % + Kills</option>
              <option value="elims" ${tt.metric === 'elims' ? 'selected' : ''}>ELIMS Only</option>
            </select>
          </div>
          <div class="field">
            <label>Teams Count / Trigger</label>
            <select class="select" id="tt-max">
              ${[2, 3, 4, 5, 6].map((n) => `<option value="${n}" ${(Number(tt.maxTeams) || 3) === n ? 'selected' : ''}>Last ${n} Teams</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label>Sort Order</label>
            <select class="select" id="tt-sort">
              <option value="alive" ${(tt.sortBy || 'alive') === 'alive' ? 'selected' : ''}>Alive Players (High → Low)</option>
              <option value="kills" ${tt.sortBy === 'kills' ? 'selected' : ''}>Kills (High → Low)</option>
              <option value="slot" ${tt.sortBy === 'slot' ? 'selected' : ''}>Slot Order</option>
            </select>
          </div>
        </div>

        <div style="padding:10px 12px;border:1px solid var(--ui-border-strong);border-radius:8px;background:rgba(255,255,255,0.02);margin-bottom:10px;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
            <span style="font-size:11.5px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:var(--ui-text-secondary);">Colors</span>
            <div style="display:flex;gap:5px;flex-wrap:wrap;">
              <button class="btn btn-sm" data-tt-preset="gold" type="button">Gold &amp; Ember</button>
              <button class="btn btn-sm" data-tt-preset="crimson" type="button">Crimson Pro</button>
              <button class="btn btn-sm" data-tt-preset="blue" type="button">Cyber Blue</button>
              <button class="btn btn-sm" data-tt-preset="emerald" type="button">Emerald</button>
              <button class="btn btn-sm" data-tt-preset="purple" type="button">Royal Purple</button>
            </div>
          </div>
          <div class="grid-4">
            <label style="display:flex;align-items:center;gap:8px;font-size:12px;cursor:pointer;">
              <input type="color" id="tt-color" value="${escapeHtml(tt.accentColor || '#f05023')}" style="width:32px;height:26px;padding:1px;border:1px solid var(--ui-border-strong);border-radius:4px;background:transparent;cursor:pointer;" />
              <span>WR Bar Color</span>
            </label>
            <label style="display:flex;align-items:center;gap:8px;font-size:12px;cursor:pointer;">
              <input type="color" id="tt-left-bg" value="${escapeHtml(tt.leftBgColor || '#1b122e')}" style="width:32px;height:26px;padding:1px;border:1px solid var(--ui-border-strong);border-radius:4px;background:transparent;cursor:pointer;" />
              <span>Logo Box Color</span>
            </label>
            <label style="display:flex;align-items:center;gap:8px;font-size:12px;cursor:pointer;">
              <input type="color" id="tt-panel-bg" value="${escapeHtml(tt.panelBgColor || '#e8d5b5')}" style="width:32px;height:26px;padding:1px;border:1px solid var(--ui-border-strong);border-radius:4px;background:transparent;cursor:pointer;" />
              <span>Bars Panel Color</span>
            </label>
            <label style="display:flex;align-items:center;gap:8px;font-size:12px;cursor:pointer;">
              <input type="color" id="tt-pip-color" value="${escapeHtml(tt.pipColor || '#9c5f14')}" style="width:32px;height:26px;padding:1px;border:1px solid var(--ui-border-strong);border-radius:4px;background:transparent;cursor:pointer;" />
              <span>Alive Bar Color</span>
            </label>
          </div>
        </div>

        <div class="grid-4" style="margin-bottom:10px;">
          <div class="field">
            <label>Card Width: <span id="tt-width-val">${Math.round(Number(tt.cardWidth) || 278)} px</span></label>
            <input type="range" id="tt-width" min="210" max="460" step="2" value="${Math.round(Number(tt.cardWidth) || 278)}" />
          </div>
          <div class="field">
            <label>Gap: <span id="tt-gap-val">${Math.round(Number(tt.cardGap) || 18)} px</span></label>
            <input type="range" id="tt-gap" min="6" max="40" step="2" value="${Math.round(Number(tt.cardGap) || 18)}" />
          </div>
          <div class="field">
            <label>Scale: <span id="tt-scale-val">${Math.round((Number(tt.scale) || 1) * 100)}%</span></label>
            <input type="range" id="tt-scale" min="0.7" max="1.3" step="0.05" value="${Number(tt.scale) || 1}" />
          </div>
          <div class="field">
            <label>Top Offset: <span id="tt-offset-val">${Math.round(Number(tt.topOffset) || 24)} px</span></label>
            <input type="range" id="tt-offset" min="8" max="200" step="2" value="${Math.round(Number(tt.topOffset) || 24)}" />
          </div>
        </div>

        <div style="padding:10px 12px;border:1px solid ${tt.bannerEnabled ? 'rgba(240,80,35,0.45)' : 'var(--ui-border-strong)'};border-radius:8px;background:${tt.bannerEnabled ? 'rgba(240,80,35,0.06)' : 'rgba(255,255,255,0.02)'};">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:8px;">
            <label style="display:flex;align-items:center;gap:7px;font-size:12.5px;font-weight:700;cursor:pointer;">
              <input type="checkbox" id="tt-bn-enable" ${tt.bannerEnabled ? 'checked' : ''} />
              <span>Inbuilt Strip Banner</span>
            </label>
            <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
              <label class="btn btn-sm" style="cursor:pointer;">
                Upload Banner Image
                <input type="file" id="tt-bn-file" accept=".png,.jpg,.jpeg,.webp" style="display:none;" />
              </label>
              ${tt.bannerUrl ? `<button class="btn btn-sm btn-danger" id="tt-bn-clear" type="button">Clear Image</button>` : ''}
            </div>
          </div>
          <div class="grid-4" style="align-items:end;">
            <div class="field">
              <label>Banner Text (optional)</label>
              <input class="input" id="tt-bn-text" maxlength="120" placeholder="e.g. GRAND FINALS • LIVE" value="${escapeHtml(tt.bannerText || '')}" />
            </div>
            <div class="field">
              <label>Position</label>
              <select class="select" id="tt-bn-pos">
                <option value="below" ${(tt.bannerPosition || 'below') === 'below' ? 'selected' : ''}>Below Cards</option>
                <option value="above" ${tt.bannerPosition === 'above' ? 'selected' : ''}>Above Cards</option>
                <option value="behind" ${tt.bannerPosition === 'behind' ? 'selected' : ''}>Behind Cards</option>
              </select>
            </div>
            <div class="field">
              <label>Height: <span id="tt-bn-h-val">${Math.round(Number(tt.bannerHeight) || 46)} px</span></label>
              <input type="range" id="tt-bn-h" min="28" max="120" step="2" value="${Math.round(Number(tt.bannerHeight) || 46)}" />
            </div>
            <div class="field">
              <label>Fit &amp; Bg Color</label>
              <div style="display:flex;gap:6px;align-items:center;">
                <select class="select" id="tt-bn-fit">
                  <option value="contain" ${(tt.bannerFit || 'contain') === 'contain' ? 'selected' : ''}>Contain</option>
                  <option value="cover" ${tt.bannerFit === 'cover' ? 'selected' : ''}>Cover</option>
                </select>
                <input type="color" id="tt-bn-bg" value="${escapeHtml(tt.bannerBgColor || '#141022')}" title="Banner background color" style="width:36px;height:34px;padding:1px;border:1px solid var(--ui-border-strong);border-radius:4px;background:transparent;cursor:pointer;flex-shrink:0;" />
              </div>
            </div>
          </div>
          ${tt.bannerUrl ? `<div style="margin-top:8px;display:flex;align-items:center;gap:8px;"><img src="${escapeHtml(tt.bannerUrl)}" alt="" style="height:34px;max-width:220px;object-fit:contain;border-radius:4px;border:1px solid var(--ui-border-strong);background:${escapeHtml(tt.bannerBgColor || '#141022')};padding:2px;" /><span style="font-size:11px;color:var(--ff-text-dim);">Banner image loaded</span></div>` : ''}
        </div>
      </div>

      <div class="card" style="grid-column:span 2;">
        <div class="card-title">
          <span>Spectated Team Squad Card (Bottom-Left Live View)</span>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button class="btn btn-sm" id="spc-next-alive" type="button">Next Alive Team &rarr;</button>
            <button class="btn btn-sm" id="spc-copy-url" type="button">Copy URL</button>
            <button class="btn btn-sm" id="spc-reset" type="button">Reset</button>
            <button class="btn btn-sm ${ov.layers.spectateCard ? 'btn-danger' : 'btn-live'}" id="spc-toggle" type="button">
              ${ov.layers.spectateCard ? 'Hide Spectate Card' : 'Show Spectate Card'}
            </button>
          </div>
        </div>
        <div class="grid-4" style="margin-bottom:10px;align-items:end;">
          <div class="field">
            <label>Spectated Team</label>
            <select class="select" id="spc-team">${teamOpts(spc.teamId)}</select>
          </div>
          <div class="field">
            <label>Position Mode</label>
            <select class="select" id="spc-pos-mode">
              <option value="auto" ${spc.positionMode !== 'manual' ? 'selected' : ''}>Auto (Bottom Left)</option>
              <option value="manual" ${spc.positionMode === 'manual' ? 'selected' : ''}>Manual (X / Y)</option>
            </select>
          </div>
          <div class="field">
            <label>Eliminated Row Style</label>
            <select class="select" id="spc-elim-style">
              <option value="blank" ${spc.elimStyle !== 'dimmed' ? 'selected' : ''}>Blank Slot (Clean)</option>
              <option value="dimmed" ${spc.elimStyle === 'dimmed' ? 'selected' : ''}>Dimmed Name (Crossed)</option>
            </select>
          </div>
          <div class="field">
            <label>Header Color</label>
            <div style="display:flex;gap:6px;align-items:center;">
              <select class="select" id="spc-color-mode" style="flex:1;">
                <option value="team" ${spc.colorMode !== 'custom' ? 'selected' : ''}>Team Color</option>
                <option value="custom" ${spc.colorMode === 'custom' ? 'selected' : ''}>Custom Color</option>
              </select>
              <input type="color" id="spc-custom-color" value="${escapeHtml(spc.customColor || '#e67e22')}" ${spc.colorMode !== 'custom' ? 'disabled' : ''} style="width:34px;height:32px;padding:1px;border:1px solid var(--ui-border-strong);border-radius:4px;background:transparent;cursor:pointer;" />
            </div>
          </div>
        </div>
        <div class="grid-4" style="margin-bottom:10px;align-items:end;">
          <div class="field">
            <label>Width: <span id="spc-width-val">${spc.width || 344} px</span></label>
            <input type="range" id="spc-width" min="260" max="580" step="4" value="${spc.width || 344}" />
          </div>
          <div class="field">
            <label>Header Height: <span id="spc-head-h-val">${spc.headerHeight || 44} px</span></label>
            <input type="range" id="spc-head-h" min="32" max="80" step="2" value="${spc.headerHeight || 44}" />
          </div>
          <div class="field">
            <label>Player Row Height: <span id="spc-row-h-val">${spc.rowHeight || 36} px</span></label>
            <input type="range" id="spc-row-h" min="26" max="68" step="2" value="${spc.rowHeight || 36}" />
          </div>
          <div class="field">
            <label>Scale: <span id="spc-scale-val">${Math.round((Number(spc.scale) || 1) * 100)}%</span></label>
            <input type="range" id="spc-scale" min="0.7" max="1.35" step="0.05" value="${spc.scale || 1}" />
          </div>
        </div>
        <div class="grid-2" style="margin-bottom:10px;align-items:end;">
          <div class="field">
            <label>Manual X: <span id="spc-posx-val">${spc.posX ?? 28} px</span></label>
            <input type="range" id="spc-posx" min="0" max="1640" step="2" value="${spc.posX ?? 28}" ${spc.positionMode !== 'manual' ? 'disabled' : ''} />
          </div>
          <div class="field">
            <label>Manual Y: <span id="spc-posy-val">${spc.posY ?? 740} px</span></label>
            <input type="range" id="spc-posy" min="0" max="940" step="2" value="${spc.posY ?? 740}" ${spc.positionMode !== 'manual' ? 'disabled' : ''} />
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:8px 12px;border:1px solid var(--ui-border);background:var(--ff-bg-elevated);border-radius:8px;">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <span style="font-size:12px;font-weight:600;">Knocked Color:</span>
            <input type="color" id="spc-knocked-color" value="${escapeHtml(spc.knockedColor || '#ff3b30')}" style="width:30px;height:26px;padding:1px;border:1px solid var(--ui-border-strong);border-radius:4px;background:transparent;cursor:pointer;" />
            <button class="btn btn-sm" data-spc-knock="#ff3b30" type="button">Red</button>
            <button class="btn btn-sm" data-spc-knock="#f59e0b" type="button">Amber</button>
            <button class="btn btn-sm" data-spc-knock="#ec4899" type="button">Pink</button>
            <button class="btn btn-sm" data-spc-knock="#00d4ff" type="button">Cyan</button>
          </div>
          <label style="display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600;cursor:pointer;">
            <input type="checkbox" id="spc-auto-next" ${spc.autoNext !== false ? 'checked' : ''} /> Auto-Next on Wipe
          </label>
          <label style="display:flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;">
            <input type="checkbox" id="spc-show-role" ${spc.showRole !== false ? 'checked' : ''} /> Alive Dot / Role
          </label>
          <label style="display:flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;">
            <input type="checkbox" id="spc-show-photos" ${spc.showPhotos ? 'checked' : ''} /> Player Photos
          </label>
          <span style="font-size:11.5px;color:var(--ff-text-dim);margin-left:auto;">Live-linked to Teams &amp; Branding + Live Control.</span>
        </div>
      </div>

      <div class="card" style="grid-column:span 2;">
        <div class="card-title">
          <span>Gameplay Facecam / Caster Cam (Free Move &amp; Resize)</span>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button class="btn btn-sm" id="fc-free-btn" type="button" title="Switch to free manual X/Y placement">
              ${fc.positionMode === 'manual' ? 'Manual Mode ✓' : 'Unlock Free Move'}
            </button>
            <button class="btn btn-sm" id="fc-reset-layout" type="button">Reset</button>
            <button class="btn btn-sm" id="fc-copy-gameplay" type="button">Copy Gameplay URL</button>
            <button class="btn btn-sm" id="fc-copy-facecam" type="button">Copy Facecam-Only URL</button>
            <button class="btn btn-sm ${ov.layers.facecam ? 'btn-danger' : 'btn-live'}" id="fc-toggle" type="button" title="Toggle Caster Cam ON/OFF (Shortcut: C)">
              ${ov.layers.facecam ? 'Hide Facecam (C)' : 'Show Facecam (C)'}
            </button>
          </div>
        </div>
        <div class="grid-4" style="margin-bottom:10px;">
          <div class="field">
            <label>Position Mode</label>
            <select class="select" id="fc-pos-mode">
              <option value="auto" ${fc.positionMode !== 'manual' ? 'selected' : ''}>Auto (Corner)</option>
              <option value="manual" ${fc.positionMode === 'manual' ? 'selected' : ''}>Manual (Free X / Y)</option>
            </select>
          </div>
          <div class="field">
            <label>Corner Preset (Auto)</label>
            <select class="select" id="fc-corner" ${fc.positionMode === 'manual' ? 'disabled' : ''}>
              <option value="bottom-left" ${fc.corner === 'bottom-left' ? 'selected' : ''}>Bottom Left</option>
              <option value="bottom-right" ${fc.corner === 'bottom-right' ? 'selected' : ''}>Bottom Right</option>
              <option value="top-left" ${fc.corner === 'top-left' ? 'selected' : ''}>Top Left</option>
              <option value="top-right" ${fc.corner === 'top-right' ? 'selected' : ''}>Top Right</option>
            </select>
          </div>
          <div class="field">
            <label>Casters</label>
            <select class="select" id="fc-casters">
              <option value="auto" ${(fc.casterMode || 'auto') === 'auto' ? 'selected' : ''}>Auto (Live)</option>
              <option value="1" ${String(fc.casterMode) === '1' ? 'selected' : ''}>1 Caster</option>
              <option value="2" ${String(fc.casterMode) === '2' ? 'selected' : ''}>2 Casters (Stacked)</option>
            </select>
          </div>
          <div class="field">
            <label>Optional Light Frame</label>
            <div style="display:flex;gap:8px;align-items:center;">
              <label style="display:flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;white-space:nowrap;">
                <input type="checkbox" id="fc-frame-toggle" ${fc.showFrame ? 'checked' : ''} /> Enable
              </label>
              <select class="select" id="fc-frame-style" ${!fc.showFrame ? 'disabled' : ''}>
                <option value="corners" ${fc.frameStyle !== 'minimal' ? 'selected' : ''}>Corner Ticks</option>
                <option value="minimal" ${fc.frameStyle === 'minimal' ? 'selected' : ''}>Minimal Line</option>
              </select>
            </div>
          </div>
        </div>
        <div class="grid-4" style="margin-bottom:10px;align-items:end;">
          <div class="field">
            <label>Width: <span id="fc-width-val">${fc.width || fc.size || 200} px</span></label>
            <input type="range" id="fc-width" min="120" max="900" step="5" value="${fc.width || fc.size || 200}" />
          </div>
          <div class="field">
            <label>Height: <span id="fc-height-val">${fc.height || fc.size || 200} px</span></label>
            <input type="range" id="fc-height" min="120" max="760" step="5" value="${fc.height || fc.size || 200}" />
          </div>
          <div class="field">
            <label>Corner Radius: <span id="fc-radius-val">${fc.radius ?? 10} px</span></label>
            <input type="range" id="fc-radius" min="0" max="60" step="1" value="${fc.radius ?? 10}" />
          </div>
          <div class="field">
            <label>Quick Shapes</label>
            <div style="display:flex;gap:4px;flex-wrap:wrap;">
              <button class="btn btn-sm" data-fc-shape="320x180" type="button">16:9</button>
              <button class="btn btn-sm" data-fc-shape="220x220" type="button">Square</button>
              <button class="btn btn-sm" data-fc-shape="400x225" type="button">Wide</button>
              <button class="btn btn-sm" data-fc-shape="240x340" type="button">Tall</button>
            </div>
          </div>
        </div>
        <div class="grid-2" style="margin-bottom:10px;align-items:end;">
          <div class="field">
            <label>Manual X (Left): <span id="fc-posx-val">${fc.posX ?? 32} px</span></label>
            <input type="range" id="fc-posx" min="0" max="1800" step="2" value="${fc.posX ?? 32}" />
          </div>
          <div class="field">
            <label>Manual Y (Top): <span id="fc-posy-val">${fc.posY ?? 822} px</span></label>
            <input type="range" id="fc-posy" min="0" max="960" step="2" value="${fc.posY ?? 822}" />
          </div>
        </div>
        <div class="grid-3" style="align-items:end;margin-bottom:10px;">
          <div class="field">
            <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
              <input type="checkbox" id="fc-tag-toggle" ${fc.showNameTag !== false ? 'checked' : ''} /> Small Name Tag
            </label>
            <input class="input" id="fc-tag-name" maxlength="32" placeholder="e.g. PLAYER" value="${escapeHtml(fc.nameTag || '')}" ${fc.showNameTag === false ? 'disabled' : ''} />
          </div>
          <div class="field">
            <label>Subtitle / Handle (optional)</label>
            <input class="input" id="fc-tag-sub" maxlength="40" placeholder="e.g. @handle" value="${escapeHtml(fc.nameTagSub || '')}" ${fc.showNameTag === false ? 'disabled' : ''} />
          </div>
          <div class="field">
            <label style="display:flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;color:var(--ff-text-muted);height:36px;">
              <input type="checkbox" id="fc-guide-toggle" ${fc.showGuideInPreview !== false ? 'checked' : ''} /> Show placement guide in preview only
            </label>
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:9px 12px;border:1px solid ${ov.casterGreenScreen ? 'rgba(0,177,64,0.55)' : 'var(--ui-border-strong)'};background:${ov.casterGreenScreen ? 'rgba(0,177,64,0.12)' : 'rgba(255,255,255,0.02)'};border-radius:8px;">
          <label style="display:flex;align-items:center;gap:7px;font-size:12.5px;font-weight:600;cursor:pointer;white-space:nowrap;">
            <input type="checkbox" id="fc-gs-toggle" ${ov.casterGreenScreen ? 'checked' : ''} />
            <span>Caster Cam Green Screen</span>
          </label>
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <button class="btn btn-sm" data-gs-preset="#00b140" type="button" style="border-color:${(ov.casterGreenScreenColor || '#00b140').toLowerCase() === '#00b140' ? '#00b140' : ''};"><span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:#00b140;margin-right:4px;vertical-align:middle;"></span>Chroma Green</button>
            <button class="btn btn-sm" data-gs-preset="#00ff00" type="button" style="border-color:${(ov.casterGreenScreenColor || '').toLowerCase() === '#00ff00' ? '#00ff00' : ''};"><span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:#00ff00;margin-right:4px;vertical-align:middle;"></span>Pure Green</button>
            <button class="btn btn-sm" data-gs-preset="#0047bb" type="button" style="border-color:${(ov.casterGreenScreenColor || '').toLowerCase() === '#0047bb' ? '#0047bb' : ''};"><span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:#0047bb;margin-right:4px;vertical-align:middle;"></span>Blue Screen</button>
            <input type="color" id="fc-gs-color" value="${escapeHtml(ov.casterGreenScreenColor || '#00b140')}" title="Custom chroma key color" style="width:30px;height:26px;padding:1px;border:1px solid var(--ui-border-strong);border-radius:4px;background:transparent;cursor:pointer;" />
          </div>
          <span style="font-size:11.5px;color:var(--ff-text-dim);margin-left:auto;">Built-in AI removes the background behind the caster in real time (HUD, Desk, Map View, Points Table &amp; Slot List).</span>
        </div>
        <div style="margin-top:8px;font-size:11.5px;color:var(--ff-text-dim);">
          Tip: You can <strong>drag the caster cam directly on the live preview</strong> to move it anywhere, and <strong>drag its bottom-right corner</strong> to resize Width &amp; Height freely (auto-switches to Manual mode).
        </div>
      </div>

      <div class="card">
        <div class="card-title">
          <span>Booyah! Celebration Scene</span>
          <button class="btn btn-sm" id="by-copy-url" type="button">Copy URL</button>
        </div>
        <div class="grid-2" style="margin-bottom:8px;">
          <div class="field"><label>Hero Title</label><input class="input" id="by-title" value="${escapeHtml(by.customTitle || 'BOOYAH!')}" maxlength="24" /></div>
          <div class="field"><label>Winning Team</label><select class="select" id="by-team">${teamOpts(by.teamId)}</select></div>
        </div>
        <label style="display:flex;align-items:center;gap:6px;font-size:12px;margin-bottom:8px;cursor:pointer;">
          <input type="checkbox" id="by-show-team" ${byShowTeam ? 'checked' : ''} /> Show winning team name underneath (fades in after 1.2s)
        </label>
        <div class="field" style="margin-bottom:10px;">
          <label>Team Subtitle <span style="opacity:0.65;">(optional)</span></label>
          <input class="input" id="by-sub" value="${escapeHtml(by.customSubtitle || '')}" maxlength="60" placeholder="MATCH 3 WINNER" />
        </div>
        <div class="grid-2" style="margin-bottom:10px;align-items:end;">
          <div class="field">
            <label>Background Override (Theme fallback if blank)</label>
            ${renderMediaThumb(by.bgUrl || '', { emptyText: 'Uses active theme background' })}
            <div style="display:flex;gap:6px;margin-top:6px;">
              <label class="btn btn-sm" style="cursor:pointer;">Upload<input type="file" id="by-bg-file" accept="image/*,video/mp4,video/webm" hidden /></label>
              <button class="btn btn-sm" id="by-bg-clear" type="button" ${by.bgUrl ? '' : 'disabled'}>Clear</button>
            </div>
          </div>
          <div style="display:flex;flex-direction:column;gap:8px;">
            <div class="field">
              <label>Background Blur: <span id="by-blur-val">${byBlur}px</span></label>
              <input type="range" id="by-blur" min="0" max="40" step="1" value="${byBlur}" />
            </div>
            <div class="field">
              <label>Background Dim: <span id="by-dim-val">${Math.round(byDim * 100)}%</span></label>
              <input type="range" id="by-dim" min="0" max="0.85" step="0.02" value="${byDim}" />
            </div>
          </div>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button class="btn ${ov.layers.booyah ? 'btn-danger' : 'btn-primary'}" id="by-toggle" type="button">
            ${ov.layers.booyah ? 'Hide Booyah Scene' : 'Show Booyah Live'}
          </button>
          <button class="btn" id="by-replay" type="button">Replay Reveal</button>
        </div>
      </div>

      <div class="card">
        <div class="card-title">MVP Spotlight Card</div>
        <label style="display:flex;align-items:center;gap:6px;font-size:12px;margin-bottom:8px;cursor:pointer;">
          <input type="checkbox" id="mvp-auto" ${ov.mvp.autoSelect ? 'checked' : ''} /> Auto-pick top fragger (Kills → Damage)
        </label>
        <div class="field" style="margin-bottom:8px;"><label>Manual Player Override</label><select class="select" id="mvp-player">${playerOpts}</select></div>
        <div class="grid-2" style="margin-bottom:10px;">
          <div class="field"><label>Headline</label><input class="input" id="mvp-head" value="${escapeHtml(ov.mvp.headline)}" /></div>
          <div class="field"><label>Note</label><input class="input" id="mvp-note" value="${escapeHtml(ov.mvp.customNote)}" /></div>
        </div>
        <button class="btn ${ov.layers.mvp ? 'btn-danger' : 'btn-primary'}" id="mvp-toggle" type="button">
          ${ov.layers.mvp ? 'Hide MVP Card' : 'Show MVP Live'}
        </button>
      </div>

      <div class="card">
        <div class="card-title">
          <span>Starting Soon / Be Ready (BRB)</span>
          <button class="btn btn-sm btn-primary" id="brb-open-banners" type="button">Upload Banner / Logo →</button>
        </div>
        <div class="field" style="margin-bottom:8px;"><label>Headline</label><input class="input" id="brb-head" value="${escapeHtml(ov.brb.headline)}" /></div>
        <div class="field" style="margin-bottom:8px;"><label>Subtext</label><input class="input" id="brb-sub" value="${escapeHtml(ov.brb.subtext)}" /></div>
        <div class="field" style="margin-bottom:8px;">
          <label>Set Countdown (sec)</label>
          <input class="input" id="brb-sec" type="number" min="0" value="${currentBrbSecs(ov.brb)}" />
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button class="btn btn-sm ${ov.brb.countdownRunning ? 'btn-danger' : 'btn-live'}" id="brb-timer-btn" type="button">${ov.brb.countdownRunning ? 'Pause Timer' : 'Start Timer'}</button>
          <button class="btn btn-sm ${ov.layers.brb ? 'btn-danger' : 'btn-primary'}" id="brb-toggle" type="button">${ov.layers.brb ? 'Hide BRB Slate' : 'Show BRB Slate'}</button>
        </div>
      </div>

      <div class="card">
        <div class="card-title">Head-to-Head Comparison</div>
        <div class="grid-2" style="margin-bottom:10px;">
          <div class="field"><label>Team A</label><select class="select" id="h2h-a">${teamOpts(ov.headToHead.teamAId)}</select></div>
          <div class="field"><label>Team B</label><select class="select" id="h2h-b">${teamOpts(ov.headToHead.teamBId)}</select></div>
        </div>
        <button class="btn ${ov.layers.headToHead ? 'btn-danger' : 'btn-primary'}" id="h2h-toggle" type="button">
          ${ov.layers.headToHead ? 'Hide H2H Card' : 'Show H2H Card'}
        </button>
      </div>
    </div>

    <div class="card">
      <div class="card-title">
        <span>Bottom Ticker Messages <span class="meta">One line per scrolling item</span></span>
        <button class="btn btn-sm" id="tk-reset-size" type="button">Reset Size</button>
      </div>
      <textarea class="textarea" id="tk-items">${escapeHtml((ov.ticker.items || []).join('\n'))}</textarea>
      <div class="grid-4" style="margin-top:10px;align-items:end;">
        <div class="field">
          <label>Text Size: <span id="tk-size-val">${Math.round(Number(ov.ticker.fontSize) || 19)} px</span></label>
          <input type="range" id="tk-size" min="12" max="44" step="1" value="${Math.round(Number(ov.ticker.fontSize) || 19)}" />
        </div>
        <div class="field">
          <label>Bar Height: <span id="tk-height-val">${Math.round(Number(ov.ticker.height) || 44)} px</span></label>
          <input type="range" id="tk-height" min="30" max="96" step="1" value="${Math.round(Number(ov.ticker.height) || 44)}" />
        </div>
        <div class="field">
          <label style="display:flex;justify-content:space-between;align-items:center;">
            <span>Width: <span id="tk-width-val">${Math.round(Number(ov.ticker.width) || 1920) >= 1920 ? 'Full (1920 px)' : `${Math.round(Number(ov.ticker.width))} px`}</span></span>
            <button class="btn btn-sm" id="tk-width-full" type="button" style="padding:1px 6px;font-size:10px;line-height:1.4;">Full</button>
          </label>
          <input type="range" id="tk-width" min="500" max="1920" step="10" value="${Math.round(Number(ov.ticker.width) || 1920)}" />
        </div>
        <div class="field">
          <label>Scroll Speed (sec/loop): <span id="tk-speed-val">${Math.round(Number(ov.ticker.speed) || 45)}s</span></label>
          <input type="range" id="tk-speed" min="12" max="150" value="${Math.round(Number(ov.ticker.speed) || 45)}" />
        </div>
      </div>
      <div style="display:flex;justify-content:flex-end;margin-top:10px;">
        <button class="btn btn-sm btn-primary" id="tk-save" type="button">Apply Ticker</button>
      </div>
    </div>
  `;

  // Alert deck
  el.querySelector('#al-fire').addEventListener('click', () => {
    const team = workState.teams.find((t) => t.id === el.querySelector('#al-team').value);
    sync.sendAlert({
      kind: el.querySelector('#al-kind').value,
      title: el.querySelector('#al-title').value,
      subtitle: el.querySelector('#al-sub').value,
      teamTag: team?.tag || 'FF',
      teamColor: team?.color || '#ffaa00',
    });
    toast('Alert fired to OBS overlays', 'ok');
  });
  el.querySelector('#al-clear').addEventListener('click', () => sync.clearAlerts());

  // Lower Third
  const syncLT = () => {
    ov.lowerThird.eyebrow = el.querySelector('#lt-eye').value;
    ov.lowerThird.title = el.querySelector('#lt-title').value;
    ov.lowerThird.subtitle = el.querySelector('#lt-sub').value;
    commitChange({ reRender: false });
  };
  ['#lt-eye', '#lt-title', '#lt-sub'].forEach((id) => el.querySelector(id).addEventListener('input', syncLT));
  el.querySelector('#lt-toggle').addEventListener('click', () => {
    syncLT();
    ov.layers.lowerThird = !ov.layers.lowerThird;
    commitChange();
  });

  // Side Board
  el.querySelector('#sb-pos').addEventListener('change', (e) => { ov.sideBoardPosition = e.target.value; commitChange(); });
  el.querySelector('#sb-mode').addEventListener('change', (e) => { ov.sideBoardMode = e.target.value; commitChange(); });
  el.querySelector('#sb-width').addEventListener('input', (e) => {
    ov.sideBoardWidth = Math.round(Math.min(560, Math.max(220, Number(e.target.value) || 318)));
    el.querySelector('#sb-width-val').textContent = `${ov.sideBoardWidth} px`;
    commitChange({ reRender: false });
  });
  el.querySelector('#sb-height').addEventListener('input', (e) => {
    ov.sideBoardHeight = Math.round(Math.min(880, Math.max(340, Number(e.target.value) || 532)));
    el.querySelector('#sb-height-val').textContent = `${ov.sideBoardHeight} px`;
    commitChange({ reRender: false });
  });
  el.querySelector('#sb-height-auto').addEventListener('click', () => {
    ov.sideBoardHeight = 0;
    const hVal = el.querySelector('#sb-height-val');
    if (hVal) hVal.textContent = 'Auto';
    const hSlider = el.querySelector('#sb-height');
    if (hSlider) hSlider.value = String(ov.sideBoardMode === 'detailed' ? 628 : 532);
    commitChange({ reRender: false });
  });
  el.querySelector('#sb-size-reset').addEventListener('click', () => {
    ov.sideBoardWidth = 318;
    ov.sideBoardHeight = 0;
    ov.boardScale = 1;
    commitChange();
  });
  el.querySelector('#sb-scale').addEventListener('input', (e) => {
    ov.boardScale = Number(e.target.value);
    el.querySelector('#sb-scale-val').textContent = `${Math.round(ov.boardScale * 100)}%`;
    commitChange({ reRender: false });
  });

  // Top Match Bar Layout (Auto / Manual + Width / Height / Scale)
  el.querySelector('#tb-toggle')?.addEventListener('click', () => {
    ov.layers.topBar = !ov.layers.topBar;
    commitChange();
  });
  el.querySelector('#tb-pos-mode')?.addEventListener('change', (e) => {
    tb.positionMode = e.target.value === 'manual' ? 'manual' : 'auto';
    const xInp = el.querySelector('#tb-x');
    const yInp = el.querySelector('#tb-y');
    if (xInp) xInp.disabled = tb.positionMode !== 'manual';
    if (yInp) yInp.disabled = tb.positionMode !== 'manual';
    commitChange({ reRender: false });
  });
  el.querySelector('#tb-align')?.addEventListener('change', (e) => {
    tb.align = ['left', 'center', 'right'].includes(e.target.value) ? e.target.value : 'center';
    commitChange({ reRender: false });
  });
  el.querySelector('#tb-width')?.addEventListener('input', (e) => {
    tb.width = Math.round(Math.min(1920, Math.max(960, Number(e.target.value) || 1856)));
    const lbl = el.querySelector('#tb-width-val');
    if (lbl) lbl.textContent = `${tb.width} px`;
    commitChange({ reRender: false });
  });
  el.querySelector('#tb-height')?.addEventListener('input', (e) => {
    tb.height = Math.round(Math.min(116, Math.max(44, Number(e.target.value) || 68)));
    const lbl = el.querySelector('#tb-height-val');
    if (lbl) lbl.textContent = `${tb.height} px`;
    commitChange({ reRender: false });
  });
  el.querySelector('#tb-scale')?.addEventListener('input', (e) => {
    tb.scale = Math.round(Math.min(1.35, Math.max(0.65, Number(e.target.value) || 1)) * 100) / 100;
    const lbl = el.querySelector('#tb-scale-val');
    if (lbl) lbl.textContent = `${Math.round(tb.scale * 100)}%`;
    commitChange({ reRender: false });
  });
  el.querySelector('#tb-x')?.addEventListener('input', (e) => {
    tb.posX = Math.round(Math.min(960, Math.max(0, Number(e.target.value) || 0)));
    const lbl = el.querySelector('#tb-x-val');
    if (lbl) lbl.textContent = `${tb.posX} px`;
    commitChange({ reRender: false });
  });
  el.querySelector('#tb-y')?.addEventListener('input', (e) => {
    tb.posY = Math.round(Math.min(900, Math.max(0, Number(e.target.value) || 0)));
    const lbl = el.querySelector('#tb-y-val');
    if (lbl) lbl.textContent = `${tb.posY} px`;
    commitChange({ reRender: false });
  });
  el.querySelector('#tb-full-width')?.addEventListener('click', () => {
    tb.width = 1856;
    tb.align = 'center';
    tb.positionMode = 'auto';
    commitChange();
  });
  el.querySelector('#tb-reset')?.addEventListener('click', () => {
    ov.topBar = { positionMode: 'auto', align: 'center', width: 1856, height: 68, scale: 1, posX: 32, posY: 24 };
    commitChange();
  });

  // Eliminated Card Position & Scale
  el.querySelector('#eb-pos')?.addEventListener('change', (e) => {
    eb.position = e.target.value === 'bottom-center' ? 'bottom-center' : 'top-center';
    commitChange({ reRender: false });
  });
  el.querySelector('#eb-scale')?.addEventListener('input', (e) => {
    eb.scale = Math.round(Math.min(1.25, Math.max(0.55, Number(e.target.value) || 0.85)) * 100) / 100;
    const lbl = el.querySelector('#eb-scale-val');
    if (lbl) lbl.textContent = `${Math.round(eb.scale * 100)}%`;
    commitChange({ reRender: false });
  });
  el.querySelector('#eb-offset')?.addEventListener('input', (e) => {
    eb.offsetY = Math.round(Math.min(180, Math.max(0, Number(e.target.value) || 0)));
    const lbl = el.querySelector('#eb-offset-val');
    if (lbl) lbl.textContent = `${eb.offsetY}px`;
    commitChange({ reRender: false });
  });
  el.querySelector('#eb-preview')?.addEventListener('click', () => {
    const sample = workState.teams[0];
    if (!sample) return;
    const stats = getMatchTeamStats(sample, workState.tournament);
    const previewPlace = Number(sample.placement) || 8;
    sync.sendAlert({
      kind: 'wiped',
      title: `${sample.name} ELIMINATED`,
      subtitle: `${sample.tag} · FINISHED #${previewPlace}`,
      teamId: sample.id,
      teamName: sample.name,
      teamLogo: sample.logoUrl || '',
      teamPhoto: sample.photoUrl || '',
      playerPhotos: (sample.players || []).map((p) => p.logoUrl || '').filter(Boolean),
      placement: previewPlace,
      posPts: getPlacementPoints(previewPlace, workState.tournament),
      elims: stats.kills,
      teamTag: `#${previewPlace}`,
      teamColor: sample.color || '#df8532',
      durationMs: 5200,
    });
    toast(`Previewing ${sample.tag} Eliminated Card`, 'ok');
  });

  // Top Alive Strip (Win Rate · Last Teams Cards)
  el.querySelector('#tt-copy-url')?.addEventListener('click', () => copyText(`${window.location.origin}/overlay?mode=topteams`));
  el.querySelector('#tt-toggle')?.addEventListener('click', () => {
    ov.layers.topTeams = !ov.layers.topTeams;
    commitChange();
  });
  el.querySelectorAll('[data-tt-quick]').forEach((btn) => {
    btn.addEventListener('click', () => {
      tt.maxTeams = Math.round(Math.min(6, Math.max(2, Number(btn.dataset.ttQuick) || 3)));
      ov.layers.topTeams = true;
      commitChange();
    });
  });
  el.querySelector('#tt-auto')?.addEventListener('change', (e) => {
    tt.autoSwitch = e.target.checked;
    commitChange({ reRender: false });
  });
  el.querySelector('#tt-hide-sb')?.addEventListener('change', (e) => {
    tt.hideSideBoard = e.target.checked;
    commitChange({ reRender: false });
  });
  el.querySelector('#tt-max')?.addEventListener('change', (e) => {
    tt.maxTeams = Math.round(Math.min(6, Math.max(2, Number(e.target.value) || 3)));
    commitChange();
  });
  el.querySelector('#tt-sort')?.addEventListener('change', (e) => {
    tt.sortBy = ['alive', 'kills', 'slot'].includes(e.target.value) ? e.target.value : 'alive';
    commitChange({ reRender: false });
  });
  el.querySelector('#tt-style')?.addEventListener('change', (e) => {
    tt.style = ['winrate', 'light', 'dark'].includes(e.target.value) ? e.target.value : 'winrate';
    commitChange({ reRender: false });
  });
  el.querySelector('#tt-metric')?.addEventListener('change', (e) => {
    tt.metric = ['wr', 'elims', 'both'].includes(e.target.value) ? e.target.value : 'wr';
    commitChange({ reRender: false });
  });

  const ttPresets = {
    gold: { accentColor: '#f05023', leftBgColor: '#1b122e', panelBgColor: '#e8d5b5', pipColor: '#9c5f14' },
    crimson: { accentColor: '#a80024', leftBgColor: '#151822', panelBgColor: '#f1f3f6', pipColor: '#a80024' },
    blue: { accentColor: '#0066ff', leftBgColor: '#0c162b', panelBgColor: '#d9e8ff', pipColor: '#0047b3' },
    emerald: { accentColor: '#0ea86f', leftBgColor: '#0d1f19', panelBgColor: '#d6f2e5', pipColor: '#0a7a52' },
    purple: { accentColor: '#8b2cf5', leftBgColor: '#1a0f2e', panelBgColor: '#eadcff', pipColor: '#5b1aa8' },
  };
  el.querySelectorAll('[data-tt-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const preset = ttPresets[btn.dataset.ttPreset];
      if (!preset) return;
      Object.assign(tt, preset);
      commitChange();
    });
  });

  el.querySelector('#tt-color')?.addEventListener('input', (e) => { tt.accentColor = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#tt-left-bg')?.addEventListener('input', (e) => { tt.leftBgColor = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#tt-panel-bg')?.addEventListener('input', (e) => { tt.panelBgColor = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#tt-pip-color')?.addEventListener('input', (e) => { tt.pipColor = e.target.value; commitChange({ reRender: false }); });

  el.querySelector('#tt-width')?.addEventListener('input', (e) => {
    tt.cardWidth = Math.round(Math.min(460, Math.max(210, Number(e.target.value) || 278)));
    const lbl = el.querySelector('#tt-width-val');
    if (lbl) lbl.textContent = `${tt.cardWidth} px`;
    commitChange({ reRender: false });
  });
  el.querySelector('#tt-gap')?.addEventListener('input', (e) => {
    tt.cardGap = Math.round(Math.min(40, Math.max(6, Number(e.target.value) || 18)));
    const lbl = el.querySelector('#tt-gap-val');
    if (lbl) lbl.textContent = `${tt.cardGap} px`;
    commitChange({ reRender: false });
  });
  el.querySelector('#tt-scale')?.addEventListener('input', (e) => {
    tt.scale = Math.round(Math.min(1.3, Math.max(0.7, Number(e.target.value) || 1)) * 100) / 100;
    const lbl = el.querySelector('#tt-scale-val');
    if (lbl) lbl.textContent = `${Math.round(tt.scale * 100)}%`;
    commitChange({ reRender: false });
  });
  el.querySelector('#tt-offset')?.addEventListener('input', (e) => {
    tt.topOffset = Math.round(Math.min(200, Math.max(8, Number(e.target.value) || 24)));
    const lbl = el.querySelector('#tt-offset-val');
    if (lbl) lbl.textContent = `${tt.topOffset} px`;
    commitChange({ reRender: false });
  });

  // Inbuilt Strip Banner
  el.querySelector('#tt-bn-enable')?.addEventListener('change', (e) => {
    tt.bannerEnabled = e.target.checked;
    commitChange();
  });
  el.querySelector('#tt-bn-text')?.addEventListener('input', (e) => {
    tt.bannerText = e.target.value.slice(0, 120);
    commitChange({ reRender: false });
  });
  el.querySelector('#tt-bn-pos')?.addEventListener('change', (e) => {
    tt.bannerPosition = ['below', 'above', 'behind'].includes(e.target.value) ? e.target.value : 'below';
    commitChange({ reRender: false });
  });
  el.querySelector('#tt-bn-h')?.addEventListener('input', (e) => {
    tt.bannerHeight = Math.round(Math.min(120, Math.max(28, Number(e.target.value) || 46)));
    const lbl = el.querySelector('#tt-bn-h-val');
    if (lbl) lbl.textContent = `${tt.bannerHeight} px`;
    commitChange({ reRender: false });
  });
  el.querySelector('#tt-bn-fit')?.addEventListener('change', (e) => {
    tt.bannerFit = e.target.value === 'cover' ? 'cover' : 'contain';
    commitChange({ reRender: false });
  });
  el.querySelector('#tt-bn-bg')?.addEventListener('input', (e) => {
    tt.bannerBgColor = e.target.value;
    commitChange({ reRender: false });
  });
  el.querySelector('#tt-bn-file')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const uploaded = await uploadMediaFile(file, { allowVideo: false });
    if (uploaded?.url) {
      tt.bannerUrl = uploaded.url;
      tt.bannerEnabled = true;
      commitChange();
    }
    e.target.value = '';
  });
  el.querySelector('#tt-bn-clear')?.addEventListener('click', () => {
    tt.bannerUrl = '';
    commitChange();
  });

  el.querySelector('#tt-reset')?.addEventListener('click', () => {
    ov.topTeamsStrip = {
      autoSwitch: true,
      hideSideBoard: true,
      maxTeams: 3,
      sortBy: 'alive',
      style: 'winrate',
      metric: 'wr',
      accentColor: '#f05023',
      leftBgColor: '#1b122e',
      panelBgColor: '#e8d5b5',
      pipColor: '#9c5f14',
      cardWidth: 278,
      cardGap: 18,
      scale: 1,
      topOffset: 24,
      bannerEnabled: false,
      bannerPosition: 'below',
      bannerUrl: '',
      bannerText: '',
      bannerHeight: 46,
      bannerFit: 'contain',
      bannerBgColor: '#141022',
    };
    commitChange();
  });

  // Spectated Team Squad Card (Bottom-Left)
  el.querySelector('#spc-next-alive')?.addEventListener('click', () => {
    const nextTeam = advanceSpectateToNextAlive(null, { forceEnable: true });
    if (nextTeam) {
      toast(`Spectating ${nextTeam.tag} (next alive team)`, 'ok');
      commitChange();
    } else {
      toast('No alive teams remaining', 'info');
    }
  });
  el.querySelector('#spc-copy-url')?.addEventListener('click', () => copyText(`${window.location.origin}/overlay?mode=spectate`));
  el.querySelector('#spc-toggle')?.addEventListener('click', () => {
    ov.layers.spectateCard = !ov.layers.spectateCard;
    commitChange();
  });
  el.querySelector('#spc-reset')?.addEventListener('click', () => {
    spc.autoNext = true;
    spc.positionMode = 'auto';
    spc.posX = 28;
    spc.posY = 740;
    spc.width = 344;
    spc.headerHeight = 44;
    spc.rowHeight = 36;
    spc.scale = 1;
    spc.colorMode = 'team';
    spc.customColor = '#e67e22';
    spc.knockedColor = '#ff3b30';
    spc.elimStyle = 'blank';
    spc.showRole = true;
    spc.showPhotos = false;
    commitChange();
    toast('Spectate card reset to defaults', 'info');
  });
  el.querySelector('#spc-team')?.addEventListener('change', (e) => {
    spc.teamId = e.target.value;
    commitChange({ reRender: false });
  });
  el.querySelector('#spc-pos-mode')?.addEventListener('change', (e) => {
    spc.positionMode = e.target.value === 'manual' ? 'manual' : 'auto';
    const isMan = spc.positionMode === 'manual';
    const px = el.querySelector('#spc-posx');
    const py = el.querySelector('#spc-posy');
    if (px) px.disabled = !isMan;
    if (py) py.disabled = !isMan;
    commitChange({ reRender: false });
  });
  el.querySelector('#spc-elim-style')?.addEventListener('change', (e) => {
    spc.elimStyle = e.target.value === 'dimmed' ? 'dimmed' : 'blank';
    commitChange({ reRender: false });
  });
  el.querySelector('#spc-color-mode')?.addEventListener('change', (e) => {
    spc.colorMode = e.target.value === 'custom' ? 'custom' : 'team';
    const cInp = el.querySelector('#spc-custom-color');
    if (cInp) cInp.disabled = spc.colorMode !== 'custom';
    commitChange({ reRender: false });
  });
  el.querySelector('#spc-custom-color')?.addEventListener('input', (e) => {
    spc.customColor = String(e.target.value || '#e67e22').toLowerCase();
    commitChange({ reRender: false });
  });
  el.querySelector('#spc-width')?.addEventListener('input', (e) => {
    spc.width = Math.round(Math.min(580, Math.max(260, Number(e.target.value) || 344)));
    el.querySelector('#spc-width-val').textContent = `${spc.width} px`;
    commitChange({ reRender: false });
  });
  el.querySelector('#spc-head-h')?.addEventListener('input', (e) => {
    spc.headerHeight = Math.round(Math.min(80, Math.max(32, Number(e.target.value) || 44)));
    el.querySelector('#spc-head-h-val').textContent = `${spc.headerHeight} px`;
    commitChange({ reRender: false });
  });
  el.querySelector('#spc-row-h')?.addEventListener('input', (e) => {
    spc.rowHeight = Math.round(Math.min(68, Math.max(26, Number(e.target.value) || 36)));
    el.querySelector('#spc-row-h-val').textContent = `${spc.rowHeight} px`;
    commitChange({ reRender: false });
  });
  el.querySelector('#spc-scale')?.addEventListener('input', (e) => {
    spc.scale = Math.round(Math.min(1.35, Math.max(0.7, Number(e.target.value) || 1)) * 100) / 100;
    el.querySelector('#spc-scale-val').textContent = `${Math.round(spc.scale * 100)}%`;
    commitChange({ reRender: false });
  });
  el.querySelector('#spc-posx')?.addEventListener('input', (e) => {
    spc.posX = Math.round(Math.min(1640, Math.max(0, Number(e.target.value) || 0)));
    el.querySelector('#spc-posx-val').textContent = `${spc.posX} px`;
    commitChange({ reRender: false });
  });
  el.querySelector('#spc-posy')?.addEventListener('input', (e) => {
    spc.posY = Math.round(Math.min(940, Math.max(0, Number(e.target.value) || 0)));
    el.querySelector('#spc-posy-val').textContent = `${spc.posY} px`;
    commitChange({ reRender: false });
  });
  el.querySelector('#spc-knocked-color')?.addEventListener('input', (e) => {
    spc.knockedColor = String(e.target.value || '#ff3b30').toLowerCase();
    commitChange({ reRender: false });
  });
  el.querySelectorAll('[data-spc-knock]').forEach((btn) => {
    btn.addEventListener('click', () => {
      spc.knockedColor = btn.dataset.spcKnock;
      const inp = el.querySelector('#spc-knocked-color');
      if (inp) inp.value = spc.knockedColor;
      commitChange({ reRender: false });
    });
  });
  el.querySelector('#spc-auto-next')?.addEventListener('change', (e) => {
    spc.autoNext = e.target.checked;
    commitChange({ reRender: false });
  });
  el.querySelector('#spc-show-role')?.addEventListener('change', (e) => {
    spc.showRole = e.target.checked;
    commitChange({ reRender: false });
  });
  el.querySelector('#spc-show-photos')?.addEventListener('change', (e) => {
    spc.showPhotos = e.target.checked;
    commitChange({ reRender: false });
  });

  // Gameplay Facecam Overlay
  el.querySelector('#fc-copy-gameplay').addEventListener('click', () => copyText(`${window.location.origin}/overlay?mode=gameplay`));
  el.querySelector('#fc-copy-facecam').addEventListener('click', () => copyText(`${window.location.origin}/overlay?mode=facecam`));
  el.querySelector('#fc-toggle').addEventListener('click', () => {
    ov.layers.facecam = !ov.layers.facecam;
    commitChange();
  });
  const syncFcModeUI = () => {
    const isManual = fc.positionMode === 'manual';
    const modeSel = el.querySelector('#fc-pos-mode');
    if (modeSel) modeSel.value = isManual ? 'manual' : 'auto';
    const cornerSel = el.querySelector('#fc-corner');
    if (cornerSel) cornerSel.disabled = isManual;
    const freeBtn = el.querySelector('#fc-free-btn');
    if (freeBtn) freeBtn.textContent = isManual ? 'Manual Mode ✓' : 'Unlock Free Move';
  };
  el.querySelector('#fc-free-btn')?.addEventListener('click', () => {
    fc.positionMode = fc.positionMode === 'manual' ? 'auto' : 'manual';
    syncFcModeUI();
    commitChange();
  });
  el.querySelector('#fc-reset-layout')?.addEventListener('click', () => {
    fc.positionMode = 'auto';
    fc.corner = 'bottom-left';
    fc.width = 200;
    fc.height = 200;
    fc.size = 200;
    fc.posX = 32;
    fc.posY = 822;
    fc.radius = 10;
    commitChange();
    toast('Caster cam reset to default layout', 'info');
  });
  el.querySelector('#fc-pos-mode')?.addEventListener('change', (e) => {
    fc.positionMode = e.target.value === 'manual' ? 'manual' : 'auto';
    syncFcModeUI();
    commitChange({ reRender: false });
  });
  el.querySelector('#fc-corner').addEventListener('change', (e) => {
    fc.corner = e.target.value;
    fc.positionMode = 'auto';
    syncFcModeUI();
    commitChange({ reRender: false });
  });
  el.querySelector('#fc-casters')?.addEventListener('change', (e) => {
    fc.casterMode = e.target.value;
    commitChange({ reRender: false });
  });
  const applyFacecamDims = (w, h, r) => {
    const nextW = Math.round(Math.min(900, Math.max(120, Number(w) || fc.width || 200)));
    const nextH = Math.round(Math.min(760, Math.max(120, Number(h) || fc.height || 200)));
    fc.width = nextW;
    fc.size = nextW;
    fc.height = nextH;
    const wSl = el.querySelector('#fc-width');
    const hSl = el.querySelector('#fc-height');
    const wLbl = el.querySelector('#fc-width-val');
    const hLbl = el.querySelector('#fc-height-val');
    if (wSl) wSl.value = String(nextW);
    if (hSl) hSl.value = String(nextH);
    if (wLbl) wLbl.textContent = `${nextW} px`;
    if (hLbl) hLbl.textContent = `${nextH} px`;
    if (r !== undefined) {
      const nextR = Math.round(Math.min(120, Math.max(0, Number(r) || 0)));
      fc.radius = nextR;
      const rSl = el.querySelector('#fc-radius');
      const rLbl = el.querySelector('#fc-radius-val');
      if (rSl) rSl.value = String(nextR);
      if (rLbl) rLbl.textContent = `${nextR} px`;
    }
    commitChange({ reRender: false });
  };
  el.querySelector('#fc-width')?.addEventListener('input', (e) => applyFacecamDims(e.target.value, fc.height || fc.size || 200));
  el.querySelector('#fc-height')?.addEventListener('input', (e) => applyFacecamDims(fc.width || fc.size || 200, e.target.value));
  el.querySelector('#fc-radius')?.addEventListener('input', (e) => applyFacecamDims(fc.width || fc.size || 200, fc.height || fc.size || 200, e.target.value));
  el.querySelectorAll('[data-fc-shape]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const [w, h] = String(btn.dataset.fcShape || '220x220').split('x').map(Number);
      applyFacecamDims(w, h);
    });
  });
  el.querySelector('#fc-posx')?.addEventListener('input', (e) => {
    fc.positionMode = 'manual';
    fc.posX = Math.round(Math.min(1800, Math.max(0, Number(e.target.value) || 0)));
    const lbl = el.querySelector('#fc-posx-val');
    if (lbl) lbl.textContent = `${fc.posX} px`;
    syncFcModeUI();
    commitChange({ reRender: false });
  });
  el.querySelector('#fc-posy')?.addEventListener('input', (e) => {
    fc.positionMode = 'manual';
    fc.posY = Math.round(Math.min(960, Math.max(0, Number(e.target.value) || 0)));
    const lbl = el.querySelector('#fc-posy-val');
    if (lbl) lbl.textContent = `${fc.posY} px`;
    syncFcModeUI();
    commitChange({ reRender: false });
  });
  el.querySelector('#fc-frame-toggle').addEventListener('change', (e) => {
    fc.showFrame = e.target.checked;
    el.querySelector('#fc-frame-style').disabled = !fc.showFrame;
    commitChange({ reRender: false });
  });
  el.querySelector('#fc-frame-style').addEventListener('change', (e) => {
    fc.frameStyle = e.target.value === 'minimal' ? 'minimal' : 'corners';
    commitChange({ reRender: false });
  });
  el.querySelector('#fc-tag-toggle').addEventListener('change', (e) => {
    fc.showNameTag = e.target.checked;
    el.querySelector('#fc-tag-name').disabled = !fc.showNameTag;
    el.querySelector('#fc-tag-sub').disabled = !fc.showNameTag;
    commitChange({ reRender: false });
  });
  el.querySelector('#fc-tag-name').addEventListener('input', (e) => {
    fc.nameTag = e.target.value.slice(0, 32);
    commitChange({ reRender: false });
  });
  el.querySelector('#fc-tag-sub').addEventListener('input', (e) => {
    fc.nameTagSub = e.target.value.slice(0, 40);
    commitChange({ reRender: false });
  });
  el.querySelector('#fc-guide-toggle').addEventListener('change', (e) => {
    fc.showGuideInPreview = e.target.checked;
    commitChange({ reRender: false });
  });
  el.querySelector('#fc-gs-toggle')?.addEventListener('change', (e) => {
    ov.casterGreenScreen = e.target.checked;
    commitChange();
  });
  el.querySelector('#fc-gs-color')?.addEventListener('input', (e) => {
    ov.casterGreenScreenColor = String(e.target.value || '#00b140').toLowerCase();
    commitChange({ reRender: false });
  });
  el.querySelectorAll('[data-gs-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      ov.casterGreenScreenColor = btn.dataset.gsPreset;
      ov.casterGreenScreen = true;
      commitChange();
    });
  });

  // Booyah
  el.querySelector('#by-copy-url')?.addEventListener('click', () => copyText(`${window.location.origin}/overlay?mode=booyah`));
  el.querySelector('#by-team').addEventListener('change', (e) => { by.teamId = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#by-title').addEventListener('input', (e) => { by.customTitle = e.target.value.slice(0, 24); commitChange({ reRender: false }); });
  el.querySelector('#by-show-team').addEventListener('change', (e) => { by.showTeam = e.target.checked; commitChange({ reRender: false }); });
  el.querySelector('#by-sub').addEventListener('input', (e) => { by.customSubtitle = e.target.value.slice(0, 60); commitChange({ reRender: false }); });
  el.querySelector('#by-blur').addEventListener('input', (e) => {
    by.blurPx = Math.round(Math.min(40, Math.max(0, Number(e.target.value) || 0)));
    el.querySelector('#by-blur-val').textContent = `${by.blurPx}px`;
    commitChange({ reRender: false });
  });
  el.querySelector('#by-dim').addEventListener('input', (e) => {
    by.dimOpacity = Math.min(0.85, Math.max(0, Number(e.target.value) || 0));
    el.querySelector('#by-dim-val').textContent = `${Math.round(by.dimOpacity * 100)}%`;
    commitChange({ reRender: false });
  });
  el.querySelector('#by-bg-file')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const prev = by.bgUrl;
    const uploaded = await uploadMediaFile(file, { allowVideo: true });
    if (!uploaded) return;
    by.bgUrl = uploaded.url;
    commitChange();
    if (prev && prev !== uploaded.url) deleteMediaFile(prev);
  });
  el.querySelector('#by-bg-clear')?.addEventListener('click', () => {
    const prev = by.bgUrl;
    by.bgUrl = '';
    commitChange();
    if (prev) deleteMediaFile(prev);
  });
  el.querySelector('#by-toggle').addEventListener('click', () => {
    ov.layers.booyah = !ov.layers.booyah;
    commitChange();
  });
  el.querySelector('#by-replay').addEventListener('click', () => {
    by.replaySeq = (Number(by.replaySeq) || 0) + 1;
    ov.layers.booyah = true;
    commitChange();
    toast('Replaying Booyah reveal', 'ok');
  });

  // MVP
  el.querySelector('#mvp-auto').addEventListener('change', (e) => { ov.mvp.autoSelect = e.target.checked; commitChange({ reRender: false }); });
  el.querySelector('#mvp-player').addEventListener('change', (e) => {
    const [tid, pid] = e.target.value.split(':');
    ov.mvp.teamId = tid; ov.mvp.playerId = pid; ov.mvp.autoSelect = false;
    el.querySelector('#mvp-auto').checked = false;
    commitChange({ reRender: false });
  });
  el.querySelector('#mvp-head').addEventListener('input', (e) => { ov.mvp.headline = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#mvp-note').addEventListener('input', (e) => { ov.mvp.customNote = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#mvp-toggle').addEventListener('click', () => { ov.layers.mvp = !ov.layers.mvp; commitChange(); });

  // BRB
  el.querySelector('#brb-head').addEventListener('input', (e) => { ov.brb.headline = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#brb-sub').addEventListener('input', (e) => { ov.brb.subtext = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#brb-sec').addEventListener('change', (e) => {
    syncCountdownTimers({
      countdownSec: Math.max(0, Number(e.target.value) || 0),
      countdownUpdatedAt: Date.now(),
    });
    commitChange({ reRender: false });
  });
  el.querySelector('#brb-timer-btn').addEventListener('click', () => {
    if (ov.brb.countdownRunning) {
      syncCountdownTimers({
        countdownSec: currentBrbSecs(ov.brb),
        countdownRunning: false,
      });
    } else {
      syncCountdownTimers({
        countdownSec: Math.max(0, Number(el.querySelector('#brb-sec').value) || 0),
        countdownRunning: true,
        countdownUpdatedAt: Date.now(),
      });
    }
    commitChange();
  });
  el.querySelector('#brb-toggle').addEventListener('click', () => { ov.layers.brb = !ov.layers.brb; commitChange(); });
  el.querySelector('#brb-open-banners')?.addEventListener('click', () => {
    document.querySelector('.op-tab[data-tab="banners"]')?.click();
  });

  // H2H
  el.querySelector('#h2h-a').addEventListener('change', (e) => { ov.headToHead.teamAId = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#h2h-b').addEventListener('change', (e) => { ov.headToHead.teamBId = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#h2h-toggle').addEventListener('click', () => { ov.layers.headToHead = !ov.layers.headToHead; commitChange(); });

  // Ticker
  el.querySelector('#tk-size').addEventListener('input', (e) => {
    ov.ticker.fontSize = Math.round(Math.min(44, Math.max(12, Number(e.target.value) || 19)));
    el.querySelector('#tk-size-val').textContent = `${ov.ticker.fontSize} px`;
    commitChange({ reRender: false });
  });
  el.querySelector('#tk-height').addEventListener('input', (e) => {
    ov.ticker.height = Math.round(Math.min(96, Math.max(30, Number(e.target.value) || 44)));
    el.querySelector('#tk-height-val').textContent = `${ov.ticker.height} px`;
    commitChange({ reRender: false });
  });
  el.querySelector('#tk-width').addEventListener('input', (e) => {
    ov.ticker.width = Math.round(Math.min(1920, Math.max(500, Number(e.target.value) || 1920)));
    el.querySelector('#tk-width-val').textContent = ov.ticker.width >= 1920 ? 'Full (1920 px)' : `${ov.ticker.width} px`;
    commitChange({ reRender: false });
  });
  el.querySelector('#tk-width-full').addEventListener('click', () => {
    ov.ticker.width = 1920;
    const wSlider = el.querySelector('#tk-width');
    if (wSlider) wSlider.value = '1920';
    const wVal = el.querySelector('#tk-width-val');
    if (wVal) wVal.textContent = 'Full (1920 px)';
    commitChange({ reRender: false });
  });
  el.querySelector('#tk-reset-size').addEventListener('click', () => {
    ov.ticker.fontSize = 19;
    ov.ticker.height = 44;
    ov.ticker.width = 1920;
    ov.ticker.speed = 45;
    commitChange();
  });
  el.querySelector('#tk-speed').addEventListener('input', (e) => {
    ov.ticker.speed = Math.round(Math.min(150, Math.max(12, Number(e.target.value) || 45)));
    el.querySelector('#tk-speed-val').textContent = `${ov.ticker.speed}s`;
    commitChange({ reRender: false });
  });
  el.querySelector('#tk-save').addEventListener('click', () => {
    ov.ticker.items = el.querySelector('#tk-items').value.split('\n').map((s) => s.trim()).filter(Boolean);
    ov.ticker.speed = Math.round(Math.min(150, Math.max(12, Number(el.querySelector('#tk-speed').value) || 45)));
    ov.ticker.fontSize = Math.round(Math.min(44, Math.max(12, Number(el.querySelector('#tk-size').value) || 19)));
    ov.ticker.height = Math.round(Math.min(96, Math.max(30, Number(el.querySelector('#tk-height').value) || 44)));
    ov.ticker.width = Math.round(Math.min(1920, Math.max(500, Number(el.querySelector('#tk-width').value) || 1920)));
    commitChange();
    toast('Ticker updated live', 'ok');
  });
}

// ============ TAB 4: STANDINGS & HISTORY ============
function renderStandingsPanel() {
  const el = document.getElementById('panel-standings');
  if (!el || !workState) return;
  const overall = computeOverallStandings(workState, false);
  const current = computeCurrentMatchStandings(workState);
  const cfg = workState.tournament;
  if (!workState.overlay.standings || typeof workState.overlay.standings !== 'object') {
    workState.overlay.standings = {
      title: 'POINT TABLE',
      posterHeading: 'OVERALL STANDING',
      weekDay: '',
      sideText: '',
      char1Url: '',
      char2Url: '',
      bgUrl: '',
      dimOpacity: 0.44,
      youtube: '',
      instagram: '',
      discord: '',
      replaySeq: 1,
    };
  }
  const stCfg = workState.overlay.standings;
  const stChar1 = sanitizeMediaUrl(stCfg.char1Url || '');
  const stChar2 = sanitizeMediaUrl(stCfg.char2Url || '');
  const stBg = sanitizeMediaUrl(stCfg.bgUrl || '');

  el.innerHTML = `
    <div class="card">
      <div class="card-title">
        <span>Overall Standings (${(workState.matchHistory || []).length} Completed Matches)</span>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button class="btn btn-sm ${pendingResetAction === 'st-scores' ? 'btn-danger' : ''}" id="st-reset-tournament-btn" type="button" title="Clear match history, bonus points & stats for a new tournament (keeps team names & logos)">
            ${pendingResetAction === 'st-scores' ? 'Confirm Reset Scores?' : 'New Tournament Reset'}
          </button>
          <button class="btn btn-sm" id="st-replay-btn" type="button" title="Replay 12→2 bottom-up reveal and champion shine">Replay Reveal</button>
          <button class="btn btn-sm ${workState.overlay.layers.standings ? 'btn-danger' : 'btn-primary'}" id="st-show-btn" type="button">
            ${workState.overlay.layers.standings ? 'Hide Standings on OBS' : 'Show Standings on OBS'}
          </button>
        </div>
      </div>
      <table class="data-table">
        <thead>
          <tr><th>#</th><th>Team</th><th class="num">MP</th><th class="num">Booyah</th><th class="num">Pos Pts</th><th class="num">Kill Pts</th><th class="num">Total</th></tr>
        </thead>
        <tbody>
          ${overall.map((r, i) => `
            <tr>
              <td style="font-weight:800;color:${i === 0 ? 'var(--ff-accent)' : 'inherit'}">#${i + 1}</td>
              <td><div style="display:flex;align-items:center;gap:8px;">${teamBadgeMarkup(r.team, 22)} <strong>${escapeHtml(r.team.name)}</strong> <span style="color:var(--ff-text-dim)">${escapeHtml(r.team.tag)}</span></div></td>
              <td class="num">${r.matches}</td>
              <td class="num" style="color:var(--ff-accent)">${r.booyahs}</td>
              <td class="num">${r.placementPts}</td>
              <td class="num">${r.killPts}</td>
              <td class="num" style="font-weight:800;font-size:14px;">${r.totalPts}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>

    <div class="card">
      <div class="card-title">
        <span>Point Table Poster Styling</span>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button class="btn btn-sm ${workState.overlay.casterGreenScreen ? 'btn-live' : ''}" data-toggle-caster-gs="1" type="button">${workState.overlay.casterGreenScreen ? 'Green Screen: ON' : 'Green Screen: OFF'}</button>
          <button class="btn btn-sm" id="st-copy-overall" type="button">Copy Overall URL</button>
          <button class="btn btn-sm" id="st-copy-match" type="button">Copy Match Results URL</button>
        </div>
      </div>
      <div class="grid-2" style="margin-bottom:12px;align-items:end;">
        <div class="field">
          <label>Caster Layout (Beside Table)</label>
          <select class="select" id="st-casters">
            <option value="auto" ${(stCfg.casterMode || 'auto') === 'auto' ? 'selected' : ''}>Auto (Live Casters)</option>
            <option value="0" ${String(stCfg.casterMode) === '0' ? 'selected' : ''}>No Casters</option>
            <option value="1" ${String(stCfg.casterMode) === '1' ? 'selected' : ''}>1 Caster (Beside Poster/Table)</option>
            <option value="2" ${String(stCfg.casterMode) === '2' ? 'selected' : ''}>2 Casters (Top &amp; Bottom)</option>
          </select>
        </div>
        <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer;height:36px;">
          <input type="checkbox" id="st-show-posters" ${stCfg.showPosters ? 'checked' : ''} /> Show Character Posters (off by default)
        </label>
      </div>
      <div class="grid-3" style="margin-bottom:12px;">
        <div class="upload-slot-box">
          <div class="upload-slot-head">
            <div class="upload-slot-title">Character 1 (Front Left)</div>
            <div class="upload-slot-hint">PNG cut-out</div>
          </div>
          ${renderMediaThumb(stChar1, { contain: true, emptyText: 'Uses theme character if blank' })}
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <label class="btn btn-sm" style="cursor:pointer;">Upload PNG<input type="file" id="st-char1-file" accept=".png,.webp,.jpg,.jpeg" style="display:none;" /></label>
            ${stChar1 ? `<button class="btn btn-sm btn-danger" id="st-char1-clear" type="button">Clear</button>` : ''}
          </div>
        </div>
        <div class="upload-slot-box">
          <div class="upload-slot-head">
            <div class="upload-slot-title">Character 2 (Back Left)</div>
            <div class="upload-slot-hint">PNG cut-out</div>
          </div>
          ${renderMediaThumb(stChar2, { contain: true, emptyText: 'Optional 2nd character PNG' })}
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <label class="btn btn-sm" style="cursor:pointer;">Upload PNG<input type="file" id="st-char2-file" accept=".png,.webp,.jpg,.jpeg" style="display:none;" /></label>
            ${stChar2 ? `<button class="btn btn-sm btn-danger" id="st-char2-clear" type="button">Clear</button>` : ''}
          </div>
        </div>
        <div class="upload-slot-box">
          <div class="upload-slot-head">
            <div class="upload-slot-title">Background Art</div>
            <div class="upload-slot-hint">Image or MP4</div>
          </div>
          ${renderMediaThumb(stBg, { emptyText: 'Uses theme background if blank' })}
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <label class="btn btn-sm" style="cursor:pointer;">Upload BG<input type="file" id="st-bg-file" accept=".mp4,.webm,.jpg,.jpeg,.png,.webp" style="display:none;" /></label>
            ${stBg ? `<button class="btn btn-sm btn-danger" id="st-bg-clear" type="button">Clear</button>` : ''}
          </div>
        </div>
      </div>
      <div class="grid-4" style="margin-bottom:10px;align-items:end;">
        <div class="field"><label>Left Title</label><input class="input" id="st-title-in" placeholder="POINT TABLE" value="${escapeHtml(stCfg.title || 'POINT TABLE')}" /></div>
        <div class="field"><label>Poster Heading</label><input class="input" id="st-heading-in" placeholder="OVERALL STANDING" value="${escapeHtml(stCfg.posterHeading || 'OVERALL STANDING')}" /></div>
        <div class="field"><label>Week / Day Label</label><input class="input" id="st-week-in" placeholder="Defaults to Stage" value="${escapeHtml(stCfg.weekDay || '')}" /></div>
        <div class="field"><label>Vertical Side Text</label><input class="input" id="st-side-in" placeholder="Defaults to Short Name" value="${escapeHtml(stCfg.sideText || '')}" /></div>
      </div>
      <div class="grid-4" style="align-items:end;">
        <div class="field"><label>Footer YouTube</label><input class="input" id="st-yt-in" placeholder="Inherits theme social" value="${escapeHtml(stCfg.youtube || '')}" /></div>
        <div class="field"><label>Footer Instagram</label><input class="input" id="st-ig-in" placeholder="Inherits theme social" value="${escapeHtml(stCfg.instagram || '')}" /></div>
        <div class="field"><label>Footer Discord</label><input class="input" id="st-dc-in" placeholder="Inherits theme social" value="${escapeHtml(stCfg.discord || '')}" /></div>
        <div class="field">
          <label>BG Dim: <span id="st-dim-val">${Math.round((Number(stCfg.dimOpacity) || 0) * 100)}%</span></label>
          <input type="range" id="st-dim-in" min="0" max="85" value="${Math.round((Number(stCfg.dimOpacity) || 0) * 100)}" />
        </div>
      </div>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-title">Official Scoring System (Editable)</div>
        <div class="grid-4" style="margin-bottom:10px;">
          ${(cfg.placementPoints || []).slice(0, 12).map((pts, i) => `
            <div class="field"><label>#${i + 1} Pos</label><input class="input" type="number" data-ppts="${i}" value="${pts}" /></div>
          `).join('')}
        </div>
        <div class="field" style="max-width:160px;">
          <label>Points Per Kill</label>
          <input class="input" id="cfg-killpts" type="number" min="0" value="${cfg.killPoints ?? 1}" />
        </div>
      </div>

      <div class="card">
        <div class="card-title">Archived Match History</div>
        ${(workState.matchHistory || []).length === 0
          ? `<div style="color:var(--ff-text-muted);font-size:12px;">No archived matches yet. Click <strong>Archive → Next Match</strong> after a match finishes.</div>`
          : (workState.matchHistory || []).map((m, idx) => {
              const winner = (m.results || []).find((r) => r.booyah || r.placement === 1);
              const wt = workState.teams.find((t) => t.id === winner?.teamId);
              return `
                <div class="url-row">
                  <div class="url-info">
                    <div class="url-name">Match #${m.matchNumber} — ${escapeHtml(m.map)}</div>
                    <div style="font-size:11px;color:var(--ff-text-muted);">Winner: <strong style="color:var(--ff-accent)">${escapeHtml(wt?.name || '—')}</strong> (${winner?.kills || 0} Kills, ${winner?.totalPts || 0} Pts)</div>
                  </div>
                  <button class="btn btn-sm btn-danger" data-del-match="${idx}" type="button">Delete</button>
                </div>
              `;
            }).join('')}
      </div>
    </div>

    <div class="card">
      <div class="card-title">Current Live Match Preview (Match #${workState.match.number} • ${escapeHtml(workState.match.map)})</div>
      <table class="data-table">
        <thead><tr><th>Pos</th><th>Team</th><th class="num">Alive</th><th class="num">Kills</th><th class="num">Pos Pts</th><th class="num">Total</th></tr></thead>
        <tbody>
          ${current.map((s) => `
            <tr>
              <td>${s.placement ? `#${s.placement}` : '—'}</td>
              <td><strong>${escapeHtml(s.team.tag)}</strong> ${escapeHtml(s.team.name)}</td>
              <td class="num">${s.alive}/4</td>
              <td class="num">${s.kills}</td>
              <td class="num">${s.placementPts}</td>
              <td class="num"><strong>${s.totalPts}</strong></td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>
  `;

  el.querySelector('#st-reset-tournament-btn')?.addEventListener('click', async () => {
    if (pendingResetAction !== 'st-scores') {
      armPendingReset('st-scores', renderStandingsPanel, 'Click again within 5s to clear match history & reset scores to Match #1');
      return;
    }
    const ok = await runTeamReset('scores', { clearHistory: true });
    if (ok) toast('Tournament scores & history reset to Match #1 (teams kept). Use Undo to revert.', 'ok');
  });
  el.querySelector('#st-replay-btn').addEventListener('click', () => {
    stCfg.replaySeq = (Number(stCfg.replaySeq) || 0) + 1;
    workState.overlay.layers.standings = true;
    commitChange();
    toast('Replaying standings reveal (12 → 1)', 'ok');
  });
  el.querySelector('#st-show-btn').addEventListener('click', () => {
    workState.overlay.layers.standings = !workState.overlay.layers.standings;
    commitChange();
  });
  el.querySelector('#st-copy-overall').addEventListener('click', () => copyText(`${window.location.origin}/overlay?mode=standings`));
  el.querySelector('#st-copy-match').addEventListener('click', () => copyText(`${window.location.origin}/overlay?mode=matchresults`));
  el.querySelector('#st-char1-file')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const prev = stCfg.char1Url;
    const uploaded = await uploadMediaFile(file, { allowVideo: false });
    if (!uploaded) return;
    stCfg.char1Url = uploaded.url;
    commitChange();
    if (prev && prev !== uploaded.url) deleteMediaFile(prev);
  });
  el.querySelector('#st-char1-clear')?.addEventListener('click', () => {
    const prev = stCfg.char1Url;
    stCfg.char1Url = '';
    commitChange();
    if (prev) deleteMediaFile(prev);
  });
  el.querySelector('#st-char2-file')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const prev = stCfg.char2Url;
    const uploaded = await uploadMediaFile(file, { allowVideo: false });
    if (!uploaded) return;
    stCfg.char2Url = uploaded.url;
    commitChange();
    if (prev && prev !== uploaded.url) deleteMediaFile(prev);
  });
  el.querySelector('#st-char2-clear')?.addEventListener('click', () => {
    const prev = stCfg.char2Url;
    stCfg.char2Url = '';
    commitChange();
    if (prev) deleteMediaFile(prev);
  });
  el.querySelector('#st-bg-file')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const prev = stCfg.bgUrl;
    const uploaded = await uploadMediaFile(file, { allowVideo: true });
    if (!uploaded) return;
    stCfg.bgUrl = uploaded.url;
    commitChange();
    if (prev && prev !== uploaded.url) deleteMediaFile(prev);
  });
  el.querySelector('#st-bg-clear')?.addEventListener('click', () => {
    const prev = stCfg.bgUrl;
    stCfg.bgUrl = '';
    commitChange();
    if (prev) deleteMediaFile(prev);
  });
  el.querySelector('#st-casters')?.addEventListener('change', (e) => { stCfg.casterMode = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#st-show-posters')?.addEventListener('change', (e) => { stCfg.showPosters = e.target.checked; commitChange({ reRender: false }); });
  el.querySelector('#st-title-in')?.addEventListener('input', (e) => { stCfg.title = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#st-heading-in')?.addEventListener('input', (e) => { stCfg.posterHeading = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#st-week-in')?.addEventListener('input', (e) => { stCfg.weekDay = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#st-side-in')?.addEventListener('input', (e) => { stCfg.sideText = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#st-yt-in')?.addEventListener('input', (e) => { stCfg.youtube = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#st-ig-in')?.addEventListener('input', (e) => { stCfg.instagram = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#st-dc-in')?.addEventListener('input', (e) => { stCfg.discord = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#st-dim-in')?.addEventListener('input', (e) => {
    const pct = Number(e.target.value);
    stCfg.dimOpacity = pct / 100;
    el.querySelector('#st-dim-val').textContent = `${pct}%`;
    commitChange({ reRender: false });
  });
  el.querySelectorAll('[data-ppts]').forEach((inp) => {
    inp.addEventListener('change', () => {
      workState.tournament.placementPoints[Number(inp.dataset.ppts)] = Number(inp.value) || 0;
      commitChange();
    });
  });
  el.querySelector('#cfg-killpts').addEventListener('change', (e) => {
    workState.tournament.killPoints = Math.max(0, Number(e.target.value) || 0);
    commitChange();
  });
  el.querySelectorAll('[data-del-match]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!confirm('Remove this match from Standings history?')) return;
      workState.matchHistory.splice(Number(btn.dataset.delMatch), 1);
      commitChange();
    });
  });
}

// ============ TAB 5: TEAMS & BRANDING ============
function renderTeamsPanel() {
  const el = document.getElementById('panel-teams');
  if (!el || !workState) return;
  const t = workState.tournament;
  const selectedTeam = workState.teams.find((x) => x.id === selectedTeamEditId) || workState.teams[0];

  el.innerHTML = `
    <div class="card">
      <div class="card-title">
        <span>Tournament Branding</span>
        <button class="btn btn-sm btn-primary" id="br-open-themes" type="button">Upload Official Logo &amp; Banners →</button>
      </div>
      <div class="grid-3" style="margin-bottom:10px;">
        <div class="field"><label>Tournament Name</label><input class="input" id="br-name" value="${escapeHtml(t.name)}" /></div>
        <div class="field"><label>Short Tag</label><input class="input" id="br-short" value="${escapeHtml(t.shortName)}" /></div>
        <div class="field"><label>Stage / Day</label><input class="input" id="br-stage" value="${escapeHtml(t.stage)}" /></div>
      </div>
      <div class="grid-2">
        <div class="field"><label>Sponsor Badge Text</label><input class="input" id="br-sponsor" value="${escapeHtml(t.sponsorText)}" /></div>
        <div class="field"><label>Total Matches</label><input class="input" id="br-total" type="number" min="1" max="24" value="${t.totalMatches || 6}" /></div>
      </div>
      <div style="margin-top:8px;font-size:11px;color:var(--ff-text-muted);">
        Official Logo: <strong style="color:var(--ff-accent);">${workState.media?.officialLogoUrl ? 'Uploaded' : 'Not set'}</strong> — upload your official logo and MP4/JPG live banners in the <strong>Banners &amp; Media</strong> tab.
      </div>
    </div>

    <div class="card">
      <div class="card-title">
        <span>New Tournament Team Reset</span>
        <span class="meta">Keeps all themes, banners, ticker, Top Bar &amp; green screen settings · Undo supported</span>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
        <button class="btn btn-sm ${pendingResetAction === 'tm-scores' ? 'btn-danger' : 'btn-primary'}" id="tm-reset-scores" type="button">
          ${pendingResetAction === 'tm-scores' ? 'Confirm Reset Scores?' : 'Reset Scores & History'}
        </button>
        <button class="btn btn-sm btn-danger" id="tm-reset-blank" type="button">
          ${pendingResetAction === 'tm-blank' ? 'Confirm Clear All 12?' : 'Clear All 12 Teams (Blank)'}
        </button>
        <button class="btn btn-sm ${pendingResetAction === 'tm-demo' ? 'btn-danger' : ''}" id="tm-reset-demo" type="button">
          ${pendingResetAction === 'tm-demo' ? 'Confirm Demo Teams?' : 'Restore Default Demo Teams'}
        </button>
        ${pendingResetAction?.startsWith('tm-') ? `<button class="btn btn-sm" id="tm-reset-cancel" type="button">Cancel</button>` : ''}
      </div>
      <div style="margin-top:8px;font-size:11.5px;color:var(--ui-text-secondary);line-height:1.45;">
        <strong>Reset Scores &amp; History:</strong> keeps team names/logos, clears Match History &amp; bonus points, resets to Match #1. &nbsp;
        <strong>Clear All 12 Teams (Blank):</strong> wipes all names, logos, squad photos &amp; player IGNs to fresh <code>TEAM 1–12</code> slots for a brand new tournament.
      </div>
    </div>

    <div class="card">
      <div class="card-title">
        <span>Edit Squad Roster (12 Slots)</span>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <select class="select" id="tm-select" style="width:240px;">
            ${workState.teams.map((tm) => `<option value="${tm.id}" ${tm.id === selectedTeam.id ? 'selected' : ''}>Slot ${tm.slot}: ${escapeHtml(tm.tag)} — ${escapeHtml(tm.name)}</option>`).join('')}
          </select>
          <button class="btn btn-sm btn-danger" id="tm-reset-slot" type="button" title="Reset only this selected team slot to blank">
            ${pendingResetAction === 'tm-single' ? 'Confirm?' : 'Reset Slot'}
          </button>
        </div>
      </div>
      <div class="grid-4" style="margin-bottom:12px;">
        <div class="field"><label>Tag (max 4)</label><input class="input" id="tm-tag" value="${escapeHtml(selectedTeam.tag)}" /></div>
        <div class="field"><label>Full Team Name</label><input class="input" id="tm-name" value="${escapeHtml(selectedTeam.name)}" /></div>
        <div class="field"><label>Team Color</label><input class="input" id="tm-color" type="color" value="${escapeHtml(selectedTeam.color)}" style="height:34px;padding:2px;" /></div>
        <div class="field"><label>Bonus Pts</label><input class="input" id="tm-bonus" type="number" value="${selectedTeam.bonusPts || 0}" /></div>
      </div>
      <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:14px;padding:10px 12px;background:var(--ff-bg-elevated);border:1px solid var(--ui-border);border-radius:8px;">
        <div id="tm-logo-preview">${teamBadgeMarkup(selectedTeam, 48)}</div>
        <div class="field" style="flex:1;min-width:220px;">
          <label>Team Logo (Upload PNG/JPG/WebP or paste URL — auto badge if blank)</label>
          <input class="input" id="tm-logo" placeholder="https://...png or click Upload Team Logo" value="${escapeHtml(selectedTeam.logoUrl || '')}" />
        </div>
        <div style="display:flex;gap:6px;align-items:center;padding-top:16px;">
          <label class="btn btn-sm btn-primary" style="cursor:pointer;">
            Upload Logo
            <input type="file" id="tm-logo-file" accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp" style="display:none;" />
          </label>
          ${selectedTeam.logoUrl ? `<button class="btn btn-sm btn-danger" id="tm-logo-clear" type="button">Remove</button>` : ''}
        </div>
      </div>
      <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:14px;padding:10px 12px;background:var(--ff-bg-elevated);border:1px solid var(--ui-border);border-radius:8px;">
        <div id="tm-photo-preview" style="width:74px;height:48px;border-radius:6px;overflow:hidden;border:1px dashed var(--ui-border-strong);background:rgba(255,255,255,0.03);display:flex;align-items:center;justify-content:center;flex-shrink:0;">
          ${sanitizeMediaUrl(selectedTeam.photoUrl || '')
            ? `<img src="${escapeHtml(sanitizeMediaUrl(selectedTeam.photoUrl || ''))}" alt="" style="width:100%;height:100%;object-fit:contain;display:block;" />`
            : `<span style="font-size:10px;color:var(--ui-text-dim);text-align:center;line-height:1.15;">Squad<br/>Photo</span>`}
        </div>
        <div class="field" style="flex:1;min-width:220px;">
          <label>Squad Group Photo (Optional · PNG cutout recommended — or upload individual player photos below)</label>
          <input class="input" id="tm-photo" placeholder="https://...png or click Upload Squad Photo" value="${escapeHtml(selectedTeam.photoUrl || '')}" />
        </div>
        <div style="display:flex;gap:6px;align-items:center;padding-top:16px;flex-wrap:wrap;">
          <label class="btn btn-sm" style="cursor:pointer;">
            Upload Photo
            <input type="file" id="tm-photo-file" accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp" style="display:none;" />
          </label>
          ${selectedTeam.photoUrl ? `<button class="btn btn-sm btn-danger" id="tm-photo-clear" type="button">Remove</button>` : ''}
          <button class="btn btn-sm btn-primary" id="tm-elim-preview" type="button" title="Test the Team Eliminated banner live on /overlay">Preview Elim Card</button>
        </div>
      </div>
      <div class="grid-2">
        ${selectedTeam.players.map((p, idx) => {
          const pLogo = sanitizeMediaUrl(p.logoUrl || '');
          return `
            <div style="display:flex;flex-direction:column;gap:8px;padding:10px;background:var(--ff-bg-elevated);border:1px solid var(--ui-border);border-radius:8px;">
              <div style="display:grid;grid-template-columns:1fr 110px 76px;gap:6px;align-items:end;">
                <div class="field"><label>Player ${idx + 1} Name (IGN)</label><input class="input" data-ep-ign="${idx}" value="${escapeHtml(p.ign)}" /></div>
                <div class="field"><label>Role</label><input class="input" data-ep-role="${idx}" value="${escapeHtml(p.role)}" /></div>
                <div class="field"><label>Damage</label><input class="input" type="number" data-ep-dmg="${idx}" value="${p.damage || 0}" /></div>
              </div>
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                ${pLogo
                  ? `<img src="${escapeHtml(pLogo)}" alt="" style="width:30px;height:30px;border-radius:6px;object-fit:cover;border:1px solid var(--ui-border-strong);background:#0c1018;" />`
                  : `<span style="width:30px;height:30px;border-radius:6px;display:inline-flex;align-items:center;justify-content:center;font-size:11px;font-weight:700;color:var(--ui-text-muted);border:1px dashed var(--ui-border-strong);background:rgba(255,255,255,0.02);">${escapeHtml((p.ign || 'P').slice(0, 1).toUpperCase())}</span>`}
                <input class="input" style="flex:1;min-width:120px;font-size:11.5px;padding:5px 8px;" data-ep-logo="${idx}" placeholder="Player photo URL (for Eliminated Banner)" value="${escapeHtml(p.logoUrl || '')}" />
                <label class="btn btn-sm" style="cursor:pointer;">
                  Upload Photo
                  <input type="file" data-ep-logo-file="${idx}" accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp" style="display:none;" />
                </label>
                ${pLogo ? `<button class="btn btn-sm btn-danger" data-ep-logo-clear="${idx}" type="button" title="Remove player photo">&times;</button>` : ''}
              </div>
            </div>
          `;
        }).join('')}
      </div>
    </div>
  `;

  el.querySelector('#br-open-themes').addEventListener('click', () => {
    document.querySelector('.op-tab[data-tab="banners"]')?.click();
  });

  ['#br-name', '#br-short', '#br-stage', '#br-sponsor', '#br-total'].forEach((id) => {
    el.querySelector(id).addEventListener('change', () => {
      t.name = el.querySelector('#br-name').value;
      t.shortName = el.querySelector('#br-short').value;
      t.stage = el.querySelector('#br-stage').value;
      t.sponsorText = el.querySelector('#br-sponsor').value;
      t.totalMatches = Math.max(1, Number(el.querySelector('#br-total').value) || 6);
      commitChange();
    });
  });

  el.querySelector('#tm-reset-scores')?.addEventListener('click', async () => {
    if (pendingResetAction !== 'tm-scores') {
      armPendingReset('tm-scores', renderTeamsPanel, 'Click again within 5s to reset scores, bonus pts & match history to Match #1');
      return;
    }
    const ok = await runTeamReset('scores', { clearHistory: true });
    if (ok) toast('Scores & match history reset to Match #1 (teams kept).', 'ok');
  });
  el.querySelector('#tm-reset-blank')?.addEventListener('click', async () => {
    if (pendingResetAction !== 'tm-blank') {
      armPendingReset('tm-blank', renderTeamsPanel, 'Click again within 5s to clear all 12 teams to blank slots & Match #1');
      return;
    }
    const ok = await runTeamReset('blank', { clearHistory: true });
    if (ok) toast('All 12 team slots cleared to blank for your new tournament!', 'ok');
  });
  el.querySelector('#tm-reset-demo')?.addEventListener('click', async () => {
    if (pendingResetAction !== 'tm-demo') {
      armPendingReset('tm-demo', renderTeamsPanel, 'Click again within 5s to restore default demo teams (overlay settings kept)');
      return;
    }
    const ok = await runTeamReset('demo', { clearHistory: true });
    if (ok) toast('Default demo teams restored (overlay & themes kept).', 'ok');
  });
  el.querySelector('#tm-reset-cancel')?.addEventListener('click', () => {
    clearPendingReset();
    renderTeamsPanel();
  });
  el.querySelector('#tm-reset-slot')?.addEventListener('click', async () => {
    if (pendingResetAction !== 'tm-single') {
      armPendingReset('tm-single', renderTeamsPanel, `Click again within 5s to reset Slot ${selectedTeam.slot} (${selectedTeam.tag})`);
      return;
    }
    const ok = await runTeamReset('single', { teamId: selectedTeam.id });
    if (ok) toast(`Slot ${selectedTeam.slot} reset to blank.`, 'ok');
  });

  el.querySelector('#tm-select').addEventListener('change', (e) => {
    clearPendingReset();
    selectedTeamEditId = e.target.value;
    renderTeamsPanel();
  });

  const saveTeam = () => {
    selectedTeam.tag = el.querySelector('#tm-tag').value.toUpperCase().slice(0, 4);
    selectedTeam.name = el.querySelector('#tm-name').value;
    selectedTeam.color = el.querySelector('#tm-color').value;
    selectedTeam.bonusPts = Number(el.querySelector('#tm-bonus').value) || 0;
    selectedTeam.logoUrl = el.querySelector('#tm-logo').value.trim();
    commitChange();
    const prev = el.querySelector('#tm-logo-preview');
    if (prev) prev.innerHTML = teamBadgeMarkup(selectedTeam, 48);
  };
  ['#tm-tag', '#tm-name', '#tm-color', '#tm-bonus', '#tm-logo'].forEach((id) => el.querySelector(id).addEventListener('change', saveTeam));

  el.querySelector('#tm-logo-file')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const uploaded = await uploadMediaFile(file, { allowVideo: false });
    if (uploaded?.url) {
      selectedTeam.logoUrl = uploaded.url;
      commitChange();
      renderTeamsPanel();
    }
    e.target.value = '';
  });

  el.querySelector('#tm-logo-clear')?.addEventListener('click', () => {
    selectedTeam.logoUrl = '';
    commitChange();
    renderTeamsPanel();
  });

  el.querySelector('#tm-photo')?.addEventListener('change', (e) => {
    selectedTeam.photoUrl = e.target.value.trim();
    commitChange();
    renderTeamsPanel();
  });
  el.querySelector('#tm-photo-file')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const uploaded = await uploadMediaFile(file, { allowVideo: false });
    if (uploaded?.url) {
      selectedTeam.photoUrl = uploaded.url;
      commitChange();
      renderTeamsPanel();
    }
    e.target.value = '';
  });
  el.querySelector('#tm-photo-clear')?.addEventListener('click', () => {
    selectedTeam.photoUrl = '';
    commitChange();
    renderTeamsPanel();
  });
  el.querySelector('#tm-elim-preview')?.addEventListener('click', () => {
    const stats = getMatchTeamStats(selectedTeam, workState.tournament);
    const previewPlace = Number(selectedTeam.placement) || 8;
    const previewPts = getPlacementPoints(previewPlace, workState.tournament);
    sync.sendAlert({
      kind: 'wiped',
      title: `${selectedTeam.name} ELIMINATED`,
      subtitle: `${selectedTeam.tag} · FINISHED #${previewPlace}`,
      teamId: selectedTeam.id,
      teamName: selectedTeam.name,
      teamLogo: selectedTeam.logoUrl || '',
      teamPhoto: selectedTeam.photoUrl || '',
      playerPhotos: (selectedTeam.players || []).map((p) => p.logoUrl || '').filter(Boolean),
      placement: previewPlace,
      posPts: previewPts,
      elims: stats.kills,
      teamTag: `#${previewPlace}`,
      teamColor: selectedTeam.color || '#df8532',
      durationMs: 5500,
    });
    toast(`Previewing ${selectedTeam.tag} Eliminated Card live!`, 'ok');
  });

  el.querySelectorAll('[data-ep-ign]').forEach((inp) => {
    inp.addEventListener('change', () => { selectedTeam.players[Number(inp.dataset.epIgn)].ign = inp.value; commitChange(); });
  });
  el.querySelectorAll('[data-ep-role]').forEach((inp) => {
    inp.addEventListener('change', () => { selectedTeam.players[Number(inp.dataset.epRole)].role = inp.value.toUpperCase(); commitChange(); });
  });
  el.querySelectorAll('[data-ep-dmg]').forEach((inp) => {
    inp.addEventListener('change', () => { selectedTeam.players[Number(inp.dataset.epDmg)].damage = Math.max(0, Number(inp.value) || 0); commitChange(); });
  });
  el.querySelectorAll('[data-ep-logo]').forEach((inp) => {
    inp.addEventListener('change', () => {
      selectedTeam.players[Number(inp.dataset.epLogo)].logoUrl = inp.value.trim();
      commitChange();
      renderTeamsPanel();
    });
  });
  el.querySelectorAll('[data-ep-logo-file]').forEach((inp) => {
    inp.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const idx = Number(inp.dataset.epLogoFile);
      const uploaded = await uploadMediaFile(file, { allowVideo: false });
      if (uploaded?.url) {
        selectedTeam.players[idx].logoUrl = uploaded.url;
        commitChange();
        renderTeamsPanel();
      }
      e.target.value = '';
    });
  });
  el.querySelectorAll('[data-ep-logo-clear]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.epLogoClear);
      selectedTeam.players[idx].logoUrl = '';
      commitChange();
      renderTeamsPanel();
    });
  });
}

// ============ TAB 6: OBS & LINKS ============
function renderObsPanel() {
  const el = document.getElementById('panel-obs');
  if (!el) return;
  const origin = window.location.origin;

  const sources = [
    { name: 'Master Live Overlay (All Active Layers)', url: `${origin}/overlay`, desc: 'Recommended: add ONE 1920x1080 Browser Source in OBS and control everything here.' },
    { name: 'In-Match HUD Only (Top Bar + Side Board + Alerts)', url: `${origin}/overlay?mode=hud`, desc: 'Layer separately over Free Fire gameplay capture.' },
    { name: 'Gameplay Overlay (Top Bar + Side Board + Facecam)', url: `${origin}/overlay?mode=gameplay`, desc: 'Transparent gameplay layer with frameless corner facecam slot that coordinates with HUD.' },
    { name: 'Facecam Only (Transparent Position / Tag / Optional Frame)', url: `${origin}/overlay?mode=facecam`, desc: 'Isolated transparent facecam tag and optional light frame for background-removed webcams.' },
    { name: 'Top Match Bar Only', url: `${origin}/overlay?mode=topbar`, desc: 'Match #, Map, Zone Clock, Teams/Alive/Kills.' },
    { name: 'Side Live Team Board Only', url: `${origin}/overlay?mode=sideboard`, desc: '12-squad alive pips and kills vertical board.' },
    { name: 'Kill & Squad Wipe Alert Feed Only', url: `${origin}/overlay?mode=alerts`, desc: 'Pop-up First Blood / Wipe / Booyah alerts.' },
    { name: 'Overall Standings Fullscreen', url: `${origin}/overlay?mode=standings`, desc: '12-team overall points table.' },
    { name: 'Current Match Results Fullscreen', url: `${origin}/overlay?mode=matchresults`, desc: 'Single-match placement & kill points table.' },
    { name: 'Booyah! Celebration Banner', url: `${origin}/overlay?mode=booyah`, desc: 'Full winner celebration graphic.' },
    { name: 'MVP Spotlight Card', url: `${origin}/overlay?mode=mvp`, desc: 'Top fragger card with kills/damage/knocks.' },
    { name: 'Lower-Third + Ticker', url: `${origin}/overlay?mode=lowerthird`, desc: 'Caster/event bar and scrolling news strip.' },
    { name: 'Starting Soon / Be Ready / BRB Countdown', url: `${origin}/overlay?mode=brb`, desc: '1920x1080 Starting Soon / Be Ready screen with your uploaded MP4/JPG banner, official logo, countdown & top 3.' },
    { name: 'Fullscreen Imported Banner / MP4 Player', url: `${origin}/overlay?mode=banner`, desc: '1920x1080 full-screen MP4/WebM/JPG banner player with optional official logo & countdown.' },
    { name: 'Clash Squad 4v4 Scoreboard', url: `${origin}/overlay?mode=clashsquad`, desc: 'Clean 4v4 round bar for CS tournaments.' },
    ...CUSTOM_SCENES.map((sc) => ({
      name: sc.name,
      url: `${origin}/overlay?mode=${encodeURIComponent(sc.mode)}`,
      desc: sc.desc || '1920x1080 themed custom scene.',
    })),
  ];

  const controlsUrl = `${origin}/operator`;
  const allInOneUrl = `${origin}/overlay`;

  el.innerHTML = `
    <div class="card">
      <div class="card-title">Your 2 Broadcast URLs <span class="meta">Controls separate · Everything else in one URL</span></div>
      <div class="url-row is-primary">
        <div class="url-info">
          <div class="url-name">1. Overlay Controls Only (Private)</div>
          <span class="url-code">${escapeHtml(controlsUrl)}</span>
        </div>
        <div class="url-btns">
          <button class="btn btn-sm" data-copy-url="${escapeHtml(controlsUrl)}" type="button">Copy URL</button>
        </div>
      </div>
      <div class="url-row is-highlight">
        <div class="url-info">
          <div class="url-name">2. All-in-One Broadcast + Casters Join (OBS &amp; Casters)</div>
          <span class="url-code">${escapeHtml(allInOneUrl)}</span>
        </div>
        <div class="url-btns">
          <button class="btn btn-sm" data-copy-url="${escapeHtml(allInOneUrl)}" type="button">Copy URL</button>
          <a class="btn btn-sm btn-primary" href="${escapeHtml(allInOneUrl)}" target="_blank" rel="noopener">Open</a>
        </div>
      </div>
      <div style="margin-top:10px;font-size:12.5px;color:var(--ui-text-secondary);line-height:1.45;">
        Put <code>${escapeHtml(allInOneUrl)}</code> in OBS as <strong>one 1920&times;1080 Browser Source</strong>, and send the exact same URL to your casters and map observer. In a normal browser they click <strong>Join as Caster / Share Map</strong> to stream live straight into the cutout frames (OBS automatically hides the join button).
      </div>
    </div>

    <div class="card" id="rtc-peers-card"></div>

    <div class="card">
      <div class="card-title">OBS Studio WebSocket v5 Control <span class="meta">Optional direct scene switching</span></div>
      <div class="grid-3" style="margin-bottom:10px;">
        <div class="field"><label>OBS WebSocket URL</label><input class="input" id="obs-url" value="ws://127.0.0.1:4455" /></div>
        <div class="field"><label>Password (from OBS Settings)</label><input class="input" id="obs-pass" type="password" placeholder="Leave blank if disabled" /></div>
        <div class="field"><label>Connection</label>
          <div style="display:flex;gap:6px;">
            <button class="btn ${obs.connected ? 'btn-danger' : 'btn-primary'}" id="obs-connect-btn" type="button">${obs.connected ? 'Disconnect OBS' : 'Connect OBS'}</button>
          </div>
        </div>
      </div>
      ${obs.connected ? `
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px;">
          <button class="btn btn-sm ${obsStreaming ? 'btn-danger' : 'btn-live'}" id="obs-stream-btn" type="button">${obsStreaming ? 'Stop Stream' : 'Start Stream'}</button>
          <button class="btn btn-sm ${obsRecording ? 'btn-danger' : ''}" id="obs-rec-btn" type="button">${obsRecording ? 'Stop Recording' : 'Start Recording'}</button>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          ${obsScenes.map((sc) => `<button class="btn btn-sm ${sc === obsCurrentScene ? 'btn-primary' : ''}" data-obs-scene="${escapeHtml(sc)}" type="button">${escapeHtml(sc)}</button>`).join('')}
        </div>
      ` : `<div style="font-size:12.5px;color:var(--ui-text-secondary);">In OBS Studio: go to <strong>Tools → WebSocket Server Settings</strong>, enable it (port <code>4455</code>), then click <strong>Connect OBS</strong>. Even without this, all Browser Source overlays sync live via LiveFrame.OBS Studio.</div>`}
    </div>

    <div class="card">
      <div class="card-title">Optional Separate OBS Source URLs <span class="meta">Width: 1920 • Height: 1080 • Transparent by default</span></div>
      <div class="note-box">
        <strong style="color:var(--ui-accent);">Local OBS webcam / map fallback (optional):</strong>
        If you ever want to use a local OBS <strong>Video Capture Device</strong> or <strong>Game Capture</strong> instead of the built-in live join, put the Browser Source <strong>on top</strong> in OBS and your live camera/map <strong>underneath it</strong>. Empty cutouts stay 100% transparent.
      </div>
      ${healthInfo.lanUrls?.length ? `<div class="note-box">LAN Controls: <code>${escapeHtml(healthInfo.lanUrls[0])}/operator</code> &nbsp;·&nbsp; LAN Broadcast + Casters: <code>${escapeHtml(healthInfo.lanUrls[0])}/overlay</code></div>` : ''}
      ${sources.map((s) => `
        <div class="url-row">
          <div class="url-info">
            <div class="url-name">${escapeHtml(s.name)}</div>
            <span class="url-code">${escapeHtml(s.url)}</span>
          </div>
          <div class="url-btns">
            <button class="btn btn-sm" data-copy-url="${escapeHtml(s.url)}" type="button">Copy URL</button>
            <a class="btn btn-sm btn-primary" href="${escapeHtml(s.url)}" target="_blank" rel="noopener">Open Tab</a>
          </div>
        </div>
      `).join('')}
    </div>

    <div class="card">
      <div class="card-title">Backup, Restore &amp; Reset</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
        <a class="btn" href="/api/export" download>Export Tournament JSON</a>
        <label class="btn" style="cursor:pointer;">
          Import Tournament JSON
          <input type="file" id="import-json" accept="application/json" style="display:none;" />
        </label>
        <button class="btn ${pendingResetAction === 'obs-scores' ? 'btn-danger' : ''}" id="obs-reset-scores-btn" type="button">
          ${pendingResetAction === 'obs-scores' ? 'Confirm Reset Scores?' : 'Reset Scores (Keep Teams)'}
        </button>
        <button class="btn btn-danger" id="obs-reset-blank-btn" type="button">
          ${pendingResetAction === 'obs-blank' ? 'Confirm Clear Teams?' : 'Clear All 12 Teams'}
        </button>
        <button class="btn btn-danger" id="reset-all-btn" type="button" style="margin-left:auto;">
          ${pendingResetAction === 'obs-all' ? 'Confirm Full Demo Reset?' : 'Reset Everything to Demo'}
        </button>
      </div>
    </div>
  `;

  el.querySelector('#obs-connect-btn').addEventListener('click', async () => {
    if (obs.connected) {
      obs.disconnect();
      renderObsPanel();
      return;
    }
    try {
      await obs.connect(el.querySelector('#obs-url').value.trim(), el.querySelector('#obs-pass').value);
      toast('Connected to OBS Studio!', 'ok');
    } catch (err) {
      toast(err.message || 'Could not reach OBS WebSocket', 'err');
    }
    renderObsPanel();
  });

  if (obs.connected) {
    el.querySelector('#obs-stream-btn')?.addEventListener('click', () => obs.toggleStream().catch((e) => toast(e.message, 'err')));
    el.querySelector('#obs-rec-btn')?.addEventListener('click', () => obs.toggleRecord().catch((e) => toast(e.message, 'err')));
    el.querySelectorAll('[data-obs-scene]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const sceneName = btn.dataset.obsScene;
        sync.sendTransition({ label: sceneName });
        obs.setScene(sceneName).catch((e) => toast(e.message, 'err'));
      });
    });
  }

  renderRtcPeersCard();

  el.querySelectorAll('[data-copy-url]').forEach((btn) => {
    btn.addEventListener('click', () => copyText(btn.dataset.copyUrl));
  });

  el.querySelector('#import-json').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const res = await fetch('/api/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ state: parsed }),
      });
      const data = await res.json();
      if (data.ok) toast('Tournament imported & pushed live!', 'ok');
      else toast(data.error || 'Invalid file', 'err');
    } catch {
      toast('Invalid JSON file', 'err');
    }
  });

  el.querySelector('#obs-reset-scores-btn')?.addEventListener('click', async () => {
    if (pendingResetAction !== 'obs-scores') {
      armPendingReset('obs-scores', renderObsPanel, 'Click again within 5s to reset scores & match history to Match #1');
      return;
    }
    const ok = await runTeamReset('scores', { clearHistory: true });
    if (ok) toast('Scores & match history reset to Match #1 (teams & overlays kept).', 'ok');
  });

  el.querySelector('#obs-reset-blank-btn')?.addEventListener('click', async () => {
    if (pendingResetAction !== 'obs-blank') {
      armPendingReset('obs-blank', renderObsPanel, 'Click again within 5s to clear all 12 teams to blank slots');
      return;
    }
    const ok = await runTeamReset('blank', { clearHistory: true });
    if (ok) toast('All 12 team slots cleared to blank (overlays & themes kept).', 'ok');
  });

  el.querySelector('#reset-all-btn').addEventListener('click', async () => {
    if (pendingResetAction !== 'obs-all') {
      armPendingReset('obs-all', renderObsPanel, 'Click again within 5s to reset EVERYTHING (including themes & overlays) to demo');
      return;
    }
    clearPendingReset();
    await fetch('/api/reset-all', { method: 'POST' });
    toast('Studio reset to default tournament data', 'info');
  });
}

// ============ TAB 6: THEMES ============
function getThemeById(id) {
  return (workState?.themes || []).find((th) => th.id === id) || null;
}

function getPreviewIframe() {
  return document.getElementById('preview-iframe');
}

function syncPreviewThemeOverride() {
  const iframe = getPreviewIframe();
  const banner = document.getElementById('theme-preview-banner');
  const label = document.getElementById('theme-preview-label');
  const th = previewThemeId ? getThemeById(previewThemeId) : null;
  if (!th) {
    previewThemeId = null;
    banner?.classList.remove('visible');
    if (iframe?.contentWindow) {
      iframe.contentWindow.postMessage({ type: 'clear_preview_theme' }, window.location.origin);
    }
    return;
  }
  banner?.classList.add('visible');
  if (label) label.textContent = `Previewing: ${th.name}`;
  if (iframe?.contentWindow) {
    iframe.contentWindow.postMessage({ type: 'preview_theme', theme: deepClone(th) }, window.location.origin);
  }
}

function activateTheme(themeId) {
  const th = getThemeById(themeId);
  if (!th || !workState) return;
  workState.activeThemeId = th.id;
  syncActiveThemeSnapshot(workState);
  previewThemeId = null;
  commitChange({ recordUndo: true });
  syncPreviewThemeOverride();
  toast(syncMode === 'staged' ? `Staged theme "${th.name}" — press Push Live (P)` : `Theme "${th.name}" is now live`, 'ok');
}

function extractAssetFileName(url, themeId) {
  const m = String(url || '').match(/^\/theme-assets\/([^/]+)\/([a-f0-9-]+\.(png|jpg|webp|mp4|webm))$/i);
  if (!m) return null;
  if (decodeURIComponent(m[1]) !== themeId) return null;
  return m[2];
}

async function deleteServerThemeAsset(themeId, url) {
  const fileName = extractAssetFileName(url, themeId);
  if (!fileName) return;
  await fetch(`/api/themes/${encodeURIComponent(themeId)}/assets/${encodeURIComponent(fileName)}`, {
    method: 'DELETE',
  }).catch(() => {});
}

async function uploadThemeFile(themeId, file, allowVideo = true) {
  if (!file) return null;
  const maxBytes = 15 * 1024 * 1024;
  if (file.size > maxBytes) {
    toast('File too large (max 15 MB)', 'err');
    return null;
  }
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  const allowed = allowVideo ? ['png', 'jpg', 'jpeg', 'webp', 'mp4', 'webm'] : ['png', 'jpg', 'jpeg', 'webp'];
  if (!allowed.includes(ext)) {
    toast(`Allowed formats: ${allowed.join(', ').toUpperCase()}`, 'err');
    return null;
  }
  const mimeMap = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    mp4: 'video/mp4',
    webm: 'video/webm',
  };
  try {
    const res = await fetch(`/api/themes/${encodeURIComponent(themeId)}/upload`, {
      method: 'POST',
      headers: { 'Content-Type': mimeMap[ext] || 'application/octet-stream' },
      body: file,
    });
    const data = await res.json();
    if (!data.ok) {
      toast(data.error || 'Upload failed', 'err');
      return null;
    }
    toast(`Uploaded ${data.format.toUpperCase()} (${Math.round(data.size / 1024)} KB)`, 'ok');
    return data.url;
  } catch {
    toast('Upload failed — check connection', 'err');
    return null;
  }
}

function renderMediaThumb(url, { contain = false, emptyText = 'No file uploaded (neutral placeholder)' } = {}) {
  const safe = sanitizeMediaUrl(url);
  if (!safe) return `<div class="upload-thumb-wrap">${escapeHtml(emptyText)}</div>`;
  if (isVideoUrl(safe)) {
    return `<div class="upload-thumb-wrap"><video src="${escapeHtml(safe)}" autoplay loop muted playsinline></video></div>`;
  }
  return `<div class="upload-thumb-wrap ${contain ? 'contain' : ''}"><img src="${escapeHtml(safe)}" alt="" /></div>`;
}

function exportThemeJson(th) {
  const blob = new Blob([JSON.stringify(th, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  const slug = th.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'theme';
  a.href = URL.createObjectURL(blob);
  a.download = `quill-theme-${slug}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  toast(`Exported "${th.name}"`, 'ok');
}

function renderThemesPanel() {
  const el = document.getElementById('panel-themes');
  if (!el || !workState) return;
  if (!Array.isArray(workState.themes) || workState.themes.length === 0) {
    workState.themes = [createDefaultTheme()];
    workState.activeThemeId = workState.themes[0].id;
  }
  if (!selectedThemeId || !getThemeById(selectedThemeId)) {
    selectedThemeId = workState.activeThemeId || workState.themes[0].id;
  }
  const theme = getThemeById(selectedThemeId);
  const slot = theme.sceneSlots?.[selectedThemeSceneSlot] || {
    background: '', characters: [], frame: '', sideArt: '', transitionPanels: [],
  };
  const lockOn = Boolean(workState.themeScheduleLock);

  const singleUploadCard = (slotKey, title, hint, value, { allowVideo = false, contain = false } = {}) => `
    <div class="upload-slot-box">
      <div class="upload-slot-head">
        <div>
          <div class="upload-slot-title">${escapeHtml(title)}</div>
          <div class="upload-slot-hint">${escapeHtml(hint)}</div>
        </div>
        <div style="display:flex;gap:4px;">
          <label class="btn btn-sm btn-primary" style="cursor:pointer;">
            Upload
            <input type="file" data-upload-single="${slotKey}" accept="${allowVideo ? '.png,.jpg,.jpeg,.webp,.mp4,.webm' : '.png,.jpg,.jpeg,.webp'}" style="display:none;" />
          </label>
          ${value ? `<button class="btn btn-sm btn-danger" type="button" data-clear-single="${slotKey}">Clear</button>` : ''}
        </div>
      </div>
      ${renderMediaThumb(value, { contain })}
    </div>
  `;

  const multiUploadCard = (slotKey, title, hint, items, { allowVideo = false } = {}) => `
    <div class="upload-slot-box">
      <div class="upload-slot-head">
        <div>
          <div class="upload-slot-title">${escapeHtml(title)} (${(items || []).length})</div>
          <div class="upload-slot-hint">${escapeHtml(hint)}</div>
        </div>
        <label class="btn btn-sm btn-primary" style="cursor:pointer;">
          Add File
          <input type="file" data-upload-multi="${slotKey}" accept="${allowVideo ? '.png,.jpg,.jpeg,.webp,.mp4,.webm' : '.png,.jpg,.jpeg,.webp'}" style="display:none;" />
        </label>
      </div>
      ${(items || []).length > 0 ? `
        <div class="upload-multi-grid">
          ${items.map((url, idx) => {
            const safe = sanitizeMediaUrl(url);
            const media = isVideoUrl(safe)
              ? `<video src="${escapeHtml(safe)}" autoplay loop muted playsinline></video>`
              : `<img src="${escapeHtml(safe)}" alt="" />`;
            return `<div class="upload-multi-item">${media}<button type="button" class="upload-multi-del" data-del-multi="${slotKey}" data-del-idx="${idx}" title="Remove">×</button></div>`;
          }).join('')}
        </div>
      ` : `<div class="upload-thumb-wrap" style="height:64px;">No files uploaded (neutral placeholder)</div>`}
    </div>
  `;

  el.innerHTML = `
    <div class="card">
      <div class="card-title">
        <span>Theme Library (${workState.themes.length})</span>
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
          <button class="btn btn-sm ${lockOn ? 'btn-danger' : ''}" id="th-schedule-lock" type="button" title="When locked, automatic theme schedules are paused">
            ${lockOn ? 'Schedule Lock: ON' : 'Schedule Lock: OFF'}
          </button>
          <button class="btn btn-sm btn-primary" id="th-create-btn" type="button">+ New Theme</button>
          <label class="btn btn-sm" style="cursor:pointer;">
            Import JSON
            <input type="file" id="th-import-input" accept="application/json" style="display:none;" />
          </label>
        </div>
      </div>

      <div class="themes-bar" id="th-create-row" style="display:none;">
        <input class="input" id="th-new-name" placeholder="Theme name (e.g. Morning Scrims, Night Finals, Festival Cup)" style="max-width:340px;" />
        <button class="btn btn-sm btn-live" id="th-create-confirm" type="button">Create Theme</button>
        <button class="btn btn-sm" id="th-create-cancel" type="button">Cancel</button>
      </div>

      <div class="theme-list">
        ${workState.themes.map((th) => {
          const isLive = th.id === workState.activeThemeId;
          const isSel = th.id === theme.id;
          const isPrev = th.id === previewThemeId;
          const hasSched = Boolean(th.schedule?.enabled && th.schedule?.startAt && th.schedule?.endAt);
          return `
            <div class="theme-card ${isSel ? 'selected' : ''} ${isLive ? 'active-live' : ''}" data-select-theme="${escapeHtml(th.id)}">
              <div class="theme-card-head">
                <div class="theme-card-name">${escapeHtml(th.name)}</div>
                <div style="display:flex;gap:4px;">
                  ${isLive ? `<span class="pill ok" style="padding:2px 6px;font-size:9px;">Active</span>` : ''}
                  ${isPrev ? `<span class="pill warn" style="padding:2px 6px;font-size:9px;">Preview</span>` : ''}
                  ${hasSched ? `<span class="pill" style="padding:2px 6px;font-size:9px;">Sched</span>` : ''}
                </div>
              </div>
              <div class="theme-swatches">
                ${['primary', 'secondary', 'accent', 'text', 'panel'].map((ck) => `
                  <span class="theme-swatch-dot" title="${ck}: ${escapeHtml(th.colors?.[ck] || '')}" style="background:${escapeHtml(th.colors?.[ck] || 'transparent')};"></span>
                `).join('')}
              </div>
              <div class="theme-card-actions">
                <button class="btn btn-sm ${isPrev ? 'btn-primary' : ''}" type="button" data-preview-theme="${escapeHtml(th.id)}">${isPrev ? 'Stop Preview' : 'Preview'}</button>
                <button class="btn btn-sm btn-live" type="button" data-activate-theme="${escapeHtml(th.id)}" ${isLive ? 'disabled' : ''}>${isLive ? 'Live' : 'Activate'}</button>
                <button class="btn btn-sm" type="button" data-dup-theme="${escapeHtml(th.id)}">Duplicate</button>
                <button class="btn btn-sm" type="button" data-exp-theme="${escapeHtml(th.id)}">Export</button>
                <button class="btn btn-sm btn-danger" type="button" data-del-theme="${escapeHtml(th.id)}" ${workState.themes.length <= 1 ? 'disabled' : ''}>${pendingDeleteThemeId === th.id ? 'Confirm?' : 'Delete'}</button>
              </div>
            </div>
          `;
        }).join('')}
      </div>
    </div>

    <div class="card">
      <div class="card-title">
        <span>Editing Theme: <strong style="color:var(--ff-accent);">${escapeHtml(theme.name)}</strong></span>
        <div style="display:flex;gap:6px;">
          <button class="btn btn-sm" id="th-ed-preview" type="button">${previewThemeId === theme.id ? 'Stop Preview' : 'Preview in Output'}</button>
          <button class="btn btn-sm btn-live" id="th-ed-activate" type="button" ${theme.id === workState.activeThemeId ? 'disabled' : ''}>${syncMode === 'staged' ? 'Stage Activation' : 'Activate Live'}</button>
        </div>
      </div>

      <div class="grid-3" style="margin-bottom:12px;">
        <div class="field"><label>Theme Name</label><input class="input" id="th-ed-name" value="${escapeHtml(theme.name)}" /></div>
        <div class="field"><label>Heading Font</label><input class="input" id="th-ed-heading" value="${escapeHtml(theme.fonts?.heading || '')}" placeholder="e.g. 'Teko', sans-serif" /></div>
        <div class="field"><label>Body Font</label><input class="input" id="th-ed-body" value="${escapeHtml(theme.fonts?.body || '')}" placeholder="e.g. 'Inter', sans-serif" /></div>
      </div>
      <div class="field" style="margin-bottom:12px;">
        <label>Optional Font Stylesheet URL (https://fonts.googleapis.com/...)</label>
        <input class="input" id="th-ed-font-url" value="${escapeHtml(theme.fonts?.displayImportUrl || '')}" placeholder="https://fonts.googleapis.com/css2?family=Oswald:wght@500;700&display=swap" />
      </div>

      <div style="font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:var(--ff-text-muted);margin-bottom:6px;">Core Colours</div>
      <div class="grid-4" style="margin-bottom:12px;">
        ${[
          ['primary', 'Primary'],
          ['secondary', 'Secondary'],
          ['accent', 'Accent'],
          ['text', 'Text'],
          ['panel', 'Panel'],
          ['danger', 'Danger'],
          ['alive', 'Alive'],
          ['textMuted', 'Muted Text'],
        ].map(([k, lbl]) => {
          const val = theme.colors?.[k] || '';
          const isHex = /^#[0-9a-f]{6}$/i.test(val);
          return `<div class="field"><label>${lbl}</label><input class="input" data-te-color="${k}" type="${isHex ? 'color' : 'text'}" value="${escapeHtml(val)}" style="height:34px;padding:2px 6px;" /></div>`;
        }).join('')}
      </div>

      <div style="font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:var(--ff-text-muted);margin-bottom:6px;">Branding &amp; Socials</div>
      <div class="grid-2" style="margin-bottom:10px;">
        ${singleUploadCard('branding:orgLogo', 'Org Logo', 'PNG, JPG, WebP (max 15 MB)', theme.branding?.orgLogo || '', { contain: true })}
        ${singleUploadCard('branding:gameLogo', 'Game Logo', 'PNG, JPG, WebP (max 15 MB)', theme.branding?.gameLogo || '', { contain: true })}
      </div>
      <div class="grid-3" style="margin-bottom:12px;">
        <div class="field"><label>Hashtag</label><input class="input" id="th-ed-hashtag" placeholder="#FFWC2026" value="${escapeHtml(theme.branding?.hashtag || '')}" /></div>
        <div class="field"><label>YouTube Handle</label><input class="input" id="th-soc-youtube" placeholder="@yourchannel" value="${escapeHtml(theme.branding?.socials?.youtube || '')}" /></div>
        <div class="field"><label>Instagram Handle</label><input class="input" id="th-soc-instagram" placeholder="@yourorg" value="${escapeHtml(theme.branding?.socials?.instagram || '')}" /></div>
      </div>
      <div class="grid-2" style="margin-bottom:4px;">
        <div class="field"><label>Discord Invite / Handle</label><input class="input" id="th-soc-discord" placeholder="discord.gg/..." value="${escapeHtml(theme.branding?.socials?.discord || '')}" /></div>
        <div class="field"><label>X / Twitter Handle</label><input class="input" id="th-soc-x" placeholder="@yourorg" value="${escapeHtml(theme.branding?.socials?.x || '')}" /></div>
      </div>
    </div>

    <div class="card">
      <div class="card-title">
        <span>Scene Upload Slots</span>
        <span class="meta">PNG, JPG, WebP, MP4, WebM • Saved to data/themes/${escapeHtml(theme.id)}/</span>
      </div>
      <div class="theme-slot-tabs">
        ${THEME_SCENE_SLOTS.map((s) => `
          <button type="button" class="theme-slot-tab ${s.id === selectedThemeSceneSlot ? 'active' : ''}" data-slot-tab="${s.id}">${escapeHtml(s.label)}</button>
        `).join('')}
      </div>
      <div class="grid-2" style="margin-bottom:10px;">
        ${singleUploadCard('slot:background', 'Background (Image or Looping Video)', 'PNG, JPG, WebP, MP4, WebM', slot.background, { allowVideo: true })}
        ${singleUploadCard('slot:frame', 'Frame / Border PNG', 'PNG, JPG, WebP (transparent PNG recommended)', slot.frame, { contain: true })}
      </div>
      <div class="grid-2" style="margin-bottom:10px;">
        ${singleUploadCard('slot:sideArt', 'Side Art', 'PNG, JPG, WebP', slot.sideArt, { contain: true })}
        ${multiUploadCard('slot:characters', 'Character Cut-Outs', 'Multiple PNG/WebP cut-outs', slot.characters, { allowVideo: false })}
      </div>
      ${multiUploadCard('slot:transitionPanels', 'Transition Panels', 'Multiple PNG, JPG, WebP, MP4 or WebM panels', slot.transitionPanels, { allowVideo: true })}
    </div>

    <div class="card">
      <div class="card-title">
        <span>Optional Schedule</span>
        <span class="meta">${lockOn ? 'Paused — Manual Lock is ON' : 'Auto-activates inside date/time window'}</span>
      </div>
      <div class="grid-3" style="align-items:end;">
        <div class="field">
          <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
            <input type="checkbox" id="th-sched-enabled" ${theme.schedule?.enabled ? 'checked' : ''} />
            Enable Automatic Schedule
          </label>
        </div>
        <div class="field">
          <label>Start Date &amp; Time</label>
          <input class="input" type="datetime-local" id="th-sched-start" value="${escapeHtml(theme.schedule?.startAt || '')}" />
        </div>
        <div class="field">
          <label>End Date &amp; Time</label>
          <input class="input" type="datetime-local" id="th-sched-end" value="${escapeHtml(theme.schedule?.endAt || '')}" />
        </div>
      </div>
      <div style="margin-top:8px;font-size:11px;color:var(--ff-text-muted);">
        Schedule checks run every 10 seconds on the server. Turn on <strong>Schedule Lock</strong> above to keep your manual selection overriding any active window.
      </div>
    </div>
  `;

  // Schedule lock
  el.querySelector('#th-schedule-lock').addEventListener('click', () => {
    workState.themeScheduleLock = !workState.themeScheduleLock;
    commitChange({ recordUndo: false });
    toast(workState.themeScheduleLock ? 'Manual schedule lock enabled' : 'Schedule auto-switching resumed', 'info');
  });

  // Create theme inline flow
  const createRow = el.querySelector('#th-create-row');
  el.querySelector('#th-create-btn').addEventListener('click', () => {
    createRow.style.display = createRow.style.display === 'none' ? 'flex' : 'none';
    el.querySelector('#th-new-name').focus();
  });
  el.querySelector('#th-create-cancel').addEventListener('click', () => {
    createRow.style.display = 'none';
  });
  el.querySelector('#th-create-confirm').addEventListener('click', () => {
    const rawName = el.querySelector('#th-new-name').value.trim();
    const name = rawName || `Theme ${workState.themes.length + 1}`;
    const next = createDefaultTheme({ id: generateThemeId(name), name });
    workState.themes.push(next);
    selectedThemeId = next.id;
    commitChange({ recordUndo: true });
    toast(`Created theme "${name}"`, 'ok');
  });

  // Import theme JSON
  el.querySelector('#th-import-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const importedName = String(parsed?.name || 'Imported Theme').slice(0, 60);
      const imported = normalizeTheme({ ...parsed, id: generateThemeId(importedName), name: importedName });
      workState.themes.push(imported);
      selectedThemeId = imported.id;
      commitChange({ recordUndo: true });
      toast(`Imported theme "${imported.name}"`, 'ok');
    } catch {
      toast('Invalid theme JSON file', 'err');
    }
  });

  // Card clicks
  el.querySelectorAll('[data-select-theme]').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      selectedThemeId = card.dataset.selectTheme;
      renderThemesPanel();
    });
  });
  el.querySelectorAll('[data-preview-theme]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.previewTheme;
      previewThemeId = previewThemeId === id ? null : id;
      syncPreviewThemeOverride();
      renderThemesPanel();
    });
  });
  el.querySelectorAll('[data-activate-theme]').forEach((btn) => {
    btn.addEventListener('click', () => activateTheme(btn.dataset.activateTheme));
  });
  el.querySelectorAll('[data-dup-theme]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const src = getThemeById(btn.dataset.dupTheme);
      if (!src) return;
      const copyName = `${src.name} Copy`.slice(0, 60);
      const dup = normalizeTheme({ ...deepClone(src), id: generateThemeId(copyName), name: copyName });
      workState.themes.push(dup);
      selectedThemeId = dup.id;
      commitChange({ recordUndo: true });
      toast(`Duplicated "${src.name}"`, 'ok');
    });
  });
  el.querySelectorAll('[data-exp-theme]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const th = getThemeById(btn.dataset.expTheme);
      if (th) exportThemeJson(th);
    });
  });
  el.querySelectorAll('[data-del-theme]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.delTheme;
      if (workState.themes.length <= 1) return;
      if (pendingDeleteThemeId !== id) {
        pendingDeleteThemeId = id;
        if (pendingDeleteTimer) clearTimeout(pendingDeleteTimer);
        pendingDeleteTimer = setTimeout(() => {
          pendingDeleteThemeId = null;
          if (activeTab === 'themes') renderThemesPanel();
        }, 4000);
        renderThemesPanel();
        return;
      }
      pendingDeleteThemeId = null;
      if (pendingDeleteTimer) clearTimeout(pendingDeleteTimer);
      const removed = getThemeById(id);
      workState.themes = workState.themes.filter((th) => th.id !== id);
      if (workState.activeThemeId === id) {
        workState.activeThemeId = workState.themes[0].id;
      }
      if (selectedThemeId === id) selectedThemeId = workState.activeThemeId;
      if (previewThemeId === id) previewThemeId = null;
      await fetch(`/api/themes/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
      commitChange({ recordUndo: true });
      toast(`Deleted theme "${removed?.name || id}"`, 'info');
    });
  });

  // Editor header quick buttons
  el.querySelector('#th-ed-preview').addEventListener('click', () => {
    previewThemeId = previewThemeId === theme.id ? null : theme.id;
    syncPreviewThemeOverride();
    renderThemesPanel();
  });
  el.querySelector('#th-ed-activate').addEventListener('click', () => activateTheme(theme.id));

  // Name, fonts
  const saveThemeMeta = () => {
    theme.name = el.querySelector('#th-ed-name').value.trim().slice(0, 60) || 'Untitled';
    theme.fonts.heading = el.querySelector('#th-ed-heading').value.trim();
    theme.fonts.display = theme.fonts.heading;
    theme.fonts.body = el.querySelector('#th-ed-body').value.trim();
    theme.fonts.hud = theme.fonts.body;
    theme.fonts.displayImportUrl = el.querySelector('#th-ed-font-url').value.trim();
    commitChange();
  };
  ['#th-ed-name', '#th-ed-heading', '#th-ed-body', '#th-ed-font-url'].forEach((id) => {
    el.querySelector(id).addEventListener('change', saveThemeMeta);
  });

  // Colours
  el.querySelectorAll('[data-te-color]').forEach((inp) => {
    inp.addEventListener('change', () => {
      const k = inp.dataset.teColor;
      const val = inp.value.trim();
      theme.colors[k] = val;
      if (k === 'primary' || k === 'panel') {
        theme.colors.surface = val;
        theme.colors.panel = val;
      }
      if (k === 'secondary') theme.colors.surfaceSoft = val;
      if (k === 'accent') theme.colors.accentHot = val;
      commitChange();
    });
  });

  // Branding & socials
  const saveBranding = () => {
    theme.branding.hashtag = el.querySelector('#th-ed-hashtag').value.trim().slice(0, 80);
    theme.branding.socials.youtube = el.querySelector('#th-soc-youtube').value.trim().slice(0, 100);
    theme.branding.socials.instagram = el.querySelector('#th-soc-instagram').value.trim().slice(0, 100);
    theme.branding.socials.discord = el.querySelector('#th-soc-discord').value.trim().slice(0, 100);
    theme.branding.socials.x = el.querySelector('#th-soc-x').value.trim().slice(0, 100);
    commitChange();
  };
  ['#th-ed-hashtag', '#th-soc-youtube', '#th-soc-instagram', '#th-soc-discord', '#th-soc-x'].forEach((id) => {
    el.querySelector(id).addEventListener('change', saveBranding);
  });

  // Scene slot tabs
  el.querySelectorAll('[data-slot-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedThemeSceneSlot = btn.dataset.slotTab;
      renderThemesPanel();
    });
  });

  // Single uploads (logos + background + frame + sideArt)
  el.querySelectorAll('[data-upload-single]').forEach((inp) => {
    inp.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const key = inp.dataset.uploadSingle;
      const allowVideo = key === 'slot:background';
      const url = await uploadThemeFile(theme.id, file, allowVideo);
      if (!url) return;
      if (key === 'branding:orgLogo') {
        if (theme.branding.orgLogo) await deleteServerThemeAsset(theme.id, theme.branding.orgLogo);
        theme.branding.orgLogo = url;
        theme.assets.logoUrl = url;
      } else if (key === 'branding:gameLogo') {
        if (theme.branding.gameLogo) await deleteServerThemeAsset(theme.id, theme.branding.gameLogo);
        theme.branding.gameLogo = url;
      } else if (key.startsWith('slot:')) {
        const sk = key.slice(5);
        if (slot[sk]) await deleteServerThemeAsset(theme.id, slot[sk]);
        slot[sk] = url;
        theme.sceneSlots[selectedThemeSceneSlot] = slot;
        if (selectedThemeSceneSlot === 'global') {
          if (sk === 'background') theme.assets.backgroundUrl = url;
          if (sk === 'frame') theme.assets.frameUrl = url;
        }
      }
      commitChange();
    });
  });

  el.querySelectorAll('[data-clear-single]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const key = btn.dataset.clearSingle;
      if (key === 'branding:orgLogo') {
        await deleteServerThemeAsset(theme.id, theme.branding.orgLogo);
        theme.branding.orgLogo = '';
        theme.assets.logoUrl = '';
      } else if (key === 'branding:gameLogo') {
        await deleteServerThemeAsset(theme.id, theme.branding.gameLogo);
        theme.branding.gameLogo = '';
      } else if (key.startsWith('slot:')) {
        const sk = key.slice(5);
        await deleteServerThemeAsset(theme.id, slot[sk]);
        slot[sk] = '';
        theme.sceneSlots[selectedThemeSceneSlot] = slot;
        if (selectedThemeSceneSlot === 'global') {
          if (sk === 'background') theme.assets.backgroundUrl = '';
          if (sk === 'frame') theme.assets.frameUrl = '';
        }
      }
      commitChange();
    });
  });

  // Multi uploads (character cut-outs + transition panels)
  el.querySelectorAll('[data-upload-multi]').forEach((inp) => {
    inp.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const sk = inp.dataset.uploadMulti.slice(5);
      const allowVideo = sk === 'transitionPanels';
      const url = await uploadThemeFile(theme.id, file, allowVideo);
      if (!url) return;
      if (!Array.isArray(slot[sk])) slot[sk] = [];
      slot[sk].push(url);
      theme.sceneSlots[selectedThemeSceneSlot] = slot;
      if (selectedThemeSceneSlot === 'global' && sk === 'characters') {
        theme.assets.characterUrl = slot[sk][0] || '';
      }
      commitChange();
    });
  });

  el.querySelectorAll('[data-del-multi]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const sk = btn.dataset.delMulti.slice(5);
      const idx = Number(btn.dataset.delIdx);
      const arr = slot[sk];
      if (!Array.isArray(arr) || !arr[idx]) return;
      const [removed] = arr.splice(idx, 1);
      await deleteServerThemeAsset(theme.id, removed);
      theme.sceneSlots[selectedThemeSceneSlot] = slot;
      if (selectedThemeSceneSlot === 'global' && sk === 'characters') {
        theme.assets.characterUrl = arr[0] || '';
      }
      commitChange();
    });
  });

  // Schedule inputs
  const saveSchedule = () => {
    const enabled = el.querySelector('#th-sched-enabled').checked;
    const startAt = el.querySelector('#th-sched-start').value;
    const endAt = el.querySelector('#th-sched-end').value;
    const startDate = startAt ? new Date(startAt) : null;
    const endDate = endAt ? new Date(endAt) : null;
    theme.schedule = {
      enabled,
      startAt,
      endAt,
      startIso: startDate && !Number.isNaN(startDate.getTime()) ? startDate.toISOString() : '',
      endIso: endDate && !Number.isNaN(endDate.getTime()) ? endDate.toISOString() : '',
    };
    commitChange();
  };
  ['#th-sched-enabled', '#th-sched-start', '#th-sched-end'].forEach((id) => {
    el.querySelector(id).addEventListener('change', saveSchedule);
  });
}

// ============ TAB 6: BANNERS & MEDIA ============
const MEDIA_FILE_NAME_RE = /^[a-f0-9-]{8,64}\.(png|jpg|webp|mp4|webm)$/i;
const MAX_MEDIA_BYTES = 40 * 1024 * 1024;

function ensureMediaObj() {
  if (!workState.media || typeof workState.media !== 'object') {
    workState.media = {
      officialLogoUrl: '',
      banners: [],
      activeBannerId: '',
      bannerOverlay: {
        url: '',
        loop: true,
        muted: true,
        fit: 'cover',
        dimOpacity: 0.25,
        showLogo: false,
        logoPosition: 'top-left',
        logoSize: 110,
        headline: '',
        subtext: '',
        showCountdown: false,
      },
    };
  }
  if (!Array.isArray(workState.media.banners)) workState.media.banners = [];
  if (!workState.media.bannerOverlay || typeof workState.media.bannerOverlay !== 'object') {
    workState.media.bannerOverlay = {
      url: '', loop: true, muted: true, fit: 'cover', dimOpacity: 0.25,
      showLogo: false, logoPosition: 'top-left', logoSize: 110,
      headline: '', subtext: '', showCountdown: false,
    };
  }
  return workState.media;
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

async function uploadMediaFile(file, { allowVideo = true } = {}) {
  if (!file) return null;
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  const allowed = allowVideo ? ['png', 'jpg', 'jpeg', 'webp', 'mp4', 'webm'] : ['png', 'jpg', 'jpeg', 'webp'];
  if (!allowed.includes(ext)) {
    toast(`Allowed formats: ${allowed.join(', ').toUpperCase()}`, 'err');
    return null;
  }
  if (file.size > MAX_MEDIA_BYTES) {
    toast('File is larger than 40 MB limit', 'err');
    return null;
  }
  const mimeMap = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    mp4: 'video/mp4',
    webm: 'video/webm',
  };
  try {
    const res = await fetch('/api/media/upload', {
      method: 'POST',
      headers: { 'Content-Type': mimeMap[ext] || 'application/octet-stream' },
      body: file,
    });
    const data = await res.json();
    if (!data.ok) {
      toast(data.error || 'Upload failed', 'err');
      return null;
    }
    toast(`Uploaded ${String(data.format || ext).toUpperCase()} (${formatBytes(data.size)})`, 'ok');
    return data;
  } catch {
    toast('Upload failed — check connection', 'err');
    return null;
  }
}

async function deleteMediaFile(url) {
  if (typeof url !== 'string' || !url.startsWith('/media-assets/')) return;
  const fileName = url.slice('/media-assets/'.length);
  if (!MEDIA_FILE_NAME_RE.test(fileName)) return;
  try {
    await fetch(`/api/media/${encodeURIComponent(fileName)}`, { method: 'DELETE' });
  } catch {}
}

function syncOfficialLogo(url) {
  const media = ensureMediaObj();
  media.officialLogoUrl = url || '';
  if (workState.tournament) workState.tournament.logoUrl = url || '';
  if (workState.theme && typeof workState.theme === 'object') {
    if (!workState.theme.branding) workState.theme.branding = {};
    if (!workState.theme.assets) workState.theme.assets = {};
    workState.theme.branding.orgLogo = url || '';
    workState.theme.assets.logoUrl = url || '';
  }
  if (Array.isArray(workState.themes)) {
    const active = workState.themes.find((t) => t.id === workState.activeThemeId);
    if (active) {
      if (!active.branding) active.branding = {};
      if (!active.assets) active.assets = {};
      active.branding.orgLogo = url || '';
      active.assets.logoUrl = url || '';
    }
  }
}

function applyBrbPreset(preset) {
  const brb = workState.overlay.brb;
  brb.preset = preset;
  if (preset === 'starting') {
    brb.headline = 'STARTING SOON';
    brb.subtext = 'MATCH BEGINS SHORTLY';
    brb.showText = true;
    brb.showTimer = true;
    brb.showLogo = true;
    brb.showTopStandings = false;
    brb.dimOpacity = 0.45;
  } else if (preset === 'beready') {
    brb.headline = 'BE READY';
    brb.subtext = 'NEXT MATCH LOADING IN';
    brb.showText = true;
    brb.showTimer = true;
    brb.showLogo = true;
    brb.showTopStandings = false;
    brb.dimOpacity = 0.4;
  } else if (preset === 'brb') {
    brb.headline = 'BE RIGHT BACK';
    brb.subtext = 'SHORT INTERMISSION BREAK';
    brb.showText = true;
    brb.showTimer = true;
    brb.showLogo = true;
    brb.showTopStandings = false;
    brb.dimOpacity = 0.5;
  } else if (preset === 'loading') {
    brb.headline = 'MATCH LOADING';
    brb.subtext = 'GETTING LOBBY READY';
    brb.showText = true;
    brb.showTimer = false;
    brb.showLogo = true;
    brb.showTopStandings = false;
    brb.dimOpacity = 0.35;
  } else if (preset === 'banneronly') {
    brb.showText = false;
    brb.showTimer = false;
    brb.showLogo = false;
    brb.showTopStandings = false;
    brb.dimOpacity = 0;
  }
  commitChange();
}

function renderBannersPanel() {
  const el = document.getElementById('panel-banners');
  if (!el || !workState) return;
  const media = ensureMediaObj();
  const ov = workState.overlay;
  const brb = ov.brb;
  const bn = media.bannerOverlay;
  const logoUrl = sanitizeMediaUrl(media.officialLogoUrl || workState.tournament?.logoUrl || '');
  const brbBgUrl = sanitizeMediaUrl(brb.bgUrl || '');
  const bnUrl = sanitizeMediaUrl(bn.url || '');
  const banners = media.banners || [];

  const bannerOptions = (selectedUrl) => {
    const opts = ['<option value="">— None / Custom —</option>'];
    for (const b of banners) {
      const sel = b.url === selectedUrl ? 'selected' : '';
      opts.push(`<option value="${escapeHtml(b.url)}" ${sel}>${escapeHtml(b.name || b.format || 'Banner')} (${escapeHtml((b.format || '').toUpperCase())})</option>`);
    }
    return opts.join('');
  };

  el.innerHTML = `
    <div class="card">
      <div class="card-title">
        <span>Official Tournament Logo</span>
        <span class="meta">Shown automatically on Top Bar, Starting Soon / Be Ready &amp; Live Banner</span>
      </div>
      <div style="display:flex;gap:16px;align-items:center;flex-wrap:wrap;">
        <div style="width:160px;flex-shrink:0;">
          ${renderMediaThumb(logoUrl, { contain: true, emptyText: 'No logo uploaded' })}
        </div>
        <div style="flex:1;min-width:220px;">
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:8px;">
            <label class="btn btn-sm btn-primary" style="cursor:pointer;">
              Upload Official Logo
              <input type="file" id="bn-logo-file" accept=".png,.jpg,.jpeg,.webp" style="display:none;" />
            </label>
            ${logoUrl ? `<button class="btn btn-sm btn-danger" id="bn-logo-clear" type="button">Remove Logo</button>` : ''}
          </div>
          <div style="font-size:11px;color:var(--ff-text-muted);line-height:1.5;">
            Upload a transparent PNG (recommended), JPG, or WebP. It updates every open OBS overlay instantly without refreshing.
          </div>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-title">
        <span>Saved Live Banners Library (MP4 / WebM / JPG / PNG / WebP)</span>
        <span class="meta">Max 40 MB per file • Stored locally on server</span>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end;margin-bottom:14px;">
        <div class="field" style="flex:1;min-width:200px;">
          <label>Banner Label (Optional)</label>
          <input class="input" id="bn-upload-name" placeholder="e.g. FFWS Starting Soon, Be Ready Loop, Sponsor Slate" />
        </div>
        <label class="btn btn-primary" style="cursor:pointer;">
          + Import MP4 / JPG Banner
          <input type="file" id="bn-lib-file" accept=".mp4,.webm,.jpg,.jpeg,.png,.webp" style="display:none;" />
        </label>
      </div>
      ${banners.length === 0 ? `
        <div style="padding:18px;text-align:center;border:1px dashed var(--ff-border-strong);border-radius:4px;font-size:12px;color:var(--ff-text-muted);">
          No banners imported yet. Import your MP4 looping videos or JPG/PNG banners above to use them live.
        </div>
      ` : `
        <div class="grid-3">
          ${banners.map((b) => {
            const safe = sanitizeMediaUrl(b.url);
            const isActiveBrb = b.url === brb.bgUrl;
            const isActiveFull = b.url === bn.url && ov.layers.banner;
            const confirmDel = pendingDeleteBannerId === b.id;
            return `
              <div class="upload-slot-box" style="display:flex;flex-direction:column;gap:8px;">
                <div class="upload-slot-head" style="margin-bottom:0;">
                  <div class="upload-slot-title" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(b.name || 'Imported Banner')}</div>
                  <div class="upload-slot-hint">${escapeHtml((b.format || '').toUpperCase())} • ${formatBytes(b.size)}</div>
                </div>
                ${renderMediaThumb(safe, { emptyText: 'Missing file' })}
                <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:auto;">
                  <button class="btn btn-sm ${isActiveBrb ? 'btn-live' : ''}" data-bn-set-brb="${escapeHtml(b.id)}" type="button">${isActiveBrb ? 'Starting BG' : 'Set Starting BG'}</button>
                  <button class="btn btn-sm ${isActiveFull ? 'btn-danger' : 'btn-primary'}" data-bn-go-live="${escapeHtml(b.id)}" type="button">${isActiveFull ? 'Live Now' : 'Go Live Full'}</button>
                  <button class="btn btn-sm btn-danger" data-bn-del="${escapeHtml(b.id)}" type="button" style="margin-left:auto;">${confirmDel ? 'Confirm?' : 'Delete'}</button>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      `}
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-title">
          <span>BRB / Intermission Slate (Shared Timer)</span>
          <span class="meta" id="bn-brb-clock" style="font-variant-numeric:tabular-nums;color:var(--ff-accent);font-weight:700;">${formatClock(currentBrbSecs(brb))}</span>
        </div>

        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;">
          <button class="btn btn-sm ${brb.preset === 'starting' ? 'btn-primary' : ''}" data-brb-preset="starting" type="button">Starting Soon</button>
          <button class="btn btn-sm ${brb.preset === 'beready' ? 'btn-primary' : ''}" data-brb-preset="beready" type="button">Be Ready</button>
          <button class="btn btn-sm ${brb.preset === 'brb' ? 'btn-primary' : ''}" data-brb-preset="brb" type="button">Be Right Back</button>
          <button class="btn btn-sm ${brb.preset === 'loading' ? 'btn-primary' : ''}" data-brb-preset="loading" type="button">Match Loading</button>
          <button class="btn btn-sm ${brb.preset === 'banneronly' ? 'btn-primary' : ''}" data-brb-preset="banneronly" type="button">Full Banner Only</button>
        </div>

        <div style="margin-bottom:10px;">
          ${renderMediaThumb(brbBgUrl, { contain: brb.bgFit === 'contain', emptyText: 'Default dark gradient (upload or pick a banner)' })}
          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-top:6px;">
            <label class="btn btn-sm" style="cursor:pointer;">
              Upload BG (MP4/JPG)
              <input type="file" id="brb-bg-file" accept=".mp4,.webm,.jpg,.jpeg,.png,.webp" style="display:none;" />
            </label>
            <select class="select" id="brb-bg-pick" style="flex:1;min-width:140px;">${bannerOptions(brb.bgUrl)}</select>
            ${brbBgUrl ? `<button class="btn btn-sm btn-danger" id="brb-bg-clear" type="button">Clear</button>` : ''}
          </div>
        </div>

        <div class="grid-2" style="margin-bottom:8px;">
          <div class="field"><label>Eyebrow (Optional)</label><input class="input" id="bn-brb-eye" placeholder="Defaults to Tournament • Stage" value="${escapeHtml(brb.eyebrow || '')}" /></div>
          <div class="field"><label>Headline</label><input class="input" id="bn-brb-head" value="${escapeHtml(brb.headline || '')}" /></div>
        </div>
        <div class="field" style="margin-bottom:8px;"><label>Subtext</label><input class="input" id="bn-brb-sub" value="${escapeHtml(brb.subtext || '')}" /></div>

        <div style="display:flex;gap:12px;flex-wrap:wrap;font-size:12px;margin-bottom:10px;">
          <label style="display:flex;align-items:center;gap:4px;cursor:pointer;"><input type="checkbox" id="bn-brb-show-logo" ${brb.showLogo !== false ? 'checked' : ''} /> Logo</label>
          <label style="display:flex;align-items:center;gap:4px;cursor:pointer;"><input type="checkbox" id="bn-brb-show-text" ${brb.showText !== false ? 'checked' : ''} /> Text</label>
          <label style="display:flex;align-items:center;gap:4px;cursor:pointer;"><input type="checkbox" id="bn-brb-show-timer" ${brb.showTimer !== false ? 'checked' : ''} /> Timer</label>
          <label style="display:flex;align-items:center;gap:4px;cursor:pointer;"><input type="checkbox" id="bn-brb-loop" ${brb.bgLoop !== false ? 'checked' : ''} /> Loop</label>
          <label style="display:flex;align-items:center;gap:4px;cursor:pointer;"><input type="checkbox" id="bn-brb-muted" ${brb.bgMuted !== false ? 'checked' : ''} /> Mute</label>
        </div>

        <div class="grid-3" style="margin-bottom:10px;">
          <div class="field"><label>Fit</label>
            <select class="select" id="bn-brb-fit">
              <option value="cover" ${brb.bgFit !== 'contain' ? 'selected' : ''}>Cover (Fill)</option>
              <option value="contain" ${brb.bgFit === 'contain' ? 'selected' : ''}>Contain (Full)</option>
            </select>
          </div>
          <div class="field"><label>Dim: <span id="bn-brb-dim-val">${Math.round((Number(brb.dimOpacity) || 0) * 100)}%</span></label>
            <input type="range" id="bn-brb-dim" min="0" max="85" value="${Math.round((Number(brb.dimOpacity) || 0) * 100)}" />
          </div>
          <div class="field"><label>Logo: <span id="bn-brb-logo-val">${Math.round(Number(brb.logoSize) || 150)}px</span></label>
            <input type="range" id="bn-brb-logo-size" min="48" max="300" value="${Math.round(Number(brb.logoSize) || 150)}" />
          </div>
        </div>

        <div class="field" style="margin-bottom:8px;">
          <label>Countdown Timer (seconds)</label>
          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
            <input class="input" id="bn-brb-sec" type="number" min="0" value="${currentBrbSecs(brb)}" style="width:92px;" />
            <button class="btn btn-sm" data-brb-dur="60" type="button">1m</button>
            <button class="btn btn-sm" data-brb-dur="120" type="button">2m</button>
            <button class="btn btn-sm" data-brb-dur="180" type="button">3m</button>
            <button class="btn btn-sm" data-brb-dur="300" type="button">5m</button>
            <button class="btn btn-sm" data-brb-dur="600" type="button">10m</button>
          </div>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button class="btn btn-sm ${brb.countdownRunning ? 'btn-danger' : 'btn-live'}" id="bn-brb-start" type="button">${brb.countdownRunning ? 'Pause Timer' : 'Start Timer'}</button>
          <button class="btn btn-sm" id="bn-brb-reset" type="button">Reset Timer</button>
          <button class="btn btn-sm ${ov.layers.brb ? 'btn-danger' : 'btn-primary'}" id="bn-brb-live" type="button" style="margin-left:auto;">${ov.layers.brb ? 'Hide BRB Slate' : 'Show BRB Slate'}</button>
        </div>
      </div>

      <div class="card">
        <div class="card-title">
          <span>Fullscreen Live Banner / MP4 Player</span>
          <span class="meta">/overlay?mode=banner</span>
        </div>

        <div style="margin-bottom:10px;">
          ${renderMediaThumb(bnUrl, { contain: bn.fit === 'contain', emptyText: 'Pick a banner from library or upload below' })}
          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-top:6px;">
            <label class="btn btn-sm" style="cursor:pointer;">
              Upload Banner
              <input type="file" id="bn-full-file" accept=".mp4,.webm,.jpg,.jpeg,.png,.webp" style="display:none;" />
            </label>
            <select class="select" id="bn-full-pick" style="flex:1;min-width:140px;">${bannerOptions(bn.url)}</select>
            ${bnUrl ? `<button class="btn btn-sm btn-danger" id="bn-full-clear" type="button">Clear</button>` : ''}
          </div>
        </div>

        <div class="grid-2" style="margin-bottom:8px;">
          <div class="field"><label>Headline (Optional)</label><input class="input" id="bn-full-head" placeholder="Leave blank for clean banner" value="${escapeHtml(bn.headline || '')}" /></div>
          <div class="field"><label>Subtext (Optional)</label><input class="input" id="bn-full-sub" value="${escapeHtml(bn.subtext || '')}" /></div>
        </div>

        <div style="display:flex;gap:12px;flex-wrap:wrap;font-size:12px;margin-bottom:10px;">
          <label style="display:flex;align-items:center;gap:4px;cursor:pointer;"><input type="checkbox" id="bn-full-logo" ${bn.showLogo ? 'checked' : ''} /> Show Logo</label>
          <label style="display:flex;align-items:center;gap:4px;cursor:pointer;"><input type="checkbox" id="bn-full-timer" ${bn.showCountdown ? 'checked' : ''} /> Countdown</label>
          <label style="display:flex;align-items:center;gap:4px;cursor:pointer;"><input type="checkbox" id="bn-full-loop" ${bn.loop !== false ? 'checked' : ''} /> Loop</label>
          <label style="display:flex;align-items:center;gap:4px;cursor:pointer;"><input type="checkbox" id="bn-full-muted" ${bn.muted !== false ? 'checked' : ''} /> Mute</label>
        </div>

        <div class="grid-2" style="margin-bottom:8px;">
          <div class="field"><label>Fit</label>
            <select class="select" id="bn-full-fit">
              <option value="cover" ${bn.fit !== 'contain' ? 'selected' : ''}>Cover (Fill)</option>
              <option value="contain" ${bn.fit === 'contain' ? 'selected' : ''}>Contain (Full)</option>
            </select>
          </div>
          <div class="field"><label>Logo Position</label>
            <select class="select" id="bn-full-pos">
              <option value="top-left" ${bn.logoPosition === 'top-left' ? 'selected' : ''}>Top Left</option>
              <option value="top-right" ${bn.logoPosition === 'top-right' ? 'selected' : ''}>Top Right</option>
              <option value="center" ${bn.logoPosition === 'center' ? 'selected' : ''}>Center</option>
            </select>
          </div>
        </div>

        <div class="grid-2" style="margin-bottom:12px;">
          <div class="field"><label>Dim: <span id="bn-full-dim-val">${Math.round((Number(bn.dimOpacity) || 0) * 100)}%</span></label>
            <input type="range" id="bn-full-dim" min="0" max="85" value="${Math.round((Number(bn.dimOpacity) || 0) * 100)}" />
          </div>
          <div class="field"><label>Logo Size: <span id="bn-full-logo-val">${Math.round(Number(bn.logoSize) || 110)}px</span></label>
            <input type="range" id="bn-full-logo-size" min="48" max="320" value="${Math.round(Number(bn.logoSize) || 110)}" />
          </div>
        </div>

        <div style="display:flex;gap:8px;align-items:center;">
          <button class="btn ${ov.layers.banner ? 'btn-danger' : 'btn-primary'}" id="bn-full-live" type="button" style="flex:1;">
            ${ov.layers.banner ? 'Hide Fullscreen Banner' : 'Show Banner Live'}
          </button>
        </div>
      </div>
    </div>

    ${(() => {
      if (!workState.scenes || typeof workState.scenes !== 'object') workState.scenes = {};
      if (!workState.scenes.starting || typeof workState.scenes.starting !== 'object') {
        workState.scenes.starting = {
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
      const st = workState.scenes.starting;
      const stBg = sanitizeMediaUrl(st.bgUrl || '');
      const stChar = sanitizeMediaUrl(st.characterUrl || '');
      const stUrl = `${window.location.origin}/overlay?mode=starting`;
      return `
      <div class="card">
        <div class="card-title">
          <span>Starting Soon Scene (Character &amp; Bottom Bar)</span>
          <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
            <span class="meta" id="sc-st-op-clock" style="font-family:var(--ui-font-mono);color:var(--ui-accent);font-weight:600;margin-right:6px;">${formatClock(currentBrbSecs(st))}</span>
            <button class="btn btn-sm ${ov.activeScene === 'starting' ? 'btn-danger' : 'btn-live'}" data-go-live-scene="starting" type="button">${ov.activeScene === 'starting' ? 'On Air · Exit' : 'Go Live'}</button>
            <button class="btn btn-sm" id="st-copy-url" type="button">Copy OBS URL</button>
            <a class="btn btn-sm btn-primary" href="${escapeHtml(stUrl)}" target="_blank" rel="noopener">Open Scene ↗</a>
          </div>
        </div>

        <div class="grid-2" style="margin-bottom:14px;">
          <div class="upload-slot-box">
            <div class="upload-slot-head">
              <div class="upload-slot-title">Background (Image or Looping MP4)</div>
              <div class="upload-slot-hint">Slow drift</div>
            </div>
            ${renderMediaThumb(stBg, { emptyText: 'Uses theme background if blank' })}
            <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
              <label class="btn btn-sm" style="cursor:pointer;">
                Upload BG
                <input type="file" id="st-bg-file" accept=".mp4,.webm,.jpg,.jpeg,.png,.webp" style="display:none;" />
              </label>
              <select class="select" id="st-bg-pick" style="flex:1;min-width:130px;">${bannerOptions(st.bgUrl)}</select>
              ${stBg ? `<button class="btn btn-sm btn-danger" id="st-bg-clear" type="button">Clear</button>` : ''}
            </div>
          </div>

          <div class="upload-slot-box">
            <div class="upload-slot-head">
              <div class="upload-slot-title">Character Cut-Out (Left Half)</div>
              <div class="upload-slot-hint">Floating PNG</div>
            </div>
            ${renderMediaThumb(stChar, { contain: true, emptyText: 'Upload transparent PNG cut-out' })}
            <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
              <label class="btn btn-sm" style="cursor:pointer;">
                Upload Character PNG
                <input type="file" id="st-char-file" accept=".png,.webp,.jpg,.jpeg" style="display:none;" />
              </label>
              ${stChar ? `<button class="btn btn-sm btn-danger" id="st-char-clear" type="button">Clear</button>` : ''}
            </div>
          </div>
        </div>

        <div class="grid-4" style="margin-bottom:10px;">
          <div class="field"><label>Small Top Text</label><input class="input" id="st-eyebrow" value="${escapeHtml(st.eyebrow || 'STREAM IS')}" /></div>
          <div class="field"><label>Huge Heading</label><input class="input" id="st-headline" value="${escapeHtml(st.headline || 'STARTING')}" /></div>
          <div class="field"><label>Accent Tab Text</label><input class="input" id="st-tab" value="${escapeHtml(st.countdownLabel || 'ACTION STARTS IN')}" /></div>
          <div class="field"><label>Text at Zero</label><input class="input" id="st-zero" value="${escapeHtml(st.zeroText || 'Starting now')}" /></div>
        </div>

        <div class="grid-4" style="margin-bottom:12px;">
          <div class="field"><label>Instagram Handle</label><input class="input" id="st-ig" placeholder="@yourhandle" value="${escapeHtml(st.instagram || '')}" /></div>
          <div class="field"><label>YouTube Handle</label><input class="input" id="st-yt" placeholder="@yourchannel" value="${escapeHtml(st.youtube || '')}" /></div>
          <div class="field"><label>Top-Right Hashtag</label><input class="input" id="st-hashtag" placeholder="#YourEvent" value="${escapeHtml(st.hashtag || '')}" /></div>
          <div class="field"><label>Scrolling Org Name</label><input class="input" id="st-org" placeholder="Defaults to Tournament Name" value="${escapeHtml(st.orgName || '')}" /></div>
        </div>

        <div style="display:flex;gap:14px;flex-wrap:wrap;align-items:flex-end;">
          <div class="field" style="width:110px;">
            <label>Countdown (s)</label>
            <input class="input" id="st-sec" type="number" min="0" value="${currentBrbSecs(st)}" />
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button class="btn btn-sm" data-st-dur="60" type="button">1m</button>
            <button class="btn btn-sm" data-st-dur="120" type="button">2m</button>
            <button class="btn btn-sm" data-st-dur="180" type="button">3m</button>
            <button class="btn btn-sm" data-st-dur="300" type="button">5m</button>
            <button class="btn btn-sm" data-st-dur="600" type="button">10m</button>
          </div>
          <div class="field" style="width:140px;">
            <label>Dim: <span id="st-dim-val">${Math.round((Number(st.dimOpacity) || 0) * 100)}%</span></label>
            <input type="range" id="st-dim" min="0" max="85" value="${Math.round((Number(st.dimOpacity) || 0) * 100)}" />
          </div>
          <div style="display:flex;gap:6px;margin-left:auto;flex-wrap:wrap;">
            <button class="btn btn-sm ${st.countdownRunning ? 'btn-danger' : 'btn-live'}" id="st-start" type="button">${st.countdownRunning ? 'Pause' : 'Start'}</button>
            <button class="btn btn-sm" id="st-reset" type="button">Reset</button>
          </div>
        </div>
      </div>
      `;
    })()}

    ${(() => {
      if (!workState.scenes || typeof workState.scenes !== 'object') workState.scenes = {};
      if (!workState.scenes.caster || typeof workState.scenes.caster !== 'object') {
        workState.scenes.caster = {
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
      const cd = workState.scenes.caster;
      const cdLeft = sanitizeMediaUrl(cd.leftArtUrl || '');
      const cdRight = sanitizeMediaUrl(cd.rightArtUrl || '');
      const cdGameLogo = sanitizeMediaUrl(cd.gameLogoUrl || '');
      const cdUrl = `${window.location.origin}/overlay?mode=caster`;
      return `
      <div class="card">
        <div class="card-title">
          <span>Solo Caster Desk (Live Webcam Frame)</span>
          <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
            <button class="btn btn-sm ${ov.casterGreenScreen ? 'btn-live' : ''}" data-toggle-caster-gs="1" type="button">${ov.casterGreenScreen ? 'Green Screen: ON' : 'Green Screen: OFF'}</button>
            <button class="btn btn-sm ${ov.activeScene === 'caster' ? 'btn-danger' : 'btn-live'}" data-go-live-scene="caster" type="button">${ov.activeScene === 'caster' ? 'On Air · Exit' : 'Go Live'}</button>
            <button class="btn btn-sm" id="cd-copy-url" type="button">Copy OBS URL</button>
            <a class="btn btn-sm btn-primary" href="${escapeHtml(cdUrl)}" target="_blank" rel="noopener">Open Scene ↗</a>
          </div>
        </div>

        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:9px 12px;margin-bottom:14px;background:rgba(16,217,140,0.07);border:1px solid rgba(16,217,140,0.28);border-radius:8px;font-size:12px;color:var(--ui-text-secondary);">
          <strong style="color:#10d98c;">LIVE OBS WEBCAM CUTOUT (no MP4 needed):</strong>
          <span>Place your live <strong>Webcam</strong> source <em>below</em> this Browser Source at <code>X:270 Y:130 W:1380 H:690</code>.</span>
          <button class="btn btn-sm" data-copy-coords="X: 270, Y: 130, Width: 1380, Height: 690" type="button" style="margin-left:auto;">Copy Coords</button>
        </div>

        <div class="grid-3" style="margin-bottom:14px;">
          <div class="upload-slot-box">
            <div class="upload-slot-head">
              <div class="upload-slot-title">Optional Left Side Art</div>
              <div class="upload-slot-hint">270 × 690</div>
            </div>
            ${renderMediaThumb(cdLeft, { emptyText: 'Optional decor art' })}
            <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
              <label class="btn btn-sm" style="cursor:pointer;">
                Upload Left
                <input type="file" id="cd-left-file" accept=".mp4,.webm,.jpg,.jpeg,.png,.webp" style="display:none;" />
              </label>
              <select class="select" id="cd-left-pick" style="flex:1;min-width:100px;">${bannerOptions(cd.leftArtUrl)}</select>
              ${cdLeft ? `<button class="btn btn-sm btn-danger" id="cd-left-clear" type="button">Clear</button>` : ''}
            </div>
          </div>

          <div class="upload-slot-box">
            <div class="upload-slot-head">
              <div class="upload-slot-title">Right Side Scenery Art</div>
              <div class="upload-slot-hint">270 × 690</div>
            </div>
            ${renderMediaThumb(cdRight, { emptyText: 'Upload image or loop MP4' })}
            <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
              <label class="btn btn-sm" style="cursor:pointer;">
                Upload Right
                <input type="file" id="cd-right-file" accept=".mp4,.webm,.jpg,.jpeg,.png,.webp" style="display:none;" />
              </label>
              <select class="select" id="cd-right-pick" style="flex:1;min-width:100px;">${bannerOptions(cd.rightArtUrl)}</select>
              ${cdRight ? `<button class="btn btn-sm btn-danger" id="cd-right-clear" type="button">Clear</button>` : ''}
            </div>
          </div>

          <div class="upload-slot-box">
            <div class="upload-slot-head">
              <div class="upload-slot-title">Game Logo (Top-Left)</div>
              <div class="upload-slot-hint">PNG / WebP</div>
            </div>
            ${renderMediaThumb(cdGameLogo, { contain: true, emptyText: 'Uses theme game logo if blank' })}
            <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
              <label class="btn btn-sm" style="cursor:pointer;">
                Upload Game Logo
                <input type="file" id="cd-game-logo-file" accept=".png,.webp,.jpg,.jpeg" style="display:none;" />
              </label>
              ${cdGameLogo ? `<button class="btn btn-sm btn-danger" id="cd-game-logo-clear" type="button">Clear</button>` : ''}
            </div>
          </div>
        </div>

        <div class="grid-3" style="margin-bottom:10px;">
          <div class="field"><label>Caster Name</label><input class="input" id="cd-name" placeholder="e.g. ARJUN" value="${escapeHtml(cd.casterName || '')}" /></div>
          <div class="field"><label>Role / Label (Optional)</label><input class="input" id="cd-role" placeholder="e.g. PLAY-BY-PLAY CASTER" value="${escapeHtml(cd.role || '')}" /></div>
          <div class="field"><label>Script Hashtag</label><input class="input" id="cd-hashtag" placeholder="#LiveFinals" value="${escapeHtml(cd.hashtag || '')}" /></div>
        </div>

        <div class="grid-3">
          <div class="field"><label>YouTube Handle</label><input class="input" id="cd-yt" placeholder="@yourchannel" value="${escapeHtml(cd.youtube || '')}" /></div>
          <div class="field"><label>Instagram Handle 1</label><input class="input" id="cd-ig1" placeholder="@casterhandle" value="${escapeHtml(cd.instagram1 || '')}" /></div>
          <div class="field"><label>Instagram Handle 2</label><input class="input" id="cd-ig2" placeholder="@orghandle" value="${escapeHtml(cd.instagram2 || '')}" /></div>
        </div>
      </div>
      `;
    })()}

    ${(() => {
      if (!workState.scenes || typeof workState.scenes !== 'object') workState.scenes = {};
      if (!workState.scenes.caster2 || typeof workState.scenes.caster2 !== 'object') {
        workState.scenes.caster2 = {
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
      const cd2 = workState.scenes.caster2;
      const cd2Url = `${window.location.origin}/overlay?mode=caster2`;
      return `
      <div class="card">
        <div class="card-title">
          <span>Duo Caster Desk (Dual Live Webcam Frames)</span>
          <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
            <button class="btn btn-sm ${ov.casterGreenScreen ? 'btn-live' : ''}" data-toggle-caster-gs="1" type="button">${ov.casterGreenScreen ? 'Green Screen: ON' : 'Green Screen: OFF'}</button>
            <button class="btn btn-sm ${ov.activeScene === 'caster2' ? 'btn-danger' : 'btn-live'}" data-go-live-scene="caster2" type="button">${ov.activeScene === 'caster2' ? 'On Air · Exit' : 'Go Live'}</button>
            <button class="btn btn-sm" id="cd2-swap" type="button" title="Swap left and right caster names and handles">Swap Casters ⇄</button>
            <button class="btn btn-sm" id="cd2-copy-url" type="button">Copy OBS URL</button>
            <a class="btn btn-sm btn-primary" href="${escapeHtml(cd2Url)}" target="_blank" rel="noopener">Open Scene ↗</a>
          </div>
        </div>

        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:9px 12px;margin-bottom:14px;background:rgba(16,217,140,0.07);border:1px solid rgba(16,217,140,0.28);border-radius:8px;font-size:12px;color:var(--ui-text-secondary);">
          <strong style="color:#10d98c;">TWO LIVE WEBCAM CUTOUTS (no MP4 needed):</strong>
          <span>Cam A <code>X:70 Y:170 W:860 H:600</code> &nbsp;·&nbsp; Cam B <code>X:990 Y:170 W:860 H:600</code></span>
          <div style="display:flex;gap:6px;margin-left:auto;">
            <button class="btn btn-sm" data-copy-coords="X: 70, Y: 170, Width: 860, Height: 600" type="button">Copy Cam A</button>
            <button class="btn btn-sm" data-copy-coords="X: 990, Y: 170, Width: 860, Height: 600" type="button">Copy Cam B</button>
          </div>
        </div>

        <div class="grid-4" style="margin-bottom:10px;">
          <div class="field"><label>Left Caster Name</label><input class="input" id="cd2-name1" placeholder="e.g. ARJUN" value="${escapeHtml(cd2.caster1Name || '')}" /></div>
          <div class="field"><label>Left Social Handle</label><input class="input" id="cd2-handle1" placeholder="@arjun" value="${escapeHtml(cd2.caster1Handle || '')}" /></div>
          <div class="field"><label>Right Caster Name</label><input class="input" id="cd2-name2" placeholder="e.g. RAVI" value="${escapeHtml(cd2.caster2Name || '')}" /></div>
          <div class="field"><label>Right Social Handle</label><input class="input" id="cd2-handle2" placeholder="@ravi" value="${escapeHtml(cd2.caster2Handle || '')}" /></div>
        </div>

        <div style="display:flex;gap:12px;align-items:flex-end;margin-bottom:10px;flex-wrap:wrap;">
          <div class="field" style="flex:1;min-width:260px;">
            <label>Topic Strip Text (Above Footer)</label>
            <input class="input" id="cd2-topic" placeholder="e.g. NEXT: MATCH 3, BERMUDA" value="${escapeHtml(cd2.topicText || '')}" />
          </div>
          <label style="display:flex;align-items:center;gap:6px;font-size:12px;color:var(--ui-text-secondary);cursor:pointer;padding-bottom:8px;">
            <input type="checkbox" id="cd2-show-topic" ${cd2.showTopic !== false ? 'checked' : ''} /> Show topic strip
          </label>
        </div>

        <div class="grid-4">
          <div class="field"><label>YouTube (Optional Override)</label><input class="input" id="cd2-yt" placeholder="Inherits from Solo Desk" value="${escapeHtml(cd2.youtube || '')}" /></div>
          <div class="field"><label>Instagram 1 (Override)</label><input class="input" id="cd2-ig1" placeholder="Inherits from Solo Desk" value="${escapeHtml(cd2.instagram1 || '')}" /></div>
          <div class="field"><label>Instagram 2 (Override)</label><input class="input" id="cd2-ig2" placeholder="Inherits from Solo Desk" value="${escapeHtml(cd2.instagram2 || '')}" /></div>
          <div class="field"><label>Script Hashtag (Override)</label><input class="input" id="cd2-hashtag" placeholder="Inherits from Solo Desk" value="${escapeHtml(cd2.hashtag || '')}" /></div>
        </div>
      </div>
      `;
    })()}

    ${(() => {
      if (!workState.scenes || typeof workState.scenes !== 'object') workState.scenes = {};
      if (!workState.scenes.mapview || typeof workState.scenes.mapview !== 'object') {
        workState.scenes.mapview = {
          title: 'MAP VIEW',
          subtitle: '',
          orgName: '',
          bgUrl: '',
          dimOpacity: 0.38,
          characterUrl: '',
        };
      }
      const mv = workState.scenes.mapview;
      const mvBg = sanitizeMediaUrl(mv.bgUrl || '');
      const mvChar = sanitizeMediaUrl(mv.characterUrl || '');
      const mvBanners = Array.isArray(mv.bannerUrls) ? mv.bannerUrls.map((u) => sanitizeMediaUrl(u)).filter(Boolean) : [];
      const mvUrl = `${window.location.origin}/overlay?mode=mapview`;
      return `
      <div class="card">
        <div class="card-title">
          <span>Map View Scene (Live Map Capture Window)</span>
          <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
            <button class="btn btn-sm ${ov.activeScene === 'mapview' ? 'btn-danger' : 'btn-live'}" data-go-live-scene="mapview" type="button">${ov.activeScene === 'mapview' ? 'On Air · Exit' : 'Go Live'}</button>
            <button class="btn btn-sm" id="mv-copy-url" type="button">Copy OBS URL</button>
            <a class="btn btn-sm btn-primary" href="${escapeHtml(mvUrl)}" target="_blank" rel="noopener">Open Scene ↗</a>
          </div>
        </div>

        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:9px 12px;margin-bottom:14px;background:rgba(240,180,41,0.08);border:1px solid rgba(240,180,41,0.28);border-radius:8px;font-size:12px;color:var(--ui-text-secondary);">
          <strong style="color:var(--ff-accent);">MAP VIEW LAYOUT:</strong>
          <span><strong>1 caster</strong>: 1 box beside map. <strong>2 casters</strong>: 2 boxes stacked up &amp; down. <strong>0 casters</strong>: shows uploaded banner(s) beside map (or full 16:9 frame if none). Map: <code>X:1030 Y:75 W:840 H:800</code> (wide: <code>X:160 Y:48 W:1600 H:900</code>).</span>
          <button class="btn btn-sm" data-copy-coords="X: 1030, Y: 75, Width: 840, Height: 800" type="button" style="margin-left:auto;">Copy Coords</button>
        </div>

        <div class="grid-2" style="margin-bottom:14px;align-items:end;">
          <div class="field">
            <label>Caster Layout</label>
            <select class="select" id="mv-casters">
              <option value="auto" ${(mv.casterMode || 'auto') === 'auto' ? 'selected' : ''}>Auto (Live Casters)</option>
              <option value="0" ${String(mv.casterMode) === '0' ? 'selected' : ''}>No Casters (Show Banner / Wide Map)</option>
              <option value="1" ${String(mv.casterMode) === '1' ? 'selected' : ''}>1 Caster (1 Box Beside Map)</option>
              <option value="2" ${String(mv.casterMode) === '2' ? 'selected' : ''}>2 Casters (2 Boxes Up &amp; Down)</option>
            </select>
          </div>
          <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer;height:36px;">
            <input type="checkbox" id="mv-show-poster" ${mv.showPoster ? 'checked' : ''} /> Show Character Poster (off by default)
          </label>
        </div>
        <div style="display:flex;gap:8px;align-items:center;margin-bottom:14px;">
          <button class="btn btn-sm ${ov.casterGreenScreen ? 'btn-live' : ''}" data-toggle-caster-gs="1" type="button">${ov.casterGreenScreen ? 'Caster Cam Green Screen: ON' : 'Caster Cam Green Screen: OFF'}</button>
        </div>

        <div class="upload-slot-box" style="margin-bottom:14px;">
          <div class="upload-slot-head" style="flex-wrap:wrap;gap:8px;">
            <div>
              <div class="upload-slot-title">No-Caster Banners (Shown Beside Map When No Casters Are Live)</div>
              <div class="upload-slot-hint">Upload 1 or more images / videos · X:60 Y:75 W:910 H:800</div>
            </div>
            <label style="display:flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;">
              <input type="checkbox" id="mv-show-banner" ${mv.showBanner !== false ? 'checked' : ''} /> Show Banner
            </label>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:8px 0;">
            <label class="btn btn-sm btn-primary" style="cursor:pointer;">
              + Upload Banner(s)
              <input type="file" id="mv-banner-file" accept=".jpg,.jpeg,.png,.webp,.gif,.mp4,.webm" multiple style="display:none;" />
            </label>
            <select class="select" id="mv-banner-pick" style="flex:1;min-width:150px;">
              <option value="">+ Add from Media Library…</option>
              ${(workState.media?.banners || []).map((b) => `<option value="${escapeHtml(b.url)}">${escapeHtml(b.name || b.url)}</option>`).join('')}
            </select>
            <select class="select" id="mv-banner-fit" style="width:auto;min-width:140px;" title="Banner Fit">
              <option value="contain" ${(mv.bannerFit || 'contain') === 'contain' ? 'selected' : ''}>Contain (Full)</option>
              <option value="cover" ${mv.bannerFit === 'cover' ? 'selected' : ''}>Cover (Fill)</option>
            </select>
            <label style="display:flex;align-items:center;gap:5px;font-size:12px;color:var(--ui-text-secondary);">
              Rotate
              <input type="number" class="input" id="mv-banner-rotate" min="3" max="60" value="${Number(mv.bannerRotateSec) || 8}" style="width:58px;padding:4px 6px;" />s
            </label>
            ${mvBanners.length ? `<button class="btn btn-sm btn-danger" id="mv-banner-clear" type="button">Clear All</button>` : ''}
          </div>
          ${mvBanners.length ? `
            <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:8px;margin-top:8px;">
              ${mvBanners.map((url, idx) => `
                <div style="position:relative;border-radius:8px;overflow:hidden;border:1px solid var(--ui-border-strong);background:#0c1018;aspect-ratio:16/10;">
                  ${isVideoUrl(url)
                    ? `<video src="${escapeHtml(url)}" autoplay loop muted playsinline style="width:100%;height:100%;object-fit:cover;display:block;"></video>`
                    : `<img src="${escapeHtml(url)}" alt="" style="width:100%;height:100%;object-fit:contain;display:block;" />`}
                  <button class="btn btn-sm btn-danger" type="button" data-mv-banner-remove="${idx}" title="Remove banner" style="position:absolute;top:4px;right:4px;padding:1px 6px;min-height:0;line-height:1.3;">×</button>
                </div>
              `).join('')}
            </div>
          ` : `<div style="font-size:12px;color:var(--ui-text-muted);padding:6px 0;">No banners uploaded yet — upload a banner to fill the left side beside the map when casters are away.</div>`}
        </div>

        <div class="grid-2" style="margin-bottom:14px;">
          <div class="upload-slot-box">
            <div class="upload-slot-head">
              <div class="upload-slot-title">Optional Backdrop Behind Watermark</div>
              <div class="upload-slot-hint">Not the live map</div>
            </div>
            ${renderMediaThumb(mvBg, { emptyText: 'Theme gradient (live map stays transparent)' })}
            <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
              <label class="btn btn-sm" style="cursor:pointer;">
                Upload BG
                <input type="file" id="mv-bg-file" accept=".mp4,.webm,.jpg,.jpeg,.png,.webp" style="display:none;" />
              </label>
              <select class="select" id="mv-bg-pick" style="flex:1;min-width:130px;">${bannerOptions(mv.bgUrl)}</select>
              ${mvBg ? `<button class="btn btn-sm btn-danger" id="mv-bg-clear" type="button">Clear</button>` : ''}
            </div>
          </div>

          <div class="upload-slot-box">
            <div class="upload-slot-head">
              <div class="upload-slot-title">Character Cut-Out (Left Side)</div>
              <div class="upload-slot-hint">Floating PNG</div>
            </div>
            ${renderMediaThumb(mvChar, { contain: true, emptyText: 'Upload transparent PNG cut-out' })}
            <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
              <label class="btn btn-sm" style="cursor:pointer;">
                Upload Character PNG
                <input type="file" id="mv-char-file" accept=".png,.webp,.jpg,.jpeg" style="display:none;" />
              </label>
              ${mvChar ? `<button class="btn btn-sm btn-danger" id="mv-char-clear" type="button">Clear</button>` : ''}
            </div>
          </div>
        </div>

        <div class="grid-4" style="align-items:end;">
          <div class="field"><label>Main Title</label><input class="input" id="mv-title" placeholder="MAP VIEW" value="${escapeHtml(mv.title || 'MAP VIEW')}" /></div>
          <div class="field"><label>Subtitle (Optional)</label><input class="input" id="mv-subtitle" placeholder="e.g. BERMUDA • MATCH 03" value="${escapeHtml(mv.subtitle || '')}" /></div>
          <div class="field"><label>Faded Org Name</label><input class="input" id="mv-org" placeholder="Defaults to Tournament Name" value="${escapeHtml(mv.orgName || '')}" /></div>
          <div class="field">
            <label>BG Dim: <span id="mv-dim-val">${Math.round((Number(mv.dimOpacity) || 0) * 100)}%</span></label>
            <input type="range" id="mv-dim" min="0" max="85" value="${Math.round((Number(mv.dimOpacity) || 0) * 100)}" />
          </div>
        </div>
      </div>
      `;
    })()}

    ${(() => {
      if (!workState.scenes || typeof workState.scenes !== 'object') workState.scenes = {};
      if (!workState.scenes.slotlist || typeof workState.scenes.slotlist !== 'object') {
        workState.scenes.slotlist = {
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
      const sl = workState.scenes.slotlist;
      const slBg = sanitizeMediaUrl(sl.bgUrl || '');
      const slChar = sanitizeMediaUrl(sl.characterUrl || '');
      const slLogo = sanitizeMediaUrl(sl.logoUrl || '');
      const slCount = Math.round(Math.min(12, Math.max(0, Number.isFinite(Number(sl.revealedCount)) ? Number(sl.revealedCount) : 12)));
      const slUrl = `${window.location.origin}/overlay?mode=slotlist`;
      return `
      <div class="card">
        <div class="card-title">
          <span>Slot List Scene (Live Webcam + 12-Slot Reveal Poster)</span>
          <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
            <button class="btn btn-sm ${ov.activeScene === 'slotlist' ? 'btn-danger' : 'btn-live'}" data-go-live-scene="slotlist" type="button">${ov.activeScene === 'slotlist' ? 'On Air · Exit' : 'Go Live'}</button>
            <button class="btn btn-sm" id="sl-copy-url" type="button">Copy OBS URL</button>
            <a class="btn btn-sm btn-primary" href="${escapeHtml(slUrl)}" target="_blank" rel="noopener">Open Scene ↗</a>
          </div>
        </div>

        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:9px 12px;margin-bottom:12px;background:rgba(16,217,140,0.07);border:1px solid rgba(16,217,140,0.28);border-radius:8px;font-size:12px;color:var(--ui-text-secondary);">
          <strong style="color:#10d98c;">LIVE HOST WEBCAM CUTOUT (no MP4 needed):</strong>
          <span>Place your live <strong>Host Webcam</strong> <em>below</em> this Browser Source at <code>X:235 Y:330 W:530 H:500</code>.</span>
          <button class="btn btn-sm" data-copy-coords="X: 235, Y: 330, Width: 530, Height: 500" type="button" style="margin-left:auto;">Copy Coords</button>
        </div>

        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:10px 12px;margin-bottom:14px;background:rgba(255,255,255,0.03);border:1px solid var(--ui-border);border-radius:8px;">
          <strong style="font-size:12px;color:var(--ui-text-secondary);margin-right:auto;">Reveal Queue: <span style="color:var(--ui-text);font-variant-numeric:tabular-nums;">${slCount} / 12</span> slots visible <span style="color:var(--ff-text-dim);font-weight:400;">(flips 0.25s apart)</span></strong>
          <button class="btn btn-sm btn-primary" id="sl-reveal-all" type="button">${slCount >= 12 ? 'Replay Reveal All' : 'Reveal All'}</button>
          <button class="btn btn-sm btn-live" id="sl-reveal-next" type="button" ${slCount >= 12 ? 'disabled' : ''}>Reveal Next (+1)</button>
          <button class="btn btn-sm btn-danger" id="sl-reveal-reset" type="button" ${slCount <= 0 ? 'disabled' : ''}>Reset</button>
        </div>

        <div class="grid-3" style="margin-bottom:14px;">
          <div class="upload-slot-box">
            <div class="upload-slot-head">
              <div class="upload-slot-title">Background Art (Image or MP4)</div>
              <div class="upload-slot-hint">Full canvas</div>
            </div>
            ${renderMediaThumb(slBg, { emptyText: 'Uses theme background if blank' })}
            <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
              <label class="btn btn-sm" style="cursor:pointer;">
                Upload BG
                <input type="file" id="sl-bg-file" accept=".mp4,.webm,.jpg,.jpeg,.png,.webp" style="display:none;" />
              </label>
              <select class="select" id="sl-bg-pick" style="flex:1;min-width:100px;">${bannerOptions(sl.bgUrl)}</select>
              ${slBg ? `<button class="btn btn-sm btn-danger" id="sl-bg-clear" type="button">Clear</button>` : ''}
            </div>
          </div>

          <div class="upload-slot-box">
            <div class="upload-slot-head">
              <div class="upload-slot-title">Poster Character Art (PNG)</div>
              <div class="upload-slot-hint">Upper poster</div>
            </div>
            ${renderMediaThumb(slChar, { contain: true, emptyText: 'Uses theme character if blank' })}
            <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
              <label class="btn btn-sm" style="cursor:pointer;">
                Upload Character
                <input type="file" id="sl-char-file" accept=".png,.webp,.jpg,.jpeg" style="display:none;" />
              </label>
              ${slChar ? `<button class="btn btn-sm btn-danger" id="sl-char-clear" type="button">Clear</button>` : ''}
            </div>
          </div>

          <div class="upload-slot-box">
            <div class="upload-slot-head">
              <div class="upload-slot-title">Poster Logo (Optional)</div>
              <div class="upload-slot-hint">PNG / WebP</div>
            </div>
            ${renderMediaThumb(slLogo, { contain: true, emptyText: 'Uses official org logo if blank' })}
            <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
              <label class="btn btn-sm" style="cursor:pointer;">
                Upload Logo
                <input type="file" id="sl-logo-file" accept=".png,.webp,.jpg,.jpeg" style="display:none;" />
              </label>
              ${slLogo ? `<button class="btn btn-sm btn-danger" id="sl-logo-clear" type="button">Clear</button>` : ''}
            </div>
          </div>
        </div>

        <div class="grid-4" style="margin-bottom:10px;">
          <div class="field"><label>Left Org Name (Accent)</label><input class="input" id="sl-org" placeholder="Defaults to Tournament Name" value="${escapeHtml(sl.orgName || '')}" /></div>
          <div class="field"><label>Left Eyebrow (Optional)</label><input class="input" id="sl-eyebrow" placeholder="Defaults to Stage" value="${escapeHtml(sl.eyebrow || '')}" /></div>
          <div class="field"><label>Hex Name Plate (Host)</label><input class="input" id="sl-caster" placeholder="HOST NAME" value="${escapeHtml(sl.casterName || '')}" /></div>
          <div class="field"><label>Left Instagram Handle</label><input class="input" id="sl-ig" placeholder="@yourhandle" value="${escapeHtml(sl.instagram || '')}" /></div>
        </div>

        <div class="grid-4" style="align-items:end;">
          <div class="field"><label>Right Title</label><input class="input" id="sl-title" placeholder="SLOT LIST" value="${escapeHtml(sl.title || 'SLOT LIST')}" /></div>
          <div class="field"><label>Poster Badge</label><input class="input" id="sl-badge" placeholder="SLOT LIST" value="${escapeHtml(sl.posterBadge || 'SLOT LIST')}" /></div>
          <div class="field"><label>Poster Subtitle</label><input class="input" id="sl-sub" placeholder="Defaults to Map • Match #" value="${escapeHtml(sl.posterSubtitle || '')}" /></div>
          <div class="field">
            <label>BG Dim: <span id="sl-dim-val">${Math.round((Number(sl.dimOpacity) || 0) * 100)}%</span></label>
            <input type="range" id="sl-dim" min="0" max="85" value="${Math.round((Number(sl.dimOpacity) || 0) * 100)}" />
          </div>
        </div>

        <div class="grid-2" style="margin-top:10px;">
          <div class="field"><label>Poster Footer Handle</label><input class="input" id="sl-foot-handle" placeholder="Inherits Instagram handle if blank" value="${escapeHtml(sl.footerHandle || '')}" /></div>
          <div class="field"><label>Poster Contact Number</label><input class="input" id="sl-contact" placeholder="e.g. +91 98765 43210" value="${escapeHtml(sl.contactNumber || '')}" /></div>
        </div>

        <div style="margin-top:8px;font-size:11.5px;color:var(--ff-text-dim);">
          Slots 1–12 pull live from your existing Teams &amp; Info roster. Webcam cutout sits at <code>x=235 y=330 w=530 h=500</code>.
        </div>
      </div>
      `;
    })()}
  `;

  // Unified Live Scene Go-Live & OBS Coordinate Copy buttons
  el.querySelectorAll('[data-go-live-scene]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.goLiveScene;
      if (ov.activeScene === target) {
        ov.activeScene = '';
        ov.layers.topBar = true;
        ov.layers.sideBoard = true;
        ov.layers.killFeed = true;
        ov.layers.ticker = true;
        ov.layers.mapBadge = true;
        commitChange({ recordUndo: true, transition: true });
        toast('Returned to In-Match HUD', 'ok');
      } else {
        applyPreset(`scene:${target}`);
      }
    });
  });
  el.querySelectorAll('[data-copy-coords]').forEach((btn) => {
    btn.addEventListener('click', () => copyText(btn.dataset.copyCoords));
  });

  // Official Logo handlers
  el.querySelector('#bn-logo-file').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const prev = media.officialLogoUrl;
    const uploaded = await uploadMediaFile(file, { allowVideo: false });
    if (!uploaded) return;
    syncOfficialLogo(uploaded.url);
    commitChange();
    if (prev && prev !== uploaded.url) deleteMediaFile(prev);
  });
  el.querySelector('#bn-logo-clear')?.addEventListener('click', () => {
    const prev = media.officialLogoUrl;
    syncOfficialLogo('');
    commitChange();
    if (prev) deleteMediaFile(prev);
  });

  // Helper to add uploaded file into banners library
  const addBannerEntry = (uploaded, rawName) => {
    const cleanName = (rawName || '').trim() || `Banner ${media.banners.length + 1}`;
    const entry = {
      id: `bn_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      name: cleanName.slice(0, 60),
      url: uploaded.url,
      format: uploaded.format || '',
      size: uploaded.size || 0,
      createdAt: Date.now(),
    };
    media.banners.unshift(entry);
    return entry;
  };

  // Library Upload
  el.querySelector('#bn-lib-file').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const labelInput = el.querySelector('#bn-upload-name');
    const customLabel = labelInput.value.trim() || file.name.replace(/\.[^.]+$/, '');
    const uploaded = await uploadMediaFile(file, { allowVideo: true });
    if (!uploaded) return;
    addBannerEntry(uploaded, customLabel);
    labelInput.value = '';
    commitChange();
  });

  // Library Card Actions
  el.querySelectorAll('[data-bn-set-brb]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = media.banners.find((x) => x.id === btn.dataset.bnSetBrb);
      if (!item) return;
      brb.bgUrl = item.url;
      toast(`Set "${item.name}" as Starting / Be Ready background`, 'ok');
      commitChange();
    });
  });
  el.querySelectorAll('[data-bn-go-live]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = media.banners.find((x) => x.id === btn.dataset.bnGoLive);
      if (!item) return;
      if (bn.url === item.url && ov.layers.banner) {
        ov.layers.banner = false;
      } else {
        bn.url = item.url;
        media.activeBannerId = item.id;
        ov.layers.banner = true;
      }
      commitChange();
    });
  });
  el.querySelectorAll('[data-bn-del]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.bnDel;
      if (pendingDeleteBannerId !== id) {
        pendingDeleteBannerId = id;
        clearTimeout(pendingDeleteBannerTimer);
        pendingDeleteBannerTimer = setTimeout(() => {
          pendingDeleteBannerId = null;
          if (activeTab === 'banners') renderBannersPanel();
        }, 4000);
        renderBannersPanel();
        return;
      }
      pendingDeleteBannerId = null;
      clearTimeout(pendingDeleteBannerTimer);
      const idx = media.banners.findIndex((x) => x.id === id);
      if (idx === -1) return;
      const [removed] = media.banners.splice(idx, 1);
      if (brb.bgUrl === removed.url) brb.bgUrl = '';
      if (bn.url === removed.url) {
        bn.url = '';
        ov.layers.banner = false;
      }
      if (media.activeBannerId === removed.id) media.activeBannerId = '';
      commitChange();
      deleteMediaFile(removed.url);
      toast(`Deleted "${removed.name}"`, 'info');
    });
  });

  // Starting Soon / Be Ready controls
  el.querySelectorAll('[data-brb-preset]').forEach((btn) => {
    btn.addEventListener('click', () => applyBrbPreset(btn.dataset.brbPreset));
  });
  el.querySelector('#brb-bg-file').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const uploaded = await uploadMediaFile(file, { allowVideo: true });
    if (!uploaded) return;
    const entry = addBannerEntry(uploaded, file.name.replace(/\.[^.]+$/, ''));
    brb.bgUrl = entry.url;
    commitChange();
  });
  el.querySelector('#brb-bg-pick').addEventListener('change', (e) => {
    brb.bgUrl = e.target.value;
    commitChange();
  });
  el.querySelector('#brb-bg-clear')?.addEventListener('click', () => {
    brb.bgUrl = '';
    commitChange();
  });
  el.querySelector('#bn-brb-eye').addEventListener('input', (e) => { brb.eyebrow = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#bn-brb-head').addEventListener('input', (e) => { brb.headline = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#bn-brb-sub').addEventListener('input', (e) => { brb.subtext = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#bn-brb-show-logo').addEventListener('change', (e) => { brb.showLogo = e.target.checked; commitChange({ reRender: false }); });
  el.querySelector('#bn-brb-show-text').addEventListener('change', (e) => { brb.showText = e.target.checked; commitChange({ reRender: false }); });
  el.querySelector('#bn-brb-show-timer').addEventListener('change', (e) => { brb.showTimer = e.target.checked; commitChange({ reRender: false }); });
  el.querySelector('#bn-brb-loop').addEventListener('change', (e) => { brb.bgLoop = e.target.checked; commitChange({ reRender: false }); });
  el.querySelector('#bn-brb-muted').addEventListener('change', (e) => { brb.bgMuted = e.target.checked; commitChange({ reRender: false }); });
  el.querySelector('#bn-brb-fit').addEventListener('change', (e) => { brb.bgFit = e.target.value; commitChange(); });
  el.querySelector('#bn-brb-dim').addEventListener('input', (e) => {
    const pct = Number(e.target.value);
    brb.dimOpacity = pct / 100;
    el.querySelector('#bn-brb-dim-val').textContent = `${pct}%`;
    commitChange({ reRender: false });
  });
  el.querySelector('#bn-brb-logo-size').addEventListener('input', (e) => {
    const px = Number(e.target.value);
    brb.logoSize = px;
    el.querySelector('#bn-brb-logo-val').textContent = `${px}px`;
    commitChange({ reRender: false });
  });
  el.querySelector('#bn-brb-sec').addEventListener('change', (e) => {
    const secs = Math.max(0, Number(e.target.value) || 0);
    syncCountdownTimers({ countdownSec: secs, countdownUpdatedAt: Date.now() });
    const stSecEl = el.querySelector('#st-sec');
    if (stSecEl) stSecEl.value = String(secs);
    commitChange({ reRender: false });
  });
  el.querySelectorAll('[data-brb-dur]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const secs = Number(btn.dataset.brbDur) || 180;
      syncCountdownTimers({ countdownSec: secs, countdownUpdatedAt: Date.now() });
      el.querySelector('#bn-brb-sec').value = String(secs);
      const stSecEl = el.querySelector('#st-sec');
      if (stSecEl) stSecEl.value = String(secs);
      commitChange({ reRender: false });
      const clk = document.getElementById('bn-brb-clock');
      if (clk) clk.textContent = formatClock(secs);
      const stClk = document.getElementById('sc-st-op-clock');
      if (stClk) stClk.textContent = formatClock(secs);
    });
  });
  el.querySelector('#bn-brb-start').addEventListener('click', () => {
    if (brb.countdownRunning) {
      syncCountdownTimers({
        countdownSec: currentBrbSecs(brb),
        countdownRunning: false,
      });
    } else {
      syncCountdownTimers({
        countdownSec: Math.max(0, Number(el.querySelector('#bn-brb-sec').value) || 0),
        countdownRunning: true,
        countdownUpdatedAt: Date.now(),
      });
    }
    commitChange();
  });
  el.querySelector('#bn-brb-reset').addEventListener('click', () => {
    syncCountdownTimers({
      countdownRunning: false,
      countdownSec: Math.max(0, Number(el.querySelector('#bn-brb-sec').value) || 180),
      countdownUpdatedAt: Date.now(),
    });
    commitChange();
  });
  el.querySelector('#bn-brb-live').addEventListener('click', () => {
    ov.layers.brb = !ov.layers.brb;
    commitChange();
  });

  // Fullscreen Banner Player controls
  el.querySelector('#bn-full-file').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const uploaded = await uploadMediaFile(file, { allowVideo: true });
    if (!uploaded) return;
    const entry = addBannerEntry(uploaded, file.name.replace(/\.[^.]+$/, ''));
    bn.url = entry.url;
    media.activeBannerId = entry.id;
    commitChange();
  });
  el.querySelector('#bn-full-pick').addEventListener('change', (e) => {
    bn.url = e.target.value;
    const match = media.banners.find((x) => x.url === bn.url);
    media.activeBannerId = match ? match.id : '';
    commitChange();
  });
  el.querySelector('#bn-full-clear')?.addEventListener('click', () => {
    bn.url = '';
    media.activeBannerId = '';
    ov.layers.banner = false;
    commitChange();
  });
  el.querySelector('#bn-full-head').addEventListener('input', (e) => { bn.headline = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#bn-full-sub').addEventListener('input', (e) => { bn.subtext = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#bn-full-logo').addEventListener('change', (e) => { bn.showLogo = e.target.checked; commitChange({ reRender: false }); });
  el.querySelector('#bn-full-timer').addEventListener('change', (e) => { bn.showCountdown = e.target.checked; commitChange({ reRender: false }); });
  el.querySelector('#bn-full-loop').addEventListener('change', (e) => { bn.loop = e.target.checked; commitChange({ reRender: false }); });
  el.querySelector('#bn-full-muted').addEventListener('change', (e) => { bn.muted = e.target.checked; commitChange({ reRender: false }); });
  el.querySelector('#bn-full-fit').addEventListener('change', (e) => { bn.fit = e.target.value; commitChange(); });
  el.querySelector('#bn-full-pos').addEventListener('change', (e) => { bn.logoPosition = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#bn-full-dim').addEventListener('input', (e) => {
    const pct = Number(e.target.value);
    bn.dimOpacity = pct / 100;
    el.querySelector('#bn-full-dim-val').textContent = `${pct}%`;
    commitChange({ reRender: false });
  });
  el.querySelector('#bn-full-logo-size').addEventListener('input', (e) => {
    const px = Number(e.target.value);
    bn.logoSize = px;
    el.querySelector('#bn-full-logo-val').textContent = `${px}px`;
    commitChange({ reRender: false });
  });
  el.querySelector('#bn-full-live').addEventListener('click', () => {
    ov.layers.banner = !ov.layers.banner;
    commitChange();
  });

  // Starting Soon Custom Scene (/overlay?mode=starting) controls
  const st = workState.scenes.starting;
  el.querySelector('#st-copy-url')?.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(`${window.location.origin}/overlay?mode=starting`); } catch {}
    toast('Copied /overlay?mode=starting URL', 'ok');
  });
  el.querySelector('#st-bg-file')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const uploaded = await uploadMediaFile(file, { allowVideo: true });
    if (!uploaded) return;
    const entry = addBannerEntry(uploaded, file.name.replace(/\.[^.]+$/, ''));
    st.bgUrl = entry.url;
    commitChange();
  });
  el.querySelector('#st-bg-pick')?.addEventListener('change', (e) => {
    st.bgUrl = e.target.value;
    commitChange();
  });
  el.querySelector('#st-bg-clear')?.addEventListener('click', () => {
    st.bgUrl = '';
    commitChange();
  });
  el.querySelector('#st-char-file')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const prev = st.characterUrl;
    const uploaded = await uploadMediaFile(file, { allowVideo: false });
    if (!uploaded) return;
    st.characterUrl = uploaded.url;
    commitChange();
    if (prev && prev !== uploaded.url) deleteMediaFile(prev);
  });
  el.querySelector('#st-char-clear')?.addEventListener('click', () => {
    const prev = st.characterUrl;
    st.characterUrl = '';
    commitChange();
    if (prev) deleteMediaFile(prev);
  });
  el.querySelector('#st-eyebrow')?.addEventListener('input', (e) => { st.eyebrow = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#st-headline')?.addEventListener('input', (e) => { st.headline = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#st-tab')?.addEventListener('input', (e) => { st.countdownLabel = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#st-zero')?.addEventListener('input', (e) => { st.zeroText = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#st-ig')?.addEventListener('input', (e) => { st.instagram = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#st-yt')?.addEventListener('input', (e) => { st.youtube = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#st-hashtag')?.addEventListener('input', (e) => { st.hashtag = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#st-org')?.addEventListener('input', (e) => { st.orgName = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#st-dim')?.addEventListener('input', (e) => {
    const pct = Number(e.target.value);
    st.dimOpacity = pct / 100;
    el.querySelector('#st-dim-val').textContent = `${pct}%`;
    commitChange({ reRender: false });
  });
  el.querySelector('#st-sec')?.addEventListener('change', (e) => {
    const secs = Math.max(0, Number(e.target.value) || 0);
    syncCountdownTimers({ countdownSec: secs, countdownUpdatedAt: Date.now() });
    const bnSecEl = el.querySelector('#bn-brb-sec');
    if (bnSecEl) bnSecEl.value = String(secs);
    commitChange({ reRender: false });
  });
  el.querySelectorAll('[data-st-dur]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const secs = Number(btn.dataset.stDur) || 300;
      syncCountdownTimers({ countdownSec: secs, countdownUpdatedAt: Date.now() });
      el.querySelector('#st-sec').value = String(secs);
      const bnSecEl = el.querySelector('#bn-brb-sec');
      if (bnSecEl) bnSecEl.value = String(secs);
      commitChange({ reRender: false });
      const clk = document.getElementById('sc-st-op-clock');
      if (clk) clk.textContent = formatClock(secs);
      const brbClk = document.getElementById('bn-brb-clock');
      if (brbClk) brbClk.textContent = formatClock(secs);
    });
  });
  el.querySelector('#st-start')?.addEventListener('click', () => {
    if (st.countdownRunning) {
      syncCountdownTimers({
        countdownSec: currentBrbSecs(st),
        countdownRunning: false,
      });
    } else {
      syncCountdownTimers({
        countdownSec: Math.max(0, Number(el.querySelector('#st-sec').value) || 0),
        countdownRunning: true,
        countdownUpdatedAt: Date.now(),
      });
    }
    commitChange();
  });
  el.querySelector('#st-reset')?.addEventListener('click', () => {
    syncCountdownTimers({
      countdownRunning: false,
      countdownSec: Math.max(0, Number(el.querySelector('#st-sec').value) || 300),
      countdownUpdatedAt: Date.now(),
    });
    commitChange();
  });

  // Solo Caster Desk Custom Scene (/overlay?mode=caster) controls
  const cd = workState.scenes.caster;
  el.querySelector('#cd-copy-url')?.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(`${window.location.origin}/overlay?mode=caster`); } catch {}
    toast('Copied /overlay?mode=caster URL', 'ok');
  });
  el.querySelector('#cd-left-file')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const uploaded = await uploadMediaFile(file, { allowVideo: true });
    if (!uploaded) return;
    const entry = addBannerEntry(uploaded, file.name.replace(/\.[^.]+$/, ''));
    cd.leftArtUrl = entry.url;
    commitChange();
  });
  el.querySelector('#cd-left-pick')?.addEventListener('change', (e) => {
    cd.leftArtUrl = e.target.value;
    commitChange();
  });
  el.querySelector('#cd-left-clear')?.addEventListener('click', () => {
    cd.leftArtUrl = '';
    commitChange();
  });
  el.querySelector('#cd-right-file')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const uploaded = await uploadMediaFile(file, { allowVideo: true });
    if (!uploaded) return;
    const entry = addBannerEntry(uploaded, file.name.replace(/\.[^.]+$/, ''));
    cd.rightArtUrl = entry.url;
    commitChange();
  });
  el.querySelector('#cd-right-pick')?.addEventListener('change', (e) => {
    cd.rightArtUrl = e.target.value;
    commitChange();
  });
  el.querySelector('#cd-right-clear')?.addEventListener('click', () => {
    cd.rightArtUrl = '';
    commitChange();
  });
  el.querySelector('#cd-game-logo-file')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const prev = cd.gameLogoUrl;
    const uploaded = await uploadMediaFile(file, { allowVideo: false });
    if (!uploaded) return;
    cd.gameLogoUrl = uploaded.url;
    commitChange();
    if (prev && prev !== uploaded.url) deleteMediaFile(prev);
  });
  el.querySelector('#cd-game-logo-clear')?.addEventListener('click', () => {
    const prev = cd.gameLogoUrl;
    cd.gameLogoUrl = '';
    commitChange();
    if (prev) deleteMediaFile(prev);
  });
  el.querySelector('#cd-name')?.addEventListener('input', (e) => { cd.casterName = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#cd-role')?.addEventListener('input', (e) => { cd.role = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#cd-hashtag')?.addEventListener('input', (e) => { cd.hashtag = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#cd-yt')?.addEventListener('input', (e) => { cd.youtube = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#cd-ig1')?.addEventListener('input', (e) => { cd.instagram1 = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#cd-ig2')?.addEventListener('input', (e) => { cd.instagram2 = e.target.value; commitChange({ reRender: false }); });

  // Duo Caster Desk Custom Scene (/overlay?mode=caster2) controls
  const cd2 = workState.scenes.caster2;
  el.querySelector('#cd2-copy-url')?.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(`${window.location.origin}/overlay?mode=caster2`); } catch {}
    toast('Copied /overlay?mode=caster2 URL', 'ok');
  });
  el.querySelector('#cd2-swap')?.addEventListener('click', () => {
    const tmpName = cd2.caster1Name;
    const tmpHandle = cd2.caster1Handle;
    cd2.caster1Name = cd2.caster2Name;
    cd2.caster1Handle = cd2.caster2Handle;
    cd2.caster2Name = tmpName;
    cd2.caster2Handle = tmpHandle;
    commitChange();
    toast('Swapped caster names & handles', 'ok');
  });
  el.querySelector('#cd2-name1')?.addEventListener('input', (e) => { cd2.caster1Name = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#cd2-handle1')?.addEventListener('input', (e) => { cd2.caster1Handle = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#cd2-name2')?.addEventListener('input', (e) => { cd2.caster2Name = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#cd2-handle2')?.addEventListener('input', (e) => { cd2.caster2Handle = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#cd2-topic')?.addEventListener('input', (e) => { cd2.topicText = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#cd2-show-topic')?.addEventListener('change', (e) => { cd2.showTopic = e.target.checked; commitChange({ reRender: false }); });
  el.querySelector('#cd2-yt')?.addEventListener('input', (e) => { cd2.youtube = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#cd2-ig1')?.addEventListener('input', (e) => { cd2.instagram1 = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#cd2-ig2')?.addEventListener('input', (e) => { cd2.instagram2 = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#cd2-hashtag')?.addEventListener('input', (e) => { cd2.hashtag = e.target.value; commitChange({ reRender: false }); });

  // Map View Custom Scene (/overlay?mode=mapview) controls
  const mv = workState.scenes.mapview;
  el.querySelector('#mv-copy-url')?.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(`${window.location.origin}/overlay?mode=mapview`); } catch {}
    toast('Copied /overlay?mode=mapview URL', 'ok');
  });
  el.querySelector('#mv-bg-file')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const uploaded = await uploadMediaFile(file, { allowVideo: true });
    if (!uploaded) return;
    const entry = addBannerEntry(uploaded, file.name.replace(/\.[^.]+$/, ''));
    mv.bgUrl = entry.url;
    commitChange();
  });
  el.querySelector('#mv-bg-pick')?.addEventListener('change', (e) => {
    mv.bgUrl = e.target.value;
    commitChange();
  });
  el.querySelector('#mv-bg-clear')?.addEventListener('click', () => {
    mv.bgUrl = '';
    commitChange();
  });
  el.querySelector('#mv-char-file')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const prev = mv.characterUrl;
    const uploaded = await uploadMediaFile(file, { allowVideo: false });
    if (!uploaded) return;
    mv.characterUrl = uploaded.url;
    commitChange();
    if (prev && prev !== uploaded.url) deleteMediaFile(prev);
  });
  el.querySelector('#mv-char-clear')?.addEventListener('click', () => {
    const prev = mv.characterUrl;
    mv.characterUrl = '';
    commitChange();
    if (prev) deleteMediaFile(prev);
  });
  el.querySelector('#mv-casters')?.addEventListener('change', (e) => { mv.casterMode = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#mv-show-poster')?.addEventListener('change', (e) => { mv.showPoster = e.target.checked; commitChange({ reRender: false }); });
  el.querySelector('#mv-show-banner')?.addEventListener('change', (e) => { mv.showBanner = e.target.checked; commitChange({ reRender: false }); });
  el.querySelector('#mv-banner-fit')?.addEventListener('change', (e) => { mv.bannerFit = e.target.value === 'cover' ? 'cover' : 'contain'; commitChange({ reRender: false }); });
  el.querySelector('#mv-banner-rotate')?.addEventListener('change', (e) => {
    const v = Math.min(60, Math.max(3, Math.round(Number(e.target.value) || 8)));
    mv.bannerRotateSec = v;
    e.target.value = String(v);
    commitChange({ reRender: false });
  });
  el.querySelector('#mv-banner-file')?.addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    if (!Array.isArray(mv.bannerUrls)) mv.bannerUrls = [];
    let added = 0;
    for (const file of files) {
      if (mv.bannerUrls.length >= 12) break;
      const uploaded = await uploadMediaFile(file, { allowVideo: true });
      if (!uploaded) continue;
      const entry = addBannerEntry(uploaded, file.name.replace(/\.[^.]+$/, ''));
      if (!mv.bannerUrls.includes(entry.url)) {
        mv.bannerUrls.push(entry.url);
        added++;
      }
    }
    if (added > 0) {
      mv.showBanner = true;
      commitChange();
      toast(`Added ${added} banner${added > 1 ? 's' : ''} to Map View`, 'ok');
    }
  });
  el.querySelector('#mv-banner-pick')?.addEventListener('change', (e) => {
    const url = e.target.value;
    e.target.value = '';
    if (!url) return;
    if (!Array.isArray(mv.bannerUrls)) mv.bannerUrls = [];
    if (mv.bannerUrls.length >= 12) { toast('Max 12 banners in Map View', 'warn'); return; }
    if (!mv.bannerUrls.includes(url)) {
      mv.bannerUrls.push(url);
      mv.showBanner = true;
      commitChange();
    }
  });
  el.querySelector('#mv-banner-clear')?.addEventListener('click', () => {
    mv.bannerUrls = [];
    commitChange();
  });
  el.querySelectorAll('[data-mv-banner-remove]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-mv-banner-remove'));
      if (!Array.isArray(mv.bannerUrls) || idx < 0 || idx >= mv.bannerUrls.length) return;
      mv.bannerUrls.splice(idx, 1);
      commitChange();
    });
  });
  el.querySelector('#mv-title')?.addEventListener('input', (e) => { mv.title = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#mv-subtitle')?.addEventListener('input', (e) => { mv.subtitle = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#mv-org')?.addEventListener('input', (e) => { mv.orgName = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#mv-dim')?.addEventListener('input', (e) => {
    const pct = Number(e.target.value);
    mv.dimOpacity = pct / 100;
    el.querySelector('#mv-dim-val').textContent = `${pct}%`;
    commitChange({ reRender: false });
  });

  // Slot List Custom Scene (/overlay?mode=slotlist) controls
  const sl = workState.scenes.slotlist;
  el.querySelector('#sl-copy-url')?.addEventListener('click', () => copyText(`${window.location.origin}/overlay?mode=slotlist`));
  el.querySelector('#sl-reveal-all')?.addEventListener('click', () => {
    const curr = Math.round(Math.min(12, Math.max(0, Number.isFinite(Number(sl.revealedCount)) ? Number(sl.revealedCount) : 12)));
    sl.revealFrom = curr >= 12 ? 0 : curr;
    sl.revealedCount = 12;
    sl.revealSeq = (Number(sl.revealSeq) || 0) + 1;
    commitChange();
    toast(curr >= 12 ? 'Replaying all 12 slots' : 'Revealing remaining slots', 'ok');
  });
  el.querySelector('#sl-reveal-next')?.addEventListener('click', () => {
    const curr = Math.round(Math.min(12, Math.max(0, Number.isFinite(Number(sl.revealedCount)) ? Number(sl.revealedCount) : 0)));
    if (curr >= 12) return;
    sl.revealFrom = curr;
    sl.revealedCount = curr + 1;
    sl.revealSeq = (Number(sl.revealSeq) || 0) + 1;
    commitChange();
  });
  el.querySelector('#sl-reveal-reset')?.addEventListener('click', () => {
    sl.revealFrom = 0;
    sl.revealedCount = 0;
    sl.revealSeq = (Number(sl.revealSeq) || 0) + 1;
    commitChange();
    toast('Slot list reset', 'info');
  });
  el.querySelector('#sl-bg-file')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const uploaded = await uploadMediaFile(file, { allowVideo: true });
    if (!uploaded) return;
    const entry = addBannerEntry(uploaded, file.name.replace(/\.[^.]+$/, ''));
    sl.bgUrl = entry.url;
    commitChange();
  });
  el.querySelector('#sl-bg-pick')?.addEventListener('change', (e) => {
    sl.bgUrl = e.target.value;
    commitChange();
  });
  el.querySelector('#sl-bg-clear')?.addEventListener('click', () => {
    sl.bgUrl = '';
    commitChange();
  });
  el.querySelector('#sl-char-file')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const prev = sl.characterUrl;
    const uploaded = await uploadMediaFile(file, { allowVideo: false });
    if (!uploaded) return;
    sl.characterUrl = uploaded.url;
    commitChange();
    if (prev && prev !== uploaded.url) deleteMediaFile(prev);
  });
  el.querySelector('#sl-char-clear')?.addEventListener('click', () => {
    const prev = sl.characterUrl;
    sl.characterUrl = '';
    commitChange();
    if (prev) deleteMediaFile(prev);
  });
  el.querySelector('#sl-logo-file')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const prev = sl.logoUrl;
    const uploaded = await uploadMediaFile(file, { allowVideo: false });
    if (!uploaded) return;
    sl.logoUrl = uploaded.url;
    commitChange();
    if (prev && prev !== uploaded.url) deleteMediaFile(prev);
  });
  el.querySelector('#sl-logo-clear')?.addEventListener('click', () => {
    const prev = sl.logoUrl;
    sl.logoUrl = '';
    commitChange();
    if (prev) deleteMediaFile(prev);
  });
  el.querySelector('#sl-org')?.addEventListener('input', (e) => { sl.orgName = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#sl-eyebrow')?.addEventListener('input', (e) => { sl.eyebrow = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#sl-caster')?.addEventListener('input', (e) => { sl.casterName = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#sl-ig')?.addEventListener('input', (e) => { sl.instagram = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#sl-title')?.addEventListener('input', (e) => { sl.title = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#sl-badge')?.addEventListener('input', (e) => { sl.posterBadge = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#sl-sub')?.addEventListener('input', (e) => { sl.posterSubtitle = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#sl-foot-handle')?.addEventListener('input', (e) => { sl.footerHandle = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#sl-contact')?.addEventListener('input', (e) => { sl.contactNumber = e.target.value; commitChange({ reRender: false }); });
  el.querySelector('#sl-dim')?.addEventListener('input', (e) => {
    const pct = Number(e.target.value);
    sl.dimOpacity = pct / 100;
    el.querySelector('#sl-dim-val').textContent = `${pct}%`;
    commitChange({ reRender: false });
  });
}

// ============ PANEL ROUTING & GLOBAL WIRING ============
function renderActivePanel() {
  if (activeTab === 'live') renderLivePanel();
  else if (activeTab === 'cs') renderClashSquadPanel();
  else if (activeTab === 'graphics') renderGraphicsPanel();
  else if (activeTab === 'standings') renderStandingsPanel();
  else if (activeTab === 'teams') renderTeamsPanel();
  else if (activeTab === 'banners') renderBannersPanel();
  else if (activeTab === 'obs') renderObsPanel();
}

function renderAll() {
  renderLayerToggles();
  renderActivePanel();
  updateStagedBanner();
}

// Tabs
document.querySelectorAll('.op-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    activeTab = btn.dataset.tab;
    document.querySelectorAll('.op-tab').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.op-panel').forEach((p) => p.classList.toggle('active', p.id === `panel-${activeTab}`));
    const titleEl = document.getElementById('op-section-title');
    if (titleEl && btn.dataset.title) {
      animateTitleSwap(titleEl, btn.dataset.title);
    }
    renderActivePanel();
  });
});

// Sync Mode Switch
const btnLive = document.getElementById('btn-mode-live');
const btnStaged = document.getElementById('btn-mode-staged');
btnLive.addEventListener('click', () => {
  syncMode = 'live';
  btnLive.classList.add('active');
  btnStaged.classList.remove('active');
  if (isDirty) pushStagedLive();
  updateStagedBanner();
  toast('LIVE mode — changes sync to OBS instantly', 'ok');
});
btnStaged.addEventListener('click', () => {
  syncMode = 'staged';
  btnStaged.classList.add('active');
  btnLive.classList.remove('active');
  updateStagedBanner();
  toast('STAGED mode — edit safely, click Push Live when ready', 'info');
});

document.getElementById('btn-push-live').addEventListener('click', pushStagedLive);
document.getElementById('btn-push-banner').addEventListener('click', pushStagedLive);
document.getElementById('btn-discard-draft').addEventListener('click', discardDraft);
document.getElementById('btn-undo').addEventListener('click', () => sync.undo());

// Scene presets + manual stinger transition trigger
document.querySelectorAll('[data-preset]').forEach((btn) => {
  btn.addEventListener('click', () => applyPreset(btn.dataset.preset));
});
document.getElementById('btn-play-transition')?.addEventListener('click', () => {
  sync.sendTransition({ manual: true });
  toast('Transition queued', 'ok');
});

// Preview background swatches + Theme preview banner actions
const previewIframe = document.getElementById('preview-iframe');
previewIframe?.addEventListener('load', () => syncPreviewThemeOverride());
document.getElementById('btn-preview-stop')?.addEventListener('click', () => {
  previewThemeId = null;
  syncPreviewThemeOverride();
  if (activeTab === 'themes') renderThemesPanel();
});
document.getElementById('btn-preview-activate')?.addEventListener('click', () => {
  if (previewThemeId) activateTheme(previewThemeId);
});
document.querySelectorAll('#bg-swatches .bg-swatch').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#bg-swatches .bg-swatch').forEach((b) => b.classList.toggle('active', b === btn));
    previewIframe.src = `/overlay?preview=1&bg=${btn.dataset.bg}`;
  });
});

// Keyboard shortcuts (ignored when typing inside inputs)
document.addEventListener('keydown', (e) => {
  const tag = (e.target.tagName || '').toLowerCase();
  if (['input', 'textarea', 'select'].includes(tag)) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    sync.undo();
    return;
  }
  const k = e.key.toLowerCase();
  if (k >= '0' && k <= '6' && workState) { setZonePhase(Number(k)); return; }
  if (k === 'p') pushStagedLive();
  else if (k === 'b' && workState) { workState.overlay.activeScene = ''; workState.overlay.layers.booyah = !workState.overlay.layers.booyah; commitChange(); }
  else if (k === 's' && workState) { workState.overlay.activeScene = ''; workState.overlay.layers.standings = !workState.overlay.layers.standings; commitChange(); }
  else if (k === 't' && workState) { workState.overlay.activeScene = ''; workState.overlay.layers.topBar = !workState.overlay.layers.topBar; commitChange(); }
  else if (k === 'l' && workState) { workState.overlay.activeScene = ''; workState.overlay.layers.lowerThird = !workState.overlay.layers.lowerThird; commitChange(); }
  else if (k === 'm' && workState) { applyPreset('scene:mapview'); }
  else if (k === 'c' && workState) {
    if (e.repeat) return;
    workState.overlay.layers.facecam = !workState.overlay.layers.facecam;
    if (workState.overlay.layers.facecam && workState.overlay.activeScene) {
      workState.overlay.activeScene = '';
    }
    commitChange();
    toast(workState.overlay.layers.facecam ? 'Caster Cam ON (C)' : 'Caster Cam OFF (C)', workState.overlay.layers.facecam ? 'ok' : 'info');
  }
  else if (e.code === 'Space') { e.preventDefault(); toggleZoneTimer(); }
});

// Smooth 1s operator zone & BRB clock updates
setInterval(() => {
  if (!workState) return;
  const clk = document.getElementById('op-zone-clock');
  if (clk) clk.textContent = formatClock(currentZoneSecs(workState.match));
  const brbClk = document.getElementById('bn-brb-clock');
  if (brbClk) brbClk.textContent = formatClock(currentBrbSecs(workState.overlay?.brb));
  const stClk = document.getElementById('sc-st-op-clock');
  if (stClk) stClk.textContent = formatClock(currentBrbSecs(workState.scenes?.starting));
}, 500);

// WebSocket Listeners
sync.on('status', ({ connected, text }) => {
  const pill = document.getElementById('pill-ws');
  pill.className = `status-line ${connected ? 'ok' : 'warn'}`;
  pill.innerHTML = `<span class="dot"></span><span>${escapeHtml(text)}</span>`;
});

sync.on('clients', ({ counts, undoDepth }) => {
  const pill = document.getElementById('pill-overlays');
  const n = counts?.overlays || 0;
  pill.className = `status-line ${n > 0 ? 'ok' : ''}`;
  pill.innerHTML = `<span class="dot"></span><span>Overlays: ${n}</span>`;
  const undoBtn = document.getElementById('btn-undo');
  undoBtn.disabled = !undoDepth;
});

function renderRtcPeersCard() {
  const card = document.getElementById('rtc-peers-card');
  if (!card) return;
  const allInOneUrl = `${window.location.origin}/overlay`;
  const slotLabels = {
    casterA: 'Caster A · Solo / Duo / Map / Table / Facecam',
    casterB: 'Caster B · Duo / Map / Table / Facecam',
    facecam: 'Facecam · Dedicated Gameplay Corner',
    map: 'Live Map · Screen Share',
    backstage: 'Backstage · Standby',
  };
  const gsOn = Boolean(workState?.overlay?.casterGreenScreen);
  card.innerHTML = `
    <div class="card-title">
      <span>Live Casters &amp; Map Feeds <span class="meta">${rtcPeers.length} connected</span></span>
      <button class="btn btn-sm ${gsOn ? 'btn-live' : ''}" data-toggle-caster-gs="1" type="button">${gsOn ? 'Green Screen: ON' : 'Green Screen: OFF'}</button>
    </div>
    ${rtcPeers.length === 0 ? `
      <div style="padding:12px 14px;border:1px dashed var(--ui-border-strong);border-radius:10px;font-size:12.5px;color:var(--ui-text-secondary);">
        No live cameras or map shares connected yet. Send <code>${escapeHtml(allInOneUrl)}</code> to a caster or observer — once they click <strong>Join as Caster / Share Map</strong> and go live, you can assign their slot, mute them, or move them backstage right here.
      </div>
    ` : rtcPeers.map((p) => `
      <div class="url-row" style="align-items:center;gap:10px;">
        <div class="url-info">
          <div class="url-name" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <span>${escapeHtml(p.name || 'Caster')}</span>
            <span style="font-size:11px;padding:2px 7px;border-radius:999px;background:${p.slot === 'backstage' ? 'rgba(148,163,184,0.18)' : 'rgba(52,211,153,0.18)'};color:${p.slot === 'backstage' ? '#cbd5e1' : '#6ee7b7'};">${escapeHtml(p.slot === 'backstage' ? 'Standby' : 'On Slot')}</span>
            <span style="font-size:11px;color:var(--ui-text-muted);">${p.kind === 'screen' ? 'Screen Share' : (p.video === false ? 'Cam Off' : 'Cam On')} · ${p.kind === 'screen' ? 'No Audio' : (p.mutedByOperator ? 'Muted by You' : (p.audio ? 'Mic On' : 'Mic Off'))}</span>
          </div>
        </div>
        <div class="url-btns" style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
          <select class="input" style="padding:4px 8px;font-size:12px;width:auto;" data-rtc-slot-for="${escapeHtml(p.clientId)}">
            ${Object.entries(slotLabels).map(([val, lbl]) => `<option value="${val}" ${p.slot === val ? 'selected' : ''}>${escapeHtml(lbl)}</option>`).join('')}
          </select>
          ${p.kind !== 'screen' ? `<button class="btn btn-sm ${p.mutedByOperator ? 'btn-danger' : ''}" data-rtc-mute-for="${escapeHtml(p.clientId)}" data-rtc-muted="${p.mutedByOperator ? '1' : '0'}" type="button">${p.mutedByOperator ? 'Unmute' : 'Mute'}</button>` : ''}
          <button class="btn btn-sm btn-danger" data-rtc-kick-for="${escapeHtml(p.clientId)}" type="button">Remove</button>
        </div>
      </div>
    `).join('')}
  `;
  card.querySelectorAll('[data-rtc-slot-for]').forEach((sel) => {
    sel.addEventListener('change', () => {
      sync.sendRaw({ type: 'rtc_assign', targetId: sel.dataset.rtcSlotFor, slot: sel.value });
      toast('Updated live slot assignment', 'ok');
    });
  });
  card.querySelectorAll('[data-rtc-mute-for]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextMuted = btn.dataset.rtcMuted !== '1';
      sync.sendRaw({ type: 'rtc_assign', targetId: btn.dataset.rtcMuteFor, mutedByOperator: nextMuted });
      toast(nextMuted ? 'Muted caster on stream' : 'Unmuted caster on stream', 'ok');
    });
  });
  card.querySelectorAll('[data-rtc-kick-for]').forEach((btn) => {
    btn.addEventListener('click', () => {
      sync.sendRaw({ type: 'rtc_kick', targetId: btn.dataset.rtcKickFor });
      toast('Removed feed from broadcast', 'ok');
    });
  });
}

sync.on('rtcPeers', ({ peers }) => {
  rtcPeers = Array.isArray(peers) ? peers : [];
  if (activeTab === 'obs') renderRtcPeersCard();
});

document.addEventListener('click', (e) => {
  const gsBtn = e.target?.closest?.('[data-toggle-caster-gs]');
  if (!gsBtn || !workState?.overlay) return;
  workState.overlay.casterGreenScreen = !workState.overlay.casterGreenScreen;
  if (!workState.overlay.casterGreenScreenColor) {
    workState.overlay.casterGreenScreenColor = '#00b140';
  }
  commitChange();
  if (activeTab === 'obs') renderRtcPeersCard();
  toast(workState.overlay.casterGreenScreen ? 'Caster cam green screen enabled' : 'Caster cam green screen disabled', 'ok');
});

sync.on('state', ({ state, sourceId }) => {
  const normalized = ensureStateDefaults(state) || state;
  liveState = deepClone(normalized);
  // Ignore server echo of our own live push so operator UI never double-renders or jumps
  if (sourceId && sourceId === sync.clientId && syncMode === 'live' && workState) {
    return;
  }
  // Don't clobber operator's unsaved draft when in STAGED mode (except init/undo/archive/reset)
  const forceReplace = ['init', 'undo', 'archive', 'reset-match', 'reset-teams', 'reset-all', 'import'].includes(sourceId);
  if (!workState || syncMode === 'live' || !isDirty || forceReplace) {
    workState = deepClone(normalized);
    if (forceReplace) isDirty = false;
    renderAll();
  }
});

// OBS Client Listeners
obs.on('status', ({ connected, text }) => {
  const pill = document.getElementById('pill-obs');
  pill.className = `status-line ${connected ? 'ok' : ''}`;
  pill.innerHTML = `<span class="dot"></span><span>${escapeHtml(text)}</span>`;
});
obs.on('scenes', ({ scenes, currentScene }) => {
  obsScenes = scenes; obsCurrentScene = currentScene;
  if (activeTab === 'obs') renderObsPanel();
});
obs.on('streamState', (s) => { obsStreaming = s; if (activeTab === 'obs') renderObsPanel(); });
obs.on('recordState', (r) => { obsRecording = r; if (activeTab === 'obs') renderObsPanel(); });

// Fetch LAN URLs for OBS tab
fetch('/api/health').then((r) => r.json()).then((d) => { healthInfo = d; }).catch(() => {});

// Receive live drag/resize updates for the Caster Cam (Gameplay Facecam) from the same-origin preview iframe
window.addEventListener('message', (ev) => {
  if (ev.origin !== window.location.origin) return;
  const msg = ev.data;
  if (!msg || typeof msg !== 'object' || msg.type !== 'facecam_update' || !msg.patch || !workState?.overlay) return;
  if (!workState.overlay.facecam) workState.overlay.facecam = {};
  const fc = workState.overlay.facecam;
  const p = msg.patch;
  if (p.positionMode === 'manual') fc.positionMode = 'manual';
  if (Number.isFinite(Number(p.posX))) fc.posX = Math.round(Math.min(1800, Math.max(0, Number(p.posX))));
  if (Number.isFinite(Number(p.posY))) fc.posY = Math.round(Math.min(960, Math.max(0, Number(p.posY))));
  if (Number.isFinite(Number(p.width))) {
    fc.width = Math.round(Math.min(900, Math.max(120, Number(p.width))));
    fc.size = fc.width;
  }
  if (Number.isFinite(Number(p.height))) {
    fc.height = Math.round(Math.min(760, Math.max(120, Number(p.height))));
  }
  const setText = (id, txt) => { const n = document.getElementById(id); if (n) n.textContent = txt; };
  const setVal = (id, val) => { const n = document.getElementById(id); if (n) n.value = String(val); };
  setVal('fc-pos-mode', fc.positionMode);
  const cornerSel = document.getElementById('fc-corner');
  if (cornerSel) cornerSel.disabled = fc.positionMode === 'manual';
  const freeBtn = document.getElementById('fc-free-btn');
  if (freeBtn) freeBtn.textContent = fc.positionMode === 'manual' ? 'Manual Mode ✓' : 'Unlock Free Move';
  setVal('fc-posx', fc.posX);
  setText('fc-posx-val', `${fc.posX} px`);
  setVal('fc-posy', fc.posY);
  setText('fc-posy-val', `${fc.posY} px`);
  setVal('fc-width', fc.width);
  setText('fc-width-val', `${fc.width} px`);
  setVal('fc-height', fc.height);
  setText('fc-height-val', `${fc.height} px`);
  if (msg.commit) {
    commitChange({ reRender: false });
  }
});
