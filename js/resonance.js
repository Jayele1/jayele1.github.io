// Resonance: listens to sound, finds its strongest pitch, and shakes sand
// on a steel plate into that pitch's pattern (a Chladni figure).
import * as sim from './resonance-sim.js?v=20261230b';

const $ = (id) => document.getElementById(id);
const canvas = $('res-canvas');
const ctx2d = canvas.getContext('2d');
const startBtn = $('res-start');
const sourceBtns = [...document.querySelectorAll('[data-source]')];
const fileInput = $('res-file');
const songRow = $('res-song-row');
const songName = $('res-song-name');
const playBtn = $('res-play');
const readout = $('res-readout');
const statusEl = $('res-status');
const shotBtn = $('res-shot');
const recBtn = $('res-rec');
const saveClipBtn = $('res-save-clip');
const audioEl = $('res-audio');
const debug = new URLSearchParams(location.search).has('debug');
const coarse = window.matchMedia('(pointer: coarse)').matches;

const rng = sim.makeRng((Math.random() * 1e9) | 0);

// ---------- Plate and sand ----------
let S = 0, plate, post, image, pixels, grains;
let fieldA = sim.buildField(sim.MODES[6]);
let fieldB = fieldA;
let blend = 1;
let modeIndex = 6;

function sizeCanvas() {
    const css = canvas.getBoundingClientRect().width || 360;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const next = Math.max(320, Math.min(900, Math.round(css * dpr)));
    if (next === S) return;
    const old = grains;
    S = next;
    canvas.width = canvas.height = S;
    plate = sim.renderPlate(S);
    post = sim.makePost(S);
    image = ctx2d.createImageData(S, S);
    pixels = new Uint32Array(image.data.buffer);
    const count = Math.max(9000, Math.min(22000, Math.round(20000 * (S / 720) ** 2)));
    grains = sim.makeGrains(count, rng);
    if (old) { // keep the pattern when the window resizes
        for (let i = 0; i < count; i++) {
            const j = i % old.count;
            grains.x[i] = old.x[j];
            grains.y[i] = old.y[j];
        }
    }
}

function draw() {
    sim.render(pixels, plate, post, grains, S);
    ctx2d.putImageData(image, 0, 0);
}

function setMode(i) {
    if (i === modeIndex) return;
    // Start the next change from whichever pattern the sand is closer to.
    if (blend > 0.5) fieldA = fieldB;
    fieldB = sim.buildField(sim.MODES[i]);
    blend = 0;
    modeIndex = i;
}

// ---------- Sound ----------
let ac = null, analyser, bus, monitor, recDest, freqData, timeData, binHz;
let source = null;
let songNode = null, songUrl = null;
let micStream = null, micNode = null, micBoost = null;
let micFloor = 1, micPeak = 0;
let toneTimer = null, toneBus = null, toneNext = 0, toneStep = 7;

function initAudio() {
    const AC = window.AudioContext || window.webkitAudioContext;
    ac = new AC();
    analyser = ac.createAnalyser();
    analyser.fftSize = 4096;
    analyser.smoothingTimeConstant = 0.55;
    analyser.minDecibels = -100;
    analyser.maxDecibels = -10;
    bus = ac.createGain();
    monitor = ac.createGain();
    bus.connect(analyser);
    bus.connect(monitor);
    monitor.connect(ac.destination);
    if (ac.createMediaStreamDestination) {
        recDest = ac.createMediaStreamDestination();
        bus.connect(recDest);
    }
    freqData = new Float32Array(analyser.frequencyBinCount);
    timeData = new Float32Array(analyser.fftSize);
    binHz = ac.sampleRate / analyser.fftSize;
}

