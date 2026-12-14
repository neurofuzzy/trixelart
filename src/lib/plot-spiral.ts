import type { PlotPoly } from "@/lib/clipper-offset";

/**
 * Nested fill rings turned into spirals, so a fill has no seam.
 *
 * A concentric fill — the contour fill, or linked hatch welding a hexagon's
 * six wedges into rings — is a stack of closed loops, and a pen landing or
 * lifting leaves a blot. A closed loop lands and lifts at the same point, and
 * the travel ordering then starts every ring at the vertex nearest the pen,
 * which for nested rings is the same corner every time: the blots line up into
 * a ray from the centre.
 *
 * Stepping in from one ring to the next only moves the problem, since the steps
 * line up the same way. A **true spiral** has no step: over each lap the pen
 * drifts inward by one spacing, a little along every edge, arriving on the next
 * ring's start without ever turning in. One landing at the outside, one lift at
 * the centre, nothing between. Adjacent laps stay one spacing apart all the way
 * round; an edge runs off parallel by one spacing over a whole lap, which is
 * far below what a pen can show.
 *
 * It needs rings that are **the same shape**, vertex for vertex, so a point on
 * one has a partner on the next: an inset of a convex shape, which is what a
 * hexagon, a triangle or a rhombus of a trixel fill insets to. Where the shape
 * changes from one ring to the next — a region losing an arm, or pinching into
 * two — there is no partner to drift toward and the chain ends there. Rings no
 * chain takes are kept as rings, with their **starts staggered** round the
 * perimeter by the golden fraction, so the blots they leave scatter rather than
 * line up. The caller must then not let travel ordering re-cut them.
 *
 * Pure: no DOM, no React. World units.
 */

/** Golden fraction: successive multiples spread round a ring as evenly as
 *  any sequence can, without ever coming back to the same place. */
const GOLDEN = 0.6180339887498949;

/**
 * How far a vertex may sit from its partner on the next ring, in spacings.
 * An inset moves a corner of interior angle θ by spacing / sin(θ/2): 1.15 at
 * a hexagon's 120°, 2 at a triangle's 60°, 3.9 at 30°. Beyond that the two
 * rings are not one shape inset.
 */
const MAX_CORNER_SHIFT = 5;

interface Ring {
  /** Open: no repeated closing point. */
  pts: PlotPoly;
  area: number;
  perim: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

const dist = (a: [number, number], b: [number, number]) =>
  Math.hypot(a[0] - b[0], a[1] - b[1]);

/** Exactly the exporter's own test (`orderForTravel`): a ring repeats its
 *  first point. */
const isClosedPoly = (p: PlotPoly) =>
  p.length >= 4 &&
  p[0][0] === p[p.length - 1][0] &&
  p[0][1] === p[p.length - 1][1];

/** Drop repeated points and points on a straight run, so two rings of one
 *  shape have the same vertex count however their edges were stitched. */
function simplify(ring: PlotPoly): PlotPoly {
  let pts = ring.filter((p, i) => dist(p, ring[(i + 1) % ring.length]) > 1e-9);
  let changed = true;
  while (changed && pts.length > 3) {
    changed = false;
    const keep: PlotPoly = [];
    for (let i = 0; i < pts.length; i++) {
      const u = pts[(i + pts.length - 1) % pts.length];
      const v = pts[i];
      const w = pts[(i + 1) % pts.length];
      const ax = v[0] - u[0];
      const ay = v[1] - u[1];
      const bx = w[0] - v[0];
      const by = w[1] - v[1];
      const cross = ax * by - ay * bx;
      const dot = ax * bx + ay * by;
      const len = Math.hypot(ax, ay) * Math.hypot(bx, by);
      if (dot > 0 && Math.abs(cross) <= 1e-7 * len) {
        changed = true;
        continue;
      }
      keep.push(v);
    }
    pts = keep;
  }
  return pts;
}

function signedArea(pts: PlotPoly): number {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const q = pts[(i + 1) % pts.length];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a / 2;
}

function perimeter(pts: PlotPoly): number {
  let d = 0;
  for (let i = 0; i < pts.length; i++)
    d += dist(pts[i], pts[(i + 1) % pts.length]);
  return d;
}

function inside(pt: [number, number], pts: PlotPoly): boolean {
  let c = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    if (yi > pt[1] !== yj > pt[1]) {
      const x = ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi;
      if (pt[0] < x) c = !c;
    }
  }
  return c;
}

