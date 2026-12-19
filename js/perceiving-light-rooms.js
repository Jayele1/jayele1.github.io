/* The four room styles of Perceiving Light. Each one repaints only the
   room: the person is cut out by the mask and laid back on top, untouched,
   after the room is drawn. Every style works from two colors, the tile's
   backdrop ("paper") and a deep or pale shade of a second hue ("ink"). */

// One small shared canvas reads the room's brightness, one value per cell,
// for the two styles drawn as marks (dots and lines).
const cellCanvas = document.createElement('canvas');
const cellCtx = cellCanvas.getContext('2d', { willReadFrequently: true });

function css(rgb) {
  return `rgb(${Math.round(rgb[0])}, ${Math.round(rgb[1])}, ${Math.round(rgb[2])})`;
}

function fill(ctx, mode, style, w, h) {
  ctx.globalCompositeOperation = mode;
  ctx.fillStyle = style;
  ctx.fillRect(0, 0, w, h);
}

/* Brightness of the room in a grid of cells, 0 (dark) to 1 (light).
   drawRoom draws the camera crop into a canvas of the size it's given. */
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

// A mark grid sized to the tile's own pixels, not the zoom, so dots and
// lines stay the same crisp size in every tile.
function cellSize(cw, ch) {
  return Math.max(7, Math.round(Math.min(cw, ch) / 30));
}

function duotone(ctx, o) {
  // The room's brightness, with its contrast pushed, mapped from the deep
  // color to the light one, like a two-color print. It's worked out at a
  // third of the tile's size and scaled up, which also softens it.
  const light = o.inkIsLight ? o.ink : o.paper;
  const deep = o.inkIsLight ? o.paper : o.ink;
  const cols = Math.max(1, Math.ceil(o.cw / 3));
  const rows = Math.max(1, Math.ceil(o.ch / 3));
  const lum = readCells(o.drawRoomInto, cols, rows);
  const image = cellCtx.createImageData(cols, rows);
  const px = image.data;
  for (let i = 0; i < lum.length; i++) {
    const x = Math.min(1, Math.max(0, (lum[i] - 0.15) / 0.7));
    const t = x * x * (3 - 2 * x);
    px[i * 4] = deep[0] + (light[0] - deep[0]) * t;
    px[i * 4 + 1] = deep[1] + (light[1] - deep[1]) * t;
    px[i * 4 + 2] = deep[2] + (light[2] - deep[2]) * t;
    px[i * 4 + 3] = 255;
  }
  cellCtx.putImageData(image, 0, 0);
  ctx.globalCompositeOperation = 'source-over';
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(cellCanvas, 0, 0, cols, rows, 0, 0, o.cw, o.ch);
}

function halftone(ctx, o) {
  const cell = cellSize(o.cw, o.ch);
  const cols = Math.ceil(o.cw / cell) + 1;
  const rows = Math.ceil(o.ch / cell) + 1;
  const lum = readCells(o.drawRoomInto, cols, rows);

  fill(ctx, 'source-over', css(o.paper), o.cw, o.ch);
  ctx.fillStyle = css(o.ink);
  ctx.beginPath();
  for (let r = 0; r < rows; r++) {
    // Every other row is shifted half a cell, as in printed halftone.
    const shift = r % 2 ? cell / 2 : 0;
    for (let c = 0; c < cols; c++) {
      // Dark ink marks the room's shadows; pale ink on a deep backdrop
      // marks its lights instead, so the picture never reads inverted.
      const amount = o.inkIsLight ? lum[r * cols + c] : 1 - lum[r * cols + c];
      const radius = cell * 0.62 * Math.sqrt(amount);
      if (radius < 0.6) continue;
      const x = c * cell + shift;
      const y = r * cell;
      ctx.moveTo(x + radius, y);
      ctx.arc(x, y, radius, 0, Math.PI * 2);
    }
  }
  ctx.fill();
}

function stripes(ctx, o) {
  const cell = cellSize(o.cw, o.ch);
  const step = Math.max(3, Math.round(cell / 2));
  const cols = Math.ceil(o.cw / step);
  const rows = Math.ceil(o.ch / cell);
  const lum = readCells(o.drawRoomInto, cols, rows);

  fill(ctx, 'source-over', css(o.paper), o.cw, o.ch);
  ctx.fillStyle = css(o.ink);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      // Darker parts of the room get thicker lines, like an engraving
      // (lighter parts, when the ink is pale).
      const amount = o.inkIsLight ? lum[r * cols + c] : 1 - lum[r * cols + c];
      const thick = cell * 0.92 * amount;
      if (thick < 0.5) continue;
      ctx.fillRect(c * step, r * cell + (cell - thick) / 2, step + 0.5, thick);
    }
  }
}

function gradient(ctx, o) {
  // A soft sweep from the paper to the ink's hue, with only a faint trace
  // of the room's light and shadow left in it.
  const g = ctx.createLinearGradient(0, 0, o.cw, o.ch);
  g.addColorStop(0, css(o.paper));
  g.addColorStop(1, css(o.partner));
  fill(ctx, 'source-over', g, o.cw, o.ch);
  ctx.globalAlpha = 0.16;
  ctx.globalCompositeOperation = 'luminosity';
  o.drawRoomInto(ctx, o.cw, o.ch);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
}

// The tile order: the live tile is the two-color print, and each zoom
// after it adds the next style.
export const ROOM_STYLES = [
  { name: 'Duotone', draw: duotone },
  { name: 'Halftone', draw: halftone },
  { name: 'Stripes', draw: stripes },
  { name: 'Gradient', draw: gradient }
];
