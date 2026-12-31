import express from 'express';
import http from 'http';
import os from 'os';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { WebSocketServer, WebSocket } from 'ws';
import {
  TEAM_COLORS,
  createTeam,
  createDefaultState,
  ensureStateDefaults,
  syncActiveThemeSnapshot,
  getTeamKills,
  getPlacementPoints,
  getKillPoints,
} from './public/js/shared.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.join(__dirname, 'data');
const THEMES_DIR = path.resolve(DATA_DIR, 'themes');
const MEDIA_DIR = path.resolve(DATA_DIR, 'media');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const MAX_UNDO = 30;
const MAX_ALERTS = 12;
const MAX_THEME_UPLOAD_BYTES = 15 * 1024 * 1024; // 15 MB hard limit
const MAX_MEDIA_UPLOAD_BYTES = 40 * 1024 * 1024; // 40 MB for HD MP4/WebM/JPG banners
const ALLOWED_THEME_EXTS = {
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  mp4: 'video/mp4',
  webm: 'video/webm',
};
const THEME_ID_RE = /^[a-z0-9_-]{2,48}$/i;
const ASSET_FILE_RE = /^[a-f0-9-]{8,64}\.(png|jpg|webp|mp4|webm)$/i;

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(THEMES_DIR, { recursive: true });
fs.mkdirSync(MEDIA_DIR, { recursive: true });

function resolveMediaPath(fileName) {
  if (typeof fileName !== 'string' || !ASSET_FILE_RE.test(fileName)) return null;
  const full = path.resolve(MEDIA_DIR, fileName);
  if (!full.startsWith(MEDIA_DIR + path.sep)) return null;
  return full;
}

function isValidThemeId(id) {
  return typeof id === 'string' && THEME_ID_RE.test(id);
}

function resolveThemeDir(themeId) {
  if (!isValidThemeId(themeId)) return null;
  const dir = path.resolve(THEMES_DIR, themeId);
  if (!dir.startsWith(THEMES_DIR + path.sep)) return null;
  return dir;
}

function resolveThemeAssetPath(themeId, fileName) {
  const dir = resolveThemeDir(themeId);
  if (!dir || typeof fileName !== 'string' || !ASSET_FILE_RE.test(fileName)) return null;
  const full = path.resolve(dir, fileName);
  if (!full.startsWith(dir + path.sep)) return null;
  return full;
}

// Verify actual file header magic bytes (ignores uploaded filename and client MIME)
function detectAllowedFormat(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return 'png';
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'jpg';
  }
  // WebP: RIFF....WEBP
  if (
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'webp';
  }
  // MP4: ISO BMFF box containing 'ftyp' at bytes 4..7
  if (buf.toString('ascii', 4, 8) === 'ftyp') {
    return 'mp4';
  }
  // WebM / Matroska EBML header: 1A 45 DF A3
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return 'webm';
  }
  return null;
}

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const raw = fs.readFileSync(STATE_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      const normalized = ensureStateDefaults(parsed);
      if (normalized) {
        return normalized;
      }
    }
  } catch (err) {
    console.error('[state] Failed to load state.json, using default:', err.message);
  }
  const fresh = createDefaultState();
  saveStateImmediate(fresh);
  return fresh;
}