function makeRing(pts: PlotPoly): Ring {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of pts) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return {
    pts,
    area: signedArea(pts),
    perim: perimeter(pts),
    minX,
    minY,
    maxX,
    maxY,
  };
}

/**
 * `inner` re-ordered so vertex i partners vertex i of `outer`: same winding,
 * then the cyclic shift that puts partners closest. Null when the two are not
 * one shape inset — the partners must all sit within a few spacings.
 */
function partner(
  outer: PlotPoly,
  outerArea: number,
  inner: Ring,
): PlotPoly | null {
  const n = outer.length;
  if (inner.pts.length !== n) return null;
  const pts =
    Math.sign(inner.area) === Math.sign(outerArea)
      ? inner.pts
      : [...inner.pts].reverse();
  let best = -1;
  let bestCost = Infinity;
  for (let s = 0; s < n; s++) {
    let cost = 0;
    for (let i = 0; i < n; i++) {
      const d = dist(outer[i], pts[(i + s) % n]);
      cost += d * d;
    }
    if (cost < bestCost) {
      bestCost = cost;
      best = s;
    }
  }
  const aligned = pts.map((_, i) => pts[(i + best) % n]);
  // The spacing the two rings imply: the area between them over their mean
  // perimeter.
  const spacing =
    (Math.abs(outerArea) - Math.abs(inner.area)) /
    ((perimeter(outer) + inner.perim) / 2);
  if (!(spacing > 0)) return null;
  for (let i = 0; i < n; i++) {
    if (dist(outer[i], aligned[i]) > MAX_CORNER_SHIFT * spacing) return null;
  }
  return aligned;
}

/**
 * How far past `inner`, in ring steps, its shape collapses: to the centre
 * point for a hexagon or a triangle, to the middle line for a rhombus. The
 * fill's rings stop where the next inset comes back empty, so the space inside
 * the last ring was never drawn — a dot of paper at the heart of a hexagon, a
 * slot down a rhombus. A spiral that stops at the last ring leaves it open; one
 * that runs on to this depth closes it.
 *
 * Each vertex moves in a straight line, `inner + u·(inner − prev)`, as it does
 * for an inset of a straight-edged shape, so the area is quadratic in `u` and
 * its first zero is where the shape goes flat. An edge shrinking to nothing
 * before then — a shape losing a side — stops it there instead. Null when
 * neither happens within two steps, which is not an inset collapsing.
 */
function collapseDepth(inner: PlotPoly, prev: PlotPoly): number | null {
  const ring = (u: number): PlotPoly =>
    inner.map((p, i) => [
      p[0] + u * (p[0] - prev[i][0]),
      p[1] + u * (p[1] - prev[i][1]),
    ]);
  const a0 = signedArea(inner);
  const ah = signedArea(ring(0.5));
  const a1 = signedArea(ring(1));
  // A(u) = a0 + b·u + c·u², from three samples.
  const c = 2 * (a1 - 2 * ah + a0);
  const b = a1 - a0 - c;
  const roots: number[] = [];
  if (Math.abs(c) < 1e-12 * Math.abs(a0)) {
    if (b !== 0) roots.push(-a0 / b);
  } else {
    // A shape that shrinks without changing its proportions — a triangle, a
    // rhombus, a regular hexagon: anything with an incircle — collapses to a
    // point, and its area touches zero as a *double* root. Rounding in the
    // rings (Clipper works on integers) can push the discriminant just below
    // zero and lose the root altogether, so a near-zero one counts as zero.
    let disc = b * b - 4 * c * a0;
    if (disc < 0 && -disc <= 1e-3 * b * b) disc = 0;
    if (disc >= 0) {
      const sq = Math.sqrt(disc);
      roots.push((-b - sq) / (2 * c), (-b + sq) / (2 * c));
    }
  }
  const n = inner.length;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const ex = inner[j][0] - inner[i][0];
    const ey = inner[j][1] - inner[i][1];
    const dx = inner[j][0] - prev[j][0] - (inner[i][0] - prev[i][0]);
    const dy = inner[j][1] - prev[j][1] - (inner[i][1] - prev[i][1]);
    const el = Math.hypot(ex, ey);
    const dl = Math.hypot(dx, dy);
    if (dl === 0 || el === 0) continue;
    // Loose: the rings are rounded, and an edge that is merely shrinking
    // must not be taken for one rotating.
    const parallel = Math.abs(ex * dy - ey * dx) <= 1e-3 * el * dl;
    if (parallel && ex * dx + ey * dy < 0) roots.push(el / dl);
  }
  const u = Math.min(...roots.filter((r) => r > 1e-9));
  return Number.isFinite(u) && u <= 2 ? u : null;
}

