/* Perceiving Light: the Perceiving zoom grid, plus a person segmentation
   model so each tile can repaint the room behind
   them. Everything runs on the visitor's device; the only network requests
   are for the MediaPipe library and its two small model files. */

import { ROOM_STYLES } from './perceiving-light-rooms.js?v=20261219c';

const MEDIAPIPE_VERSION = '1.4.0';
const MEDIAPIPE_BASE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MEDIAPIPE_VERSION}`;
const MEDIAPIPE_URL = `${MEDIAPIPE_BASE}/vision_bundle.mjs`;
const MEDIAPIPE_WASM_DIR = `${MEDIAPIPE_BASE}/wasm`;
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
const dialEl = document.getElementById('light-dial-input');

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

// How far each tile's backdrop hue sits from the person's own hue, at the
// calm and loud ends of the dial. Calm stays near your colors; loud goes
// to the opposite side of the wheel, nudged per tile so tiles stay distinct.
const CALM_HUE_OFFSETS = [20, -20, 42, -42];
const LOUD_HUE_OFFSETS = [180, 218, 142, 256];

// The dial, 0 (calm) to 1 (loud).
let loudness = 0.75;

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
let statusTimer = null;
let stageShown = false;

// With ?debug in the address, each loading step and, once the camera runs,
// what the model sees are printed in a small panel at the bottom of the
// screen, for checking the page on a phone without a console.
const DEBUG = new URLSearchParams(location.search).has('debug');
const debugLines = new Map();
const debugEl = DEBUG
  ? document.body.appendChild(Object.assign(document.createElement('pre'), {
    style: 'position:fixed;left:0;right:0;bottom:0;z-index:50;margin:0;padding:6px 10px;'
      + 'background:rgba(0,0,0,0.75);color:#5effc0;font:11px/1.4 monospace;white-space:pre-wrap;pointer-events:none'
  }))
  : null;
function debug(topic, message) {
  if (!debugEl) return;
  debugLines.set(topic, message);
  debugEl.textContent = Array.from(debugLines, ([key, value]) => `${key}: ${value}`).join('\n');
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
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

/* The 14 MB runtime is most of the wait, so it's downloaded here with a
   progress count as soon as the page opens. The bytes aren't kept: the
   point is to have the file in the browser's cache, so MediaPipe's own
   request for it, made the usual way, is answered at once. */
// If the download stalls this long without a byte arriving, it's dropped
// and MediaPipe simply fetches the runtime itself.
const RUNTIME_STALL_MS = 15000;

async function fetchRuntime() {
  const controller = new AbortController();
  let stallTimer = null;
  const armStallTimer = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => controller.abort(), RUNTIME_STALL_MS);
  };
  armStallTimer();
  debug('runtime', 'starting');
  try {
    const response = await fetch(WASM_BINARY_URL, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    if (!response.body || !response.body.getReader) {
      await response.arrayBuffer();
      loadProgress = 1;
      debug('runtime', 'downloaded');
      return;
    }

    const reader = response.body.getReader();
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      armStallTimer();
      received += value.length;
      loadProgress = Math.min(0.99, received / WASM_BINARY_BYTES);
      showLoadingStatus();
      debug('runtime', `${Math.round(loadProgress * 100)}%`);
    }
    loadProgress = 1;
    debug('runtime', `downloaded (${received} bytes)`);
  } catch (err) {
    console.warn('Perceiving Light: runtime prefetch failed, MediaPipe will fetch it', err);
    debug('runtime', `prefetch failed (${err && err.message}), MediaPipe will fetch it`);
    loadProgress = 0;
  } finally {
    clearTimeout(stallTimer);
  }
}

/* Starts as soon as the page opens, while the intro is being read, so by
   the time Start is tapped most of the download is usually done. */
function preloadVision() {
  if (!visionPromise) {
    visionPromise = Promise.all([import(MEDIAPIPE_URL), fetchRuntime()])
      .then(async ([lib]) => {
        // The same resolver the original version used: it also picks the
        // right runtime for browsers without SIMD support.
        const fileset = await lib.FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_DIR);
        debug('library', 'ready');
        return { lib, fileset };
      })
      .catch((err) => {
        debug('library', `failed: ${err && err.message}`);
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

    debug('segmenter', 'creating');
    try {
      segmenter = await ImageSegmenter.createFromOptions(fileset, options('GPU'));
      segmenterOnGpu = true;
    } catch (gpuErr) {
      debug('segmenter', `GPU failed (${gpuErr && gpuErr.message}), trying CPU`);
      segmenter = await createCpuSegmenter();
    }

    segmenterState = 'ready';
    debug('segmenter', `ready on ${segmenterOnGpu ? 'GPU' : 'CPU'}`);
    showStatus('Found you. Tap into the feed to zoom.', 3500);
    loadFaceDetector(lib, fileset);
  } catch (err) {
    segmenterState = 'failed';
    debug('segmenter', `failed: ${err && err.message}`);
    console.warn('Perceiving Light: segmentation unavailable', err);
    showStatus("The model that finds you couldn't load, so the room can't change color. Reload the page to try again.");
  }
}

/* The face detector is a second, tiny model loaded after the first one is
   running. It never decides what's background; it only marks where the
   face is, so the face is always kept out of the room's recolor. */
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
    debug('face', 'ready');
  } catch (err) {
    faceDetector = null;
    debug('face', `failed: ${err && err.message}`);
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

  if (DEBUG && segmentCount % 15 === 0) {
    let person = 0;
    for (let i = 0; i < values.length; i++) if (values[i] > 0.5) person++;
    debug('mask', `${w}x${h}, person ${Math.round((100 * person) / values.length)}% of frame, `
      + `face ${face && now - faceSeenAt < FACE_HOLD_MS ? 'found' : 'not found'}, `
      + `video ${videoEl.videoWidth}x${videoEl.videoHeight}`);
  }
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
    debug('mask', `segmentation error: ${err && err.message}`);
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
  showStatus("The model that finds you stopped, so the room can't change color. Reload the page to try again.");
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

  // The person layer is drawn here, exactly as the camera sees it, then cut
  // out by the mask and laid over the recolored room on the visible canvas.
  const personCanvas = document.createElement('canvas');

  const caption = document.createElement('div');
  caption.className = 'light-caption';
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

function updatePaneLabel(pane) {
  const zoomText = pane.index === 0 ? 'LIVE' : `×${pane.zoom.toFixed(1)}`;
  if (segmenterState === 'failed') {
    pane.name.textContent = 'Room color off';
    pane.meta.textContent = zoomText;
  } else if (!maskReady || !pane.backdrop) {
    pane.name.textContent = 'Finding you…';
    pane.meta.textContent = zoomText;
  } else {
    pane.name.textContent = `${roomStyleOf(pane).name} · ${toHex(pane.backdrop)}`;
    // How much you stand out from this tile's room, as a contrast ratio
    // from 1:1 (the same) to 21:1 (black on white).
    const contrast = pane.contrast ? `contrast ${pane.contrast.toFixed(1)}:1 · ` : '';
    pane.meta.textContent = `${contrast}${zoomText}`;
  }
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

function drawPaneFrame(pane) {
  const cw = pane.canvas.width;
  const ch = pane.canvas.height;
  if (!cw || !ch) return;

  const rect = getPaneCropRect(pane);
  if (!rect) return;

  const mirrored = stageEl.classList.contains('perceiving-mirrored');

  // 1. The person layer: the crop, untouched.
  const pctx = pane.personCtx;
  pctx.globalCompositeOperation = 'source-over';
  pctx.imageSmoothingEnabled = true;
  pctx.imageSmoothingQuality = 'high';
  drawSource(pctx, videoEl, rect, 1, 1, cw, ch, mirrored);

  const ctx = pane.ctx;
  ctx.globalCompositeOperation = 'source-over';

  if (!maskReady) {
    // No mask yet (or no model): show the camera as it is.
    ctx.drawImage(pane.personCanvas, 0, 0);
    return;
  }

  // 2. Cut the person out with the mask, read at the same crop.
  const mw = maskCanvas.width / rect.vw;
  const mh = maskCanvas.height / rect.vh;
  pctx.globalCompositeOperation = 'destination-in';
  drawSource(pctx, maskCanvas, rect, mw, mh, cw, ch, mirrored);
  pctx.globalCompositeOperation = 'source-over';

  // 3. The room, redrawn by hand in this tile's style from its backdrop
  // color. Drawing hundreds of marks is the slow part, so each tile redraws
  // its room every few frames, in turn with the others, like hand-drawn
  // animation; you, on top, still move at the camera's full speed.
  if (!pane.roomCanvas) {
    pane.roomCanvas = document.createElement('canvas');
    pane.roomCtx = pane.roomCanvas.getContext('2d');
    pane.roomCache = {};
  }
  const sized = pane.roomCanvas.width === cw && pane.roomCanvas.height === ch;
  if (!sized || !pane.roomDrawn || (frameCount + pane.index) % ROOM_REDRAW_EVERY_N_FRAMES === 0) {
    if (!sized) {
      pane.roomCanvas.width = cw;
      pane.roomCanvas.height = ch;
    }
    const rctx = pane.roomCtx;
    rctx.imageSmoothingEnabled = true;
    roomStyleOf(pane).draw(rctx, {
      cw,
      ch,
      ...roomColors(pane.backdrop || [40, 60, 90]),
      cache: pane.roomCache,
      drawRoomInto: (target, w, h) => drawSource(target, videoEl, rect, 1, 1, w, h, mirrored)
    });
    rctx.globalCompositeOperation = 'source-over';
    rctx.globalAlpha = 1;
    pane.roomDrawn = true;
  }
  ctx.globalCompositeOperation = 'source-over';
  ctx.globalAlpha = 1;
  ctx.drawImage(pane.roomCanvas, 0, 0);

  // On the color tick, read the room's average color before the person is
  // laid over it, for the contrast score.
  if (roomSampleDue) pane.roomColor = averageColor(pane.canvas);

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

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function roomStyleOf(pane) {
  return ROOM_STYLES[pane.index % ROOM_STYLES.length];
}

/* The backdrop is set by the dial. At the loud end it takes the hue
   opposite the person's average color in this tile and the opposite
   lightness (a lighter face gets a deep room, a darker one a pale room).
   At the calm end it stays close to the person's own hue and lightness. */
function contrastingBackdrop(rgb, paneIndex) {
  const { h, s, l } = rgbToHsl(rgb[0], rgb[1], rgb[2]);
  const i = paneIndex % CALM_HUE_OFFSETS.length;
  const t = loudness;
  const hue = (h + lerp(CALM_HUE_OFFSETS[i], LOUD_HUE_OFFSETS[i], t) + 720) % 360;
  const sat = lerp(0.3, clamp(0.62 + (0.35 - s) * 0.4, 0.45, 0.85), t);
  const calmLight = clamp(l + (l > 0.48 ? -0.1 : 0.1), 0.12, 0.88);
  const loudLight = l > 0.48 ? 0.16 : 0.84;
  return hslToRgb(hue, sat, lerp(calmLight, loudLight, t));
}

/* The second color the marks are drawn in: "ink" is a shade on the other
   side of the backdrop's lightness, further away the louder the dial. */
function roomColors(paper) {
  const { h, s, l } = rgbToHsl(paper[0], paper[1], paper[2]);
  const inkIsLight = l < 0.5;
  const inkLight = inkIsLight ? lerp(Math.min(0.95, l + 0.22), 0.92, loudness) : lerp(Math.max(0.05, l - 0.22), 0.1, loudness);
  return {
    paper,
    ink: hslToRgb((h + 35) % 360, Math.max(0.35, s * 0.8), inkLight),
    inkIsLight
  };
}

/* WCAG relative luminance and contrast ratio, the usual measure of how
   readable one color is on another. */
function luminance(rgb) {
  const c = rgb.map((v) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

function contrastRatio(a, b) {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/* Average color of a canvas, weighted by alpha; null when there's too
   little there to judge. */
function averageColor(canvas) {
  sampleCtx.clearRect(0, 0, sampleCanvas.width, sampleCanvas.height);
  sampleCtx.drawImage(canvas, 0, 0, sampleCanvas.width, sampleCanvas.height);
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

  if (weight < 0.5) return null;
  const color = [r / weight, g / weight, b / weight];
  // How much of the canvas this covers, 0 to 1.
  color.coverage = weight / (sampleCanvas.width * sampleCanvas.height);
  return color;
}

function updateBackdropTargets() {
  panes.forEach((pane) => {
    // Too little of the person in this tile to judge: keep the last color.
    const personColor = averageColor(pane.personCanvas);
    if (personColor) pane.personColor = personColor;
    pane.backdropTarget = contrastingBackdrop(pane.personColor || [200, 150, 120], pane.index);
    // Scored only while some of the room is in view around you.
    const roomInView = personColor && personColor.coverage < 0.9;
    pane.contrast = roomInView && pane.roomColor ? contrastRatio(personColor, pane.roomColor) : null;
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
let roomSampleDue = false;
let frameCount = 0;
const ROOM_REDRAW_EVERY_N_FRAMES = 3;

function renderPanes(now) {
  if (videoEl.readyState >= 2 && videoEl.videoWidth) {
    runSegmentation(now);
    frameCount++;

    // Reading pixels back from a canvas is slow, so the color target and
    // the contrast score are refreshed on a slower tick and eased toward
    // every frame.
    colorFrameCounter++;
    roomSampleDue = colorFrameCounter >= COLOR_UPDATE_EVERY_N_FRAMES;
    panes.forEach((pane) => drawPaneFrame(pane));
    if (roomSampleDue) {
      colorFrameCounter = 0;
      roomSampleDue = false;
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

  // The dial moves every tile's backdrop between calm and loud; the
  // backdrops ease to their new colors over the next few frames.
  loudness = Number(dialEl.value) / 100;
  dialEl.addEventListener('input', () => {
    loudness = Number(dialEl.value) / 100;
    panes.forEach((pane) => {
      if (pane.personColor) pane.backdropTarget = contrastingBackdrop(pane.personColor, pane.index);
    });
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && panes.length > 1) {
      truncatePanesAfter(panes.length - 2);
    }
  });

  // Begin the download while the intro is being read. A failure here is
  // caught again, and reported, when the camera starts.
  preloadVision().catch(() => {});

  // With ?debug, also build the model and run it once on a blank frame
  // before the camera starts, so the panel shows whether it works here.
  if (DEBUG) {
    loadSegmenter().then(() => {
      if (segmenterState !== 'ready') return;
      const test = document.createElement('canvas');
      test.width = SEG_WIDTH;
      test.height = 144;
      const tctx = test.getContext('2d');
      tctx.fillStyle = '#808080';
      tctx.fillRect(0, 0, test.width, test.height);
      try {
        segmenter.segmentForVideo(test, performance.now(), (result) => {
          const masks = result.confidenceMasks;
          const mask = masks && masks[masks.length - 1];
          debug('self-test', mask
            ? `mask ${mask.width}x${mask.height} from ${masks.length} channel(s)`
            : 'no mask returned');
        });
      } catch (err) {
        debug('self-test', `error: ${err && err.message}`);
      }
    });
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initPerceivingLightPage);
} else {
  initPerceivingLightPage();
}