let saveTimer = null;
function saveStateImmediate(state) {
  try {
    const tmpFile = `${STATE_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmpFile, STATE_FILE);
  } catch (err) {
    console.error('[state] Failed to persist state.json:', err.message);
  }
}

function scheduleSave(state) {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveStateImmediate(state);
    saveTimer = null;
  }, 150);
}

let liveState = loadState();
const undoStack = [];

function pushUndo(snapshot) {
  undoStack.push(deepClone(snapshot));
  if (undoStack.length > MAX_UNDO) undoStack.shift();
}

function normalizeState(candidate) {
  const next = ensureStateDefaults(candidate);
  if (!next) return null;
  next.updatedAt = Date.now();
  if (next.recentAlerts.length > MAX_ALERTS) {
    next.recentAlerts = next.recentAlerts.slice(-MAX_ALERTS);
  }
  return next;
}

function getLanAddresses() {
  const ips = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        ips.push(net.address);
      }
    }
  }
  return ips;
}

// ---------- Express App ----------
const app = express();
app.use(express.json({ limit: '5mb' }));

// CORS for LAN / OBS browser sources
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// Clean routes
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('/operator', (req, res) => res.sendFile(path.join(__dirname, 'public', 'operator.html')));
app.get('/overlay', (req, res) => res.sendFile(path.join(__dirname, 'public', 'overlay.html')));
app.get('/favicon.ico', (req, res) => res.sendFile(path.join(__dirname, 'public', 'favicon.svg')));

// Serve uploaded theme assets strictly confined inside data/themes/<id>/
app.get('/theme-assets/:themeId/:fileName', (req, res) => {
  const fullPath = resolveThemeAssetPath(req.params.themeId, req.params.fileName);
  if (!fullPath || !fs.existsSync(fullPath)) {
    return res.status(404).json({ ok: false, error: 'Asset not found' });
  }
  const ext = path.extname(fullPath).slice(1).toLowerCase();
  const mime = ALLOWED_THEME_EXTS[ext];
  if (!mime) return res.status(403).end();
  res.setHeader('Content-Type', mime);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.sendFile(fullPath);
});

// Serve uploaded live broadcast banners, videos & official logos strictly from data/media/
app.get('/media-assets/:fileName', (req, res) => {
  const fullPath = resolveMediaPath(req.params.fileName);
  if (!fullPath || !fs.existsSync(fullPath)) {
    return res.status(404).json({ ok: false, error: 'Media file not found' });
  }
  const ext = path.extname(fullPath).slice(1).toLowerCase();
  const mime = ALLOWED_THEME_EXTS[ext];
  if (!mime) return res.status(403).end();
  res.setHeader('Content-Type', mime);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.sendFile(fullPath);
});

// Locally serve MediaPipe Tasks Vision bundle & WASM for built-in caster green screen
app.use('/vendor/mediapipe', express.static(path.join(__dirname, 'node_modules', '@mediapipe', 'tasks-vision'), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.wasm')) res.setHeader('Content-Type', 'application/wasm');
    else if (filePath.endsWith('.mjs')) res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=86400');
  },
}));

// Static assets
app.use(express.static(path.join(__dirname, 'public')));

// ---------- WebSocket Hub ----------
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });
const clients = new Map(); // ws -> { id, role, mode, connectedAt }
let nextClientId = 1;

function getClientCounts() {
  let operators = 0;
  let overlays = 0;
  let previews = 0;
  let hubs = 0;
  for (const meta of clients.values()) {
    if (meta.role === 'operator') operators++;
    else if (meta.role === 'overlay') overlays++;
    else if (meta.role === 'preview') previews++;
    else hubs++;
  }
  return {
    operators,
    overlays,
    previews,
    hubs,
    total: clients.size,
  };
}

// ---------- Built-in WebRTC Live Feed Registry (Casters & Live Map) ----------
const RTC_VALID_SLOTS = new Set(['casterA', 'casterB', 'facecam', 'map', 'backstage']);
const RTC_VALID_KINDS = new Set(['camera', 'screen']);
const rtcPeers = new Map(); // clientId -> { clientId, name, slot, kind, audio, video, mirror, mutedByOperator, joinedAt }

function getSocketByClientId(targetId) {
  for (const [ws, meta] of clients.entries()) {
    if (meta.id === targetId && ws.readyState === WebSocket.OPEN) {
      return ws;
    }
  }
  return null;
}

function getRtcPeersSnapshot() {
  return Array.from(rtcPeers.values()).sort((a, b) => a.joinedAt - b.joinedAt);
}

function broadcastRtcPeers() {
  broadcast({
    type: 'rtc_peers',
    peers: getRtcPeersSnapshot(),
  });
}

function sendToPeer(targetId, payload) {
  const ws = getSocketByClientId(targetId);
  if (!ws) return false;
  ws.send(JSON.stringify(payload));
  return true;
}

function broadcast(payload, excludeWs = null) {
  const raw = JSON.stringify(payload);
  for (const ws of wss.clients) {
    if (ws !== excludeWs && ws.readyState === WebSocket.OPEN) {
      ws.send(raw);
    }
  }
}

function broadcastCounts() {
  broadcast({
    type: 'clients',
    counts: getClientCounts(),
    undoDepth: undoStack.length,
  });
}

function commitLiveState(nextState, { recordUndo = true, sourceId = 'server', transition = false } = {}) {
  const normalized = normalizeState(nextState);
  if (!normalized) return false;
  if (recordUndo) pushUndo(liveState);
  liveState = normalized;
  scheduleSave(liveState);
  broadcast({
    type: 'state',
    state: liveState,
    sourceId,
    undoDepth: undoStack.length,
    transition: Boolean(transition),
  });
  return true;
}

function emitAlert(alertObj) {
  const alert = {
    id: `al_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    ts: Date.now(),
    kind: alertObj.kind || 'kill', // 'kill' | 'wiped' | 'firstblood' | 'booyah' | 'info' | 'roundwin'
    title: String(alertObj.title || 'ELIMINATION').slice(0, 60),
    subtitle: String(alertObj.subtitle || '').slice(0, 110),
    teamId: String(alertObj.teamId || '').slice(0, 40),
    teamName: String(alertObj.teamName || '').slice(0, 50),
    teamLogo: String(alertObj.teamLogo || '').slice(0, 400),
    teamTag: String(alertObj.teamTag || '').slice(0, 6),
    teamColor: String(alertObj.teamColor || '#ffaa00').slice(0, 20),
    secondaryTag: String(alertObj.secondaryTag || '').slice(0, 6),
    secondaryColor: String(alertObj.secondaryColor || '#ff2e44').slice(0, 20),
    durationMs: Math.min(Math.max(Number(alertObj.durationMs) || liveState.overlay?.alertDurationMs || 4200, 1500), 12000),
  };
  liveState.recentAlerts = [...(liveState.recentAlerts || []).slice(-(MAX_ALERTS - 1)), alert];
  liveState.updatedAt = Date.now();
  scheduleSave(liveState);
  broadcast({ type: 'alert', alert });
  return alert;
}