/**
 * One chain of aligned rings, outermost first, as one open stroke: a single
 * spiral in, or — when it can reach the centre — a **double spiral**, in on one
 * arm and back out on another wound between the laps of the first.
 *
 * A ring's position is its index; positions between rings interpolate
 * partners, positions past the ends extrapolate. Spacing is exactly one step
 * between neighbouring lines, which is what the fill's tone *is*. (Fixing the
 * count at one lap per ring stretched the spacing once the spiral ran on to the
 * centre, and drew contour fills 2-4% light.) The run is from `outerReach`
 * steps outside the outer ring to where the shape collapses (`toCentre`), or
 * to the inner ring when more of the fill lies inside it.
 *
 * **Start on the boundary, or leave a wedge.** A spiral drifts in a whole step
 * over its first lap, so the band between the boundary and the outermost line
 * is whatever it started at plus up to a step more. Started half a step
 * outside a contour's outer ring (which sits a whole step in), that band grew
 * from a half step to a step and a half: a white wedge where it was widest,
 * two for a double spiral, plain under a nib wide enough that the fill is
 * otherwise solid. Started *on* the boundary it is never more than one step,
 * the fill's own spacing, anywhere; the cost is the wedge's own area in ink,
 * half a lap. A finishing ring at constant depth was tried first: it closes
 * the wedge too, but costs a whole lap, which on a small rhombus of two or
 * three rings is +20-50% ink, darkening exactly the shapes with least room.
 *
 * **The double spiral** puts no pen-down or pen-up at the centre: both ends
 * are on the outside. Each arm moves in two steps per lap; at any angle the
 * two arms alternate, one step apart. The arms are offset by half a lap, not
 * by a step: then the outermost line is never more than one step in at any
 * angle — offset by a step, the band at the edge tapered to two — and the
 * stroke ends on the far side of the shape from where it began, so its two
 * blots sit apart. At the centre the arms meet on the collapsed shape: at its
 * centre point, or joined along its middle line.
 */
