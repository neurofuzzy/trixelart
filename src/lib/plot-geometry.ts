import { SIDE } from "@/lib/grid-math";
import { flattenRoundedRing, stepRegionGeometry } from "@/lib/round-corners";
import {
  PLOT_SAGITTA,
  type ClipperApi,
  type PlotPoly,
} from "@/lib/clipper-offset";

/**
 * The plotter's polygon layer: regions as closed polylines, their boundaries
 * welded into the longest possible strokes, and concentric fills inside them.
 *
 * The rest of the plotter export works in `RawSeg` space — a family, which line
 * of it, and an interval along that line (`region-outline.ts`). That
 * representation is what makes joining a one-dimensional interval union, and it
 * is exactly why it cannot express a rounded corner: an arc is not a run along a
 * lattice line. This module is the alternative representation the export
 * switches to when there is rounding to honour or a contour fill to draw.
 *
 * Everything here is in **world units**, before the display rotation.
 *
 * Pure: no DOM, no React.
 */

/** One resolved colour's area: its outer boundaries and its holes, flattened. */
export interface PlotRegion {
  /** Resolved hex. Only used to look the region's tone up — the pen has one
   *  colour, so this never reaches the file. */
  fill: string;
  /** Closed rings, no repeated final point. Outer boundaries and holes are not
   *  distinguished; the winding tells them apart and Clipper reads it. */
  rings: PlotPoly[];
}

/**
 * Every region of the artwork as flattened closed rings, rounded by `radius`.
 *
 * Shares `stepRegionGeometry` with the canvas and both SVG exporters, so the
 * plot's idea of where a region begins is the same one the screen shows, down to
 * the clamped radius at every corner. `radius` is the 0–1 slider fraction.
 *
 * The `painted` map handed in should **not** have had `NO_PRINT` stripped from
 * it. Markers never draw — `decodeColor` rejects them and every consumer here
 * skips them for free — but `boundaryVertexDegrees` deliberately admits them,
 * and that is the whole mechanism by which a marker forces a corner to stay
 * sharp. Filtering them out earlier would silently round the corners the artist
 * had kinked.
 */
export function regionPolys(
  painted: Record<string, string>,
  radius: number,
): PlotRegion[] {
  return stepRegionGeometry(painted, radius).map(({ fill, rings }) => ({
    fill,
    rings: rings
      .map((ring) => flattenRoundedRing(ring, PLOT_SAGITTA))
      .filter((ring) => ring.length >= 3),
  }));
}

/**
 * Two ring vertices this close are the same point.
 *
 * The same order as `JOIN_TOL`, and for the same reason: neighbouring regions
 * derive a shared boundary from identical geometry but by opposite traversals,
 * so their coordinates agree to floating-point noise rather than bitwise.
 */
const WELD_EPS = 1e-4 * SIDE;

/**
 * Snaps near-coincident points onto shared identities.
 *
 * Bucketed on a `WELD_EPS` grid and probed over the 3×3 neighbourhood, because
 * a pair straddling a bucket boundary is otherwise the one case a hash misses —
 * the same failure mode `joinRuns` avoids by sweeping sorted `u` instead of
 * hashing a rounded key.
 */
class PointWeld {
  readonly pts: [number, number][] = [];
  private readonly buckets = new Map<string, number[]>();

  id(x: number, y: number): number {
    const bx = Math.floor(x / WELD_EPS);
    const by = Math.floor(y / WELD_EPS);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const list = this.buckets.get(`${bx + dx},${by + dy}`);
        if (!list) continue;
        for (const i of list) {
          const p = this.pts[i];
          if (
            Math.abs(p[0] - x) <= WELD_EPS &&
            Math.abs(p[1] - y) <= WELD_EPS
          ) {
            return i;
          }
        }
      }
    }
    const id = this.pts.length;
    this.pts.push([x, y]);
    const key = `${bx},${by}`;
    const list = this.buckets.get(key);
    if (list) list.push(id);
    else this.buckets.set(key, [id]);
    return id;
  }
}

/**
 * Every region boundary, drawn once, chained into the longest runs available.
 *
 * This is the polygon path's answer to `joinRuns`, and it has to do two jobs the
 * interval union did for free. **Overdraw**: two regions sharing a boundary each
 * carry it in their own ring, so the same stretch arrives twice and one copy has
 * to go — a retraced line is doubled ink and wasted time. **Joining**: the
 * segments have to be welded back into strokes.
 *
 * It also does strictly better than the union it replaces. `joinRuns` can only
 * merge runs that lie on the *same lattice line*, so a stroke stops dead at
 * every change of direction; chaining on welded vertices lets a stroke turn a
 * corner and follow a whole contour in one pen-down. The walk is `trails`.
 */
