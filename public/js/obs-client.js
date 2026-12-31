// Zero-dependency OBS Studio WebSocket v5 browser client
// Uses native Web Crypto API SHA-256 auth so operators can control OBS scenes directly

async function sha256Base64(text) {
  const bytes = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  let binary = '';
  for (const b of new Uint8Array(hash)) binary += String.fromCharCode(b);
  return btoa(binary);
}

export class OBSClient {
  constructor() {
    this.ws = null;
    this.connected = false;
    this.reqCounter = 1;
    this.pending = new Map();
    this.scenes = [];
    this.currentScene = '';
    this.streaming = false;
    this.recording = false;
    this.listeners = {
      status: [],
      scenes: [],
      streamState: [],
      recordState: [],
      log: [],
    };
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
        console.error(`[obs:${event}]`, err);
      }
    }
  }

  async connect(url = 'ws://127.0.0.1:4455', password = '') {
    this.disconnect();
    this._emit('status', { connected: false, text: 'Connecting to OBS...' });

    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (ok, val) => {
        if (settled) return;
        settled = true;
        if (ok) resolve(val);
        else reject(val);
      };

      let ws;
      try {
        ws = new WebSocket(url);
      } catch (err) {
        this._emit('status', { connected: false, text: 'Invalid OBS URL' });
        return done(false, err);
      }
      this.ws = ws;

      ws.onmessage = async (ev) => {
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }

        // OpCode 0: Hello
        if (msg.op === 0) {
          const identify = { op: 1, d: { rpcVersion: 1 } };
          if (msg.d?.authentication) {
            const { challenge, salt } = msg.d.authentication;
            const secret = await sha256Base64(`${password}${salt}`);
            identify.d.authentication = await sha256Base64(`${secret}${challenge}`);
          }
          ws.send(JSON.stringify(identify));
          return;
        }

        // OpCode 2: Identified
        if (msg.op === 2) {
          this.connected = true;
          this._emit('status', { connected: true, text: 'OBS Connected' });
          this._emit('log', 'Authenticated with OBS Studio WebSocket v5');
          await this.refreshAll().catch(() => {});
          done(true, true);
          return;
        }

        // OpCode 5: Event
        if (msg.op === 5 && msg.d) {
          const { eventType, eventData } = msg.d;
          if (eventType === 'CurrentProgramSceneChanged') {
            this.currentScene = eventData?.sceneName || '';
            this._emit('scenes', { scenes: this.scenes, currentScene: this.currentScene });
          } else if (eventType === 'SceneListChanged') {
            this.refreshScenes().catch(() => {});
          } else if (eventType === 'StreamStateChanged') {
            this.streaming = Boolean(eventData?.outputActive);
            this._emit('streamState', this.streaming);
          } else if (eventType === 'RecordStateChanged') {
            this.recording = Boolean(eventData?.outputActive);
            this._emit('recordState', this.recording);
          }
          return;
        }

        // OpCode 7: RequestResponse
        if (msg.op === 7 && msg.d) {
          const entry = this.pending.get(msg.d.requestId);
          if (entry) {
            this.pending.delete(msg.d.requestId);
            if (msg.d.requestStatus?.result) entry.resolve(msg.d.responseData || {});
            else entry.reject(new Error(msg.d.requestStatus?.comment || `OBS error ${msg.d.requestStatus?.code}`));
          }
        }
      };

      ws.onclose = (ev) => {
        const wasConnected = this.connected;
        this.connected = false;
        this.ws = null;
        for (const entry of this.pending.values()) entry.reject(new Error('OBS disconnected'));
        this.pending.clear();
        const reason = ev.code === 4009 ? 'Wrong OBS password' : wasConnected ? 'OBS Disconnected' : 'OBS Offline (check port 4455)';
        this._emit('status', { connected: false, text: reason });
        if (!settled) done(false, new Error(reason));
      };

      ws.onerror = () => {
        this._emit('status', { connected: false, text: 'OBS connection failed' });
        if (!settled) done(false, new Error('Could not reach OBS WebSocket'));
      };
    });
  }

  disconnect() {
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.connected = false;
  }

  call(requestType, requestData = {}) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('Not connected to OBS'));
    }
    const requestId = `req_${this.reqCounter++}`;
    return new Promise((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject });
      this.ws.send(JSON.stringify({
        op: 6,
        d: { requestType, requestId, requestData },
      }));
      setTimeout(() => {
        if (this.pending.has(requestId)) {
          this.pending.delete(requestId);
          reject(new Error(`OBS timeout: ${requestType}`));
        }
      }, 6000);
    });
  }

  async refreshAll() {
    await this.refreshScenes();
    try {
      const s = await this.call('GetStreamStatus');
      this.streaming = Boolean(s.outputActive);
      this._emit('streamState', this.streaming);
    } catch {
      // optional
    }
    try {
      const r = await this.call('GetRecordStatus');
      this.recording = Boolean(r.outputActive);
      this._emit('recordState', this.recording);
    } catch {
      // optional
    }
  }

  async refreshScenes() {
    const res = await this.call('GetSceneList');
    this.scenes = (res.scenes || []).map((s) => s.sceneName).reverse();
    this.currentScene = res.currentProgramSceneName || '';
    this._emit('scenes', { scenes: this.scenes, currentScene: this.currentScene });
  }

  async setScene(sceneName) {
    await this.call('SetCurrentProgramScene', { sceneName });
    this.currentScene = sceneName;
    this._emit('scenes', { scenes: this.scenes, currentScene: this.currentScene });
  }

  async toggleStream() {
    const res = await this.call('ToggleStream');
    this.streaming = Boolean(res.outputActive);
    this._emit('streamState', this.streaming);
    return this.streaming;
  }

  async toggleRecord() {
    const res = await this.call('ToggleRecord');
    this.recording = Boolean(res.outputActive);
    this._emit('recordState', this.recording);
    return this.recording;
  }
}
