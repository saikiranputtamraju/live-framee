// Reusable broadcast scene transition (stinger)
// Sequence: close from left & right (0.35s) -> split org logo joins at center with accent burst
//           -> hold (0.40s) -> swap scene underneath -> open left & right (0.35s)
// Repeat calls are queued strictly FIFO so rapid scene clicks never clip or glitch.

import { escapeHtml, sanitizeMediaUrl } from './shared.js';

const DEFAULT_TIMINGS = {
  closeMs: 350,
  holdMs: 400,
  openMs: 350,
};

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function nextPaint() {
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  });
}

export class SceneTransition {
  constructor({
    container,
    closeMs = DEFAULT_TIMINGS.closeMs,
    holdMs = DEFAULT_TIMINGS.holdMs,
    openMs = DEFAULT_TIMINGS.openMs,
    getLogoUrl = () => '',
    getFallbackText = () => 'LF',
  } = {}) {
    if (!container) {
      throw new Error('SceneTransition requires a mount container element');
    }
    this.container = container;
    this.closeMs = Number(closeMs) || DEFAULT_TIMINGS.closeMs;
    this.holdMs = Number(holdMs) || DEFAULT_TIMINGS.holdMs;
    this.openMs = Number(openMs) || DEFAULT_TIMINGS.openMs;
    this.getLogoUrl = getLogoUrl;
    this.getFallbackText = getFallbackText;

    this.queue = [];
    this.running = false;
    this.destroyed = false;
    this.activeTimer = null;
    this.root = null;
    this.leftLogoSlot = null;
    this.rightLogoSlot = null;
    this.lastLogoSig = '';

    this._mount();
  }

  _mount() {
    let root = this.container.querySelector('#scene-transition-overlay');
    if (!root) {
      root = document.createElement('div');
      root.id = 'scene-transition-overlay';
      root.className = 'stinger-overlay';
      root.setAttribute('aria-hidden', 'true');
      root.innerHTML = `
        <div class="stinger-panel stinger-left">
          <div class="stinger-surface"></div>
          <div class="stinger-pattern"></div>
          <div class="stinger-corner-accent"></div>
          <div class="stinger-logo-clip">
            <div class="stinger-logo-inner" data-stinger-logo="left"></div>
          </div>
          <div class="stinger-edge"></div>
        </div>
        <div class="stinger-panel stinger-right">
          <div class="stinger-surface"></div>
          <div class="stinger-pattern"></div>
          <div class="stinger-corner-accent"></div>
          <div class="stinger-logo-clip">
            <div class="stinger-logo-inner" data-stinger-logo="right"></div>
          </div>
          <div class="stinger-edge"></div>
        </div>
        <div class="stinger-burst">
          <div class="stinger-burst-core"></div>
          <div class="stinger-burst-ring"></div>
          <div class="stinger-burst-ring secondary"></div>
          <div class="stinger-burst-flare"></div>
          <div class="stinger-burst-seam"></div>
        </div>
      `;
      this.container.appendChild(root);
    }

    root.style.setProperty('--stinger-close-ms', `${this.closeMs}ms`);
    root.style.setProperty('--stinger-hold-ms', `${this.holdMs}ms`);
    root.style.setProperty('--stinger-open-ms', `${this.openMs}ms`);

    this.root = root;
    this.leftLogoSlot = root.querySelector('[data-stinger-logo="left"]');
    this.rightLogoSlot = root.querySelector('[data-stinger-logo="right"]');
  }

  _buildFallbackMarkup(text, side = 'left') {
    const safeText = escapeHtml(String(text || 'LF').trim().slice(0, 3).toUpperCase() || 'LF');
    const fontSize = safeText.length > 2 ? 78 : 96;
    const gradId = `stingerHexGrad-${side}`;
    return `
      <div class="stinger-emblem" aria-hidden="true">
        <svg viewBox="0 0 240 240" width="240" height="240">
          <defs>
            <linearGradient id="${gradId}" x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stop-color="var(--th-accent)" />
              <stop offset="100%" stop-color="var(--th-accent-hot)" />
            </linearGradient>
          </defs>
          <polygon points="120,10 220,66 220,174 120,230 20,174 20,66"
            fill="var(--th-panel)" stroke="url(#${gradId})" stroke-width="10" />
          <polygon points="120,28 202,74 202,166 120,212 38,166 38,74"
            fill="none" stroke="var(--th-accent)" stroke-opacity="0.35" stroke-width="3" />
          <text x="120" y="148" text-anchor="middle"
            fill="var(--th-text)" font-family="var(--th-font-display)"
            font-weight="700" font-size="${fontSize}" letter-spacing="4">${safeText}</text>
        </svg>
      </div>
    `;
  }