wss.on('connection', (ws) => {
  const clientId = `c_${nextClientId++}`;
  clients.set(ws, {
    id: clientId,
    role: 'hub',
    mode: 'master',
    connectedAt: Date.now(),
    isAlive: true,
  });

  ws.send(JSON.stringify({
    type: 'init',
    clientId,
    state: liveState,
    counts: getClientCounts(),
    undoDepth: undoStack.length,
    rtcPeers: getRtcPeersSnapshot(),
  }));
  broadcastCounts();

  ws.on('pong', () => {
    const meta = clients.get(ws);
    if (meta) meta.isAlive = true;
  });

  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    const meta = clients.get(ws);
    if (!meta) return;

    if (msg.type === 'register') {
      const validRoles = new Set(['operator', 'overlay', 'preview', 'hub']);
      if (validRoles.has(msg.role)) meta.role = msg.role;
      if (typeof msg.mode === 'string') meta.mode = msg.mode.slice(0, 32);
      broadcastCounts();
      return;
    }

    if (msg.type === 'push_live' && msg.state) {
      commitLiveState(msg.state, {
        recordUndo: msg.recordUndo !== false,
        sourceId: meta.id,
        transition: Boolean(msg.transition),
      });
      return;
    }

    if (msg.type === 'transition') {
      broadcast({
        type: 'transition',
        meta: msg.meta && typeof msg.meta === 'object' ? msg.meta : {},
        sourceId: meta.id,
      });
      return;
    }

    if (msg.type === 'alert' && msg.alert) {
      emitAlert(msg.alert);
      return;
    }

    if (msg.type === 'clear_alerts') {
      liveState.recentAlerts = [];
      scheduleSave(liveState);
      broadcast({ type: 'clear_alerts' });
      return;
    }

    if (msg.type === 'undo') {
      if (undoStack.length > 0) {
        const prev = undoStack.pop();
        liveState = prev;
        liveState.updatedAt = Date.now();
        scheduleSave(liveState);
        broadcast({
          type: 'state',
          state: liveState,
          sourceId: 'undo',
          undoDepth: undoStack.length,
        });
      }
      return;
    }

    if (msg.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
      return;
    }

    // ---------- WebRTC Live Feed Signaling ----------
    if (msg.type === 'rtc_join') {
      const slot = RTC_VALID_SLOTS.has(msg.slot) ? msg.slot : 'backstage';
      const kind = RTC_VALID_KINDS.has(msg.kind) ? msg.kind : 'camera';
      const name = String(msg.name || (slot === 'map' ? 'Live Map' : 'Caster')).trim().slice(0, 48) || 'Caster';
      // Move any previous occupant of the same active slot to backstage so no slot collides
      if (slot !== 'backstage') {
        for (const existing of rtcPeers.values()) {
          if (existing.clientId !== meta.id && existing.slot === slot) {
            existing.slot = 'backstage';
          }
        }
      }
      rtcPeers.set(meta.id, {
        clientId: meta.id,
        name,
        slot,
        kind,
        audio: Boolean(msg.audio),
        video: msg.video !== false,
        mirror: Boolean(msg.mirror),
        greenScreenApplied: Boolean(msg.greenScreenApplied),
        mutedByOperator: false,
        streamRev: Date.now(),
        joinedAt: Date.now(),
      });
      broadcastRtcPeers();
      return;
    }

    if (msg.type === 'rtc_update') {
      const peer = rtcPeers.get(meta.id);
      if (!peer) return;
      if (typeof msg.name === 'string') peer.name = msg.name.trim().slice(0, 48) || peer.name;
      if (typeof msg.audio === 'boolean') peer.audio = msg.audio;
      if (typeof msg.video === 'boolean') peer.video = msg.video;
      if (typeof msg.mirror === 'boolean') peer.mirror = msg.mirror;
      if (typeof msg.greenScreenApplied === 'boolean') peer.greenScreenApplied = msg.greenScreenApplied;
      if (RTC_VALID_KINDS.has(msg.kind)) peer.kind = msg.kind;
      if (RTC_VALID_SLOTS.has(msg.slot) && msg.slot !== peer.slot) {
        if (msg.slot !== 'backstage') {
          for (const existing of rtcPeers.values()) {
            if (existing.clientId !== meta.id && existing.slot === msg.slot) {
              existing.slot = 'backstage';
            }
          }
        }
        peer.slot = msg.slot;
      }
      broadcastRtcPeers();
      return;
    }

    if (msg.type === 'rtc_leave') {
      if (rtcPeers.delete(meta.id)) {
        broadcastRtcPeers();
      }
      return;
    }

    if (msg.type === 'rtc_assign' && meta.role === 'operator') {
      const peer = rtcPeers.get(String(msg.targetId || ''));
      if (!peer) return;
      if (RTC_VALID_SLOTS.has(msg.slot)) {
        if (msg.slot !== 'backstage') {
          for (const existing of rtcPeers.values()) {
            if (existing.clientId !== peer.clientId && existing.slot === msg.slot) {
              existing.slot = 'backstage';
            }
          }
        }
        peer.slot = msg.slot;
      }
      if (typeof msg.mutedByOperator === 'boolean') {
        peer.mutedByOperator = msg.mutedByOperator;
      }
      if (typeof msg.name === 'string' && msg.name.trim()) {
        peer.name = msg.name.trim().slice(0, 48);
      }
      broadcastRtcPeers();
      return;
    }

    if (msg.type === 'rtc_kick' && meta.role === 'operator') {
      const targetId = String(msg.targetId || '');
      if (rtcPeers.delete(targetId)) {
        sendToPeer(targetId, { type: 'rtc_kicked' });
        broadcastRtcPeers();
      }
      return;
    }

    if (msg.type === 'rtc_request_offer' && typeof msg.targetId === 'string') {
      sendToPeer(msg.targetId, { type: 'rtc_request_offer', fromId: meta.id });
      return;
    }

    if (msg.type === 'rtc_offer' && typeof msg.targetId === 'string' && msg.sdp) {
      sendToPeer(msg.targetId, { type: 'rtc_offer', fromId: meta.id, sdp: msg.sdp });
      return;
    }

    if (msg.type === 'rtc_answer' && typeof msg.targetId === 'string' && msg.sdp) {
      sendToPeer(msg.targetId, { type: 'rtc_answer', fromId: meta.id, sdp: msg.sdp });
      return;
    }

    if (msg.type === 'rtc_ice' && typeof msg.targetId === 'string' && msg.candidate) {
      sendToPeer(msg.targetId, { type: 'rtc_ice', fromId: meta.id, candidate: msg.candidate });
      return;
    }
  });

  ws.on('close', () => {
    const removedPeer = rtcPeers.delete(clientId);
    clients.delete(ws);
    if (removedPeer) broadcastRtcPeers();
    broadcastCounts();
  });

  ws.on('error', () => {
    const removedPeer = rtcPeers.delete(clientId);
    clients.delete(ws);
    if (removedPeer) broadcastRtcPeers();
    broadcastCounts();
  });
});