export function boundaryStrokes(regions: PlotRegion[]): PlotPoly[] {
  const weld = new PointWeld();
  const seen = new Set<string>();
  const edges: [number, number][] = [];

  for (const region of regions) {
    for (const ring of region.rings) {
      const ids = ring.map(([x, y]) => weld.id(x, y));
      for (let i = 0; i < ids.length; i++) {
        const a = ids[i];
        const b = ids[(i + 1) % ids.length];
        if (a === b) continue; // welded away to nothing
        const key = a < b ? `${a}|${b}` : `${b}|${a}`;
        if (seen.has(key)) continue;
        seen.add(key);
        edges.push([a, b]);
      }
    }
  }
  return trails(weld, edges);
}

/**
 * Every region boundary, drawn once, **in a colour**: the darker of the two
 * regions it separates, or the region's own colour where it is the artwork's
 * outer edge and has no second side. Chained into strokes one colour at a time,
 * so each colour's borders join only with each other — they go on that
 * colour's pen.
 *
 * The same welding as `boundaryStrokes`, and it works for the same reason:
 * neighbouring regions carry a shared boundary in both their rings — the same
 * points, reversed, rounded corners included — so a welded edge seen twice is
 * a seam, and the two regions that brought it are its two sides. The one place
 * that can fail is a rounded run through a degree-4 junction, where the two
 * rings flatten the arc differently (see `docs/exports.md`): each side then
 * reads as an outer edge and the stretch is drawn once in each colour.
 *
 * `darker(a, b)` picks the colour a seam is drawn in.
 */
export function colorBorderStrokes(
  regions: PlotRegion[],
  darker: (a: string, b: string) => string,
): Map<string, PlotPoly[]> {
  const weld = new PointWeld();
  const sides = new Map<string, { a: number; b: number; fills: string[] }>();

  for (const region of regions) {
    for (const ring of region.rings) {
      const ids = ring.map(([x, y]) => weld.id(x, y));
      for (let i = 0; i < ids.length; i++) {
        const a = ids[i];
        const b = ids[(i + 1) % ids.length];
        if (a === b) continue;
        const key = a < b ? `${a}|${b}` : `${b}|${a}`;
        const edge = sides.get(key);
        if (edge) {
          if (!edge.fills.includes(region.fill)) edge.fills.push(region.fill);
        } else sides.set(key, { a, b, fills: [region.fill] });
      }
    }
  }

  const byColor = new Map<string, [number, number][]>();
  for (const { a, b, fills } of sides.values()) {
    const color = fills.length > 1 ? darker(fills[0], fills[1]) : fills[0];
    const list = byColor.get(color);
    if (list) list.push([a, b]);
    else byColor.set(color, [[a, b]]);
  }

  const out = new Map<string, PlotPoly[]>();
  for (const [color, edges] of byColor) out.set(color, trails(weld, edges));
  return out;
}

/**
 * Walks a set of welded edges into as few trails as it can.
 *
 * Trails are started at odd-degree vertices first. Those are the ones that
 * cannot sit in the middle of a trail, so consuming them first keeps the export
 * from stranding them as short leftovers once the loops around them are gone.
 * At a junction the walk prefers the smallest turn, so it runs *through* a
 * crossing rather than hairpinning out of it.
 */