// Built-in sound for visitors: a slow pentatonic melody made in the browser.
const SCALE = [0, 3, 5, 7, 10];
function toneFreq(step) {
    const oct = Math.floor(step / 5);
    return 110 * Math.pow(2, oct + SCALE[step % 5] / 12); // from A2 upward
}
function playTone(when, hz, dur) {
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, when);
    g.gain.exponentialRampToValueAtTime(0.32, when + 0.04);
    g.gain.exponentialRampToValueAtTime(0.16, when + 0.5);
    g.gain.exponentialRampToValueAtTime(0.0001, when + dur);
    g.connect(toneBus);
    const o1 = ac.createOscillator();
    o1.type = 'sine';
    o1.frequency.value = hz;
    const o2 = ac.createOscillator();
    o2.type = 'triangle';
    o2.frequency.value = hz * 2;
    const g2 = ac.createGain();
    g2.gain.value = 0.12;
    o1.connect(g);
    o2.connect(g2).connect(g);
    o1.start(when); o2.start(when);
    o1.stop(when + dur + 0.05); o2.stop(when + dur + 0.05);
}
function startTones() {
    toneBus = ac.createGain();
    toneBus.connect(bus);
    toneNext = ac.currentTime + 0.1;
    const schedule = () => {
        while (toneNext < ac.currentTime + 0.6) {
            const moves = [-3, -2, -1, 1, 2, 3, 4];
            toneStep = Math.max(0, Math.min(17, toneStep + moves[(rng() * moves.length) | 0]));
            const len = rng() < 0.25 ? 4 : 2.6;
            playTone(toneNext, toneFreq(toneStep), len + 0.6);
            toneNext += len;
        }
    };
    schedule();
    toneTimer = setInterval(schedule, 150);
}
function stopTones() {
    clearInterval(toneTimer);
    toneTimer = null;
    if (toneBus) {
        const g = toneBus;
        g.gain.setTargetAtTime(0, ac.currentTime, 0.08);
        setTimeout(() => g.disconnect(), 600);
        toneBus = null;
    }
}

function stopMic() {
    if (micNode) { micNode.disconnect(); micNode = null; }
    if (micBoost) { micBoost.disconnect(); micBoost = null; }
    if (micStream) { micStream.getTracks().forEach((t) => t.stop()); micStream = null; }
}

function stopAll() {
    stopTones();
    audioEl.pause();
    stopMic();
    monitor.gain.value = 1;
}

function markSource(name) {
    source = name;
    sourceBtns.forEach((b) => b.classList.toggle('is-active', b.dataset.source === name));
    songRow.classList.toggle('hide', name !== 'song');
}

async function useTones() {
    stopAll();
    markSource('tones');
    startTones();
    setStatus('');
}

async function useSong(file) {
    stopAll();
    if (!songNode) {
        songNode = ac.createMediaElementSource(audioEl);
        songNode.connect(bus);
    }
    if (songUrl) URL.revokeObjectURL(songUrl);
    songUrl = URL.createObjectURL(file);
    audioEl.src = songUrl;
    songName.textContent = file.name.replace(/\.[^.]+$/, '');
    markSource('song');
    setStatus('');
    try {
        await ac.resume();
        await audioEl.play();
    } catch (e) {
        setStatus('Tap Play to start your song.');
    }
    updatePlay();
}

async function useMic() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setStatus('This browser can’t use the microphone here.');
        return;
    }
    stopAll();
    try {
        micStream = await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        });
    } catch (e) {
        useTones();
        setStatus('The microphone is off, so the tones are playing instead. Allow the microphone for this site in your browser’s settings, then tap Your voice again.');
        return;
    }
    // Wire the mic in first. On iPhone, turning the mic on can pause the
    // audio engine, and waiting for it to restart could hang forever.
    micNode = ac.createMediaStreamSource(micStream);
    micBoost = ac.createGain();
    micBoost.gain.value = 4; // phone mics come in quiet with auto-gain off
    micNode.connect(micBoost).connect(bus);
    monitor.gain.value = 0; // never play the mic back through the speakers
    micFloor = 1; micPeak = 0;
    markSource('mic');
    ac.resume().catch(() => {});
    setStatus('Listening. Hum, sing or talk, and hold a note to let the sand settle.');
}

