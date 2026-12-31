// Built-in real-time AI green screen (person segmentation) using locally served MediaPipe Tasks Vision.
// Replaces the room/wall background behind a live caster webcam with solid chroma green (#00b140 or custom color).

const MEDIAPIPE_BUNDLE_URL = '/vendor/mediapipe/vision_bundle.mjs';
const MEDIAPIPE_WASM_DIR = '/vendor/mediapipe/wasm';
const MODEL_LOCAL_URL = '/vendor/mediapipe/selfie_segmenter.tflite';

let segmenterPromise = null;
let lastTimestampMs = 0;

function hexToRgb(hex) {
  const clean = String(hex || '#00b140').trim();
  const m = clean.match(/^#([0-9a-f]{6})$/i);
  if (!m) return { r: 0, g: 177, b: 64 };
  const n = parseInt(m[1], 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function nextMonotonicTs() {
  const now = Math.round(performance.now());
  const ts = now > lastTimestampMs ? now : lastTimestampMs + 1;
  lastTimestampMs = ts;
  return ts;
}

export function loadImageSegmenter() {
  if (segmenterPromise) return segmenterPromise;
  segmenterPromise = (async () => {
    const vision = await import(MEDIAPIPE_BUNDLE_URL);
    const fileset = await vision.FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_DIR);
    try {
      return await vision.ImageSegmenter.createFromOptions(fileset, {
        baseOptions: {
          modelAssetPath: MODEL_LOCAL_URL,
          delegate: 'GPU',
        },
        runningMode: 'VIDEO',
        outputCategoryMask: false,
        outputConfidenceMasks: true,
      });
    } catch {
      // Fallback cleanly to CPU when WebGL is unavailable (e.g. certain OBS Browser Source setups)
      return await vision.ImageSegmenter.createFromOptions(fileset, {
        baseOptions: {
          modelAssetPath: MODEL_LOCAL_URL,
          delegate: 'CPU',
        },
        runningMode: 'VIDEO',
        outputCategoryMask: false,
        outputConfidenceMasks: true,
      });
    }
  })().catch((err) => {
    segmenterPromise = null;
    throw err;
  });
  return segmenterPromise;
}

// Smoothstep feathering for natural hair/shoulder edges against chroma key green
function smoothAlpha(val, edge0, edge1) {
  const t = Math.max(0, Math.min(1, (val - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Creates a reusable real-time green screen processor bound to a <video> element and output <canvas>.
 * Uses confidenceMasks[0] where 1.0 = person (foreground) and 0.0 = background for selfie_segmenter.tflite.
 */
export function createGreenScreenProcessor({
  videoEl,
  canvasEl = null,
  maxWidth = 960,
  getColor = () => '#00b140',
  onStatus = null,
} = {}) {
  const canvas = canvasEl || document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const workCanvas = document.createElement('canvas');
  const workCtx = workCanvas.getContext('2d', { willReadFrequently: true });

  let running = false;
  let rafId = 0;
  let lastVideoTime = -1;
  let status = 'idle'; // 'idle' | 'loading' | 'active' | 'error'
  let errorMsg = '';

  function setStatus(next, err = '') {
    status = next;
    errorMsg = err;
    if (typeof onStatus === 'function') {
      try { onStatus({ status, error: errorMsg }); } catch {}
    }
  }

  function ensureSize(vw, vh) {
    if (!vw || !vh) return false;
    const scale = vw > maxWidth ? maxWidth / vw : 1;
    const tw = Math.max(2, Math.round((vw * scale) / 2) * 2);
    const th = Math.max(2, Math.round((vh * scale) / 2) * 2);
    if (canvas.width !== tw || canvas.height !== th) {
      canvas.width = tw;
      canvas.height = th;
      workCanvas.width = tw;
      workCanvas.height = th;
    }
    return true;
  }

  function compositeFrame(segmenter) {
    if (!videoEl || videoEl.readyState < 2 || !videoEl.videoWidth || !videoEl.videoHeight) {
      return;
    }
    if (videoEl.currentTime === lastVideoTime) return;
    lastVideoTime = videoEl.currentTime;

    if (!ensureSize(videoEl.videoWidth, videoEl.videoHeight)) return;
    const w = canvas.width;
    const h = canvas.height;

    workCtx.drawImage(videoEl, 0, 0, w, h);
    const frameData = workCtx.getImageData(0, 0, w, h);
    const pixels = frameData.data;

    let result = null;
    try {
      result = segmenter.segmentForVideo(videoEl, nextMonotonicTs());
      const mask = result?.confidenceMasks?.[0];
      if (!mask) {
        ctx.putImageData(frameData, 0, 0);
        return;
      }

      const maskW = mask.width;
      const maskH = mask.height;
      const conf = mask.getAsFloat32Array();
      const { r: bgR, g: bgG, b: bgB } = hexToRgb(getColor());

      if (maskW === w && maskH === h) {
        const len = w * h;
        for (let i = 0; i < len; i++) {
          const alpha = smoothAlpha(conf[i], 0.36, 0.72);
          const inv = 1 - alpha;
          const p = i * 4;
          pixels[p] = pixels[p] * alpha + bgR * inv;
          pixels[p + 1] = pixels[p + 1] * alpha + bgG * inv;
          pixels[p + 2] = pixels[p + 2] * alpha + bgB * inv;
          pixels[p + 3] = 255;
        }
      } else {
        // Bilinear-free fast nearest mapping when mask resolution differs from output canvas
        const xRatio = maskW / w;
        const yRatio = maskH / h;
        for (let y = 0; y < h; y++) {
          const my = Math.min(maskH - 1, (y * yRatio) | 0);
          const rowOff = my * maskW;
          const pyOff = y * w;
          for (let x = 0; x < w; x++) {
            const mx = Math.min(maskW - 1, (x * xRatio) | 0);
            const alpha = smoothAlpha(conf[rowOff + mx], 0.36, 0.72);
            const inv = 1 - alpha;
            const p = (pyOff + x) * 4;
            pixels[p] = pixels[p] * alpha + bgR * inv;
            pixels[p + 1] = pixels[p + 1] * alpha + bgG * inv;
            pixels[p + 2] = pixels[p + 2] * alpha + bgB * inv;
            pixels[p + 3] = 255;
          }
        }
      }

      ctx.putImageData(frameData, 0, 0);
    } finally {
      if (result && typeof result.close === 'function') {
        try { result.close(); } catch {}
      }
    }
  }

  async function start() {
    if (running) return canvas;
    running = true;
    lastVideoTime = -1;
    setStatus('loading');

    let segmenter;
    try {
      segmenter = await loadImageSegmenter();
    } catch (err) {
      running = false;
      setStatus('error', err?.message || 'Green screen model failed to load');
      throw err;
    }

    if (!running) return canvas;
    setStatus('active');

    const tick = () => {
      if (!running) return;
      try {
        compositeFrame(segmenter);
      } catch (err) {
        console.warn('[green-screen] frame error:', err?.message || err);
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return canvas;
  }

  function stop() {
    running = false;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    lastVideoTime = -1;
    setStatus('idle');
  }

  function isRunning() {
    return running;
  }

  function getStatus() {
    return { status, error: errorMsg };
  }

  return {
    canvas,
    start,
    stop,
    isRunning,
    getStatus,
  };
}
