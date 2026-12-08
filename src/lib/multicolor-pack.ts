import { decodeColor, resolveColor } from "@/lib/constants";
import {
  connectedComponents,
  H,
  SIDE,
  stringToTri,
  triCenter,
  triToString,
  worldKey,
  worldToTri,
  getTriVertices,
  latticePoint,
  type TriKey,
} from "@/lib/grid-math";
import { rotateTrixelCCW } from "@/lib/hex-flower";
import {
  boundaryVertexDegrees,
  flattenRoundedRing,
  regionRings,
  roundRing,
  ROUND_RADIUS_AT_FULL,
} from "@/lib/round-corners";
import { unionSpans } from "@/lib/region-outline";
import { chainSegments } from "@/lib/interlock-export";
import { FAB_CHORD_MM, type Pt } from "@/lib/mesh-export";

// ---------------------------------------------------------------------------
// The packed layout of the multicolor cut.
//
// The rotated layout cuts every polygon from every colour. This one cuts only
// what is actually painted in each colour — times the number of copies — and
// nests it as tightly as it will go onto that colour's paper.
//
// **Placement is on the triangle lattice itself (polyiamond packing), not
// free-form polygon nesting.** Every piece is a union of lattice cells, and a
// lattice translation or a 60° turn about a lattice vertex maps the lattice
// onto itself, so every legal placement is discrete and the overlap test is
// exact integer occupancy. Pieces that sit flush share their edges exactly,
// which is what lets a sheet cut each shared line once — the kerf is the
// clearance, as in the interlocking cut. Free-form nesting (no-fit polygons)
// would be slower and pack these shapes *worse*: flush lattice contact is the
// best fit there is for shapes that came off a lattice.
//
// Round corners add one wrinkle. Rounding is symmetric — a convex corner loses
// material, and a concave one gains a fillet that bulges into the cells beyond
// the piece. Those cells are the piece's **halo**: nothing else may occupy
// them, or two pieces would overlap on the card.
//
// Pure: no DOM, no React. Async only so the dialog stays responsive while a
// large design packs.
// ---------------------------------------------------------------------------

/** One cut piece: an edge-connected run of one resolved colour. */
export interface PackPiece {
  /** 1-based number printed on the map — the same for every copy. */
  id: number;
  hex: string;
  /** The piece's cells where it sits in the artwork. */
  cells: TriKey[];
  /** Flattened rounded rings (outer + holes), artwork world space. */
  rings: Pt[][];
  /** A point guaranteed inside the piece, artwork world space — the label. */
  label: Pt;
}

/** A piece put down on a sheet: turned `rot` × 60° about the world origin,
 *  then moved by the lattice vector `(dq, dr)`. Sheet-local world units, with
 *  the origin at the top-left of the sheet's usable area. */
export interface PackPlacement {
  piece: number;
  copy: number;
  rot: number;
  dq: number;
  dr: number;
}

export interface PackSheet {
  hex: string;
  placements: PackPlacement[];
  /** Cells covered, for the utilisation figure. */
  usedCells: number;
}

export interface PackResult {
  sheets: PackSheet[];
  /** Cells that fit wholly inside one sheet's usable area. */
  capacity: number;
  /** Pieces too large for the sheet in every orientation (indices into the
   *  piece list). Each one is missing from every copy. */
  unplaced: number[];
}

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------

/**
 * Splits the artwork into its cut pieces: the edge-connected components of
 * each resolved colour. Cells of one colour touching only at a corner are
 * separate pieces, which is what a blade makes of them anyway.
 *
 * Each piece's rings come from `regionRings` over that piece alone, rounded
 * with the **whole artwork's** vertex degrees — so a corner where three colours
 * meet stays sharp exactly as it does on screen, and the piece is the shape
 * the polygon SVG export draws for it.
 *
 * `scale` is mm per world unit, used only to flatten arcs at the fabrication
 * chord tolerance.
 */