function updatePlay() {
    playBtn.textContent = audioEl.paused ? 'Play' : 'Pause';
}

// ---------- Listening ----------
let level = 0, amp = 0;
let heardHz = 0;
const heard = []; // [time, pattern, time, pattern, ...]
let lastSwitch = 0;

function listen(now) {
    analyser.getFloatTimeDomainData(timeData);
    let sum = 0;
    for (let i = 0; i < timeData.length; i++) sum += timeData[i] * timeData[i];
    const rms = Math.sqrt(sum / timeData.length);
    level = level * 0.8 + rms * 0.2;
    let gate = 0.004;
    let target;
    if (source === 'mic') {
        // Track the room's quiet level and the loudest recent sound, and
        // scale between them, so a hum or normal talking still shakes it.
        micFloor = level < micFloor ? level : micFloor + (level - micFloor) * 0.002;
        micPeak = Math.max(level, micPeak * 0.997);
        gate = Math.max(0.0006, micFloor * 1.8);
        const span = Math.max(0.004, micPeak - gate);
        target = Math.min(1, Math.pow(Math.max(0, level - gate) / span, 0.8));
    } else {
        target = Math.min(1, Math.pow(Math.max(0, level - gate) * 7, 0.7));
    }
    amp += (target - amp) * (target > amp ? 0.35 : 0.08);

    analyser.getFloatFrequencyData(freqData);
    const lo = Math.ceil(70 / binHz), hi = Math.min(freqData.length - 2, Math.floor(1800 / binHz));
    let best = -Infinity, bestK = -1;
    for (let k = lo; k <= hi; k++) {
        // Lean a little toward higher notes so bass alone doesn't own the plate.
        const w = freqData[k] + 3 * Math.log2((k * binHz) / 100);
        if (w > best) { best = w; bestK = k; }
    }
    if (bestK < 0 || freqData[bestK] < (source === 'mic' ? -95 : -72) || level < gate) return;
    const a = freqData[bestK - 1], b = freqData[bestK], c = freqData[bestK + 1];
    const denom = a - 2 * b + c;
    const p = denom ? 0.5 * (a - c) / denom : 0;
    heardHz = (bestK + p) * binHz;

    // Follow the main note over the last moment, not every flicker, so a
    // busy song still gives the sand time to settle into a figure.
    const idx = sim.modeForFrequency(heardHz);
    if (amp < 0.05) return;
    heard.push(now, idx);
    const windowMs = source === 'mic' ? 350 : 650;
    while (heard.length && heard[0] < now - windowMs) heard.splice(0, 2);
    const counts = new Map();
    let top = idx, topCount = 0;
    for (let i = 1; i < heard.length; i += 2) {
        const c = (counts.get(heard[i]) || 0) + 1;
        counts.set(heard[i], c);
        if (c > topCount) { topCount = c; top = heard[i]; }
    }
    const share = topCount / (heard.length / 2);
    const hold = source === 'mic' ? 250 : 600;
    if (top !== modeIndex && share > 0.5 && now - lastSwitch > hold) {
        setMode(top);
        lastSwitch = now;
    }
}

// ---------- Loop ----------
let last = performance.now();
let lastReadout = 0;
let fps = 60;
function frame(now) {
    const dt = Math.min(3, (now - last) / 16.67);
    fps = fps * 0.95 + (1000 / Math.max(1, now - last)) * 0.05;
    last = now;
    if (ac) listen(now);
    if (blend < 1) blend = Math.min(1, blend + dt / 27); // about half a second
    if (amp > 0.002) sim.step(grains, fieldA, fieldB, blend, amp, rng, dt);
    draw();
    if (now - lastReadout > 150) {
        lastReadout = now;
        updateReadout();
    }
    requestAnimationFrame(frame);
}