// Keep-alive heartbeat so OBS Browser Sources detect disconnects fast
const heartbeat = setInterval(() => {
  let peerRemoved = false;
  for (const [ws, meta] of clients.entries()) {
    if (!meta.isAlive) {
      if (rtcPeers.delete(meta.id)) peerRemoved = true;
      clients.delete(ws);
      ws.terminate();
      continue;
    }
    meta.isAlive = false;
    ws.ping();
  }
  if (peerRemoved) broadcastRtcPeers();
}, 25000);

wss.on('close', () => {
  clearInterval(heartbeat);
  clearInterval(scheduleTimer);
});

// Auto-activate scheduled themes (unless manual lock is enabled)
function checkThemeSchedule() {
  if (!liveState || liveState.themeScheduleLock || !Array.isArray(liveState.themes)) return;
  const now = Date.now();
  let match = null;
  let bestStart = -Infinity;
  for (const th of liveState.themes) {
    const sc = th?.schedule;
    if (!sc?.enabled) continue;
    const startMs = sc.startIso ? Date.parse(sc.startIso) : (sc.startAt ? Date.parse(sc.startAt) : NaN);
    const endMs = sc.endIso ? Date.parse(sc.endIso) : (sc.endAt ? Date.parse(sc.endAt) : NaN);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) continue;
    if (now >= startMs && now <= endMs && startMs > bestStart) {
      bestStart = startMs;
      match = th;
    }
  }
  if (match && match.id !== liveState.activeThemeId) {
    liveState.activeThemeId = match.id;
    syncActiveThemeSnapshot(liveState);
    liveState.updatedAt = now;
    scheduleSave(liveState);
    broadcast({
      type: 'state',
      state: liveState,
      sourceId: 'schedule',
      undoDepth: undoStack.length,
    });
  }
}

