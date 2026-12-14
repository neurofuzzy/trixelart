/**
 * Seeded randomness for the reaction fill. A fill must come out the same
 * every time it is rebuilt, so the preview, the file and the plot agree. It
 * should also keep a shape's pattern when other parts of the artwork change,
 * so seeds are keyed on the shape's own geometry.
 */

import type { PlotPoly } from "./clipper-offset";

/** FNV-1a over the rings' coordinates, to a thousandth of a world unit. */
export function ringsSeed(rings: PlotPoly[]): number {
  let h = 2166136261;
  for (const ring of rings) {
    for (const [x, y] of ring) {
      h = Math.imul(h ^ Math.round(x * 1000), 16777619);
      h = Math.imul(h ^ Math.round(y * 1000), 16777619);
    }
  }
  return h >>> 0;
}

/** A shape's seed with the user's pattern number mixed in. */
export function shapeSeed(rings: PlotPoly[], pattern: number): number {
  return (ringsSeed(rings) ^ Math.imul(pattern | 0, 0x9e3779b1)) >>> 0;
}

/** Mulberry32: uniform in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