  _syncLogo({ logoUrl, fallbackText } = {}) {
    const safeUrl = sanitizeMediaUrl(logoUrl ?? this.getLogoUrl());
    const safeFallback = String(fallbackText ?? this.getFallbackText() ?? 'LF');
    const sig = `${safeUrl}|${safeFallback}`;
    if (sig === this.lastLogoSig && this.leftLogoSlot.innerHTML && this.rightLogoSlot.innerHTML) {
      return;
    }
    this.lastLogoSig = sig;

    const applyFallback = () => {
      if (this.leftLogoSlot) this.leftLogoSlot.innerHTML = this._buildFallbackMarkup(safeFallback, 'left');
      if (this.rightLogoSlot) this.rightLogoSlot.innerHTML = this._buildFallbackMarkup(safeFallback, 'right');
    };

    if (!safeUrl) {
      applyFallback();
      return;
    }

    const imgHtml = `<img class="stinger-logo-img" src="${escapeHtml(safeUrl)}" alt="" draggable="false" />`;
    if (this.leftLogoSlot) this.leftLogoSlot.innerHTML = imgHtml;
    if (this.rightLogoSlot) this.rightLogoSlot.innerHTML = imgHtml;

    const imgs = this.root.querySelectorAll('.stinger-logo-img');
    imgs.forEach((img) => {
      img.addEventListener('error', () => {
        if (this.lastLogoSig !== sig) return;
        this.lastLogoSig = `fallback|${safeFallback}`;
        applyFallback();
      }, { once: true });
    });
  }

  _waitMs(ms) {
    return new Promise((resolve) => {
      this.activeTimer = setTimeout(() => {
        this.activeTimer = null;
        resolve();
      }, Math.max(0, ms));
    });
  }

  isBusy() {
    return this.running || this.queue.length > 0;
  }

  getQueueLength() {
    return this.queue.length;
  }

  run(onSwap, options = {}) {
    if (this.destroyed) return Promise.resolve();
    return new Promise((resolve) => {
      this.queue.push({ onSwap, options, resolve });
      if (!this.running) {
        this._drain();
      }
    });
  }

  async _drain() {
    if (this.running || this.destroyed) return;
    this.running = true;

    while (this.queue.length > 0 && !this.destroyed) {
      const job = this.queue.shift();
      try {
        await this._playOne(job);
      } catch (err) {
        console.error('[scene-transition]', err);
      } finally {
        job.resolve();
      }
    }

    this.running = false;
  }

  async _playOne({ onSwap, options }) {
    const root = this.root;
    if (!root) return;

    this._syncLogo(options);

    // 1. Reset cleanly to open starting state (no transition) before sliding closed
    root.className = 'stinger-overlay is-preparing';
    root.style.setProperty('--stinger-close-ms', `${this.closeMs}ms`);
    root.style.setProperty('--stinger-hold-ms', `${this.holdMs}ms`);
    root.style.setProperty('--stinger-open-ms', `${this.openMs}ms`);
    void root.offsetWidth;

    // 2. Close both panels from left & right in 0.35s
    root.classList.remove('is-preparing');
    root.classList.add('is-active', 'is-closing');
    await this._waitMs(this.closeMs);
    if (this.destroyed) return;

    // 3. Panels joined at center — fire accent burst and hold 0.4s
    root.classList.remove('is-closing');
    root.classList.add('is-holding', 'is-bursting');
    await this._waitMs(this.holdMs);
    if (this.destroyed) return;

    // 4. Swap the scene underneath while panels cover 100% of stage
    if (typeof onSwap === 'function') {
      try {
        await onSwap();
      } catch (err) {
        console.error('[scene-transition:swap]', err);
      }
    }
    await nextPaint();
    if (this.destroyed) return;

    // 5. Open both panels back to left & right in 0.35s
    root.classList.remove('is-holding', 'is-bursting');
    root.classList.add('is-opening');
    await this._waitMs(this.openMs);
    if (this.destroyed) return;

    // 6. Clean reset back to idle so queued repeat clicks start crisply
    root.className = 'stinger-overlay';
    await wait(16);
  }

  destroy() {
    this.destroyed = true;
    this.queue.length = 0;
    if (this.activeTimer) {
      clearTimeout(this.activeTimer);
      this.activeTimer = null;
    }
    if (this.root) {
      this.root.remove();
      this.root = null;
    }
  }
}