const scheduleTimer = setInterval(checkThemeSchedule, 10000);

// ---------- REST API ----------
app.get('/api/health', (req, res) => {
  const lan = getLanAddresses();
  res.json({
    ok: true,
    port: PORT,
    uptimeSec: Math.floor(process.uptime()),
    clients: getClientCounts(),
    undoDepth: undoStack.length,
    lanUrls: lan.map((ip) => `http://${ip}:${PORT}`),
    updatedAt: liveState.updatedAt,
  });
});

app.get('/api/state', (req, res) => {
  res.json({ ok: true, state: liveState, clients: getClientCounts(), undoDepth: undoStack.length });
});

app.post('/api/state', (req, res) => {
  const candidate = req.body?.state || req.body;
  const ok = commitLiveState(candidate, {
    recordUndo: req.body?.recordUndo !== false,
    sourceId: 'rest',
    transition: Boolean(req.body?.transition),
  });
  if (!ok) return res.status(400).json({ ok: false, error: 'Invalid state payload' });
  res.json({ ok: true, state: liveState, undoDepth: undoStack.length });
});

app.post('/api/transition', (req, res) => {
  const meta = req.body && typeof req.body === 'object' ? req.body : {};
  broadcast({ type: 'transition', meta, sourceId: 'rest' });
  res.json({ ok: true });
});

app.post('/api/alert', (req, res) => {
  const alert = emitAlert(req.body || {});
  res.json({ ok: true, alert });
});

app.post('/api/undo', (req, res) => {
  if (undoStack.length === 0) {
    return res.json({ ok: false, error: 'Nothing to undo', undoDepth: 0 });
  }
  const prev = undoStack.pop();
  liveState = prev;
  liveState.updatedAt = Date.now();
  scheduleSave(liveState);
  broadcast({
    type: 'state',
    state: liveState,
    sourceId: 'undo',
    undoDepth: undoStack.length,
  });
  res.json({ ok: true, state: liveState, undoDepth: undoStack.length });
});