function trails(weld: PointWeld, edges: [number, number][]): PlotPoly[] {
  if (edges.length === 0) return [];

  const n = weld.pts.length;
  const adj: number[][] = Array.from({ length: n }, () => []);
  const deg = new Array<number>(n).fill(0);
  for (let e = 0; e < edges.length; e++) {
    const [a, b] = edges[e];
    adj[a].push(e);
    adj[b].push(e);
    deg[a]++;
    deg[b]++;
  }
  const used = new Array<boolean>(edges.length).fill(false);
  const other = (e: number, from: number) =>
    edges[e][0] === from ? edges[e][1] : edges[e][0];

  /** The unused edge at `cur` that continues most nearly straight on. */
  const pickNext = (cur: number, prev: number): number => {
    let best = -1;
    let bestTurn = Infinity;
    const p = weld.pts[cur];
    const ix = prev < 0 ? 0 : p[0] - weld.pts[prev][0];
    const iy = prev < 0 ? 0 : p[1] - weld.pts[prev][1];
    for (const e of adj[cur]) {
      if (used[e]) continue;
      if (prev < 0) return e;
      const q = weld.pts[other(e, cur)];
      const ox = q[0] - p[0];
      const oy = q[1] - p[1];
      const turn = Math.abs(Math.atan2(ix * oy - iy * ox, ix * ox + iy * oy));
      if (turn < bestTurn) {
        bestTurn = turn;
        best = e;
      }
    }
    return best;
  };

  const out: PlotPoly[] = [];
  const walk = (start: number) => {
    while (deg[start] > 0) {
      const trail = [start];
      let cur = start;
      let prev = -1;
      for (;;) {
        const e = pickNext(cur, prev);
        if (e < 0) break;
        used[e] = true;
        deg[cur]--;
        const next = other(e, cur);
        deg[next]--;
        trail.push(next);
        prev = cur;
        cur = next;
      }
      if (trail.length >= 2) out.push(trail.map((i) => weld.pts[i]));
    }
  };

  for (let i = 0; i < n; i++) if (deg[i] % 2 === 1) walk(i);
  for (let i = 0; i < n; i++) if (deg[i] > 0) walk(i);

  return out;
}

/**
 * Hard ceiling on the contours drawn inside one region, whatever its size.
 * The loop's real stop condition is the offset coming back empty; this only
 * exists so a pathological spacing cannot stall the export.
 */
const MAX_CONTOURS = 4000;

/**
 * A region filled with concentric insets of its own boundary.
 *
 * Tone comes out the same way it does for the hatch: `spacing` is the
 * perpendicular distance between adjacent lines, so a given density lays down
 * the same length of ink per unit area whichever fill style is chosen, and the
 * whole lightness-to-density ladder carries over untouched.
 *
 * **Starts at one spacing in, not at zero.** The region's own boundary is
 * already being drawn as an outline, so beginning the stack at the boundary
 * itself would retrace it — this is where the no-overdraw guarantee comes from
 * on this path, and it costs nothing to get right.
 *
 * Every inset is taken from the *original* rings rather than from the previous
 * inset. Chaining them would compound both the integer rounding and Clipper's
 * arc approximation once per ring, and a hundred rings in that is a visible
 * drift; offsetting from the source is also what lets a region that has pinched
 * into three pieces keep insetting all three correctly.
 */
export function contourFill(
  rings: PlotPoly[],
  spacing: number,
  api: ClipperApi,
): PlotPoly[] {
  if (!(spacing > 0) || rings.length === 0) return [];

  // The furthest any point can be from the boundary is half the shorter side of
  // the bounding box, so this many insets always exhausts the region. It is a
  // guard, not the stop condition.
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const ring of rings) {
    for (const [x, y] of ring) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  if (!Number.isFinite(minX)) return [];
  const reach = Math.min(maxX - minX, maxY - minY) / 2;
  const limit = Math.min(MAX_CONTOURS, Math.ceil(reach / spacing) + 2);

  const out: PlotPoly[] = [];
  for (let k = 1; k <= limit; k++) {
    const inset = api.offset(rings, -k * spacing);
    if (inset.length === 0) break;
    out.push(...inset);
  }
  return out;
}

/** A closed ring as a stroke: the first point repeated so the pen returns to
 *  where it started. The SVG emitter writes `M`/`L` only, and a repeated point
 *  closes the loop without teaching it about `Z`. */
export function closeRing(ring: PlotPoly): PlotPoly {
  if (ring.length < 2) return ring;
  const first = ring[0];
  const last = ring[ring.length - 1];
  if (first[0] === last[0] && first[1] === last[1]) return ring;
  return [...ring, [first[0], first[1]]];
}

/** Twice the signed area of a ring (shoelace). */
function ringArea2(ring: PlotPoly): number {
  let a = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x0, y0] = ring[i];
    const [x1, y1] = ring[(i + 1) % ring.length];
    a += x0 * y1 - x1 * y0;
  }
  return a;
}

/** True when `pt` is inside `ring` (even-odd). */
export function pointInRing(pt: [number, number], ring: PlotPoly): boolean {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > pt[1] !== yj > pt[1]) {
      const x = ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi;
      if (pt[0] < x) c = !c;
    }
  }
  return c;
}

/** No corner turns the other way. Straight runs and the many shallow
 *  corners of a flattened arc do not count against it. */
