// Resonance: sand on a vibrating square plate (Chladni figures).
// DOM-free so it runs in the browser and in Node. Everything is drawn
// straight into a pixel buffer, which keeps 10,000+ grains cheap.

const PI = Math.PI;

// Vibration patterns of a square plate, approximated as
// cos(nπx)cos(mπy) ± cos(mπx)cos(nπy). Grains gather where this is zero.
// Higher n²+m² means a higher pitch and a busier pattern.
export const MODES = (() => {
    const list = [];
    for (let n = 1; n <= 8; n++) {
        for (let m = n + 1; m <= 10; m++) {
            list.push({ n, m, s: 1 });
            list.push({ n, m, s: -1 });
        }
    }
    list.sort((a, b) => (a.n * a.n + a.m * a.m) - (b.n * b.n + b.m * b.m) || b.s - a.s);
    return list.slice(0, 40);
})();

export const FIELD_SIZE = 192;

// Precomputes the plate's motion (f) and its slope (gx, gy) on a grid,
// so each grain only needs a table lookup per frame.
export function buildField(mode, G = FIELD_SIZE) {
    const f = new Float32Array(G * G);
    const gx = new Float32Array(G * G);
    const gy = new Float32Array(G * G);
    const { n, m, s } = mode;
    const scale = 1 / (PI * Math.sqrt(n * n + m * m));
    const cn = new Float32Array(G), sn = new Float32Array(G);
    const cm = new Float32Array(G), sm = new Float32Array(G);
    for (let i = 0; i < G; i++) {
        const u = (i + 0.5) / G;
        cn[i] = Math.cos(n * PI * u); sn[i] = Math.sin(n * PI * u);
        cm[i] = Math.cos(m * PI * u); sm[i] = Math.sin(m * PI * u);
    }
    for (let j = 0; j < G; j++) {
        for (let i = 0; i < G; i++) {
            const k = j * G + i;
            f[k] = cn[i] * cm[j] + s * cm[i] * cn[j];
            gx[k] = (-n * PI * sn[i] * cm[j] - s * m * PI * sm[i] * cn[j]) * scale;
            gy[k] = (-m * PI * cn[i] * sm[j] - s * n * PI * cm[i] * sn[j]) * scale;
        }
    }
    return { f, gx, gy, G, mode };
}

// Small fast random generator (xorshift), seeded for repeatable thumbnails.
export function makeRng(seed = 1234567) {
    let x = seed >>> 0 || 1;
    return () => {
        x ^= x << 13; x >>>= 0;
        x ^= x >>> 17;
        x ^= x << 5; x >>>= 0;
        return x / 4294967296;
    };
}

export function makeGrains(count, rng) {
    const g = {
        count,
        x: new Float32Array(count),
        y: new Float32Array(count),
        energy: new Float32Array(count),
        tone: new Uint8Array(count),
    };
    scatter(g, rng);
    return g;
}

export function scatter(g, rng) {
    for (let i = 0; i < g.count; i++) {
        g.x[i] = rng();
        g.y[i] = rng();
        g.energy[i] = 0;
        g.tone[i] = (rng() * 6) | 0;
    }
}

const JITTER = 0.017;  // how far a grain hops on the loudest part of the plate
const DRIFT = 0.0056;  // how strongly it slides toward the still lines
const FLOOR = 0.1;    // the still lines still tremble a little

// One frame of shaking. amp is 0..1 (how hard the plate vibrates),
// t blends from field a to field b while the pattern changes.
export function step(g, a, b, t, amp, rng, dt = 1) {
    const G = a.G;
    const ta = 1 - t;
    const k = amp * dt;
    const { x, y, energy } = g;
    for (let i = 0; i < g.count; i++) {
        let px = x[i], py = y[i];
        let ix = (px * G) | 0, iy = (py * G) | 0;
        if (ix >= G) ix = G - 1;
        if (iy >= G) iy = G - 1;
        const c = iy * G + ix;
        const v = a.f[c] * ta + b.f[c] * t;
        const sx = a.gx[c] * ta + b.gx[c] * t;
        const sy = a.gy[c] * ta + b.gy[c] * t;
        // The floor keeps a little life on the still lines, so sand piles
        // into soft ridges a few grains wide instead of hairlines.
        const shake = (Math.abs(v) * 0.5 + FLOOR) * k;
        energy[i] = energy[i] * 0.7 + shake * 0.3;
        if (shake < 0.0004) continue;
        px += (rng() - 0.5) * 2 * JITTER * shake - v * sx * DRIFT * k;
        py += (rng() - 0.5) * 2 * JITTER * shake - v * sy * DRIFT * k;
        if (px < 0) px = -px; else if (px > 1) px = 2 - px;
        if (py < 0) py = -py; else if (py > 1) py = 2 - py;
        x[i] = px > 0.9999 ? 0.9999 : px;
        y[i] = py > 0.9999 ? 0.9999 : py;
    }
}

// ---------- Drawing ----------
// Flat black and white: black grains on a plain white plate, like a print.

const WHITE = 0xffffffff;
const BLACK = 0xff000000;

export function renderPlate(S) {
    const out = new Uint32Array(S * S);
    out.fill(WHITE);
    return out;
}

// The small black dot in the middle where the plate is held.
export function makePost(S) {
    const R = Math.max(3, S * 0.012);
    const c = S / 2;
    const idx = [];
    for (let y = Math.floor(c - R); y <= Math.ceil(c + R); y++) {
        for (let x = Math.floor(c - R); x <= Math.ceil(c + R); x++) {
            const dx = x + 0.5 - c, dy = y + 0.5 - c;
            if (dx * dx + dy * dy <= R * R) idx.push(y * S + x);
        }
    }
    return { idx };
}

export function render(out, plate, post, g, S) {
    out.set(plate);
    const px = Math.max(1, Math.round(S / 300));
    const { x, y } = g;
    for (let i = 0; i < g.count; i++) {
        const gx = (x[i] * S) | 0;
        const gy = (y[i] * S) | 0;
        for (let oy = 0; oy < px; oy++) {
            const yy = gy + oy;
            if (yy >= S) break;
            const row = yy * S;
            for (let ox = 0; ox < px; ox++) {
                const xx = gx + ox;
                if (xx >= S) break;
                out[row + xx] = BLACK;
            }
        }
    }
    for (let i = 0; i < post.idx.length; i++) out[post.idx[i]] = BLACK;
}

// Pitch (Hz) to a pattern: about 1.2 semitones per pattern from 70 Hz up.
export const LOW_HZ = 70;
export const SPAN_SEMITONES = 48;
export function modeForFrequency(hz) {
    const semis = 12 * Math.log2(hz / LOW_HZ);
    const t = Math.min(0.9999, Math.max(0, semis / SPAN_SEMITONES));
    return Math.floor(t * MODES.length);
}

const NOTE_NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
export function noteName(hz) {
    const midi = Math.round(69 + 12 * Math.log2(hz / 440));
    return NOTE_NAMES[((midi % 12) + 12) % 12] + (Math.floor(midi / 12) - 1);
}