let pausedSince = 0;
function updateReadout() {
    const m = sim.MODES[modeIndex];
    if (!ac) { readout.textContent = 'Sand at rest'; return; }
    const now = performance.now();
    if (ac.state !== 'running' && source && !document.hidden) {
        if (!pausedSince) pausedSince = now;
        if (now - pausedSince > 800) setStatus('The sound is paused. Tap anywhere on the page to wake it.');
    } else if (pausedSince) {
        pausedSince = 0;
        setStatus(source === 'mic' ? 'Listening. Hum, sing or talk, and hold a note to let the sand settle.' : '');
    }
    const quiet = amp < 0.03;
    const note = heardHz ? `${sim.noteName(heardHz)} · ${Math.round(heardHz)} Hz` : 'Listening';
    readout.textContent = `${quiet ? 'Quiet, sand resting' : note} · pattern ${m.n}·${m.m}`;
    if (source === 'mic' && quiet) readout.textContent = `Listening ${'▮'.repeat(Math.min(8, Math.round(level / Math.max(micPeak, 0.001) * 8)))} · pattern ${m.n}·${m.m}`;
    if (debug) readout.textContent += ` · lvl ${level.toFixed(3)} amp ${amp.toFixed(2)} · ${S}px ${grains.count} grains · ${fps.toFixed(0)} fps · ${ac.state}`;
}

function setStatus(text) {
    statusEl.textContent = text;
    statusEl.classList.toggle('hide', !text);
}

// ---------- Keeping a copy ----------
function stamp() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function download(blob, name) {
    const a = document.createElement('a');
    const url = URL.createObjectURL(blob);
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
}

// On a phone, open the share sheet (Save Image / Save Video live there).
// Elsewhere, download. Called straight from a tap, with no waiting first.
function shareOrDownload(blob, name) {
    const file = new File([blob], name, { type: blob.type });
    if (coarse && navigator.canShare && navigator.canShare({ files: [file] })) {
        navigator.share({ files: [file], title: 'Resonance' }).catch((e) => {
            if (e && e.name !== 'AbortError') download(blob, name);
        });
    } else {
        download(blob, name);
        setStatus(`Saved ${name} to your downloads.`);
    }
}

function dataUrlToBlob(url) {
    const [head, body] = url.split(',');
    const type = head.match(/:(.*?);/)[1];
    const bin = atob(body);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type });
}

function screenshot() {
    const band = Math.round(S * 0.085);
    const c = document.createElement('canvas');
    c.width = S;
    c.height = S + band;
    const g = c.getContext('2d');
    g.drawImage(canvas, 0, 0);
    g.fillStyle = '#ffffff';
    g.fillRect(0, S, S, band);
    g.fillStyle = '#000000';
    g.fillRect(0, S, S, Math.max(1, Math.round(S / 400)));
    g.textBaseline = 'middle';
    const fs = Math.round(band * 0.36);
    g.font = `${fs}px Georgia, 'Times New Roman', serif`;
    const m = sim.MODES[modeIndex];
    const note = heardHz ? `${sim.noteName(heardHz)}, ${Math.round(heardHz)} Hz` : `pattern ${m.n}·${m.m}`;
    g.textAlign = 'left';
    g.fillText(`Resonance · ${note}`, band * 0.4, S + band / 2);
    g.textAlign = 'right';
    g.fillText('josephayele.com', S - band * 0.4, S + band / 2);
    // Synchronous on purpose, so iPhone still counts it as part of the tap.
    shareOrDownload(dataUrlToBlob(c.toDataURL('image/png')), `resonance-${stamp()}.png`);
}

const canRecord = !!(window.MediaRecorder && canvas.captureStream);
let recorder = null, recChunks = [], recStart = 0, recTimer = null, clip = null;
const REC_MAX = 30;

