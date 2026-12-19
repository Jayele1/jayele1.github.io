/* The four room styles of Perceiving Light, all drawn as hand-made marks:
   pen hatching, brush stripes, crosshatching and loose sketch strokes. Each
   repaints only the room; the person is cut out by the mask and laid back
   on top, untouched, after the room is drawn.

   Every mark is laid out once per tile, with its own small wobble, bend,
   taper, length and weight, from a fixed random seed, so the marks hold
   still from frame to frame instead of crawling. Each frame only decides
   how thick every point of every mark is, from how dark the room is there:
   shadows get heavy strokes, light areas thin ones or none, so the room
   still reads as a picture. */

// One small shared canvas reads the room's brightness on a coarse grid.
const cellCanvas = document.createElement('canvas');
const cellCtx = cellCanvas.getContext('2d', { willReadFrequently: true });

function css(rgb, alpha = 1) {
  return `rgba(${Math.round(rgb[0])}, ${Math.round(rgb[1])}, ${Math.round(rgb[2])}, ${alpha})`;
}

// A small seeded random generator, so each tile's marks come out the same
// every time it's laid out.
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ---- Laying out marks ------------------------------------------------- */

/* One mark: a slightly bent, wobbling line from (x, y) in direction
   `angle`, `len` long, with a weight and a taper of its own. Stored as
   points with their sideways normals, so a frame only has to scale it. */
function makeMark(rand, x, y, angle, len, unit, opts) {
  const steps = Math.max(3, Math.round(len / (unit * opts.pointEvery)));
  const dx = Math.cos(angle);
  const dy = Math.sin(angle);
  const bend = (rand() - 0.5) * len * opts.bend;
  const wobble = unit * opts.wobble;
  const phase = rand() * Math.PI * 2;
  const weight = 0.55 + rand() * 0.75;
  // Brush strokes start heavy and trail off; pen strokes taper both ends.
  const startHeavy = opts.brush && rand() < 0.7;

  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const along = (t - 0.5) * len;
    const side = Math.sin(Math.PI * t) * bend
      + Math.sin(phase + t * opts.waves * Math.PI * 2) * wobble
      + (rand() - 0.5) * wobble * 0.6;
    const taper = startHeavy
      ? Math.pow(1 - t, 0.35) * Math.min(1, t * 6 + 0.35)
      : Math.pow(Math.sin(Math.PI * t), 0.45);
    pts.push({
      x: x + dx * along - dy * side,
      y: y + dy * along + dx * side,
      w: weight * (0.25 + 0.75 * taper) * (0.8 + rand() * 0.4)
    });
  }

  // Sideways direction at each point, for building the stroke's outline.
  for (let i = 0; i < pts.length; i++) {
    const a = pts[Math.max(0, i - 1)];
    const b = pts[Math.min(pts.length - 1, i + 1)];
    const tx = b.x - a.x;
    const ty = b.y - a.y;
    const n = Math.hypot(tx, ty) || 1;
    pts[i].nx = -ty / n;
    pts[i].ny = tx / n;
  }

  // Each mark gets one of three ink strengths, like a pen pressed harder
  // or a brush reloaded.
  return { pts, shade: Math.floor(rand() * 3), layer: opts.layer || 0 };
}

/* Rows of marks across the tile at roughly `angle`, each row and each
   mark a little different in spacing, length and direction. */
function layRows(rand, marks, cw, ch, unit, opts) {
  const diag = Math.hypot(cw, ch);
  const cx = cw / 2;
  const cy = ch / 2;
  const ax = Math.cos(opts.angle);
  const ay = Math.sin(opts.angle);
  let offset = -diag / 2;
  while (offset < diag / 2) {
    offset += unit * opts.spacing * (0.75 + rand() * 0.5);
    let along = -diag / 2 - rand() * unit * opts.lenMax;
    while (along < diag / 2) {
      const len = unit * (opts.lenMin + rand() * (opts.lenMax - opts.lenMin));
      const mid = along + len / 2;
      const x = cx + ax * mid - ay * offset;
      const y = cy + ay * mid + ax * offset;
      along += len + unit * opts.gap * rand();
      if (x < -len || x > cw + len || y < -len || y > ch + len) continue;
      const angle = opts.angle + (rand() - 0.5) * opts.angleJitter;
      marks.push(makeMark(rand, x, y, angle, len, unit, opts));
    }
  }
}

/* Short strokes scattered over a loose grid, each in its own direction,
   like quick shading with a pencil. */
