/* Perceiving Light: the Perceiving zoom grid, plus a person segmentation
   model so each tile can relight the person and recolor the room behind
   them. Everything runs on the visitor's device; the only network requests
   are for the MediaPipe library and its two small model files. */

import { SCENES } from './perceiving-light-scenes.js';

const MEDIAPIPE_VERSION = '1.4.0';
const MEDIAPIPE_BASE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MEDIAPIPE_VERSION}`;
const MEDIAPIPE_URL = `${MEDIAPIPE_BASE}/vision_bundle.mjs`;
const WASM_LOADER_URL = `${MEDIAPIPE_BASE}/wasm/vision_wasm_internal.js`;
const WASM_BINARY_URL = `${MEDIAPIPE_BASE}/wasm/vision_wasm_internal.wasm`;
// The runtime's size, for the loading percentage. The CDN may compress the
// download, so the response's own length can't be trusted for this.
const WASM_BINARY_BYTES = 14754812;
const SEGMENTER_MODEL = 'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite';
const FACE_MODEL = 'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/latest/blaze_face_short_range.tflite';

const introEl = document.getElementById('perceiving-intro');
const stageEl = document.getElementById('perceiving-stage');
const fallbackEl = document.getElementById('perceiving-fallback');
const fallbackMessageEl = document.getElementById('perceiving-fallback-message');
const startBtn = document.getElementById('perceiving-start-btn');
const flipBtn = document.getElementById('perceiving-flip-btn');
const videoEl = document.getElementById('perceiving-video');
const panesContainer = document.getElementById('perceiving-panes');
const statusEl = document.getElementById('light-status');

const ZOOM_STEP = 2.2;
const MIN_ZOOM = 1;
const MAX_ZOOM = 24;
const MAX_PANES = 4;
const MAX_CANVAS_DPR = 2;
const COLOR_UPDATE_EVERY_N_FRAMES = 10;
const BACKDROP_EASE = 0.08;

// Both models read one small copy of the whole frame, never a zoomed crop,
// so how far a tile is zoomed can't change whether you're found. Each tile
// then reads its own piece of that one full-frame mask.
const SEG_WIDTH = 256;
const SEG_MIN_INTERVAL_MS = 33;
const FACE_EVERY_N_SEGMENTS = 2;

// The mask is smoothed over time, rising fast and falling slowly: when you
// move into a spot it follows at once, but a frame or two where the model
// briefly loses you doesn't flash the room's color over you.
const MASK_RISE = 0.65;
const MASK_FALL = 0.2;

// After the face detector loses your face, its protected oval is held this
// long before fading, so a turn of the head doesn't uncover the face.
const FACE_HOLD_MS = 900;
const FACE_FADE_MS = 400;
const FACE_EASE = 0.35;

// Each new tile pushes the backdrop hue a little further around the wheel
// from the exact complement, so tiles stay distinct even when two lights
// leave the person a similar color.
const BACKDROP_HUE_OFFSETS = [0, 38, -38, 76];

// Small shared canvases: one to read a tile's average person color from,
// one holding the downscaled frame the models read, and one holding the
// latest person mask (alpha = how sure we are that a pixel is you).
const sampleCanvas = document.createElement('canvas');
sampleCanvas.width = 12;
sampleCanvas.height = 12;
const sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });

const segCanvas = document.createElement('canvas');
const segCtx = segCanvas.getContext('2d', { willReadFrequently: true });

const maskCanvas = document.createElement('canvas');
const maskCtx = maskCanvas.getContext('2d');
let maskImage = null;
let maskSmoothed = null;
let maskReady = false;

let visionPromise = null;
let loadProgress = 0;
let segmenter = null;
let segmenterOnGpu = false;
let createCpuSegmenter = null;
let segmenterState = 'idle'; // idle | loading | ready | failed
let faceDetector = null;
let lastSegTime = 0;
let segmentCount = 0;

// The face, in the small frame's pixels, eased between detections.
let face = null;
let faceSeenAt = -Infinity;

let currentFacingMode = 'user';
let currentStream = null;
let panes = [];
const sceneForIndex = [0, 1, 2, 3];
let statusTimer = null;
let stageShown = false;

// With ?debug in the address, loading steps are printed under the intro,
// for checking the page on a phone without a console.
const debugEl = new URLSearchParams(location.search).has('debug')
  ? introEl.appendChild(Object.assign(document.createElement('p'), { className: 'perceiving-privacy-note' }))
  : null;
function debug(message) {
  if (debugEl) debugEl.textContent = message;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function fillCanvas(ctx, mode, style) {
  ctx.globalCompositeOperation = mode;
  ctx.fillStyle = style;
  ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
}

function showStatus(message, hideAfterMs) {
  clearTimeout(statusTimer);
  statusEl.textContent = message;
  statusEl.classList.remove('hide');
  if (hideAfterMs) {
    statusTimer = setTimeout(() => statusEl.classList.add('hide'), hideAfterMs);
  }
}

function showLoadingStatus() {
  if (!stageShown || segmenterState === 'ready' || segmenterState === 'failed') return;
  const pct = Math.round(loadProgress * 100);
  showStatus(pct > 0 && pct < 100
    ? `Getting ready to find you · ${pct}%`
    : 'Getting ready to find you…');
}

function showFallback(message) {
  introEl.classList.add('hide');
  stageEl.classList.add('hide');
  fallbackMessageEl.textContent = message;
  fallbackEl.classList.remove('hide');
}

function requestCameraStream(facingMode) {
  return navigator.mediaDevices.getUserMedia({
    video: { facingMode, width: { ideal: 1280 }, height: { ideal: 720 } },
    audio: false
  });
}

function describeCameraError(err) {
  if (err && err.name === 'NotAllowedError') {
    return "Camera access was denied. Allow camera access and reload the page to try again.";
  }
  if (err && err.name === 'NotFoundError') {
    return "No camera was found on this device.";
  }
  return "Something went wrong starting the camera.";
}

/* ---- Loading ----------------------------------------------------------- */

/* The 14 MB runtime is most of the wait, so it's fetched here with a
   progress count, then handed to MediaPipe as a local blob instead of
   being downloaded a second time. If streaming isn't possible, MediaPipe
   just fetches the file itself. */
// If the download stalls this long without a byte arriving, it's dropped
// and MediaPipe is left to fetch the runtime itself, so a slow or blocked
// stream can never leave the page waiting forever.
const RUNTIME_STALL_MS = 15000;

async function fetchRuntime() {
  const controller = new AbortController();
  let stallTimer = null;
  const armStallTimer = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => controller.abort(), RUNTIME_STALL_MS);
  };
  armStallTimer();
  debug('Runtime starting');
  try {
    const response = await fetch(WASM_BINARY_URL, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    if (!response.body || !response.body.getReader) {
      const blob = await response.blob();
      return URL.createObjectURL(new Blob([blob], { type: 'application/wasm' }));
    }

    const reader = response.body.getReader();
    const chunks = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      armStallTimer();
      chunks.push(value);
      received += value.length;
      loadProgress = Math.min(0.99, received / WASM_BINARY_BYTES);
      showLoadingStatus();
      debug(`Runtime ${Math.round(loadProgress * 100)}%`);
    }
    loadProgress = 1;
    debug(`Runtime ready (${received} bytes)`);
    return URL.createObjectURL(new Blob(chunks, { type: 'application/wasm' }));
  } catch (err) {
    console.warn('Perceiving Light: runtime prefetch failed, letting MediaPipe fetch it', err);
    debug(`Runtime prefetch failed: ${err && err.message}`);
    loadProgress = 0;
    return WASM_BINARY_URL;
  } finally {
    clearTimeout(stallTimer);
  }
}

/* Starts as soon as the page opens, while the intro is being read, so by
   the time Start is tapped most of the download is usually done. */
function preloadVision() {
  if (!visionPromise) {
    visionPromise = Promise.all([import(MEDIAPIPE_URL), fetchRuntime()])
      .then(([lib, wasmBinaryPath]) => {
        debug(`Library and runtime ready${wasmBinaryPath.startsWith('blob:') ? '' : ' (direct)'}`);
        return { lib, fileset: { wasmLoaderPath: WASM_LOADER_URL, wasmBinaryPath } };
      })
      .catch((err) => {
        debug(`Library failed to load: ${err && err.message}`);
        // Let the next attempt (Start, or a reload) try again from scratch.
        visionPromise = null;
        throw err;
      });
  }
  return visionPromise;
}

async function loadSegmenter() {
  if (segmenterState !== 'idle') return;
  segmenterState = 'loading';
  showLoadingStatus();

  try {
    const { lib, fileset } = await preloadVision();
    const { ImageSegmenter } = lib;
    const options = (delegate) => ({
      baseOptions: { modelAssetPath: SEGMENTER_MODEL, delegate },
      runningMode: 'VIDEO',
      outputConfidenceMasks: true,
      outputCategoryMask: false
    });

    createCpuSegmenter = () => ImageSegmenter.createFromOptions(fileset, options('CPU'));

    try {
      segmenter = await ImageSegmenter.createFromOptions(fileset, options('GPU'));
      segmenterOnGpu = true;
    } catch (gpuErr) {
      segmenter = await createCpuSegmenter();
    }

    segmenterState = 'ready';
    showStatus('Found you. Tap into the feed to zoom.', 3500);
    loadFaceDetector(lib, fileset);
  } catch (err) {
    segmenterState = 'failed';
    console.warn('Perceiving Light: segmentation unavailable', err);
    showStatus("The model couldn't load, so the room stays as it is. The lights still work.", 6000);
  }
}

/* The face detector is a second, tiny model loaded after the first one is
   running. It never decides what's background; it only marks where the
   face is, so the face is always kept out of the room's recolor and the
   lights can aim at it. */
async function loadFaceDetector(lib, fileset) {
  const options = (delegate) => ({
    baseOptions: { modelAssetPath: FACE_MODEL, delegate },
    runningMode: 'VIDEO',
    minDetectionConfidence: 0.5
  });
  try {
    try {
      faceDetector = await lib.FaceDetector.createFromOptions(fileset, options('GPU'));
    } catch (gpuErr) {
      faceDetector = await lib.FaceDetector.createFromOptions(fileset, options('CPU'));
    }
  } catch (err) {
    faceDetector = null;
    console.warn('Perceiving Light: face detector unavailable', err);
  }
}

/* ---- Segmentation ------------------------------------------------------ */

function ensureMaskBuffers(w, h) {
  if (maskImage && maskImage.width === w && maskImage.height === h) return;
  maskCanvas.width = w;
  maskCanvas.height = h;
  maskImage = maskCtx.createImageData(w, h);
  // White everywhere; only the alpha channel carries the mask.
  for (let i = 0; i < maskImage.data.length; i += 4) {
    maskImage.data[i] = 255;
    maskImage.data[i + 1] = 255;
    maskImage.data[i + 2] = 255;
    maskImage.data[i + 3] = 0;
  }
  maskSmoothed = new Float32Array(w * h);
  maskReady = false;
}

function resetMask() {
  maskReady = false;
  face = null;
  faceSeenAt = -Infinity;
  if (maskSmoothed) maskSmoothed.fill(0);
}

function writeMask(mask, now) {
  const w = mask.width;
  const h = mask.height;
  const values = mask.getAsFloat32Array();
  ensureMaskBuffers(w, h);

  const data = maskImage.data;
  const first = !maskReady;
  for (let i = 0; i < values.length; i++) {
    const prev = maskSmoothed[i];
    const next = values[i];
    const v = first ? next : prev + (next - prev) * (next > prev ? MASK_RISE : MASK_FALL);
    maskSmoothed[i] = v;
    // A smoothstep from 0.15 to 0.6 keeps the soft edge narrow and treats
    // anything the model is fairly sure of as fully you.
    const t = clamp((v - 0.15) / 0.45, 0, 1);
    data[i * 4 + 3] = Math.round(t * t * (3 - 2 * t) * 255);
  }
  maskCtx.putImageData(maskImage, 0, 0);
  stampFace(now);
  maskReady = true;
}

/* Paints a soft oval over the face into the mask, on top of what the
   segmenter said, so the face itself can never be recolored. */
function stampFace(now) {
  if (!face) return;
  const age = now - faceSeenAt;
  if (age > FACE_HOLD_MS + FACE_FADE_MS) return;
  const strength = age <= FACE_HOLD_MS ? 1 : 1 - (age - FACE_HOLD_MS) / FACE_FADE_MS;

  const g = maskCtx;
  g.save();
  g.globalCompositeOperation = 'source-over';
  // The detector's box runs from the brows to the chin; the oval is
  // widened for the cheeks and ears and raised for the forehead.
  g.translate(face.cx, face.cy - face.h * 0.12);
  g.scale(face.w * 0.78, face.h * 1.0);
  const oval = g.createRadialGradient(0, 0, 0, 0, 0, 1);
  oval.addColorStop(0, `rgba(255, 255, 255, ${strength})`);
  oval.addColorStop(0.72, `rgba(255, 255, 255, ${strength})`);
  oval.addColorStop(1, 'rgba(255, 255, 255, 0)');
  g.fillStyle = oval;
  g.beginPath();
  g.arc(0, 0, 1, 0, Math.PI * 2);
  g.fill();
  g.restore();
}

function detectFace(now) {
  if (!faceDetector) return;
  let result;
  try {
    result = faceDetector.detectForVideo(segCanvas, now);
  } catch (err) {
    console.warn('Perceiving Light: face detector stopped', err);
    faceDetector = null;
    return;
  }

  const detections = (result && result.detections) || [];
  let best = null;
  detections.forEach((d) => {
    const box = d.boundingBox;
    if (box && (!best || box.width * box.height > best.width * best.height)) best = box;
  });
  if (!best) return;

  const next = {
    cx: best.originX + best.width / 2,
    cy: best.originY + best.height / 2,
    w: best.width,
    h: best.height
  };
  if (!face || now - faceSeenAt > FACE_HOLD_MS) {
    face = next;
  } else {
    face.cx += (next.cx - face.cx) * FACE_EASE;
    face.cy += (next.cy - face.cy) * FACE_EASE;
    face.w += (next.w - face.w) * FACE_EASE;
    face.h += (next.h - face.h) * FACE_EASE;
  }
  faceSeenAt = now;
}

function runSegmentation(now) {
  if (segmenterState !== 'ready') return;
  if (now - lastSegTime < SEG_MIN_INTERVAL_MS) return;

  const vw = videoEl.videoWidth;
  const vh = videoEl.videoHeight;
  const sw = SEG_WIDTH;
  const sh = Math.max(1, Math.round((SEG_WIDTH * vh) / vw));
  if (segCanvas.width !== sw || segCanvas.height !== sh) {
    segCanvas.width = sw;
    segCanvas.height = sh;
    resetMask();
  }
  segCtx.drawImage(videoEl, 0, 0, sw, sh);
  lastSegTime = now;

  segmentCount++;
  if (segmentCount % FACE_EVERY_N_SEGMENTS === 0) detectFace(now);

  try {
    segmenter.segmentForVideo(segCanvas, now, (result) => {
      const masks = result.confidenceMasks;
      if (!masks || !masks.length) return;
      // A one-channel model gives the person's confidence directly; a
      // multi-class one puts background first and the person last.
      writeMask(masks[masks.length - 1], now);
    });
  } catch (err) {
    console.warn('Perceiving Light: segmentation stopped', err);

    // Some phones create the GPU version fine but can't run it; try once
    // more on the CPU before giving up on the cutout.
    if (segmenterOnGpu && createCpuSegmenter) {
      segmenterOnGpu = false;
      segmenterState = 'loading';
      try { segmenter.close(); } catch (closeErr) { /* already unusable */ }
      createCpuSegmenter()
        .then((cpuSegmenter) => {
          segmenter = cpuSegmenter;
          segmenterState = 'ready';
        })
        .catch(() => failSegmentation());
      return;
    }
    failSegmentation();
  }
}

function failSegmentation() {
  segmenterState = 'failed';
  maskReady = false;
  showStatus("The model stopped, so the room stays as it is. The lights still work.", 6000);
}

/* Where the lights aim, in the camera frame's own pixels: the face when
   one has been found, otherwise a likely spot for a face in a selfie. */
function currentLight() {
  const vw = videoEl.videoWidth;
  const vh = videoEl.videoHeight;
  if (face && segCanvas.width) {
    const s = vw / segCanvas.width;
    return { W: vw, H: vh, cx: face.cx * s, cy: face.cy * s, r: Math.max(face.w, face.h) * 0.62 * s };
  }
  return { W: vw, H: vh, cx: vw / 2, cy: vh * 0.42, r: Math.min(vw, vh) * 0.22 };
}

/* ---- Camera ------------------------------------------------------------ */

async function startPerceiving() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showFallback("Your browser doesn't support camera access.");
    return;
  }

  try {
    const stream = await requestCameraStream(currentFacingMode);
    currentStream = stream;
    introEl.classList.add('hide');
    stageEl.classList.remove('hide');
    stageShown = true;
    stageEl.classList.toggle('perceiving-mirrored', currentFacingMode === 'user');
    videoEl.srcObject = stream;
    await videoEl.play();
    createPane(MIN_ZOOM, { x: 0.5, y: 0.5 });
    requestAnimationFrame(renderPanes);
    loadSegmenter();
  } catch (err) {
    showFallback(describeCameraError(err));
  }
}

function flipCamera() {
  currentFacingMode = currentFacingMode === 'user' ? 'environment' : 'user';

  if (currentStream) {
    currentStream.getTracks().forEach((track) => track.stop());
  }

  requestCameraStream(currentFacingMode)
    .then((stream) => {
      currentStream = stream;
      videoEl.srcObject = stream;
      resetMask();
      stageEl.classList.toggle('perceiving-mirrored', currentFacingMode === 'user');
      return videoEl.play();
    })
    .catch((err) => showFallback(describeCameraError(err)));
}

/* ---- Panes ------------------------------------------------------------- */

function createPane(zoom, center) {
  const index = panes.length;

  const paneEl = document.createElement('div');
  paneEl.className = 'perceiving-pane';
  paneEl.dataset.paneIndex = String(index);

  const canvas = document.createElement('canvas');
  canvas.className = 'perceiving-pane-canvas';
  paneEl.appendChild(canvas);

  // The person layer is drawn and graded here, then cut out by the mask
  // before being laid over the recolored room on the visible canvas.
  const personCanvas = document.createElement('canvas');

  const caption = document.createElement('button');
  caption.type = 'button';
  caption.className = 'light-caption';
  caption.setAttribute('aria-label', 'Change this tile\u2019s light');
  const swatch = document.createElement('span');
  swatch.className = 'light-caption-swatch';
  const text = document.createElement('span');
  text.className = 'light-caption-text';
  const name = document.createElement('span');
  name.className = 'light-caption-name';
  const meta = document.createElement('span');
  meta.className = 'light-caption-meta';
  text.appendChild(name);
  text.appendChild(meta);
  caption.appendChild(swatch);
  caption.appendChild(text);
  paneEl.appendChild(caption);

  const pane = {
    el: paneEl,
    canvas,
    ctx: canvas.getContext('2d'),
    personCanvas,
    personCtx: personCanvas.getContext('2d'),
    swatch,
    name,
    meta,
    zoom,
    center,
    index,
    backdrop: null,
    backdropTarget: null
  };

  caption.addEventListener('click', (e) => {
    e.stopPropagation();
    sceneForIndex[index] = (sceneForIndex[index] + 1) % SCENES.length;
    pane.backdropTarget = null;
    updatePaneLabel(pane);
  });

  if (index > 0) {
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'perceiving-pane-close';
    closeBtn.setAttribute('aria-label', 'Close this zoom level');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      truncatePanesAfter(index - 1);
    });
    paneEl.appendChild(closeBtn);
  }

  paneEl.addEventListener('click', (e) => handlePaneClick(pane, e));
  paneEl.addEventListener('wheel', (e) => handlePaneWheel(pane, e), { passive: false });

  const resizeObserver = new ResizeObserver(() => resizePaneCanvas(pane));
  resizeObserver.observe(paneEl);
  pane.resizeObserver = resizeObserver;

  panesContainer.appendChild(paneEl);
  panes.push(pane);
  panesContainer.dataset.count = String(panes.length);
  resizePaneCanvas(pane);
  updatePaneLabel(pane);

  return pane;
}

function truncatePanesAfter(index) {
  while (panes.length - 1 > index) {
    const pane = panes.pop();
    pane.resizeObserver.disconnect();
    pane.el.remove();
  }
  panesContainer.dataset.count = String(panes.length);
}

function resizePaneCanvas(pane) {
  // Capped at 2x: four panes each compositing several layers at a phone's
  // 3x density costs more than the extra sharpness is worth.
  const dpr = Math.min(window.devicePixelRatio || 1, MAX_CANVAS_DPR);
  const w = Math.max(1, Math.round(pane.el.clientWidth * dpr));
  const h = Math.max(1, Math.round(pane.el.clientHeight * dpr));
  pane.canvas.width = w;
  pane.canvas.height = h;
  pane.personCanvas.width = w;
  pane.personCanvas.height = h;
}

function sceneOf(pane) {
  return SCENES[sceneForIndex[pane.index] % SCENES.length];
}

function updatePaneLabel(pane) {
  const scene = sceneOf(pane);
  const zoomText = pane.index === 0 ? 'LIVE' : `×${pane.zoom.toFixed(1)}`;
  pane.name.textContent = scene.name;
  pane.meta.textContent = `${scene.meta} · ${zoomText}${pane.backdrop ? ' · ' + toHex(pane.backdrop) : ''}`;
}

function localPointFromEvent(pane, e) {
  const rect = pane.el.getBoundingClientRect();
  let lx = clamp((e.clientX - rect.left) / rect.width, 0, 1);
  const ly = clamp((e.clientY - rect.top) / rect.height, 0, 1);

  // The feed is mirrored for the selfie-facing camera, so translate the
  // pointer back into the source video's un-mirrored coordinate space.
  if (stageEl.classList.contains('perceiving-mirrored')) {
    lx = 1 - lx;
  }

  return { lx, ly };
}

/* Same crop math as the original page: zoom sets the size, then the crop
   is trimmed to the pane's aspect ratio so it covers instead of
   stretching. */
function getPaneCropRect(pane) {
  const vw = videoEl.videoWidth;
  const vh = videoEl.videoHeight;
  if (!vw || !vh) return null;

  let srcW = vw / pane.zoom;
  let srcH = vh / pane.zoom;

  const paneAspect = pane.canvas.width && pane.canvas.height
    ? pane.canvas.width / pane.canvas.height
    : vw / vh;
  const cropAspect = srcW / srcH;

  if (paneAspect > cropAspect) {
    srcH = srcW / paneAspect;
  } else {
    srcW = srcH * paneAspect;
  }

  const sx = clamp(pane.center.x * vw - srcW / 2, 0, vw - srcW);
  const sy = clamp(pane.center.y * vh - srcH / 2, 0, vh - srcH);

  return { sx, sy, srcW, srcH, vw, vh };
}

function paneLocalToVideoNormalized(pane, lx, ly) {
  const rect = getPaneCropRect(pane);
  if (!rect) return { x: pane.center.x, y: pane.center.y };
  return {
    x: (rect.sx + lx * rect.srcW) / rect.vw,
    y: (rect.sy + ly * rect.srcH) / rect.vh
  };
}

function handlePaneClick(pane, e) {
  const { lx, ly } = localPointFromEvent(pane, e);
  const point = paneLocalToVideoNormalized(pane, lx, ly);

  truncatePanesAfter(pane.index);
  const nextZoom = clamp(pane.zoom * ZOOM_STEP, MIN_ZOOM, MAX_ZOOM);

  if (panes.length < MAX_PANES) {
    createPane(nextZoom, point);
  } else {
    pane.zoom = nextZoom;
    pane.center = point;
    updatePaneLabel(pane);
  }
}

function handlePaneWheel(pane, e) {
  e.preventDefault();
  const { lx, ly } = localPointFromEvent(pane, e);
  const anchor = paneLocalToVideoNormalized(pane, lx, ly);

  const factor = Math.exp(-e.deltaY * 0.0015);
  pane.zoom = clamp(pane.zoom * factor, MIN_ZOOM, MAX_ZOOM);

  const rect = getPaneCropRect(pane);
  if (rect) {
    const spanX = rect.srcW / rect.vw;
    const spanY = rect.srcH / rect.vh;
    pane.center = {
      x: clamp(anchor.x - (lx - 0.5) * spanX, spanX / 2, 1 - spanX / 2),
      y: clamp(anchor.y - (ly - 0.5) * spanY, spanY / 2, 1 - spanY / 2)
    };
  }

  updatePaneLabel(pane);
}

/* ---- Drawing ----------------------------------------------------------- */

function drawSource(ctx, source, rect, sw, sh, cw, ch, mirrored) {
  ctx.save();
  if (mirrored) {
    ctx.translate(cw, 0);
    ctx.scale(-1, 1);
  }
  ctx.drawImage(source, rect.sx * sw, rect.sy * sh, rect.srcW * sw, rect.srcH * sh, 0, 0, cw, ch);
  ctx.restore();
}

/* Maps the camera frame's pixels onto this tile's canvas, so a light can
   be drawn once in frame space and each tile shows its own piece of it. */
function setFrameTransform(ctx, rect, cw, ch, mirrored) {
  const a = cw / rect.srcW;
  const d = ch / rect.srcH;
  if (mirrored) {
    ctx.setTransform(-a, 0, 0, d, cw + rect.sx * a, -rect.sy * d);
  } else {
    ctx.setTransform(a, 0, 0, d, -rect.sx * a, -rect.sy * d);
  }
}

function drawPaneFrame(pane, light) {
  const cw = pane.canvas.width;
  const ch = pane.canvas.height;
  if (!cw || !ch) return;

  const rect = getPaneCropRect(pane);
  if (!rect) return;

  const mirrored = stageEl.classList.contains('perceiving-mirrored');
  const scene = sceneOf(pane);

  // 1. The person layer: the crop, graded by this tile's light.
  const pctx = pane.personCtx;
  pctx.globalCompositeOperation = 'source-over';
  pctx.imageSmoothingEnabled = true;
  pctx.imageSmoothingQuality = 'high';
  drawSource(pctx, videoEl, rect, 1, 1, cw, ch, mirrored);
  setFrameTransform(pctx, rect, cw, ch, mirrored);
  scene.grade(pctx, light);
  pctx.setTransform(1, 0, 0, 1, 0, 0);
  pctx.globalCompositeOperation = 'source-over';

  const ctx = pane.ctx;
  ctx.globalCompositeOperation = 'source-over';

  if (!maskReady) {
    // No mask yet (or no model): show the relit frame as a whole.
    ctx.drawImage(pane.personCanvas, 0, 0);
    return;
  }

  // 2. Cut the person out with the mask, read at the same crop.
  const mw = maskCanvas.width / rect.vw;
  const mh = maskCanvas.height / rect.vh;
  pctx.globalCompositeOperation = 'destination-in';
  drawSource(pctx, maskCanvas, rect, mw, mh, cw, ch, mirrored);
  pctx.globalCompositeOperation = 'source-over';

  // 3. The room: the same crop recolored with the tile's backdrop color
  // ('color' keeps the room's own light and shadow), then pulled toward
  // the backdrop's lightness so the person stands out.
  const backdrop = pane.backdrop || [40, 60, 90];
  const backdropCss = `rgb(${backdrop[0]}, ${backdrop[1]}, ${backdrop[2]})`;
  ctx.imageSmoothingEnabled = true;
  drawSource(ctx, videoEl, rect, 1, 1, cw, ch, mirrored);
  fillCanvas(ctx, 'color', backdropCss);
  ctx.globalAlpha = 0.45;
  fillCanvas(ctx, 'source-over', backdropCss);
  ctx.globalAlpha = 1;

  // 4. The person on top.
  ctx.globalCompositeOperation = 'source-over';
  ctx.drawImage(pane.personCanvas, 0, 0);
}

/* ---- Backdrop color ---------------------------------------------------- */

function toHex(rgb) {
  return '#' + rgb.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase();
}

function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0));
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
  }
  return { h, s, l };
}

function hslToRgb(h, s, l) {
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [f(0) * 255, f(8) * 255, f(4) * 255];
}

/* The backdrop takes the hue opposite the person's average color under
   this tile's light, and the opposite lightness: a light-skinned or
   brightly lit face gets a deep backdrop, a darker one gets a pale one. */
function contrastingBackdrop(rgb, paneIndex) {
  const { h, s, l } = rgbToHsl(rgb[0], rgb[1], rgb[2]);
  const offset = BACKDROP_HUE_OFFSETS[paneIndex % BACKDROP_HUE_OFFSETS.length];
  const hue = (h + 180 + offset + 360) % 360;
  const sat = clamp(0.62 + (0.35 - s) * 0.4, 0.45, 0.8);
  const light = l > 0.48 ? 0.24 : 0.7;
  return hslToRgb(hue, sat, light);
}

function samplePersonColor(pane) {
  sampleCtx.clearRect(0, 0, sampleCanvas.width, sampleCanvas.height);
  sampleCtx.drawImage(pane.personCanvas, 0, 0, sampleCanvas.width, sampleCanvas.height);
  const data = sampleCtx.getImageData(0, 0, sampleCanvas.width, sampleCanvas.height).data;

  let r = 0;
  let g = 0;
  let b = 0;
  let weight = 0;
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3] / 255;
    r += data[i] * a;
    g += data[i + 1] * a;
    b += data[i + 2] * a;
    weight += a;
  }

  // Too little of the person in this tile to judge: keep the last target.
  if (weight < 0.5) return null;
  return [r / weight, g / weight, b / weight];
}

function updateBackdropTargets() {
  panes.forEach((pane) => {
    const personColor = samplePersonColor(pane);
    if (personColor) {
      pane.backdropTarget = contrastingBackdrop(personColor, pane.index);
    } else if (!pane.backdropTarget) {
      pane.backdropTarget = contrastingBackdrop([200, 150, 120], pane.index);
    }
  });
}

function easeBackdrops() {
  panes.forEach((pane) => {
    if (!pane.backdropTarget) return;
    if (!pane.backdrop) {
      pane.backdrop = pane.backdropTarget.slice();
    } else {
      for (let i = 0; i < 3; i++) {
        pane.backdrop[i] += (pane.backdropTarget[i] - pane.backdrop[i]) * BACKDROP_EASE;
      }
    }
    pane.swatch.style.backgroundColor = toHex(pane.backdrop);
  });
}

let colorFrameCounter = 0;

function renderPanes(now) {
  if (videoEl.readyState >= 2 && videoEl.videoWidth) {
    runSegmentation(now);
    const light = currentLight();
    panes.forEach((pane) => drawPaneFrame(pane, light));

    // Reading pixels back from a canvas is slow, so the color target is
    // refreshed on a slower tick and eased toward every frame.
    colorFrameCounter++;
    if (colorFrameCounter >= COLOR_UPDATE_EVERY_N_FRAMES) {
      colorFrameCounter = 0;
      updateBackdropTargets();
      panes.forEach(updatePaneLabel);
    }
    easeBackdrops();
  }
  requestAnimationFrame(renderPanes);
}

function initPerceivingLightPage() {
  startBtn.addEventListener('click', startPerceiving);
  flipBtn.addEventListener('click', flipCamera);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && panes.length > 1) {
      truncatePanesAfter(panes.length - 2);
    }
  });

  // Begin the download while the intro is being read. A failure here is
  // caught again, and reported, when the camera starts.
  preloadVision().catch(() => {});
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initPerceivingLightPage);
} else {
  initPerceivingLightPage();
}
