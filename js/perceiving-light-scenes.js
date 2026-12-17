/* The lights for Perceiving Light. Each scene grades only the person layer.

   A scene draws in the camera frame's own coordinates, not the tile's, and
   aims at the face when one has been found: `light` gives the frame size
   (W, H) and the face's center and radius (cx, cy, r). So a close-up tile
   shows the part of the light that actually falls on that part of the
   face, rather than stretching the whole lighting setup across an eye.

   The blends stay gentle on purpose. Multiply sets the color of the light,
   soft-light shifts the mood, and screen gradients add a directional key,
   each light enough that skin keeps its own tone and detail. */

export function fill(ctx, mode, style, light) {
  ctx.globalCompositeOperation = mode;
  ctx.fillStyle = style;
  ctx.fillRect(0, 0, light.W, light.H);
}

export const SCENES = [
  {
    name: 'As you are',
    meta: 'no relight',
    grade: () => {}
  },
  {
    name: 'Golden hour',
    meta: '3500K',
    grade: (ctx, light) => {
      const { cx, cy, r } = light;
      fill(ctx, 'multiply', '#ffe6c8', light);
      // Low sun from one side: warm on the near cheek, falling off across
      // the face.
      const key = ctx.createLinearGradient(cx + r * 1.6, cy - r * 0.4, cx - r * 1.2, cy + r * 0.3);
      key.addColorStop(0, 'rgba(255, 178, 92, 0.42)');
      key.addColorStop(1, 'rgba(255, 150, 70, 0)');
      fill(ctx, 'screen', key, light);
      fill(ctx, 'soft-light', 'rgba(255, 160, 80, 0.22)', light);
    }
  },
  {
    name: 'Office fluorescent',
    meta: '4100K',
    grade: (ctx, light) => {
      const { cy, r } = light;
      fill(ctx, 'multiply', '#eef3e8', light);
      fill(ctx, 'soft-light', 'rgba(150, 205, 165, 0.22)', light);
      // Flat light from overhead tubes: brighter forehead, darker chin.
      const overhead = ctx.createLinearGradient(0, cy - r * 1.6, 0, cy + r * 1.4);
      overhead.addColorStop(0, 'rgba(238, 255, 244, 0.22)');
      overhead.addColorStop(1, 'rgba(238, 255, 244, 0)');
      fill(ctx, 'screen', overhead, light);
      fill(ctx, 'source-over', 'rgba(226, 236, 222, 0.06)', light);
    }
  },
  {
    name: 'Neon club',
    meta: 'magenta + cyan',
    grade: (ctx, light) => {
      const { cx, r } = light;
      fill(ctx, 'multiply', '#d6c8ec', light);
      // Two colored lights, one on each side of the face.
      const split = ctx.createLinearGradient(cx - r * 1.5, 0, cx + r * 1.5, 0);
      split.addColorStop(0, 'rgba(255, 50, 180, 0.42)');
      split.addColorStop(0.5, 'rgba(140, 60, 220, 0)');
      split.addColorStop(1, 'rgba(40, 220, 255, 0.36)');
      fill(ctx, 'screen', split, light);
      fill(ctx, 'soft-light', 'rgba(120, 40, 200, 0.18)', light);
    }
  },
  {
    name: 'Candlelight',
    meta: '1900K',
    grade: (ctx, light) => {
      const { cx, cy, r } = light;
      fill(ctx, 'multiply', '#ffd2a0', light);
      // A flame below the chin: warm and bright low, fading upward.
      const fx = cx;
      const fy = cy + r * 1.6;
      const falloff = ctx.createRadialGradient(fx, fy, 0, fx, fy, r * 4);
      falloff.addColorStop(0, 'rgb(255, 255, 255)');
      falloff.addColorStop(0.45, 'rgb(255, 228, 196)');
      falloff.addColorStop(1, 'rgb(110, 60, 28)');
      fill(ctx, 'multiply', falloff, light);
      const flame = ctx.createRadialGradient(fx, fy, 0, fx, fy, r * 2.2);
      flame.addColorStop(0, 'rgba(255, 160, 60, 0.3)');
      flame.addColorStop(1, 'rgba(255, 160, 60, 0)');
      fill(ctx, 'screen', flame, light);
    }
  },
  {
    name: 'Overcast',
    meta: '6500K',
    grade: (ctx, light) => {
      fill(ctx, 'multiply', '#e8eef4', light);
      fill(ctx, 'soft-light', 'rgba(120, 142, 170, 0.24)', light);
      fill(ctx, 'source-over', 'rgba(222, 230, 240, 0.07)', light);
    }
  }
];