function layScatter(rand, marks, cw, ch, unit, opts) {
  const step = unit * opts.spacing;
  for (let y = -step; y < ch + step; y += step) {
    for (let x = -step; x < cw + step; x += step) {
      const px = x + (rand() - 0.5) * step;
      const py = y + (rand() - 0.5) * step;
      const len = unit * (opts.lenMin + rand() * (opts.lenMax - opts.lenMin));
      // Mostly leaning one way, as a hand does, with plenty of strays.
      const angle = rand() < 0.7 ? -0.6 + (rand() - 0.5) * 0.9 : rand() * Math.PI;
      marks.push(makeMark(rand, px, py, angle, len, unit, opts));
    }
  }
}

/* ---- Drawing ---------------------------------------------------------- */

function readCells(drawRoomInto, cols, rows) {
  if (cellCanvas.width !== cols || cellCanvas.height !== rows) {
    cellCanvas.width = cols;
    cellCanvas.height = rows;
  }
  drawRoomInto(cellCtx, cols, rows);
  const data = cellCtx.getImageData(0, 0, cols, rows).data;
  const lum = new Float32Array(cols * rows);
  for (let i = 0; i < lum.length; i++) {
    lum[i] = (0.2126 * data[i * 4] + 0.7152 * data[i * 4 + 1] + 0.0722 * data[i * 4 + 2]) / 255;
  }
  return lum;
}

// A mark grid sized to the tile's own pixels, not the zoom, so marks stay
// the same size in every tile.
function unitFor(cw, ch) {
  return Math.max(8, Math.min(cw, ch) / 22);
}

/* A faint, uneven wash under the marks, like ink soaked into paper. Made
   once and reused. */
let paperGrain = null;
function grain() {
  if (paperGrain) return paperGrain;
  const size = 256;
  paperGrain = document.createElement('canvas');
  paperGrain.width = size;
  paperGrain.height = size;
  const g = paperGrain.getContext('2d');
  const rand = seeded(7);
  for (let i = 0; i < 90; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const r = 10 + rand() * 46;
    const a = 0.015 + rand() * 0.035;
    // Each blot is drawn wrapped around the edges, so the repeated grain
    // shows no seams.
    for (const ox of [-size, 0, size]) {
      for (const oy of [-size, 0, size]) {
        const blot = g.createRadialGradient(x + ox, y + oy, 0, x + ox, y + oy, r);
        blot.addColorStop(0, `rgba(0, 0, 0, ${a})`);
        blot.addColorStop(1, 'rgba(0, 0, 0, 0)');
        g.fillStyle = blot;
        g.fillRect(x + ox - r, y + oy - r, r * 2, r * 2);
      }
    }
  }
  return paperGrain;
}

function drawMarks(ctx, o, layout, maxWidth, layerFloor) {
  const unit = layout.unit;
  const cols = layout.cols;
  const rows = layout.rows;
  const lum = readCells(o.drawRoomInto, cols, rows);
  const gx = cols / o.cw;
  const gy = rows / o.ch;

  // Stretch this tile's own range of light and dark to fill the marks'
  // range, as an artist would shade by eye, so a pale room still gets
  // drawn and not just washed with even strokes.
  const hist = new Uint32Array(32);
  for (let i = 0; i < lum.length; i++) hist[Math.min(31, Math.floor(lum[i] * 32))]++;
  const pick = (fraction) => {
    let seen = 0;
    for (let b = 0; b < 32; b++) {
      seen += hist[b];
      if (seen >= fraction * lum.length) return (b + 0.5) / 32;
    }
    return 1;
  };
  let lo = pick(0.08);
  let hi = pick(0.92);
  if (hi - lo < 0.2) {
    const mid = (hi + lo) / 2;
    lo = mid - 0.1;
    hi = mid + 0.1;
  }

  // Dark ink marks the room's shadows; pale ink on a deep backdrop marks
  // its lights instead, so the picture never reads inverted.
  const amountAt = (x, y) => {
    const c = Math.min(cols - 1, Math.max(0, Math.floor(x * gx)));
    const r = Math.min(rows - 1, Math.max(0, Math.floor(y * gy)));
    const l = Math.min(1, Math.max(0, (lum[r * cols + c] - lo) / (hi - lo)));
    return o.inkIsLight ? l : 1 - l;
  };

  const paths = [new Path2D(), new Path2D(), new Path2D()];
  const full = unit * maxWidth;
  for (const mark of layout.marks) {
    const floor = layerFloor[mark.layer] || 0;
    const pts = mark.pts;
    const widths = new Array(pts.length);
    let any = false;
    for (let i = 0; i < pts.length; i++) {
      // Below the layer's floor the mark fades out entirely, so light
      // areas stay open and the second layer of hatching only appears in
      // the shadows.
      const a = Math.max(0, (amountAt(pts[i].x, pts[i].y) - floor) / (1 - floor));
      const w = full * pts[i].w * Math.pow(a, 1.3);
      widths[i] = w;
      if (w > 0.35) any = true;
    }
    if (!any) continue;

    const p = paths[mark.shade];
    p.moveTo(pts[0].x + pts[0].nx * widths[0] / 2, pts[0].y + pts[0].ny * widths[0] / 2);
    for (let i = 1; i < pts.length; i++) {
      p.lineTo(pts[i].x + pts[i].nx * widths[i] / 2, pts[i].y + pts[i].ny * widths[i] / 2);
    }
    for (let i = pts.length - 1; i >= 0; i--) {
      p.lineTo(pts[i].x - pts[i].nx * widths[i] / 2, pts[i].y - pts[i].ny * widths[i] / 2);
    }
    p.closePath();
  }

  ctx.globalCompositeOperation = 'source-over';
  ctx.globalAlpha = 1;
  ctx.fillStyle = css(o.paper);
  ctx.fillRect(0, 0, o.cw, o.ch);
  ctx.fillStyle = ctx.createPattern(grain(), 'repeat');
  ctx.fillRect(0, 0, o.cw, o.ch);

  [0.62, 0.8, 0.95].forEach((alpha, i) => {
    ctx.fillStyle = css(o.ink, alpha);
    ctx.fill(paths[i]);
  });
}