function spiral(
  chain: PlotPoly[],
  outerReach: number,
  toCentre: boolean,
): PlotPoly {
  const m = chain.length - 1;
  const n = chain[0].length;
  const xs = -Math.min(1, outerReach);
  const collapse = toCentre ? collapseDepth(chain[m], chain[m - 1]) : null;
  const xe = m + (collapse ?? 0);

  const vertexAt = (i: number, x: number): [number, number] => {
    const k = Math.min(m - 1, Math.max(0, Math.floor(x)));
    const a = chain[k][i];
    const b = chain[k + 1][i];
    const f = x - k;
    return [a[0] + f * (b[0] - a[0]), a[1] + f * (b[1] - a[1])];
  };
  // Where round a lap each vertex falls, by length round a middle ring, so
  // the drift is even per millimetre rather than per corner. One table for
  // every lap of every arm: that is what keeps two arms exactly a step apart
  // at each vertex, and so along each edge.
  const ref = chain[Math.floor(m / 2)];
  const total = perimeter(ref);
  const fr: number[] = [0];
  for (let i = 0; i < n; i++) {
    fr.push(fr[i] + dist(ref[i], ref[(i + 1) % n]) / total);
  }

  /**
   * The pen at angle `u` (in laps) on an arm at position `xOf(u)`: on the
   * ring at that one position, between the corners either side. Not between
   * the two corners at their own positions — near the centre the next corner
   * is past the collapse, where extrapolation has turned the shape inside
   * out, and a point between the two missed the centre and made the arms'
   * join cut across them.
   */
  const pointAt = (u: number, xOf: (u: number) => number): [number, number] => {
    const lap = Math.floor(u);
    const f = u - lap;
    let i = 0;
    while (i < n - 1 && fr[i + 1] <= f) i++;
    const x = xOf(u);
    const a = vertexAt(i, x);
    const b = vertexAt((i + 1) % n, x);
    const t = (f - fr[i]) / (fr[i + 1] - fr[i] || 1);
    return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
  };
  /** An arm from angle `u0` to `u1`: its ends, and every corner between. */
  const arm = (u0: number, u1: number, xOf: (u: number) => number) => {
    const out: PlotPoly = [pointAt(u0, xOf)];
    for (let lap = Math.floor(u0); lap < u1; lap++) {
      for (let i = 0; i < n; i++) {
        const u = lap + fr[i];
        if (u > u0 && u < u1) out.push(vertexAt(i, xOf(u)));
      }
    }
    out.push(pointAt(u1, xOf));
    return out;
  };

  const span = xe - xs;
  // The arms can only meet if the shape really has collapsed there, to a
  // point or a line. If it has not — an edge gave out first and a smaller
  // shape remains — joining them would cut a chord across it.
  const flat =
    collapse !== null &&
    Math.abs(signedArea(chain[m].map((_, i) => vertexAt(i, xe)) as PlotPoly)) <=
      0.02 * Math.abs(signedArea(chain[m]));
  if (!flat) {
    // One arm, one step per lap, ending at the inner ring.
    return arm(0, span, (u) => xs + u);
  }
  // In on A from angle 0, out on B to angle ½: each two steps per lap, both
  // reaching the collapse.
  const inward = arm(0, span / 2, (u) => xs + 2 * u);
  const outward = arm(0.5, 0.5 + span / 2, (u) => xs + 2 * (u - 0.5));
  return [...inward, ...outward.reverse()];
}

/**
 * A fraction in [0, 1) that looks random but is a pure function of the ring's
 * geometry (FNV-1a over its coordinates, then a murmur-style finaliser), so a
 * rebuilt plot scatters its starts exactly as the last one did.
 */
function seededFraction(pts: PlotPoly): number {
  let h = 2166136261;
  for (const [x, y] of pts) {
    h = Math.imul(h ^ Math.round(x * 1000), 16777619);
    h = Math.imul(h ^ Math.round(y * 1000), 16777619);
  }
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  h = Math.imul(h, 0x297a2d39);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

/** A closed ring re-cut to start `frac` of the way round its perimeter, with
 *  the closing point repeated. */
function startAt(pts: PlotPoly, frac: number): PlotPoly {
  const n = pts.length;
  const target = frac * perimeter(pts);
  let c = 0;
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    const len = dist(a, b);
    if (c + len >= target && len > 0) {
      const t = (target - c) / len;
      const s: [number, number] = [
        a[0] + t * (b[0] - a[0]),
        a[1] + t * (b[1] - a[1]),
      ];
      const rest = [...pts.slice(i + 1), ...pts.slice(0, i + 1)];
      return [s, ...rest, s];
    }
    c += len;
  }
  return [...pts, pts[0]];
}

/**
 * `polys` with every chain of nested same-shape closed rings replaced by one
 * spiral, and every other closed ring's start staggered. Open strokes pass
 * through untouched.
 *
 * `outerReach` is how far outside the outermost ring the spiral begins, in ring
 * steps, at most 1: it should begin on the boundary the rings fill, or leave a
 * wedge (see `spiral`). The contour fill gives 1, since its outer ring sits a
 * whole step in by construction.
 *
 * `closeTol` admits a ring whose ends only *nearly* meet. Linked hatch welds
 * its runs within a tolerance, so its rings close to within a few hundredths
 * of a unit rather than exactly — and when only exact closure counted, every
 * one of them slipped past: not spiralled, not staggered, and not re-cut by
 * the travel ordering either, so their seams all lined up.
 *
 * `rings: "random"` spirals nothing: every closed ring stays a ring, started
 * at a pseudo-random point seeded by its own geometry — scattered blots, and
 * the same scatter every time the plot is rebuilt.
 */
