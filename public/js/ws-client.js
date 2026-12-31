// Real-time WebSocket client with BroadcastChannel + localStorage fallback
// Connects Operator Studio, Preview iframe, and OBS Browser Source Overlays (<5ms sync)

const BC_NAME = 'quill-ff-obs-sync-v1';
const LS_KEY = 'quill-ff-obs-live-state-v1';

export class StudioSyncClient {
  constructor({ role = 'hub', mode = 'master' } = {}) {
    this.role = role;
    this.mode = mode;
    this.ws = null;
    this.clientId = null;
    this.connected = false;
    this.reconnectDelay = 400;
    this.reconnectTimer = null;
    this.destroyed = false;
    this.counts = { operators: 0, overlays: 0, previews: 0, hubs: 0, total: 0 };
    this.undoDepth = 0;
    this.rtcPeers = [];

    this.listeners = {
      state: [],
      alert: [],
      clearAlerts: [],
      transition: [],
      clients: [],
      status: [],
      rtcPeers: [],
      rtcRequestOffer: [],
      rtcOffer: [],
      rtcAnswer: [],
      rtcIce: [],
      rtcKicked: [],
      init: [],
    };

    try {
      this.bc = new BroadcastChannel(BC_NAME);
      this.bc.onmessage = (ev) => this._handleBroadcast(ev.data);
    } catch {
      this.bc = null;
    }

    this.connect();
  }

  on(event, fn) {
    if (this.listeners[event]) this.listeners[event].push(fn);
    return this;
  }

  _emit(event, payload) {
    for (const fn of this.listeners[event] || []) {
      try {
        fn(payload);
      } catch (err) {
        console.error(`[sync:${event}]`, err);
      }
    }
  }

  _wsUrl() {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}/ws`;
  }

  connect() {
    if (this.destroyed) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    this._emit('status', { connected: false, text: 'CONNECTING' });

    try {
      const ws = new WebSocket(this._wsUrl());
      this.ws = ws;

      ws.onopen = () => {
        this.connected = true;
        this.reconnectDelay = 400;
        ws.send(JSON.stringify({
          type: 'register',
          role: this.role,
          mode: this.mode,
        }));
        this._emit('status', { connected: true, text: 'LIVE WS' });
      };

      ws.onmessage = (ev) => {
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (msg.type === 'init') {
          this.clientId = msg.clientId;
          this.counts = msg.counts || this.counts;
          this.undoDepth = msg.undoDepth ?? 0;
          this.rtcPeers = Array.isArray(msg.rtcPeers) ? msg.rtcPeers : [];
          this._cacheState(msg.state);
          this._emit('init', { clientId: this.clientId, rtcPeers: this.rtcPeers });
          this._emit('clients', { counts: this.counts, undoDepth: this.undoDepth });
          this._emit('rtcPeers', { peers: this.rtcPeers });
          this._emit('state', { state: msg.state, sourceId: 'init', undoDepth: this.undoDepth });
        } else if (msg.type === 'state') {
          this.undoDepth = msg.undoDepth ?? this.undoDepth;
          this._cacheState(msg.state);
          this._emit('state', {
            state: msg.state,
            sourceId: msg.sourceId,
            undoDepth: this.undoDepth,
            transition: Boolean(msg.transition),
          });
        } else if (msg.type === 'transition') {
          this._emit('transition', msg.meta || {});
        } else if (msg.type === 'alert') {
          this._emit('alert', msg.alert);
        } else if (msg.type === 'clear_alerts') {
          this._emit('clearAlerts');
        } else if (msg.type === 'clients') {
          this.counts = msg.counts || this.counts;
          this.undoDepth = msg.undoDepth ?? this.undoDepth;
          this._emit('clients', { counts: this.counts, undoDepth: this.undoDepth });
        } else if (msg.type === 'rtc_peers') {
          this.rtcPeers = Array.isArray(msg.peers) ? msg.peers : [];
          this._emit('rtcPeers', { peers: this.rtcPeers });
        } else if (msg.type === 'rtc_request_offer') {
          this._emit('rtcRequestOffer', msg);
        } else if (msg.type === 'rtc_offer') {
          this._emit('rtcOffer', msg);
        } else if (msg.type === 'rtc_answer') {
          this._emit('rtcAnswer', msg);
        } else if (msg.type === 'rtc_ice') {
          this._emit('rtcIce', msg);
        } else if (msg.type === 'rtc_kicked') {
          this._emit('rtcKicked', msg);
        }
      };

      ws.onclose = () => {
        this.connected = false;
        this._emit('status', { connected: false, text: 'RECONNECTING' });
        this._scheduleReconnect();
      };

      ws.onerror = () => {
        this.connected = false;
        ws.close();
      };
    } catch {
      this._scheduleReconnect();
    }
  }

  _scheduleReconnect() {
    if (this.destroyed || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.reconnectDelay = Math.min(this.reconnectDelay * 1.5, 4000);
      this.connect();
    }, this.reconnectDelay);
  }

  _cacheState(state) {
    if (!state) return;
    try {
      localStorage.setItem(LS_KEY, JSON.stringify(state));
    } catch {
      // ignore quota errors
    }
  }

  _handleBroadcast(msg) {
    if (!msg || this.connected) return; // When WS is live, server is the single source of truth
    if (msg.type === 'state' && msg.state) {
      this._emit('state', {
        state: msg.state,
        sourceId: 'bc',
        undoDepth: this.undoDepth,
        transition: Boolean(msg.transition),
      });
    } else if (msg.type === 'transition') {
      this._emit('transition', msg.meta || {});
    } else if (msg.type === 'alert' && msg.alert) {
      this._emit('alert', msg.alert);
    } else if (msg.type === 'clear_alerts') {
      this._emit('clearAlerts');
    }
  }

  pushLive(state, { recordUndo = true, transition = false } = {}) {
    this._cacheState(state);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'push_live', state, recordUndo, transition: Boolean(transition) }));
      return true;
    }
    if (this.bc) {
      this.bc.postMessage({ type: 'state', state, transition: Boolean(transition) });
    }
    fetch('/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ state, recordUndo, transition: Boolean(transition) }),
    }).catch(() => {});
    return false;
  }

  sendTransition(meta = {}) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'transition', meta }));
      return true;
    }
    if (this.bc) this.bc.postMessage({ type: 'transition', meta });
    fetch('/api/transition', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(meta),
    }).catch(() => {});
    return false;
  }

  sendAlert(alert) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'alert', alert }));
      return true;
    }
    if (this.bc) this.bc.postMessage({ type: 'alert', alert });
    fetch('/api/alert', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(alert),
    }).catch(() => {});
    return false;
  }

  clearAlerts() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'clear_alerts' }));
      return true;
    }
    if (this.bc) this.bc.postMessage({ type: 'clear_alerts' });
    return false;
  }

  undo() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'undo' }));
      return true;
    }
    fetch('/api/undo', { method: 'POST' }).catch(() => {});
    return false;
  }

  sendRaw(payload) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }

  loadCachedState() {
    try {
      const raw = localStorage.getItem(LS_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  destroy() {
    this.destroyed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.ws) this.ws.close();
    if (this.bc) this.bc.close();
  }
}