export function buildPackPieces(
  painted: Record<string, string>,
  roundFraction: number,
  scale: number,
): PackPiece[] {
  const degrees = boundaryVertexDegrees(painted);
  const radius = roundFraction * ROUND_RADIUS_AT_FULL;
  const sagitta = scale > 0 ? FAB_CHORD_MM / scale : 0.5;

  const byHex = new Map<string, string[]>();
  for (const key in painted) {
    if (!decodeColor(painted[key])) continue;
    const tri = stringToTri(key);
    if (!Number.isFinite(tri.q) || !Number.isFinite(tri.r)) continue;
    const hex = resolveColor(painted[key]);
    const list = byHex.get(hex);
    if (list) list.push(key);
    else byHex.set(hex, [key]);
  }

  // Colour order follows `regionRings` (the sheet order of the rotated
  // layout); pieces within a colour read top-to-bottom, left-to-right.
  const hexOrder = regionRings(painted).map((r) => r.fill);
  const pieces: PackPiece[] = [];
  for (const hex of hexOrder) {
    const keys = byHex.get(hex);
    if (!keys) continue;
    const comps = connectedComponents(keys).map((comp) => comp.map(stringToTri));
    const anchor = (cells: TriKey[]) => {
      let best = cells[0];
      for (const c of cells) {
        if (c.r < best.r || (c.r === best.r && c.q + c.r / 2 < best.q + best.r / 2)) best = c;
      }
      return best;
    };
    comps.sort((a, b) => {
      const pa = anchor(a);
      const pb = anchor(b);
      return pa.r - pb.r || pa.q + pa.r / 2 - (pb.q + pb.r / 2);
    });
    for (const cells of comps) {
      const sub: Record<string, string> = {};
      for (const c of cells) {
        const k = triToString(c);
        sub[k] = painted[k];
      }
      const rings = regionRings(sub)
        .flatMap((r) => r.rings)
        .map((ring) =>
          flattenRoundedRing(roundRing(ring, degrees, radius), sagitta).map(
            ([x, y]) => ({ x, y }),
          ),
        );
      pieces.push({
        id: pieces.length + 1,
        hex,
        cells,
        rings,
        label: labelPoint(cells),
      });
    }
  }
  return pieces;
}

/** The centroid of the cell nearest the piece's mean — always inside the
 *  piece, unlike the mean itself for a ring or a crescent. */
