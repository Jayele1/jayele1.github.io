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

const JITTER = 0.0105; // how far a grain hops on the loudest part of the plate
const DRIFT = 0.0034;  // how strongly it slides toward the still lines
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

function rgba(r, gr, b) {
    return (255 << 24) | (b << 16) | (gr << 8) | r; // little-endian RGBA
}

function clamp255(v) {
    return v < 0 ? 0 : v > 255 ? 255 : v | 0;
}

// Brushed dark steel plate with a soft light, a vignette and a bevelled edge.
export function renderPlate(S, seed = 99) {
    const rng = makeRng(seed);
    const out = new Uint32Array(S * S);
    const rows = new Float32Array(S);
    for (let y = 0; y < S; y++) rows[y] = rng() - 0.5;
    // Long horizontal streaks: a few random knots per row, interpolated.
    const knots = 9;
    const streak = new Float32Array(S * (knots + 1));
    for (let i = 0; i < streak.length; i++) streak[i] = rng() - 0.5;
    const bevel = Math.max(2, Math.round(S / 220));
    for (let y = 0; y < S; y++) {
        const v = y / S;
        const rowVal = (rows[y] * 0.6 + (rows[y > 0 ? y - 1 : y] + rows[y < S - 1 ? y + 1 : y]) * 0.2);
        for (let x = 0; x < S; x++) {
            const u = x / S;
            const kx = u * knots;
            const k0 = kx | 0;
            const fr = kx - k0;
            const sv = streak[y * (knots + 1) + k0] * (1 - fr) + streak[y * (knots + 1) + Math.min(k0 + 1, knots)] * fr;
            let lum = 50 + rowVal * 9 + sv * 7 + (rng() - 0.5) * 5;
            const dx = u - 0.32, dy = v - 0.26;
            lum += 34 * Math.exp(-(dx * dx + dy * dy) / 0.11);
            const cx = u - 0.5, cy = v - 0.5;
            lum *= 1 - 0.55 * (cx * cx + cy * cy);
            const edge = Math.min(x, y, S - 1 - x, S - 1 - y);
            if (edge < bevel) {
                const lit = (x < bevel || y < bevel) && x < S - bevel && y < S - bevel;
                lum = lit ? lum + 38 * (1 - edge / bevel) : lum * (0.45 + 0.4 * edge / bevel);
            }
            out[y * S + x] = rgba(clamp255(lum * 0.97), clamp255(lum), clamp255(lum * 1.05));
        }
    }
    return out;
}

// The bolt in the middle that holds the plate to the speaker.
export function makePost(S) {
    const R = Math.max(5, S * 0.026);
    const cx = S / 2, cy = S / 2;
    const idx = [], col = [];
    const r0 = Math.ceil(R + 2);
    for (let y = Math.floor(cy - r0); y <= Math.ceil(cy + r0); y++) {
        for (let x = Math.floor(cx - r0); x <= Math.ceil(cx + r0); x++) {
            const dx = x + 0.5 - cx, dy = y + 0.5 - cy;
            const d = Math.sqrt(dx * dx + dy * dy);
            if (d > R + 1.5) continue;
            let lum, alpha = 1;
            if (d > R) { lum = 12; alpha = 0.55 * (1 - (d - R) / 1.5); }
            else {
                const lightDir = (-dx - dy) / (d + 0.001) / Math.SQRT2;
                const rim = d > R * 0.78 ? 30 * lightDir : 0;
                const dome = 60 + 55 * Math.max(0, 1 - d / R) * Math.max(0, 0.6 + 0.4 * lightDir);
                lum = dome + rim;
                if (Math.abs(dx) < R * 0.55 && Math.abs(dy) < R * 0.09) lum *= 0.45; // screw slot
            }
            idx.push(y * S + x);
            col.push([lum, alpha]);
        }
    }
    return { idx, col };
}

const SAND = [
    [226, 205, 162], [210, 186, 140], [238, 222, 186],
    [196, 170, 124], [232, 214, 174], [214, 196, 158],
];

// Draws the plate, then grain shadows, then grains, then the bolt.
export function render(out, plate, post, g, S) {
    out.set(plate);
    const px = Math.max(1, Math.round(S / 420));
    const { x, y, energy, tone } = g;
    // Shadows: darken the plate a little below-right of each grain.
    for (let i = 0; i < g.count; i++) {
        const lift = energy[i] > 0.004 ? 1 : 0;
        const sx = ((x[i] * S) | 0) + px + lift;
        const sy = ((y[i] * S) | 0) + px + lift;
        for (let oy = 0; oy < px; oy++) {
            const yy = sy + oy;
            if (yy >= S) break;
            for (let ox = 0; ox < px; ox++) {
                const xx = sx + ox;
                if (xx >= S) break;
                const c = yy * S + xx;
                const p = out[c];
                out[c] = (255 << 24) | ((((p >> 16) & 255) * 0.55) << 16) | ((((p >> 8) & 255) * 0.55) << 8) | ((p & 255) * 0.55);
            }
        }
    }
    for (let i = 0; i < g.count; i++) {
        const lift = energy[i] > 0.004 ? 1 : 0;
        const gx = (x[i] * S) | 0;
        const gy = ((y[i] * S) | 0) - lift;
        const c0 = SAND[tone[i]];
        for (let oy = 0; oy < px; oy++) {
            const yy = gy + oy;
            if (yy < 0 || yy >= S) continue;
            for (let ox = 0; ox < px; ox++) {
                const xx = gx + ox;
                if (xx >= S) break;
                // A touch of shading inside the grain once grains are 2px+.
                const shade = px > 1 ? (ox + oy === 0 ? 1.08 : (ox === px - 1 || oy === px - 1) ? 0.86 : 1) : 1;
                out[yy * S + xx] = rgba(clamp255(c0[0] * shade), clamp255(c0[1] * shade), clamp255(c0[2] * shade));
            }
        }
    }
    const { idx, col } = post;
    for (let i = 0; i < idx.length; i++) {
        const c = idx[i];
        const [lum, a] = col[i];
        const p = out[c];
        const r = (p & 255) * (1 - a) + lum * 0.98 * a;
        const gg = ((p >> 8) & 255) * (1 - a) + lum * a;
        const b = ((p >> 16) & 255) * (1 - a) + lum * 1.04 * a;
        out[c] = rgba(clamp255(r), clamp255(gg), clamp255(b));
    }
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