/* Each style lays its marks out once per tile size and keeps them in the
   tile's own cache. */
function style(name, seed, lay, maxWidth, layerFloor) {
  return {
    name,
    draw(ctx, o) {
      const cache = o.cache;
      if (!cache.layout || cache.layout.cw !== o.cw || cache.layout.ch !== o.ch || cache.layout.name !== name) {
        const unit = unitFor(o.cw, o.ch);
        const marks = [];
        lay(seeded(seed + o.cw * 31 + o.ch), marks, o.cw, o.ch, unit);
        cache.layout = {
          name,
          cw: o.cw,
          ch: o.ch,
          unit,
          marks,
          cols: Math.max(4, Math.round(o.cw / (unit * 0.5))),
          rows: Math.max(4, Math.round(o.ch / (unit * 0.5)))
        };
      }
      drawMarks(ctx, o, cache.layout, maxWidth, layerFloor);
    }
  };
}

const PEN = { pointEvery: 0.7, bend: 0.08, wobble: 0.08, waves: 1.3 };

export const ROOM_STYLES = [
  // Diagonal pen hatching: short-ish lines, each bent and tilted a little.
  style('Pen hatching', 101, (rand, marks, cw, ch, unit) => {
    layRows(rand, marks, cw, ch, unit, {
      ...PEN, angle: -0.75, angleJitter: 0.22, spacing: 0.62,
      lenMin: 1.8, lenMax: 5, gap: 0.9
    });
  }, 0.62, [0]),

  // Wide brush stripes across the room, wavy and uneven, heavy where each
  // stroke starts and dry where it trails off.
  style('Brush stripes', 202, (rand, marks, cw, ch, unit) => {
    layRows(rand, marks, cw, ch, unit, {
      pointEvery: 0.6, bend: 0.05, wobble: 0.22, waves: 1.8, brush: true,
      angle: 0.04, angleJitter: 0.08, spacing: 1.25, lenMin: 5, lenMax: 13, gap: 1.6
    });
  }, 1.35, [0]),

  // Crosshatching: one layer of hatching everywhere there's some shadow,
  // and a second, crossing layer only in the darker parts.
  style('Crosshatch', 303, (rand, marks, cw, ch, unit) => {
    layRows(rand, marks, cw, ch, unit, {
      ...PEN, angle: -0.8, angleJitter: 0.18, spacing: 0.72, lenMin: 2, lenMax: 6, gap: 0.8
    });
    layRows(rand, marks, cw, ch, unit, {
      ...PEN, angle: 0.75, angleJitter: 0.18, spacing: 0.72, lenMin: 2, lenMax: 6, gap: 0.8, layer: 1
    });
  }, 0.5, [0.05, 0.42]),

  // Loose sketching: short strokes of mixed length and direction.
  style('Sketch', 404, (rand, marks, cw, ch, unit) => {
    layScatter(rand, marks, cw, ch, unit, {
      pointEvery: 0.55, bend: 0.25, wobble: 0.1, waves: 1, spacing: 1.05, lenMin: 0.9, lenMax: 3.2
    });
  }, 0.55, [0.08])
];