function labelPoint(cells: TriKey[]): Pt {
  let mx = 0;
  let my = 0;
  const cs = cells.map((c) => triCenter(c.q, c.r, c.type));
  for (const c of cs) {
    mx += c.x;
    my += c.y;
  }
  mx /= cs.length;
  my /= cs.length;
  let best = cs[0];
  let bestD = Infinity;
  for (const c of cs) {
    const d = (c.x - mx) ** 2 + (c.y - my) ** 2;
    if (d < bestD) {
      bestD = d;
      best = c;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Transforms
// ---------------------------------------------------------------------------

const COS = [0, 1, 2, 3, 4, 5].map((k) => Math.cos((k * Math.PI) / 3));
const SIN = [0, 1, 2, 3, 4, 5].map((k) => Math.sin((k * Math.PI) / 3));

/** A point turned `rot` × 60° about the world origin — the same turn
 *  `rotateTrixelCCW(tri, 0, 0)` applies to a cell, so geometry and cells stay
 *  in step. */
function rotPt(p: Pt, rot: number): Pt {
  const c = COS[rot];
  const s = SIN[rot];
  return { x: c * p.x - s * p.y, y: s * p.x + c * p.y };
}

function rotCell(t: TriKey, rot: number): TriKey {
  let cur = t;
  for (let i = 0; i < rot; i++) cur = rotateTrixelCCW(cur, 0, 0);
  return cur;
}

/** Where a piece's artwork-space point lands on its sheet. */
export function placePoint(p: Pt, pl: PackPlacement): Pt {
  const r = rotPt(p, pl.rot);
  const o = latticePoint(pl.dq, pl.dr);
  return { x: r.x + o.x, y: r.y + o.y };
}

// ---------------------------------------------------------------------------
// The sheet grid
//
// A row `r` of the lattice is indexed by `s = 2q + r + (down ? 1 : 0)`: the
// cell's left extent is `s · SIDE/2` from the sheet's left edge, and the cell
// is an up triangle exactly when `s − r` is even. That makes the cells wholly
// inside a W × H rectangle a plain `rows × cols` array.
// ---------------------------------------------------------------------------

interface Grid {
  rows: number;
  cols: number;
}

function sheetGrid(usableW: number, usableH: number): Grid {
  const rows = Math.floor(usableH / H + 1e-9);
  const cols = Math.floor((2 * usableW) / SIDE + 1e-9) - 1;
  return { rows: Math.max(0, rows), cols: Math.max(0, cols) };
}

const toGrid = (t: TriKey): [number, number] => [t.r, 2 * t.q + t.r + (t.type === "down" ? 1 : 0)];

/** One orientation of a piece, in grid offsets from its bounding corner. */
interface Orientation {
  rot: number;
  /** `[dr, ds]` per cell. */
  cells: Int32Array;
  /** `[dr, ds]` per halo cell (may be negative). */
  halo: Int32Array;
  /** `[dr, ds]` per *outward* edge neighbour — the cells that score contact. */
  rim: Int32Array;
  rowsSpan: number;
  /** Required parity of `S − R` at the anchor `(R, S)`. */
  parity: number;
  /** The rotated cell at offset (0, 0)'s lattice address, to recover `(dq, dr)`. */
  ref: { q: number; r: number; dr: number; ds: number; down: boolean };
}

function edgeNeighborsGrid(r: number, s: number): [number, number][] {
  const up = ((s - r) & 1) === 0;
  return [
    [r, s - 1],
    [r, s + 1],
    up ? [r - 1, s] : [r + 1, s],
  ];
}

/**
 * The cells a rounded piece's fillets intrude into: every cell outside the
 * piece that some part of its outline passes strictly through. Straight runs
 * lie on lattice edges and convex arcs lie inside the piece's own cells, so
 * only concave fillets can find one.
 *
 * Samples each chord at its quarter points rather than only its midpoint: a
 * fillet flattened to a single chord across a 120° wedge has its midpoint on
 * the lattice line splitting the wedge, which is in neither cell strictly.
 */
function haloCells(piece: PackPiece): TriKey[] {
  const own = new Set(piece.cells.map(triToString));
  const halo = new Map<string, TriKey>();
  const eps = 1e-6 * SIDE;
  for (const ring of piece.rings) {
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % ring.length];
      for (const t of [0.25, 0.5, 0.75]) {
        const x = a.x + (b.x - a.x) * t;
        const y = a.y + (b.y - a.y) * t;
        const cell = worldToTri(x, y);
        const key = triToString(cell);
        if (own.has(key) || halo.has(key)) continue;
        if (strictlyInside(cell, x, y, eps)) halo.set(key, cell);
      }
    }
  }
  return [...halo.values()];
}

function strictlyInside(t: TriKey, x: number, y: number, eps: number): boolean {
  const v = getTriVertices(t.q, t.r, t.type);
  for (let i = 0; i < 3; i++) {
    const a = v[i];
    const b = v[(i + 1) % 3];
    const c = v[(i + 2) % 3];
    const ex = b.x - a.x;
    const ey = b.y - a.y;
    const len = Math.hypot(ex, ey);
    const side = (ex * (y - a.y) - ey * (x - a.x)) / len;
    const ref = ex * (c.y - a.y) - ey * (c.x - a.x);
    if (Math.sign(ref) * side < eps) return false;
  }
  return true;
}

function orientations(piece: PackPiece, halo: TriKey[]): Orientation[] {
  const out: Orientation[] = [];
  const seen = new Set<string>();
  for (let rot = 0; rot < 6; rot++) {
    const cells = piece.cells.map((c) => rotCell(c, rot));
    const grid = cells.map(toGrid);
    let minR = Infinity;
    let minS = Infinity;
    let maxR = -Infinity;
    for (const [r, s] of grid) {
      if (r < minR) minR = r;
      if (s < minS) minS = s;
      if (r > maxR) maxR = r;
    }
    // Canonical key: the normalised offsets with their cell types. Two turns
    // with the same key are the same placement problem — a symmetric piece
    // only needs one.
    const offsets = grid
      .map(([r, s], i) => [r - minR, s - minS, cells[i].type === "up" ? 0 : 1])
      .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const canon = offsets.map((o) => o.join(":")).join("|");
    if (seen.has(canon)) continue;
    seen.add(canon);

    const cellArr = new Int32Array(grid.length * 2);
    grid.forEach(([r, s], i) => {
      cellArr[2 * i] = r - minR;
      cellArr[2 * i + 1] = s - minS;
    });
    const haloGrid = halo.map((c) => toGrid(rotCell(c, rot)));
    const haloArr = new Int32Array(haloGrid.length * 2);
    haloGrid.forEach(([r, s], i) => {
      haloArr[2 * i] = r - minR;
      haloArr[2 * i + 1] = s - minS;
    });

    const own = new Set(grid.map(([r, s]) => `${r},${s}`));
    const rim: number[] = [];
    for (const [r, s] of grid) {
      for (const [nr, ns] of edgeNeighborsGrid(r, s)) {
        if (!own.has(`${nr},${ns}`)) rim.push(nr - minR, ns - minS);
      }
    }

    const c0 = cells[0];
    const [r0, s0] = grid[0];
    const dr0 = r0 - minR;
    const ds0 = s0 - minS;
    // Cell (dr0, ds0) must land on a cell of c0's type: at anchor (R, S) its
    // grid parity is (S + ds0 − R − dr0) mod 2, which must be 0 for up.
    const want = c0.type === "up" ? 0 : 1;
    const parity = (((want - (ds0 - dr0)) % 2) + 2) % 2;

    out.push({
      rot,
      cells: cellArr,
      halo: haloArr,
      rim: new Int32Array(rim),
      rowsSpan: maxR - minR + 1,
      parity,
      ref: { q: c0.q, r: c0.r, dr: dr0, ds: ds0, down: c0.type === "down" },
    });
  }
  return out;
}

/** Occupancy: 0 free, 1 a piece's cell, 2 a piece's halo. */
class Sheet {
  readonly occ: Uint8Array;
  placements: PackPlacement[] = [];
  used = 0;
  /** Last row holding anything — the scan never needs to reach far past it. */
  maxRow = -1;
  constructor(readonly g: Grid) {
    this.occ = new Uint8Array(g.rows * g.cols);
  }
  at(r: number, s: number): number {
    if (r < 0 || r >= this.g.rows || s < 0 || s >= this.g.cols) return -1;
    return this.occ[r * this.g.cols + s];
  }
}

interface Candidate {
  o: Orientation;
  R: number;
  S: number;
  contact: number;
  bottom: number;
}

/** The best placement of one orientation set on one sheet, or null. */
function bestOn(sheet: Sheet, os: Orientation[]): Candidate | null {
  const { rows, cols } = sheet.g;
  let best: Candidate | null = null;
  for (const o of os) {
    // Past the last occupied row plus the piece's own height a placement
    // touches nothing but the sheet's side walls, which can never beat one
    // nestled against what is already there.
    const rLimit = Math.min(rows - o.rowsSpan, sheet.maxRow + 1);
    for (let R = 0; R <= rLimit; R++) {
      for (let S = 0; S < cols; S++) {
        if ((((S - R) % 2) + 2) % 2 !== o.parity) continue;
        let ok = true;
        const c = o.cells;
        for (let i = 0; i < c.length; i += 2) {
          if (sheet.at(R + c[i], S + c[i + 1]) !== 0) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
        const h = o.halo;
        for (let i = 0; i < h.length; i += 2) {
          // A halo may spill off the grid into the margin, but never onto
          // anything placed.
          if (sheet.at(R + h[i], S + h[i + 1]) > 0) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
        let contact = 0;
        const m = o.rim;
        for (let i = 0; i < m.length; i += 2) {
          const v = sheet.at(R + m[i], S + m[i + 1]);
          if (v === -1 || v === 1) contact++;
        }
        const bottom = R + o.rowsSpan;
        if (
          !best ||
          contact > best.contact ||
          (contact === best.contact &&
            (bottom < best.bottom || (bottom === best.bottom && S < best.S)))
        ) {
          best = { o, R, S, contact, bottom };
        }
      }
    }
  }
  return best;
}

function commit(sheet: Sheet, cand: Candidate, piece: number, copy: number): void {
  const { o, R, S } = cand;
  const cols = sheet.g.cols;
  for (let i = 0; i < o.cells.length; i += 2) {
    sheet.occ[(R + o.cells[i]) * cols + S + o.cells[i + 1]] = 1;
    sheet.maxRow = Math.max(sheet.maxRow, R + o.cells[i]);
  }
  for (let i = 0; i < o.halo.length; i += 2) {
    const r = R + o.halo[i];
    const s = S + o.halo[i + 1];
    if (sheet.at(r, s) === 0) sheet.occ[r * cols + s] = 2;
  }
  sheet.used += o.cells.length / 2;
  // Recover the lattice translation from the reference cell: rotated it sits
  // at (q, r); placed, at grid (R + dr, S + ds).
  const gr = R + o.ref.dr;
  const gs = S + o.ref.ds;
  const q = (gs - gr - (o.ref.down ? 1 : 0)) / 2;
  sheet.placements.push({
    piece,
    copy,
    rot: o.rot,
    dq: q - o.ref.q,
    dr: gr - o.ref.r,
  });
}

/** Small deterministic PRNG, so the same settings always pack the same way —
 *  the preview and the exported file must agree. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const yieldNow = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export interface PackOptions {
  /** Usable sheet area (paper minus margins), world units. */
  usableW: number;
  usableH: number;
  copies: number;
  /** Return true to abandon the run (a newer request superseded it). */
  cancelled?: () => boolean;
}

/**
 * Packs every piece × copies onto as few sheets of its colour as it can.
 *
 * Greedy first-fit, scored by **contact**: each piece goes on the first open
 * sheet with room, at the placement whose outward edges touch the most placed
 * cells and sheet edges — which fills concavities and holes before open space,
 * so a small piece lands inside a larger one's hole for free. Ties go to the
 * lowest, then leftmost. A few orderings are tried per colour (largest first,
 * most perimeter first, two seeded shuffles of the large-first order) and the
 * run with the fewest sheets wins, then the emptiest last sheet.
 *
 * Returns null if cancelled.
 */
export async function packPieces(
  pieces: PackPiece[],
  options: PackOptions,
): Promise<PackResult | null> {
  const grid = sheetGrid(options.usableW, options.usableH);
  const capacity = grid.rows * grid.cols;
  const copies = Math.max(1, Math.floor(options.copies));
  const orients = pieces.map((p) => orientations(p, haloCells(p)));

  const unplaced: number[] = [];
  const fits = pieces.map((_p, i) => {
    const ok = orients[i].some((o) => {
      const probe = new Sheet(grid);
      probe.maxRow = grid.rows; // full scan
      return bestOn(probe, [o]) !== null;
    });
    if (!ok) unplaced.push(i);
    return ok;
  });

  const sheets: PackSheet[] = [];
  const hexes = [...new Set(pieces.map((p) => p.hex))];
  let work = 0;
  for (const hex of hexes) {
    const idx = pieces.map((_p, i) => i).filter((i) => pieces[i].hex === hex && fits[i]);
    if (idx.length === 0) continue;
    const size = (i: number) => pieces[i].cells.length;
    const rim = (i: number) => orients[i][0].rim.length;
    const bySize = [...idx].sort((a, b) => size(b) - size(a) || a - b);
    const orders: number[][] = [
      bySize,
      [...idx].sort((a, b) => rim(b) - rim(a) || size(b) - size(a) || a - b),
    ];
    for (const seed of [1, 2]) {
      const rnd = mulberry32(seed * 7919 + idx.length);
      const jitter = new Map(idx.map((i) => [i, size(i) * (0.75 + 0.5 * rnd())]));
      orders.push([...idx].sort((a, b) => jitter.get(b)! - jitter.get(a)! || a - b));
    }
    // Restarts are a refinement; on a very large colour they cost seconds for
    // a sheet or so. Fewer of them past a size, but a count rather than a time
    // budget, so the result never depends on the machine.
    const load = idx.length * copies;
    if (load > 1500) orders.length = 1;
    else if (load > 600) orders.length = 2;

    let best: Sheet[] | null = null;
    for (const order of orders) {
      const open: Sheet[] = [];
      for (const i of order) {
        for (let copy = 0; copy < copies; copy++) {
          let placed = false;
          for (const sheet of open) {
            const cand = bestOn(sheet, orients[i]);
            if (cand) {
              commit(sheet, cand, i, copy);
              placed = true;
              break;
            }
          }
          if (!placed) {
            const sheet = new Sheet(grid);
            const cand = bestOn(sheet, orients[i]);
            if (cand) {
              commit(sheet, cand, i, copy);
              open.push(sheet);
            }
          }
          if (++work % 25 === 0) {
            await yieldNow();
            if (options.cancelled?.()) return null;
          }
        }
      }
      if (
        !best ||
        open.length < best.length ||
        (open.length === best.length &&
          open[open.length - 1].used < best[best.length - 1].used)
      ) {
        best = open;
      }
    }
    for (const s of best ?? []) {
      sheets.push({ hex, placements: s.placements, usedCells: s.used });
    }
  }

  if (options.cancelled?.()) return null;
  return { sheets, capacity, unplaced };
}

// ---------------------------------------------------------------------------
// Cut lines
// ---------------------------------------------------------------------------

/** Unit normal and tangent of the three lattice line families. Lines of each
 *  family sit at `u = k · H` along its normal, `k` an integer. */
const FAMILIES = [
  { n: { x: 0, y: 1 }, t: { x: 1, y: 0 } },
  { n: { x: Math.sqrt(3) / 2, y: -0.5 }, t: { x: 0.5, y: Math.sqrt(3) / 2 } },
  { n: { x: Math.sqrt(3) / 2, y: 0.5 }, t: { x: -0.5, y: Math.sqrt(3) / 2 } },
];

const LINE_TOL = 1e-4;

/**
 * Every cut line of a packed sheet, each stretch once, chained into polylines.
 * Sheet-local world units.
 *
 * Pieces sit flush, so neighbours carry the same edge in both their rings.
 * Straight stretches all lie on lattice lines, so they are joined by a
 * one-dimensional interval union per line (`unionSpans`) — the same idea as
 * `joinRuns`. That also absorbs the partial overlap rounding creates: a corner
 * rounded on one piece shortens its edge, while the flush neighbour still runs
 * that edge in full, and the union keeps only the longer one. Arc chords are
 * not on lattice lines; they are deduplicated by their welded endpoints.
 */
export function packedSheetCuts(pieces: PackPiece[], sheet: PackSheet): Pt[][] {
  const lines = new Map<string, { fam: number; k: number; spans: [number, number][] }>();
  const other = new Map<string, [Pt, Pt]>();
  for (const pl of sheet.placements) {
    for (const ring of pieces[pl.piece].rings) {
      const pts = ring.map((p) => placePoint(p, pl));
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i];
        const b = pts[(i + 1) % pts.length];
        let onLine = false;
        for (let f = 0; f < 3; f++) {
          const { n, t } = FAMILIES[f];
          const ua = n.x * a.x + n.y * a.y;
          const ub = n.x * b.x + n.y * b.y;
          if (Math.abs(ua - ub) > LINE_TOL) continue;
          const k = Math.round(ua / H);
          if (Math.abs(ua - k * H) > LINE_TOL) continue;
          const ta = t.x * a.x + t.y * a.y;
          const tb = t.x * b.x + t.y * b.y;
          const id = `${f}:${k}`;
          const line = lines.get(id) ?? { fam: f, k, spans: [] };
          line.spans.push(ta < tb ? [ta, tb] : [tb, ta]);
          lines.set(id, line);
          onLine = true;
          break;
        }
        if (onLine) continue;
        const ka = worldKey(a);
        const kb = worldKey(b);
        if (ka === kb) continue;
        const id = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
        if (!other.has(id)) other.set(id, [a, b]);
      }
    }
  }

  const segs: [Pt, Pt][] = [...other.values()];
  for (const { fam, k, spans } of lines.values()) {
    const { n, t } = FAMILIES[fam];
    const u = k * H;
    for (const [t0, t1] of unionSpans(spans)) {
      segs.push([
        { x: u * n.x + t0 * t.x, y: u * n.y + t0 * t.y },
        { x: u * n.x + t1 * t.x, y: u * n.y + t1 * t.y },
      ]);
    }
  }
  return chainSegments(segs);
}

/** A sheet's placed pieces as closed rings, sheet-local world units, with
 *  their piece index — for fills, labels and the overlap check. */
export function placedRings(
  pieces: PackPiece[],
  sheet: PackSheet,
): { piece: number; rings: Pt[][]; label: Pt }[] {
  return sheet.placements.map((pl) => ({
    piece: pl.piece,
    rings: pieces[pl.piece].rings.map((ring) => ring.map((p) => placePoint(p, pl))),
    label: placePoint(pieces[pl.piece].label, pl),
  }));
}