function pickType() {
    const types = ['video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
    return types.find((t) => MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(t)) || '';
}

function startRecording() {
    const stream = canvas.captureStream(30);
    if (recDest) recDest.stream.getAudioTracks().forEach((t) => stream.addTrack(t));
    const type = pickType();
    try {
        recorder = type ? new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 4e6 }) : new MediaRecorder(stream);
    } catch (e) {
        setStatus('This browser can’t record a clip.');
        return;
    }
    recChunks = [];
    recorder.ondataavailable = (e) => { if (e.data && e.data.size) recChunks.push(e.data); };
    recorder.onstop = () => {
        const mime = recorder.mimeType || type || 'video/webm';
        clip = new Blob(recChunks, { type: mime.split(';')[0] });
        clip.ext = mime.includes('mp4') ? 'mp4' : 'webm';
        recBtn.textContent = 'Record clip';
        recBtn.removeAttribute('aria-label');
        recBtn.classList.remove('is-recording');
        saveClipBtn.classList.remove('hide');
        saveClipBtn.textContent = `Save clip (${Math.max(1, Math.round((performance.now() - recStart) / 1000))} s)`;
        recorder = null;
    };
    recorder.start(250);
    recStart = performance.now();
    clip = null;
    saveClipBtn.classList.add('hide');
    recBtn.classList.add('is-recording');
    recBtn.setAttribute('aria-label', 'Stop recording');
    const tick = () => {
        const s = Math.floor((performance.now() - recStart) / 1000);
        recBtn.textContent = `Stop · 0:${String(s).padStart(2, '0')}`;
        if (s >= REC_MAX) stopRecording();
    };
    tick();
    recTimer = setInterval(tick, 250);
}

function stopRecording() {
    clearInterval(recTimer);
    if (recorder && recorder.state !== 'inactive') recorder.stop();
}

// ---------- Wiring ----------
// Everything here runs straight from a tap: iPhone only lets sound start that way.
function ensureAudio() {
    if (!ac) {
        initAudio();
        document.body.classList.add('is-running');
    }
    if (ac.state !== 'running') ac.resume().catch(() => {});
}

startBtn.addEventListener('click', () => {
    ensureAudio();
    useTones();
});

sourceBtns.forEach((btn) => btn.addEventListener('click', () => {
    ensureAudio();
    const s = btn.dataset.source;
    if (s === 'tones') useTones();
    else if (s === 'mic') useMic();
    else if (s === 'song') fileInput.click();
}));

fileInput.addEventListener('change', () => {
    const file = fileInput.files && fileInput.files[0];
    if (file) useSong(file);
    fileInput.value = '';
});

playBtn.addEventListener('click', async () => {
    await ac.resume();
    if (audioEl.paused) {
        try { await audioEl.play(); setStatus(''); } catch (e) { setStatus('This file won’t play here. Try an MP3, M4A or WAV.'); }
    } else {
        audioEl.pause();
    }
});
audioEl.addEventListener('play', updatePlay);
audioEl.addEventListener('pause', updatePlay);
audioEl.addEventListener('error', () => setStatus('This file won’t play here. Try an MP3, M4A or WAV.'));

shotBtn.addEventListener('click', screenshot);

if (canRecord) {
    recBtn.addEventListener('click', () => {
        ensureAudio();
        if (!source) useTones();
        if (recorder) stopRecording(); else startRecording();
    });
    saveClipBtn.addEventListener('click', () => {
        if (clip) shareOrDownload(clip, `resonance-${stamp()}.${clip.ext}`);
    });
} else {
    recBtn.classList.add('hide');
}

function wake() {
    if (ac && ac.state !== 'running' && !document.hidden) ac.resume().catch(() => {});
}
['touchend', 'click'].forEach((ev) => document.addEventListener(ev, wake, true));

document.addEventListener('visibilitychange', () => {
    if (!ac) return;
    if (document.hidden) { if (source === 'tones') ac.suspend(); }
    else ac.resume();
});

window.addEventListener('resize', () => { sizeCanvas(); });
sizeCanvas();
requestAnimationFrame(frame);