app.post('/api/archive-match', (req, res) => {
  pushUndo(liveState);
  const next = deepClone(liveState);
  const cfg = next.tournament;

  const results = next.teams.map((t) => {
    const kills = getTeamKills(t);
    const placement = Number(t.placement) || 0;
    const placementPts = getPlacementPoints(placement, cfg);
    const killPts = getKillPoints(kills, cfg);
    return {
      teamId: t.id,
      placement,
      kills,
      placementPts,
      killPts,
      totalPts: placementPts + killPts,
      booyah: Boolean(t.booyah || placement === 1),
    };
  });

  next.matchHistory.push({
    matchNumber: next.match.number,
    map: next.match.map,
    completedAt: new Date().toISOString(),
    results,
  });

  // Reset live match counters for the next match if requested
  if (req.body?.prepareNext !== false) {
    const nextNum = next.match.number + 1;
    const rot = cfg.mapRotation || [];
    const nextMap = rot.length > 0 ? rot[(nextNum - 1) % rot.length] : next.match.map;
    next.match.number = nextNum;
    next.match.map = nextMap;
    next.match.phase = 'PREMATCH';
    next.match.zoneIndex = 0;
    next.match.zoneLabel = 'DROP IN';
    next.match.zoneStatus = 'SAFE';
    next.match.zoneTimerSec = 90;
    next.match.zoneRunning = false;
    next.match.matchTimeSec = 0;
    next.match.timerUpdatedAt = Date.now();
    for (const t of next.teams) {
      t.placement = 0;
      t.eliminatedAt = null;
      t.booyah = false;
      for (const p of t.players) {
        p.status = 'alive';
        p.kills = 0;
        p.damage = 0;
        p.knocks = 0;
        p.headshots = 0;
      }
    }
    next.overlay.layers.booyah = false;
    next.overlay.layers.mvp = false;
    next.overlay.layers.standings = true;
    next.recentAlerts = [];
  }

  liveState = next;
  liveState.updatedAt = Date.now();
  saveStateImmediate(liveState);
  broadcast({ type: 'state', state: liveState, sourceId: 'archive', undoDepth: undoStack.length });
  res.json({ ok: true, state: liveState });
});

app.post('/api/reset-match', (req, res) => {
  pushUndo(liveState);
  const next = deepClone(liveState);
  next.match.phase = 'PREMATCH';
  next.match.zoneIndex = 0;
  next.match.zoneLabel = 'DROP IN';
  next.match.zoneStatus = 'SAFE';
  next.match.zoneTimerSec = 90;
  next.match.zoneRunning = false;
  next.match.matchTimeSec = 0;
  next.match.timerUpdatedAt = Date.now();
  for (const t of next.teams) {
    t.placement = 0;
    t.eliminatedAt = null;
    t.booyah = false;
    for (const p of t.players) {
      p.status = 'alive';
      p.kills = 0;
      p.damage = 0;
      p.knocks = 0;
      p.headshots = 0;
    }
  }
  next.overlay.layers.booyah = false;
  next.recentAlerts = [];
  liveState = next;
  liveState.updatedAt = Date.now();
  saveStateImmediate(liveState);
  broadcast({ type: 'state', state: liveState, sourceId: 'reset-match', undoDepth: undoStack.length });
  res.json({ ok: true, state: liveState });
});