export function spiralRings(
  polys: PlotPoly[],
  opts: {
    outerReach?: number;
    closeTol?: number;
    rings?: "spiral" | "random";
  } = {},
): PlotPoly[] {
  const closeTol = opts.closeTol ?? 0;
  const open: PlotPoly[] = [];
  const rings: Ring[] = [];
  for (const p of polys) {
    const closed =
      isClosedPoly(p) ||
      (closeTol > 0 &&
        p.length >= 4 &&
        dist(p[0], p[p.length - 1]) <= closeTol);
    if (!closed) {
      open.push(p);
      continue;
    }
    const pts = simplify(p.slice(0, -1));
    if (pts.length < 3) open.push(p);
    else rings.push(makeRing(pts));
  }
  if (rings.length === 0) return polys;
  if (opts.rings === "random") {
    return [
      ...open,
      ...rings.map((r) => startAt(r.pts, seededFraction(r.pts))),
    ];
  }

  // Largest first, so a ring's tightest container is the last one found.
  rings.sort((a, b) => Math.abs(b.area) - Math.abs(a.area));
  const parent = new Array<number>(rings.length).fill(-1);
  for (let j = 0; j < rings.length; j++) {
    const r = rings[j];
    for (let i = j - 1; i >= 0; i--) {
      const q = rings[i];
      if (
        q.minX <= r.minX &&
        q.minY <= r.minY &&
        q.maxX >= r.maxX &&
        q.maxY >= r.maxY &&
        Math.abs(q.area) > Math.abs(r.area) &&
        inside(r.pts[0], q.pts)
      ) {
        parent[j] = i;
        break;
      }
    }
  }

  // Link each ring to its container when the two are one shape inset. A
  // container keeps one child at most — a spiral can only go one way in —
  // the nearest in shape.
  // Two rings directly inside one container is a split, not an inset:
  // neither continues the spiral.
  const kids = new Array<number>(rings.length).fill(0);
  for (const i of parent) if (i >= 0) kids[i]++;
  const child = new Array<number>(rings.length).fill(-1);
  const linked = new Array<boolean>(rings.length).fill(false);
  for (let j = 0; j < rings.length; j++) {
    const i = parent[j];
    if (i < 0 || kids[i] !== 1) continue;
    if (partner(rings[i].pts, rings[i].area, rings[j])) {
      child[i] = j;
      linked[j] = true;
    }
  }

  const out: PlotPoly[] = [...open];
  let stagger = 0;
  const emit = (chain: PlotPoly[], toCentre: boolean) => {
    if (chain.length >= 2) {
      out.push(spiral(chain, opts.outerReach ?? 0, toCentre));
    } else {
      stagger++;
      out.push(startAt(chain[0], (stagger * GOLDEN) % 1));
    }
  };
  for (let i = 0; i < rings.length; i++) {
    if (linked[i]) continue; // reached from its container
    // Walk the chain down, aligning each ring to the one before it. A ring
    // that will not align to its (re-ordered) container starts a chain of its
    // own rather than being lost.
    let chain: PlotPoly[] = [rings[i].pts];
    let area = rings[i].area;
    let last = i;
    for (let k = child[i]; k >= 0; k = child[k]) {
      const aligned = partner(chain[chain.length - 1], area, rings[k]);
      if (aligned) {
        chain.push(aligned);
        area = signedArea(aligned);
      } else {
        emit(chain, false); // the rest of the fill lies inside it
        chain = [rings[k].pts];
        area = rings[k].area;
      }
      last = k;
    }
    // On to the centre only when nothing of the fill is inside the last ring.
    emit(chain, kids[last] === 0);
  }
  return out;
}