function isConvexRing(ring: PlotPoly): boolean {
  const n = ring.length;
  let sign = 0;
  for (let i = 0; i < n; i++) {
    const [ax, ay] = ring[(i + n - 1) % n];
    const [bx, by] = ring[i];
    const [cx, cy] = ring[(i + 1) % n];
    const ux = bx - ax;
    const uy = by - ay;
    const vx = cx - bx;
    const vy = cy - by;
    const cross = ux * vy - uy * vx;
    if (Math.abs(cross) <= 1e-6 * Math.hypot(ux, uy) * Math.hypot(vx, vy)) {
      continue;
    }
    const s = Math.sign(cross);
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

/**
 * A region's rings split by shape: `convex` holds each convex outer boundary
 * with no hole in it, `concave` every other shape — an outer boundary with a
 * notch, or with holes, together with those holes.
 *
 * **The contour fill is only for the first.** An inset of a convex shape is the
 * same shape smaller, all the way to its centre, and spirals cleanly. A notch
 * rounds off as the shape insets, so the ring changes shape from one inset to
 * the next, and the arms either side of it thin out and collapse long before
 * the middle does, leaving an unfilled slot down each. A hole does the same
 * from the inside. Those shapes are hatched instead (see the contour branch in
 * `buildPlotterPlot`).
 */
export function splitConvexShapes(rings: PlotPoly[]): {
  convex: PlotPoly[];
  concave: PlotPoly[];
} {
  const convex: PlotPoly[] = [];
  const concave: PlotPoly[] = [];
  for (const shape of regionShapes(rings)) {
    if (shape.length === 1 && isConvexRing(shape[0])) convex.push(shape[0]);
    else concave.push(...shape);
  }
  return { convex, concave };
}

/**
 * A region's rings grouped by shape: each entry is one outer boundary followed
 * by the holes in it. Outer boundaries wind the way the largest ring does,
 * holes the other way, and a hole belongs to the smallest outer boundary
 * around it — so an island inside a hole is a shape of its own.
 */
export function regionShapes(rings: PlotPoly[]): PlotPoly[][] {
  if (rings.length === 0) return [];
  let largest = rings[0];
  for (const r of rings) {
    if (Math.abs(ringArea2(r)) > Math.abs(ringArea2(largest))) largest = r;
  }
  const outerSign = Math.sign(ringArea2(largest));
  const outers = rings.filter((r) => Math.sign(ringArea2(r)) === outerSign);
  const holes = rings.filter((r) => Math.sign(ringArea2(r)) !== outerSign);
  const holesOf = new Map<PlotPoly, PlotPoly[]>();
  for (const h of holes) {
    let owner: PlotPoly | null = null;
    for (const o of outers) {
      if (
        pointInRing(h[0], o) &&
        (!owner || Math.abs(ringArea2(o)) < Math.abs(ringArea2(owner)))
      ) {
        owner = o;
      }
    }
    if (owner) holesOf.set(owner, [...(holesOf.get(owner) ?? []), h]);
  }
  return outers.map((o) => [o, ...(holesOf.get(o) ?? [])]);
}

/** Where a path crosses a ring: along the path, and along the ring. */
interface RingCrossing {
  /** Segment index plus the fraction along it. */
  at: number;
  ring: number;
  /** Distance round the ring from its first vertex. */
  s: number;
  pt: [number, number];
}

/**
 * `paths` trimmed to the region `rings` bound, **without cutting them**: where
 * a path leaves the region and comes back, it runs along the boundary instead,
 * the shorter way round, from where it left to where it re-enters. Each path
 * stays one stroke, so trimming costs no pen lifts, and the parts of it
 * outside the region are dropped from its ends. A closed path that crosses the
 * boundary is opened at one of its vertices outside, so it too comes back as
 * one stroke.
 *
 * Built for the reaction fill, which grows its pattern past each shape's
 * outline and trims it back: there a stripe end just outside is a U-turn, and
 * its connector closes the stripe off along the edge, one stripe-width long.
 * Exiting and re-entering are always through the same ring: the outside of a
 * region is outside its outer ring or inside one hole, never both.
 */
export function trimAlongBoundary(
  paths: PlotPoly[],
  rings: PlotPoly[],
): PlotPoly[] {
  const inRegion = (pt: [number, number]) => {
    let inside = false;
    for (const ring of rings) if (pointInRing(pt, ring)) inside = !inside;
    return inside;
  };
  // Cumulative length round each ring, and its bounds for a quick reject.
  const cum = rings.map((ring) => {
    const out = [0];
    for (let k = 0; k < ring.length; k++) {
      const [ax, ay] = ring[k];
      const [bx, by] = ring[(k + 1) % ring.length];
      out.push(out[k] + Math.hypot(bx - ax, by - ay));
    }
    return out;
  });
  const boxes = rings.map((ring) => {
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const [x, y] of ring) {
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x);
      y1 = Math.max(y1, y);
    }
    return [x0, y0, x1, y1];
  });

  /** The boundary from one crossing to the next, shorter way round, not
   *  including either end. */
  const skirt = (from: RingCrossing, to: RingCrossing): PlotPoly => {
    const ring = rings[from.ring];
    const c = cum[from.ring];
    const total = c[ring.length];
    const forward = (((to.s - from.s) % total) + total) % total;
    const out: PlotPoly = [];
    if (forward <= total - forward) {
      // Vertices after `from`, round to the one before `to`.
      let k = edgeOf(c, from.s) + 1;
      for (let guard = 0; guard <= ring.length; guard++, k++) {
        const v = k % ring.length;
        const along = (((c[v] - from.s) % total) + total) % total;
        if (along >= forward) break;
        out.push(ring[v]);
      }
    } else {
      let k = edgeOf(c, from.s);
      for (let guard = 0; guard <= ring.length; guard++, k--) {
        const v = ((k % ring.length) + ring.length) % ring.length;
        const back = (((from.s - c[v]) % total) + total) % total;
        if (back >= total - forward) break;
        out.push(ring[v]);
      }
    }
    return out;
  };

  const out: PlotPoly[] = [];
  for (let path of paths) {
    if (path.length < 2) continue;
    // A closed path is opened at a vertex outside, so its pieces are one.
    const first = path[0];
    const last = path[path.length - 1];
    if (path.length > 3 && first[0] === last[0] && first[1] === last[1]) {
      const open = path.slice(0, -1);
      const k = open.findIndex((p) => !inRegion(p));
      if (k > 0) path = [...open.slice(k), ...open.slice(0, k), open[k]];
    }

    const crossings: RingCrossing[] = [];
    for (let j = 0; j + 1 < path.length; j++) {
      const [px, py] = path[j];
      const [qx, qy] = path[j + 1];
      const sx0 = Math.min(px, qx);
      const sx1 = Math.max(px, qx);
      const sy0 = Math.min(py, qy);
      const sy1 = Math.max(py, qy);
      for (let r = 0; r < rings.length; r++) {
        const [bx0, by0, bx1, by1] = boxes[r];
        if (sx1 < bx0 || sx0 > bx1 || sy1 < by0 || sy0 > by1) continue;
        const ring = rings[r];
        for (let k = 0; k < ring.length; k++) {
          const [ax, ay] = ring[k];
          const [bx, by] = ring[(k + 1) % ring.length];
          const dx = qx - px;
          const dy = qy - py;
          const ex = bx - ax;
          const ey = by - ay;
          const den = dx * ey - dy * ex;
          if (den === 0) continue;
          const t = ((ax - px) * ey - (ay - py) * ex) / den;
          const u = ((ax - px) * dy - (ay - py) * dx) / den;
          // Half-open on the ring edge, so a vertex is crossed once.
          if (t < 0 || t > 1 || u < 0 || u >= 1) continue;
          crossings.push({
            at: j + t,
            ring: r,
            s: cum[r][k] + u * (cum[r][k + 1] - cum[r][k]),
            pt: [px + t * dx, py + t * dy],
          });
        }
      }
    }
    crossings.sort((a, b) => a.at - b.at);

    let inside = inRegion(path[0]);
    let cur: PlotPoly = inside ? [path[0]] : [];
    let exit: RingCrossing | null = null;
    let next = 0;
    for (let j = 0; j + 1 < path.length; j++) {
      while (next < crossings.length && crossings[next].at < j + 1) {
        const c = crossings[next++];
        if (inside) {
          cur.push(c.pt);
          exit = c;
        } else if (exit && exit.ring === c.ring) {
          cur.push(...skirt(exit, c), c.pt);
          exit = null;
        } else {
          if (cur.length >= 2) out.push(cur);
          cur = [c.pt];
          exit = null;
        }
        inside = !inside;
      }
      if (inside) cur.push(path[j + 1]);
    }
    if (cur.length >= 2) out.push(cur);
  }
  return out;
}

/** The ring edge a distance round the ring falls on. */
function edgeOf(cum: number[], s: number): number {
  let lo = 0;
  let hi = cum.length - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (cum[mid] <= s) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}