app.post('/api/reset-teams', (req, res) => {
  const mode = String(req.body?.mode || 'scores');
  const clearHistory = req.body?.clearHistory !== false;
  const targetTeamId = typeof req.body?.teamId === 'string' ? req.body.teamId : '';

  if (!['scores', 'blank', 'demo', 'single'].includes(mode)) {
    return res.status(400).json({ ok: false, error: 'Invalid reset mode' });
  }

  pushUndo(liveState);
  const next = deepClone(liveState);

  const resetMatchState = () => {
    const firstMap = Array.isArray(next.tournament?.mapRotation) && next.tournament.mapRotation[0]
      ? next.tournament.mapRotation[0]
      : 'BERMUDA';
    next.match.number = 1;
    next.match.map = firstMap;
    next.match.phase = 'PREMATCH';
    next.match.zoneIndex = 0;
    next.match.zoneLabel = 'DROP IN';
    next.match.zoneStatus = 'SAFE';
    next.match.zoneTimerSec = 90;
    next.match.zoneRunning = false;
    next.match.matchTimeSec = 0;
    next.match.timerUpdatedAt = Date.now();
    if (clearHistory) {
      next.matchHistory = [];
    }
    if (next.overlay?.layers) {
      next.overlay.layers.booyah = false;
      next.overlay.layers.mvp = false;
    }
    next.recentAlerts = [];
  };

  const zeroTeamStats = (t, resetBonus = true) => {
    t.placement = 0;
    t.eliminatedAt = null;
    t.booyah = false;
    if (resetBonus) t.bonusPts = 0;
    for (const p of (t.players || [])) {
      p.status = 'alive';
      p.kills = 0;
      p.damage = 0;
      p.knocks = 0;
      p.headshots = 0;
    }
  };

  if (mode === 'scores') {
    for (const t of next.teams) {
      zeroTeamStats(t, true);
    }
    resetMatchState();
  } else if (mode === 'blank') {
    const count = Math.max(12, next.teams.length || 12);
    next.teams = Array.from({ length: count }, (_, idx) => {
      const slot = idx + 1;
      const existing = next.teams[idx];
      const color = TEAM_COLORS[idx % TEAM_COLORS.length];
      const fresh = createTeam(
        slot,
        `T${slot}`,
        `TEAM ${slot}`,
        color,
        ['PLAYER 1', 'PLAYER 2', 'PLAYER 3', 'PLAYER 4'],
        '',
        '',
      );
      if (existing?.id) fresh.id = existing.id;
      return fresh;
    });
    resetMatchState();
  } else if (mode === 'demo') {
    const demo = createDefaultState();
    next.teams = demo.teams.map((t) => {
      zeroTeamStats(t, true);
      return t;
    });
    resetMatchState();
  } else if (mode === 'single') {
    const idx = next.teams.findIndex((t) => t.id === targetTeamId);
    if (idx === -1) {
      undoStack.pop();
      return res.status(404).json({ ok: false, error: 'Team not found' });
    }
    const existing = next.teams[idx];
    const slot = Number(existing.slot) || (idx + 1);
    const fresh = createTeam(
      slot,
      `T${slot}`,
      `TEAM ${slot}`,
      TEAM_COLORS[(slot - 1) % TEAM_COLORS.length],
      ['PLAYER 1', 'PLAYER 2', 'PLAYER 3', 'PLAYER 4'],
      '',
      '',
    );
    fresh.id = existing.id;
    next.teams[idx] = fresh;
  }

  liveState = next;
  liveState.updatedAt = Date.now();
  saveStateImmediate(liveState);
  broadcast({ type: 'state', state: liveState, sourceId: 'reset-teams', undoDepth: undoStack.length });
  res.json({ ok: true, state: liveState });
});

app.post('/api/reset-all', (req, res) => {
  pushUndo(liveState);
  liveState = createDefaultState();
  saveStateImmediate(liveState);
  broadcast({ type: 'state', state: liveState, sourceId: 'reset-all', undoDepth: undoStack.length });
  res.json({ ok: true, state: liveState });
});

app.get('/api/export', (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="liveframe-obs-tournament-${Date.now()}.json"`);
  res.send(JSON.stringify(liveState, null, 2));
});

app.post('/api/import', (req, res) => {
  const candidate = req.body?.state || req.body;
  const ok = commitLiveState(candidate, { recordUndo: true, sourceId: 'import' });
  if (!ok) return res.status(400).json({ ok: false, error: 'Invalid tournament JSON file' });
  res.json({ ok: true, state: liveState });
});

// ---------- Theme Asset Upload & Cleanup API ----------
app.post(
  '/api/themes/:themeId/upload',
  express.raw({
    type: ['image/png', 'image/jpeg', 'image/webp', 'video/mp4', 'video/webm', 'application/octet-stream'],
    limit: MAX_THEME_UPLOAD_BYTES,
  }),
  (req, res) => {
    const themeId = req.params.themeId;
    const targetDir = resolveThemeDir(themeId);
    if (!targetDir) {
      return res.status(400).json({ ok: false, error: 'Invalid theme ID' });
    }
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      return res.status(400).json({ ok: false, error: 'Empty upload body' });
    }
    if (buf.length > MAX_THEME_UPLOAD_BYTES) {
      return res.status(413).json({ ok: false, error: 'File exceeds 15 MB limit' });
    }
    const detectedExt = detectAllowedFormat(buf);
    if (!detectedExt) {
      return res.status(415).json({
        ok: false,
        error: 'Unsupported file format. Only PNG, JPG, WebP, MP4, and WebM are accepted.',
      });
    }
    fs.mkdirSync(targetDir, { recursive: true });
    // Completely ignore uploaded filename; generate random UUID filename
    const fileName = `${crypto.randomUUID()}.${detectedExt}`;
    const fullPath = path.resolve(targetDir, fileName);
    if (!fullPath.startsWith(targetDir + path.sep)) {
      return res.status(400).json({ ok: false, error: 'Invalid destination path' });
    }
    try {
      fs.writeFileSync(fullPath, buf);
    } catch (err) {
      console.error('[theme-upload] Write failed:', err.message);
      return res.status(500).json({ ok: false, error: 'Failed to save uploaded file' });
    }
    const url = `/theme-assets/${encodeURIComponent(themeId)}/${fileName}`;
    return res.json({
      ok: true,
      url,
      fileName,
      format: detectedExt,
      size: buf.length,
    });
  }
);

app.delete('/api/themes/:themeId/assets/:fileName', (req, res) => {
  const fullPath = resolveThemeAssetPath(req.params.themeId, req.params.fileName);
  if (!fullPath) {
    return res.status(400).json({ ok: false, error: 'Invalid asset reference' });
  }
  try {
    if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'Failed to delete asset' });
  }
});

app.delete('/api/themes/:themeId', (req, res) => {
  const themeId = req.params.themeId;
  const targetDir = resolveThemeDir(themeId);
  if (!targetDir) {
    return res.status(400).json({ ok: false, error: 'Invalid theme ID' });
  }
  try {
    if (fs.existsSync(targetDir)) {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'Failed to delete theme assets' });
  }
});

// ---------- Live Broadcast Media / Banner Upload API ----------
app.post(
  '/api/media/upload',
  express.raw({
    type: ['image/png', 'image/jpeg', 'image/webp', 'video/mp4', 'video/webm', 'application/octet-stream'],
    limit: MAX_MEDIA_UPLOAD_BYTES,
  }),
  (req, res) => {
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      return res.status(400).json({ ok: false, error: 'Empty upload body' });
    }
    if (buf.length > MAX_MEDIA_UPLOAD_BYTES) {
      return res.status(413).json({ ok: false, error: 'File exceeds 40 MB limit' });
    }
    const detectedExt = detectAllowedFormat(buf);
    if (!detectedExt) {
      return res.status(415).json({
        ok: false,
        error: 'Unsupported format. Only PNG, JPG, WebP, MP4, and WebM are accepted.',
      });
    }
    fs.mkdirSync(MEDIA_DIR, { recursive: true });
    const fileName = `${crypto.randomUUID()}.${detectedExt}`;
    const fullPath = path.resolve(MEDIA_DIR, fileName);
    if (!fullPath.startsWith(MEDIA_DIR + path.sep)) {
      return res.status(400).json({ ok: false, error: 'Invalid destination path' });
    }
    try {
      fs.writeFileSync(fullPath, buf);
    } catch (err) {
      console.error('[media-upload] Write failed:', err.message);
      return res.status(500).json({ ok: false, error: 'Failed to save uploaded media' });
    }
    return res.json({
      ok: true,
      url: `/media-assets/${fileName}`,
      fileName,
      format: detectedExt,
      size: buf.length,
    });
  }
);

app.delete('/api/media/:fileName', (req, res) => {
  const fullPath = resolveMediaPath(req.params.fileName);
  if (!fullPath) {
    return res.status(400).json({ ok: false, error: 'Invalid media reference' });
  }
  try {
    if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
    return res.json({ ok: true });
  } catch {
    return res.status(500).json({ ok: false, error: 'Failed to delete media file' });
  }
});

// Friendly JSON error handler for oversized uploads
app.use((err, req, res, next) => {
  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    return res.status(413).json({ ok: false, error: 'File exceeds the upload size limit' });
  }
  next(err);
});

server.listen(PORT, '0.0.0.0', () => {
  const lan = getLanAddresses();
  console.log('');
  console.log('==============================================================');
  console.log('  LiveFrame.OBS Studio');
  console.log('==============================================================');
  console.log(`  Studio Hub       : http://localhost:${PORT}/`);
  console.log(`  Operator Control : http://localhost:${PORT}/operator`);
  console.log(`  OBS Overlay      : http://localhost:${PORT}/overlay`);
  console.log(`  WebSocket Endpoint: ws://localhost:${PORT}/ws`);
  if (lan.length > 0) {
    console.log(`  LAN Operator     : http://${lan[0]}:${PORT}/operator`);
    console.log(`  LAN OBS Overlay  : http://${lan[0]}:${PORT}/overlay`);
  }
  console.log('==============================================================');
  console.log('');
});
