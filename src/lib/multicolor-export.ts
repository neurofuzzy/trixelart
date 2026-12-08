import {
  boundaryVertexDegrees,
  flattenRoundedRing,
  roundedRegions,
  ROUND_RADIUS_AT_FULL,
} from "@/lib/round-corners";
import { traceUnionLoops } from "@/lib/cut-svg";
import { FAB_CHORD_MM, signedArea, type Pt } from "@/lib/mesh-export";
import { loadClipper, type PlotPoly } from "@/lib/clipper-offset";
import { rotatePoint } from "@/lib/crop";
import { SIDE } from "@/lib/grid-math";
import { applyPreviewView, FIT_VIEW, type PreviewView } from "@/lib/preview-view";
import {
  packedSheetCuts,
  packPieces,
  placedRings,
  type PackPiece,
  type PackResult,
} from "@/lib/multicolor-pack";

// ---------------------------------------------------------------------------
// The multicolor ("flat") cutting export: one tile per color, every tile
// carrying every polygon.
//
// A sibling of the stack cut and the interlocking cut. The stack cut nests a
// sheet per color level and joins them; this one cuts each color as a **flat
// silhouette sheet** — the same region polygons the standard SVG export draws,
// so the cut lines land exactly where two colors meet. The difference is that
// a tile is drawn per color, and *every* tile carries *every* polygon: cutting
// the whole design out of each color of card leaves you with a copy of each
// polygon in each color, free to assemble any color arrangement — zero paper
// wasted, because no color's sheet ever throws away a shape.
//
// Every tile is also cut as a mat — the sheet's own rectangle with the design
// outline as its window — so the leftover cardstock around the pieces is
// already a colored mat, ready to frame a color-cycled piece.
//
// Rounding is honoured (the polygons are `roundedRegions`, the same shapes the
// on-screen SVG draws); paper-first sizing fits the design into a user-defined
// sheet minus margins; and an optional second file holds the mats alone — one
// paper-sized tile per color — for a clean mat without the pieces.
//
// The mats can also carry **shape outlines**: a band of a chosen thickness
// along every color boundary, kept by the mat. Geometrically this is the
// outline layer effect applied to the merged artwork — a centred stroke of the
// given weight along every region ring, composed with round corners — lifted
// from ink to cut area. The one visible difference: the outermost outline (the
// silhouette's own band) is replaced by the page rectangle, so a piece still
// sits flush against the window edge. Internally that band is still built — it
// is the weld that ties every seam band's endpoint to the frame body across
// the silhouette line; the union then absorbs it into the page. See
// `computeMatOutline`.
// ---------------------------------------------------------------------------

/**
 * How the colour sheets are laid out.
 *
 * - `"rotated"` — every sheet carries every polygon, so any piece comes out in
 *   any colour, for colour-cycled copies. The paper size is the mat size.
 * - `"packed"` — each colour's sheets carry only the pieces painted in that
 *   colour, × `copies`, nested tight on their own paper (`sheetWidthMm` …).
 *   The paper fields then describe **the mat**, which is what sets the
 *   design's final size. See `multicolor-pack.ts`.
 */
export type MulticolorLayout = "rotated" | "packed";

export interface MulticolorOptions {
  /** Absent means `"rotated"`, the original behaviour. */
  layout?: MulticolorLayout;
  /** Packed layout: how many finished pieces the sheets and mats make. */
  copies?: number;
  /** Packed layout: the colour paper the pieces are nested on, mm. Each
   *  defaults to the mat's own value when absent. */
  sheetWidthMm?: number;
  sheetHeightMm?: number;
  sheetMarginMm?: number;
  /** Physical sheet width, mm. The design auto-fits *inside* this, minus
   *  margins. In the packed layout this is the mat. */
  paperWidthMm: number;
  paperHeightMm: number;
  /** Margin on every side of the sheet, mm. */
  marginMm: number;
  /** Gap between tiled sheets in the output, mm. */
  pageSpacingMm: number;
  /** Build the separate mats file (with its own download button). */
  mat: boolean;
  /** Outline weight on the mats, mm. 0 (the default) means no outlines.
   *  Clamped up to `MIN_MAT_OUTLINE_MM` wherever it is used. */
  matOutlineMm?: number;
  /** With outlines on: keep the design's own outer edge instead of replacing
   *  it with the page rectangle. The mat becomes pure line-art in the shape
   *  of the artwork — no rectangular frame is cut at all. */
  matOutlineOuter?: boolean;
}

export interface MulticolorSheet {
  /** Resolved cardstock color of this sheet. */
  hex: string;
}

export interface MulticolorRegion {
  /** Resolved region color — carried for the per-color sheet fills. */
  hex: string;
  /** Every closed ring of this region, as world-space polygons. A ring is one
   *  polygon to cut; rings nested inside each other are separate pieces (the
   *  interior is cut from the same sheet as anything else). */
  rings: Pt[][];
}

export interface MulticolorPlan {
  /** The sheets, one per distinct color actually painted. */
  sheets: MulticolorSheet[];
  /** Every region ring, in artwork order — the full set of polygons each sheet
   *  is cut into. World space, unrotated. */
  polygons: Pt[][];
  /** The rings again, grouped per region (a region may carry several: its
   *  outer boundary plus enclosed holes). Index-aligned with `sheets`, and the
   *  input the mat outline offsets region by region — a union-level offset
   *  cannot see interior color seams. */
  regionRings: Pt[][][];
  /** The design's rounded silhouette loops (outer + interior windows), world
   *  space, unrotated. The mat's cut-out window. */
  outline: Pt[][];
  /** mm per world unit, chosen so the turned design fits the usable area. */
  scale: number;
  /** The turned design box, world units — measured after gridRotation, which is
   *  why `paperWidthMm` ends up meaning the paper the user sees. */
  box: { minX: number; minY: number; maxX: number; maxY: number };
  /** Physical size the design comes out at, mm. */
  designWmm: number;
  designHmm: number;
  colorCount: number;
}

function fitScale(
  box: { minX: number; minY: number; maxX: number; maxY: number },
  options: MulticolorOptions,
): number {
  const usableW = options.paperWidthMm - 2 * options.marginMm;
  const usableH = options.paperHeightMm - 2 * options.marginMm;
  const worldW = box.maxX - box.minX;
  const worldH = box.maxY - box.minY;
  if (!(usableW > 0) || !(usableH > 0) || worldW <= 0 || worldH <= 0) return 0;
  return Math.min(usableW / worldW, usableH / worldH);
}

/**
 * Plans the multicolor cut: the region polygons, the silhouette window, and the
 * fit scale. Returns null when nothing is painted.
 */
export function planMulticolor(
  painted: Record<string, string>,
  options: MulticolorOptions,
  roundFraction: number,
  gridRotation = 0,
): MulticolorPlan | null {
  const keys = Object.keys(painted);
  if (keys.length === 0) return null;

  // The colors and their polygons are exactly what the standard SVG export
  // draws — resolved-by-eye regions, rounded under the layer effect — so the cut
  // lands where the artwork changes color. `roundedRegions` takes the slider
  // fraction itself (it multiplies by `ROUND_RADIUS_AT_FULL` internally); the
  // silhouette tracer below wants the world radius.
  const radius = roundFraction * ROUND_RADIUS_AT_FULL;
  const regions: MulticolorRegion[] = roundedRegions(painted, roundFraction).map((r) => ({
    hex: r.fill,
    rings: r.rings.map((ring) => flattenRoundedRing(ring).map(toPt)),
  }));
  const sheets: MulticolorSheet[] = regions.map((r) => ({ hex: r.hex }));

  const turn = (p: Pt): Pt => {
    const [x, y] = rotatePoint(p.x, p.y, gridRotation);
    return { x, y };
  };

  // Measured from the polygons, not from `painted`'s raw triangles: a sheet's
  // tiles carry these exact shapes, so the fit has to describe them.
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const region of regions) {
    for (const ring of region.rings) {
      for (const p of ring) {
        const t = turn(p);
        if (t.x < minX) minX = t.x;
        if (t.x > maxX) maxX = t.x;
        if (t.y < minY) minY = t.y;
        if (t.y > maxY) maxY = t.y;
      }
    }
  }
  if (!Number.isFinite(minX)) return null;
  const box = { minX, minY, maxX, maxY };

  const scale = fitScale(box, options);
  if (!(scale > 0)) return null;

  // The silhouette window: the union boundary of everything painted, rounded
  // under the same degree rule the cut mat uses, so the window matches the art.
  const outline = traceUnionLoops(keys, {
    round: radius,
    sagitta: FAB_CHORD_MM / scale,
    degrees: boundaryVertexDegrees(painted),
  });

  return {
    sheets,
    polygons: regions.flatMap((r) => r.rings),
    regionRings: regions.map((r) => r.rings),
    outline,
    scale,
    box,
    designWmm: (maxX - minX) * scale,
    designHmm: (maxY - minY) * scale,
    colorCount: sheets.length,
  };
}

export interface MulticolorMetrics {
  designWmm: number;
  designHmm: number;
  /** mm per world unit. */
  scale: number;
  colorCount: number;
  /** Usable cutting area of one sheet, mm. */
  usableWmm: number;
  usableHmm: number;
}

export function multicolorMetrics(
  plan: MulticolorPlan,
  options: MulticolorOptions,
): MulticolorMetrics {
  return {
    designWmm: plan.designWmm,
    designHmm: plan.designHmm,
    scale: plan.scale,
    colorCount: plan.colorCount,
    usableWmm: options.paperWidthMm - 2 * options.marginMm,
    usableHmm: options.paperHeightMm - 2 * options.marginMm,
  };
}

function toPt([x, y]: [number, number]): Pt {
  return { x, y };
}

// ---------------------------------------------------------------------------
// The outlined mat
// ---------------------------------------------------------------------------

/** Smallest outline weight the mat will cut, mm. Thinner bands do not survive
 *  weeding, so the dialog clamps its field to this. */
export const MIN_MAT_OUTLINE_MM = 3;

/** Feature width the cleanup opening removes, mm — anything narrower than
 *  this is pruned from the band set. Deliberately below `MIN_MAT_OUTLINE_MM`:
 *  the opening takes half of it out of *each side* of a band, so a threshold
 *  equal to the minimum thickness would leave a band cut at exactly 3 mm with
 *  no core at all and erase itself. The 0.25 mm margin keeps the smallest
 *  allowed band intact while still catching pinch-off slivers. */
const PRUNE_WIDTH_MM = 2.75;

/** Shoelace area of a doc-space ring; sign gives the winding. */
function loopArea(loop: PlotPoly): number {
  return signedArea(loop.map(([x, y]) => ({ x, y })));
}

/** Even-odd point test. Holes lie strictly inside their outer after Clipper's
 *  clean, so a ring vertex is a safe probe. */
function loopContains(outer: PlotPoly, pt: [number, number]): boolean {
  let inside = false;
  for (let i = 0, j = outer.length - 1; i < outer.length; j = i++) {
    const [xi, yi] = outer[i];
    const [xj, yj] = outer[j];
    if (yi > pt[1] !== yj > pt[1] && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

interface BandComponent {
  outer: PlotPoly;
  holes: PlotPoly[];
}

/**
 * Groups a flat Clipper solution into per-component ring sets — each outer
 * loop with the holes nested in it. Clipper winds outers and holes oppositely,
 * so the split is by sign: positive loops are outers, and each negative loop
 * joins the *smallest* positive ring holding it (an outer inside another
 * outer's hole — an island in a window — must not be swallowed as its
 * sibling's hole, which is why sign leads and containment only pairs holes
 * with containers).
 */
function bandComponents(loops: PlotPoly[]): BandComponent[] {
  const outers: BandComponent[] = [];
  const holes: PlotPoly[] = [];
  for (const loop of loops) {
    if (loopArea(loop) >= 0) outers.push({ outer: loop, holes: [] });
    else holes.push(loop);
  }
  for (const hole of holes) {
    let host: BandComponent | null = null;
    for (const c of outers) {
      if (
        loopContains(c.outer, hole[0]) &&
        (host === null || Math.abs(loopArea(host.outer)) > Math.abs(loopArea(c.outer)))
      ) {
        host = c;
      }
    }
    // Uncontained negative rings do not occur in Clipper output; if one ever
    // does, keeping it standalone errs toward paper rather than a window.
    if (host) host.holes.push(hole);
    else outers.push({ outer: hole, holes: [] });
  }
  return outers;
}

/**
 * The outlined mat's kept paper, as tile-local doc-mm loops under non-zero
 * winding — the geometry `buildMulticolorMatsSVG` and the mats preview draw
 * when outlines are on. Null when the feature is off (`matOutlineMm` below
 * `MIN_MAT_OUTLINE_MM`), which callers read as "fall back to the plain mat".
 *
 * **This is the outline layer effect's geometry, lifted to a cut.** The merged
 * artwork is one multi-region layer; its outline effect strokes every region
 * ring at the given weight, composed with round corners (the rings are the
 * rounded ones already). The stroke becomes area here:
 *
 *     bands = (∪ᵢ grow(Rᵢ, +h)) \ (∪ᵢ grow(Rᵢ, −h))     h = weight / 2
 *
 * Per-region offsets, not one union-level offset — a boolean on the merged
 * silhouette cannot see interior color seams, and the seams are the point.
 * The visible difference from the on-screen effect: the silhouette's own band
 * is replaced by the page rectangle, so a piece still sits flush against the
 * window edge. The band is still built — where each seam meets the silhouette
 * it is what welds that seam's band to the frame body across the silhouette
 * line (a bare seam band stops half a width short of solid contact) — and the
 * final union then absorbs it into the frame. With `matOutlineOuter` the band
 * is *not* absorbed: the page rectangle is left out of the final union and
 * the mat is pure line-art in the design's own shape.
 *
 * Two guards, both the user's rules:
 *
 * - **Nothing thinner than 3 mm is offered, and band fragments narrower than
 *   `PRUNE_WIDTH_MM` are removed.** The thickness itself is clamped by the
 *   caller; here an opening (erode by half the prune width, dilate back)
 *   removes fragments narrower than that — slivers pinched off where two
 *   seams run close together, or where a thin shape is swallowed whole. The
 *   prune threshold sits deliberately *below* the clamp: a band at exactly
 *   the minimum thickness has no core left once the opening's half-width
 *   comes out of each side, and would erase itself.
 * - **No floating edges.** A component is kept only where it overlaps the
 *   frame body — the paper outside the silhouette, always one connected piece
 *   (the complement of a bounded blob in a rectangle). Everything else rests
 *   on nothing once the window is cut. Rounding is what severs these: two
 *   regions whose bands welded through a sharp pinch corner lose the weld when
 *   the corners round away, and the chain behind the pinch drops.
 *
 * Clipper loads on demand, so this is async like every other consumer
 * (`clipper-offset.ts`). Pure apart from that: no DOM, no React.
 */
export async function computeMatOutline(
  plan: MulticolorPlan,
  options: MulticolorOptions,
  gridRotation = 0,
): Promise<Pt[][] | null> {
  const thicknessMm = options.matOutlineMm ?? 0;
  if (!(thicknessMm >= MIN_MAT_OUTLINE_MM)) return null;

  const clipper = await loadClipper();
  const tileW = options.paperWidthMm;
  const tileH = options.paperHeightMm;
  // Tile-local doc mm at the FIRST tile's placement — design centred in its
  // paper tile. Every other tile is this geometry translated by its layout
  // origin, which is how the builders consume it.
  const cx0 = (tileW - plan.designWmm) / 2;
  const cy0 = (tileH - plan.designHmm) / 2;
  const toDoc = (p: Pt): [number, number] => {
    const [x, y] = rotatePoint(p.x, p.y, gridRotation);
    return [(x - plan.box.minX) * plan.scale + cx0, (y - plan.box.minY) * plan.scale + cy0];
  };
  const regionDocs = plan.regionRings.map((rings) => rings.map((ring) => ring.map(toDoc)));
  const asPts = (loops: PlotPoly[]): Pt[][] => loops.map((loop) => loop.map(toPt));

  const page: PlotPoly = [
    [0, 0],
    [tileW, 0],
    [tileW, tileH],
    [0, tileH],
  ];
  const silhouette = clipper.union(regionDocs.flat());
  if (silhouette.length === 0) return null;
  const frameBody = clipper.difference([page], silhouette);

  // The stroke band, half a width to each side of every region boundary.
  const half = thicknessMm / 2;
  let bands = clipper.difference(
    clipper.union(regionDocs.flatMap((rd) => clipper.offset(rd, half))),
    clipper.union(regionDocs.flatMap((rd) => clipper.offset(rd, -half))),
  );
  // A wide outline can reach past the paper edge when the margin is small.
  bands = clipper.intersect(bands, [page]);

  // Opening prunes anything narrower than the prune width: erode by half of
  // it, dilate back. What survives is the thick part of the band, unchanged
  // in place; what vanished was too thin to cut reliably. The threshold is
  // under the thickness clamp so a minimum-thickness band survives its own
  // cleanup (see `PRUNE_WIDTH_MM`).
  const minHalf = PRUNE_WIDTH_MM / 2;
  const eroded = clipper.offset(bands, -minHalf);
  const opened = eroded.length > 0 ? clipper.offset(eroded, minHalf) : [];
  bands = opened.length > 0 ? clipper.intersect(bands, opened) : [];

  // Keep only components attached to the frame body. Zero-width contacts do
  // not count — Clipper returns no area for them, and a cut along a tangent
  // falls apart anyway — which is exactly the rounding-severed case. The
  // predicate doubles as the anchor test in outer-edge mode: the silhouette's
  // own band is the one component that overlaps the frame body, and every
  // seam chain rides to it across the silhouette line.
  const attached = bandComponents(bands)
    .filter((c) => clipper.intersect([c.outer], frameBody).length > 0)
    .flatMap((c) => [c.outer, ...c.holes]);

  // Backed mode: the page rect replaces the silhouette's own band; the union
  // absorbs the band's outward half and keeps the window edge exactly at the
  // silhouette. Outer-edge mode: leave the page rect out entirely — the
  // outline network *is* the mat, in the design's own shape.
  const kept =
    options.matOutlineOuter && attached.length > 0
      ? attached
      : [...frameBody, ...attached];
  if (kept.length === 0) return null;
  return asPts(clipper.union(kept));
}

// ---------------------------------------------------------------------------
// SVG
// ---------------------------------------------------------------------------

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function rnd(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function layerCount(count: number): { cols: number; rows: number } {
  const cols = Math.ceil(Math.sqrt(count));
  return { cols, rows: Math.ceil(count / cols) };
}

function totalSize(
  cols: number,
  rows: number,
  tileW: number,
  tileH: number,
  gap: number,
): { w: number; h: number } {
  return {
    w: cols * tileW + (cols - 1) * gap,
    h: rows * tileH + (rows - 1) * gap,
  };
}

/**
 * A grid origin and the design-to-tile placement that puts the design centered
 * inside a `tileW x tileH` tile. Ths same math serves the sheets (paper-sized
 * tiles) and the mats (border-sized tiles).
 */
function layoutCell(
  index: number,
  cols: number,
  tileW: number,
  tileH: number,
  gap: number,
): { col: number; row: number; ox: number; oy: number } {
  const col = index % cols;
  const row = Math.floor(index / cols);
  return {
    col,
    row,
    ox: col * (tileW + gap),
    oy: row * (tileH + gap),
  };
}

interface DocMapper {
  scale: number;
  minX: number;
  minY: number;
  turn: (p: Pt) => Pt;
}

function docMap(plan: MulticolorPlan, gridRotation: number): DocMapper {
  const turn = (p: Pt): Pt => {
    const [x, y] = rotatePoint(p.x, p.y, gridRotation);
    return { x, y };
  };
  return { scale: plan.scale, minX: plan.box.minX, minY: plan.box.minY, turn };
}

/** Every polygon of the design as one compound path, placed at `ox, oy` with
 *  the design centered in a `tileW x tileH` space. Each polygon is its own
 *  `M … Z` sub-path, so the color seams stay drawn — a seam is a cut line. */
function designPathFor(
  plan: MulticolorPlan,
  map: DocMapper,
  ox: number,
  oy: number,
  tileW: number,
  tileH: number,
): string {
  const cx = ox + (tileW - plan.designWmm) / 2;
  const cy = oy + (tileH - plan.designHmm) / 2;
  const px = (x: number) => rnd((x - map.minX) * map.scale + cx);
  const py = (y: number) => rnd((y - map.minY) * map.scale + cy);
  return plan.polygons
    .map((ring) => {
      let d = "";
      ring.forEach((p, j) => {
        const t = map.turn(p);
        d += `${j === 0 ? "M" : "L"}${px(t.x)} ${py(t.y)}`;
      });
      return `${d} Z`;
    })
    .join(" ");
}

/** The frame rectangle at the tile's own bounds with the silhouette window cut
 *  out of it (evenodd). The window's top-left lands at `winOx, winOy` — the mat
 *  border for the mats file, or the centered design origin on a paper-sized
 *  color sheet — while the frame always runs at the given tile bounds. */
function frameWindowPath(
  plan: MulticolorPlan,
  map: DocMapper,
  ox: number,
  oy: number,
  tileW: number,
  tileH: number,
  winOx: number,
  winOy: number,
): string {
  const px = (x: number) => rnd((x - map.minX) * map.scale + winOx);
  const py = (y: number) => rnd((y - map.minY) * map.scale + winOy);
  const frame = `M${rnd(ox)} ${rnd(oy)} H${rnd(ox + tileW)} V${rnd(oy + tileH)} H${rnd(ox)} Z`;
  const window = plan.outline
    .map((loop) => {
      let d = "";
      loop.forEach((p, j) => {
        const t = map.turn(p);
        d += `${j === 0 ? "M" : "L"}${px(t.x)} ${py(t.y)}`;
      });
      return `${d} Z`;
    })
    .join(" ");
  return `${frame} ${window}`;
}

/**
 * The color-sheets file: one tiled paper-sized sheet per color, carrying every
 * polygon of the design **and the mat structure** — the sheet's own rectangle
 * with the design outline cut out of it. The leftover cardstock of a cut sheet
 * is therefore already a colored mat (the design window, the pieces from the
 * middle), usable as a border mat on a color-cycled piece.
 */
export function buildMulticolorSVG(
  plan: MulticolorPlan,
  options: MulticolorOptions,
  gridRotation = 0,
): string[] | null {
  if (plan.sheets.length === 0) return null;
  const tileW = options.paperWidthMm;
  const tileH = options.paperHeightMm;
  const map = docMap(plan, gridRotation);

  return layoutCutFiles(plan.sheets.length, tileW, tileH, options.pageSpacingMm, (i, ox, oy) => {
    const sheet = plan.sheets[i];
    const cx = ox + (tileW - plan.designWmm) / 2;
    const cy = oy + (tileH - plan.designHmm) / 2;
    // The mat frame + window first (this is the leftover, a colored mat), then
    // the pieces drawn on top, inside the window.
    const matD = frameWindowPath(plan, map, ox, oy, tileW, tileH, cx, cy);
    const piecesD = designPathFor(plan, map, ox, oy, tileW, tileH);
    return {
      label: `Sheet ${i + 1} — ${xmlEscape(sheet.hex)}`,
      id: `multicolor-${i + 1}`,
      body:
        `    <path d="${matD}" fill="${sheet.hex}" fill-opacity="0.85" fill-rule="evenodd" stroke="#000000" stroke-width="0.1"/>\n` +
        `    <path d="${piecesD}" fill="${sheet.hex}" fill-opacity="0.85" stroke="#000000" stroke-width="0.1"/>`,
    };
  });
}

// ---------------------------------------------------------------------------
// Splitting the cut files to the cutting machine's mat
// ---------------------------------------------------------------------------

/** The cutting machine's mat, mm: 8.5 × 12 in. A cut file larger than this
 *  cannot be loaded in one go, so the tiles are split across files. */
export const CUT_MAT_MM = { w: 215.9, h: 304.8 } as const;

/** Slack on the mat comparison, mm, so a tile sized exactly to the mat (an
 *  8.5 × 11 in letter sheet, say) is not split by float noise. */
const MAT_EPS = 1e-6;

interface TileSlot {
  index: number;
  ox: number;
  oy: number;
  /** Turned 90° to fit the mat. */
  turned: boolean;
}

interface CutPage {
  w: number;
  h: number;
  slots: TileSlot[];
}

export interface CutPagination {
  pages: CutPage[];
  /** A single tile is larger than the mat either way round — it still gets a
   *  file of its own, but will not fit the machine. */
  oversize: boolean;
}

const fitsMat = (w: number, h: number) => w <= CUT_MAT_MM.w + MAT_EPS && h <= CUT_MAT_MM.h + MAT_EPS;

/**
 * How `count` tiles of `tileW × tileH` go into cut files.
 *
 * **While the whole tiled layout fits the mat, it is one file, laid out exactly
 * as it always was** (the square-ish `layerCount` grid) — so nothing that used
 * to fit changes by a byte. Past that, every file is filled to the mat: as many
 * columns and rows of tiles as the mat holds, gaps included, in reading order.
 * A tile that only fits turned a quarter is turned; when both ways fit, the
 * way that holds more tiles per file wins, upright on a tie.
 */
export function paginateCutTiles(
  count: number,
  tileW: number,
  tileH: number,
  gap: number,
): CutPagination {
  const { cols, rows } = layerCount(count);
  const whole = totalSize(cols, rows, tileW, tileH, gap);
  if (fitsMat(whole.w, whole.h)) {
    const slots = Array.from({ length: count }, (_v, index) => {
      const { ox, oy } = layoutCell(index, cols, tileW, tileH, gap);
      return { index, ox, oy, turned: false };
    });
    return { pages: [{ w: whole.w, h: whole.h, slots }], oversize: false };
  }

  const perMat = (w: number, h: number) =>
    fitsMat(w, h)
      ? {
          cols: Math.max(1, Math.floor((CUT_MAT_MM.w + gap + MAT_EPS) / (w + gap))),
          rows: Math.max(1, Math.floor((CUT_MAT_MM.h + gap + MAT_EPS) / (h + gap))),
        }
      : null;
  const upright = perMat(tileW, tileH);
  const turned = perMat(tileH, tileW);
  const useTurned =
    turned !== null && (upright === null || turned.cols * turned.rows > upright.cols * upright.rows);
  const grid = (useTurned ? turned : upright) ?? { cols: 1, rows: 1 };
  const [w, h] = useTurned ? [tileH, tileW] : [tileW, tileH];
  const per = grid.cols * grid.rows;

  const pages: CutPage[] = [];
  for (let start = 0; start < count; start += per) {
    const n = Math.min(per, count - start);
    const usedCols = Math.min(grid.cols, n);
    const usedRows = Math.ceil(n / grid.cols);
    const slots: TileSlot[] = [];
    for (let k = 0; k < n; k++) {
      const { ox, oy } = layoutCell(k, grid.cols, w, h, gap);
      slots.push({ index: start + k, ox, oy, turned: useTurned });
    }
    pages.push({ ...totalSize(usedCols, usedRows, w, h, gap), slots });
  }
  return { pages, oversize: upright === null && turned === null };
}

interface TileMarkup {
  /** Already XML-escaped. */
  label: string;
  id: string;
  /** The layer's contents: indented lines, no trailing newline. */
  body: string;
}

/**
 * Lays the tiles out with `paginateCutTiles` and returns one SVG per file.
 * `render` draws tile `i` with its top-left at `ox, oy`. A turned tile is
 * drawn at the origin and placed by the layer's own transform, so no builder
 * has to know about turning.
 */
function layoutCutFiles(
  count: number,
  tileW: number,
  tileH: number,
  gap: number,
  render: (i: number, ox: number, oy: number) => TileMarkup,
): string[] {
  return paginateCutTiles(count, tileW, tileH, gap).pages.map((page) =>
    svgDoc(
      page.w,
      page.h,
      page.slots.map(({ index, ox, oy, turned }) => {
        const t = turned ? render(index, 0, 0) : render(index, ox, oy);
        // rotate(90) takes the tile's (x, y) to (−y, x); shifting by its own
        // height puts the turned tile's top-left back at (ox, oy).
        const transform = turned ? ` transform="translate(${rnd(ox + tileH)} ${rnd(oy)}) rotate(90)"` : "";
        return (
          `  <g inkscape:groupmode="layer" inkscape:label="${t.label}" id="${t.id}"${transform}>\n` +
          `${t.body}\n` +
          `  </g>`
        );
      }),
    ),
  );
}

/** Tile-local doc-mm loops laid out at a tile origin, as one compound path.
 *  Non-zero winding: the loops come from a boolean union with consistent
 *  orientations, so nesting resolves without even-odd. */
function loopsPathAt(loops: Pt[][], ox: number, oy: number): string {
  return loops
    .map((loop) => {
      let d = "";
      loop.forEach((p, j) => {
        d += `${j === 0 ? "M" : "L"}${rnd(p.x + ox)} ${rnd(p.y + oy)}`;
      });
      return `${d} Z`;
    })
    .join(" ");
}

/** Mat colour of the packed layout: one black mat per copy. */
export const PACKED_MAT_HEX = "#000000";

/** The mats to cut: one per colour in the rotated layout (each colour's
 *  leftover is its own mat), one black mat per copy in the packed layout. */
export function matTiles(plan: MulticolorPlan, options: MulticolorOptions): MulticolorSheet[] {
  if (options.layout === "packed") {
    if (plan.sheets.length === 0) return [];
    return Array.from({ length: packedCopies(options) }, () => ({ hex: PACKED_MAT_HEX }));
  }
  return plan.sheets;
}

/**
 * The mats file: one paper-sized tile per color — the design's outline cut out
 * of the sheet's own rectangle, exactly the mat every color sheet also carries
 * (without the pieces). One pass per color leaves you a full colored mat.
 *
 * With `matLoops` (from `computeMatOutline`) the mat keeps an outline band of
 * the chosen thickness along every color boundary; the page rect replaces the
 * silhouette's own band so a piece still sits flush. Full-size pieces overlap
 * the seam bands — the mat is a backing and alignment guide, not a flush fit.
 */
export function buildMulticolorMatsSVG(
  plan: MulticolorPlan,
  options: MulticolorOptions,
  gridRotation = 0,
  matLoops: Pt[][] | null = null,
): string[] | null {
  const tiles = matTiles(plan, options);
  if (tiles.length === 0) return null;
  const tileW = options.paperWidthMm;
  const tileH = options.paperHeightMm;
  const map = docMap(plan, gridRotation);
  const outlined = matLoops !== null && matLoops.length > 0;

  return layoutCutFiles(tiles.length, tileW, tileH, options.pageSpacingMm, (i, ox, oy) => {
    const sheet = tiles[i];
    const d = outlined
      ? loopsPathAt(matLoops, ox, oy)
      : frameWindowPath(
          plan,
          map,
          ox,
          oy,
          tileW,
          tileH,
          ox + (tileW - plan.designWmm) / 2,
          oy + (tileH - plan.designHmm) / 2,
        );
    const fillRule = outlined ? "nonzero" : "evenodd";
    return {
      label: `Mat ${i + 1} — ${xmlEscape(sheet.hex)}`,
      id: `multicolor-mat-${i + 1}`,
      body: `    <path d="${d}" fill="${sheet.hex}" fill-rule="${fillRule}" stroke="#000000" stroke-width="0.1"/>`,
    };
  });
}

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

export type MulticolorPreviewMode = "sheets" | "mats";

/**
 * Draws the preview: the tiled sheets (paper-sized, every polygon per sheet) or
 * the mats (border-sized, outline window per sheet), at whatever scale fits the
 * canvas. `matLoops` (from `computeMatOutline`) replaces the mats mode's plain
 * frame+window with the outlined mat.
 */
export function renderMulticolorPreview(
  canvas: HTMLCanvasElement,
  plan: MulticolorPlan,
  mode: MulticolorPreviewMode,
  options: MulticolorOptions,
  w: number,
  h: number,
  gridRotation = 0,
  matLoops: Pt[][] | null = null,
  view: PreviewView = FIT_VIEW,
): void {
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, w, h);
  applyPreviewView(ctx, view);
  // Lines are a size on screen, not on paper: thin them as the view zooms.
  ctx.lineWidth = 1 / view.zoom;

  const tileW = options.paperWidthMm;
  const tileH = options.paperHeightMm;
  const gap = options.pageSpacingMm;
  const tiles = mode === "mats" ? matTiles(plan, options) : plan.sheets;
  const { cols, rows } = layerCount(tiles.length);
  const { w: totalW, h: totalH } = totalSize(cols, rows, tileW, tileH, gap);

  const pad = 8;
  const fit = Math.min((w - 2 * pad) / (totalW || 1), (h - 2 * pad) / (totalH || 1));
  if (!(fit > 0)) return;
  // Centered in the panel, not pinned to its top-left corner.
  const ox0 = (w - totalW * fit) / 2;
  const oy0 = (h - totalH * fit) / 2;
  // Document-space placement for a tile's grid origin (centering + layout).
  const sx = (v: number) => ox0 + v * fit;
  const sy = (v: number) => oy0 + v * fit;

  const turn = (p: Pt): Pt => {
    const [x, y] = rotatePoint(p.x, p.y, gridRotation);
    return { x, y };
  };
  const cx = (tileW - plan.designWmm) / 2;
  const cy = (tileH - plan.designHmm) / 2;
  // Tile-relative geometry; the translate below supplies the grid origin.
  const px = (x: number) => ((x - plan.box.minX) * plan.scale + cx) * fit;
  const py = (y: number) => ((y - plan.box.minY) * plan.scale + cy) * fit;

  const ringPath = (ring: Pt[]) => {
    ctx.beginPath();
    ring.forEach((p, j) => {
      const t = turn(p);
      if (j === 0) ctx.moveTo(px(t.x), py(t.y));
      else ctx.lineTo(px(t.x), py(t.y));
    });
    ctx.closePath();
  };

  tiles.forEach((sheet, i) => {
    const { ox, oy } = layoutCell(i, cols, tileW, tileH, gap);
    ctx.save();
    ctx.translate(sx(ox), sy(oy));

    // A dark mat on the dark preview panel is indistinguishable from its own
    // window, so the window gets something to show through: a light backdrop
    // under the tile. Skipped for outer-edge mats, which cut no rectangle.
    if (mode === "mats" && luminance(sheet.hex) < 0.2 && !(matLoops && options.matOutlineOuter)) {
      ctx.fillStyle = "rgba(255,255,255,0.22)";
      ctx.fillRect(0, 0, tileW * fit, tileH * fit);
    }

    // Both modes draw the mat frame + window first — on the color sheets the
    // leftover cardstock between the border and the window is the colored mat —
    // then the sheets mode adds the pieces on top, inside the window. With
    // computed mat loops the mats tile is that geometry instead: doc-mm local,
    // so only the fit scale applies inside the translated tile.
    ctx.beginPath();
    if (mode === "mats" && matLoops && matLoops.length > 0) {
      for (const loop of matLoops) {
        loop.forEach((p, j) => {
          if (j === 0) ctx.moveTo(p.x * fit, p.y * fit);
          else ctx.lineTo(p.x * fit, p.y * fit);
        });
        ctx.closePath();
      }
      ctx.fillStyle = sheet.hex;
      ctx.fill("nonzero");
      ctx.strokeStyle = edgeOn(sheet.hex);
      ctx.stroke();
    } else {
      ctx.rect(0, 0, tileW * fit, tileH * fit);
      for (const loop of plan.outline) ringPath(loop);
      ctx.fillStyle = sheet.hex;
      ctx.fill("evenodd");
      ctx.strokeStyle = edgeOn(sheet.hex);
      ctx.stroke();
    }

    if (mode === "sheets") {
      for (const ring of plan.polygons) {
        ctx.fillStyle = sheet.hex;
        ringPath(ring);
        ctx.fill();
        ctx.stroke();
      }
    }

    // The tile's own bounds, so each sheet reads as a separate piece of paper.
    // Outer-edge mats cut no rectangle, so the bound would be a lie — there
    // the design's own outline is the boundary.
    if (!(mode === "mats" && matLoops && options.matOutlineOuter)) {
      ctx.strokeStyle = "rgba(70,70,70,0.9)";
      ctx.lineWidth = 1.5 / view.zoom;
      ctx.strokeRect(0, 0, tileW * fit, tileH * fit);
      ctx.lineWidth = 1 / view.zoom;
    }
    ctx.restore();
  });
}
/** A legible edge on a tile of this colour: dark on light paper, light on
 *  dark — a black mat stroked in translucent black is invisible. */
function edgeOn(hex: string): string {
  return luminance(hex) < 0.2 ? "rgba(255,255,255,0.4)" : "rgba(0,0,0,0.35)";
}

function luminance(hex: string): number {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return 1;
  const n = parseInt(m[1], 16);
  return (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
}

// ---------------------------------------------------------------------------
// The packed layout
//
// The paper fields describe the mat, which sets the design's scale exactly as
// the paper does in the rotated layout — so `planMulticolor`, the mat window
// and `computeMatOutline` all work unchanged. The colour paper is separate:
// pieces are nested onto it at that same scale. See `multicolor-pack.ts` for
// the nesting and the cut lines.
// ---------------------------------------------------------------------------

export const MAX_PACKED_COPIES = 50;

export function packedCopies(options: MulticolorOptions): number {
  const n = Math.floor(options.copies ?? 1);
  return Math.min(MAX_PACKED_COPIES, Math.max(1, Number.isFinite(n) ? n : 1));
}

/** The colour paper the packed pieces nest on, mm, falling back to the mat. */
export function packedSheetSize(options: MulticolorOptions): {
  w: number;
  h: number;
  margin: number;
} {
  return {
    w: options.sheetWidthMm ?? options.paperWidthMm,
    h: options.sheetHeightMm ?? options.paperHeightMm,
    margin: options.sheetMarginMm ?? options.marginMm,
  };
}

/**
 * Nests `pieces` × copies onto colour sheets at `scale` (the plan's mm per
 * world unit — taken alone so a mat-only setting does not repack). Null when
 * the sheet has no usable area or the run is cancelled.
 */
export async function packMulticolor(
  scale: number,
  pieces: PackPiece[],
  options: MulticolorOptions,
  cancelled?: () => boolean,
): Promise<PackResult | null> {
  const sheet = packedSheetSize(options);
  if (!(scale > 0)) return null;
  const usableW = (sheet.w - 2 * sheet.margin) / scale;
  const usableH = (sheet.h - 2 * sheet.margin) / scale;
  if (!(usableW > 0) || !(usableH > 0)) return null;
  return packPieces(pieces, {
    usableW,
    usableH,
    copies: packedCopies(options),
    cancelled,
  });
}

export interface PackedColorSummary {
  hex: string;
  pieces: number;
  sheets: number;
}

/** Per-colour piece and sheet counts, in sheet order. */
export function packedSummary(
  pieces: PackPiece[],
  pack: PackResult,
  options: MulticolorOptions,
): PackedColorSummary[] {
  const copies = packedCopies(options);
  const out = new Map<string, PackedColorSummary>();
  for (const p of pieces) {
    const e = out.get(p.hex) ?? { hex: p.hex, pieces: 0, sheets: 0 };
    e.pieces += copies;
    out.set(p.hex, e);
  }
  for (const s of pack.sheets) {
    const e = out.get(s.hex);
    if (e) e.sheets++;
  }
  return [...out.values()];
}

/** Sheet-local world → document mm, with the tile's origin at `ox, oy`. */
function sheetMapper(plan: MulticolorPlan, options: MulticolorOptions, ox: number, oy: number) {
  const { margin } = packedSheetSize(options);
  return (p: Pt): [number, number] => [ox + margin + p.x * plan.scale, oy + margin + p.y * plan.scale];
}

function polyPath(loops: Pt[][], map: (p: Pt) => [number, number], close: boolean): string {
  return loops
    .map((loop) => {
      let d = "";
      loop.forEach((p, j) => {
        const [x, y] = map(p);
        d += `${j === 0 ? "M" : "L"}${rnd(x)} ${rnd(y)}`;
      });
      return close ? `${d} Z` : d;
    })
    .join(" ");
}

function svgDoc(w: number, h: number, body: string[]): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" ` +
    `width="${rnd(w)}mm" height="${rnd(h)}mm" ` +
    `viewBox="0 0 ${rnd(w)} ${rnd(h)}">\n` +
    body.join("\n") +
    `\n</svg>\n`
  );
}

/**
 * The packed colour sheets: one tile per sheet, holding nothing but its cut
 * path — every stretch once, as open polylines, stroked in the sheet's colour.
 *
 * **No fills and no text.** Cutting software that cuts every shape's outline
 * (Cricut does) would cut a filled piece's boundary a second time on top of
 * the deduplicated path, and would try to cut a label. Identification lives in
 * the map file instead; the stroke colour is what lets a machine that groups
 * by colour put each sheet on its own mat.
 */
export function buildPackedSheetsSVG(
  plan: MulticolorPlan,
  pieces: PackPiece[],
  pack: PackResult,
  options: MulticolorOptions,
): string[] | null {
  if (pack.sheets.length === 0) return null;
  const { w: tileW, h: tileH } = packedSheetSize(options);
  return layoutCutFiles(pack.sheets.length, tileW, tileH, options.pageSpacingMm, (i, ox, oy) => {
    const sheet = pack.sheets[i];
    const d = polyPath(packedSheetCuts(pieces, sheet), sheetMapper(plan, options, ox, oy), false);
    return {
      label: `Sheet ${i + 1} — ${xmlEscape(sheet.hex)}`,
      id: `packed-${i + 1}`,
      body: `    <path d="${d}" fill="none" stroke="${sheet.hex}" stroke-width="0.25" stroke-linecap="round" stroke-linejoin="round"/>`,
    };
  });
}

/** Label size for a piece number, mm: a little under half a cell, capped so
 *  large cells do not get billboard numbers. */
function labelMm(plan: MulticolorPlan): number {
  return Math.min(6, SIDE * plan.scale * 0.42);
}

function textOn(hex: string): string {
  return luminance(hex) < 0.5 ? "#ffffff" : "#000000";
}

/** One piece's fill and number. `map` takes artwork- or sheet-space points to
 *  document mm. */
function pieceMarkup(
  piece: PackPiece,
  rings: Pt[][],
  label: Pt,
  map: (p: Pt) => [number, number],
  fontMm: number,
): string {
  const [lx, ly] = map(label);
  return (
    `    <path d="${polyPath(rings, map, true)}" fill="${piece.hex}" stroke="#000000" stroke-width="0.1"/>\n` +
    `    <text x="${rnd(lx)}" y="${rnd(ly)}" font-family="sans-serif" font-size="${rnd(fontMm)}" text-anchor="middle" dominant-baseline="central" fill="${textOn(piece.hex)}">${piece.id}</text>`
  );
}

/**
 * The map file — for looking at, not cutting. An assembly map first: the
 * artwork at its finished size on the mat, every piece filled and numbered.
 * Then every packed sheet, laid out as in the sheets file, with the same
 * numbers on the same pieces. A number names one shape in the artwork, so
 * every copy of it carries the same number.
 */
export function buildPackedMapSVG(
  plan: MulticolorPlan,
  pieces: PackPiece[],
  pack: PackResult,
  options: MulticolorOptions,
  gridRotation = 0,
): string | null {
  if (pieces.length === 0) return null;
  const matW = options.paperWidthMm;
  const matH = options.paperHeightMm;
  const { w: tileW, h: tileH } = packedSheetSize(options);
  const gap = options.pageSpacingMm;
  const { cols, rows } = layerCount(Math.max(1, pack.sheets.length));
  const grid = totalSize(cols, rows, tileW, tileH, gap);
  const gridTop = matH + gap * 2;
  const w = Math.max(matW, grid.w);
  const h = pack.sheets.length > 0 ? gridTop + grid.h : matH;
  const font = labelMm(plan);

  const dm = docMap(plan, gridRotation);
  const cx = (matW - plan.designWmm) / 2;
  const cy = (matH - plan.designHmm) / 2;
  const artMap = (p: Pt): [number, number] => {
    const t = dm.turn(p);
    return [(t.x - dm.minX) * dm.scale + cx, (t.y - dm.minY) * dm.scale + cy];
  };

  const parts: string[] = [];
  parts.push(
    `  <g inkscape:groupmode="layer" inkscape:label="Assembly map" id="packed-map-assembly">\n` +
      `    <rect x="0" y="0" width="${rnd(matW)}" height="${rnd(matH)}" fill="none" stroke="#888888" stroke-width="0.3"/>\n` +
      pieces.map((p) => pieceMarkup(p, p.rings, p.label, artMap, font)).join("\n") +
      `\n  </g>`,
  );
  pack.sheets.forEach((sheet, i) => {
    const { ox, oy } = layoutCell(i, cols, tileW, tileH, gap);
    const map = sheetMapper(plan, options, ox, oy + gridTop);
    const placed = placedRings(pieces, sheet);
    parts.push(
      `  <g inkscape:groupmode="layer" inkscape:label="Sheet ${i + 1} — ${xmlEscape(sheet.hex)}" id="packed-map-${i + 1}">\n` +
        `    <rect x="${rnd(ox)}" y="${rnd(oy + gridTop)}" width="${rnd(tileW)}" height="${rnd(tileH)}" fill="none" stroke="#888888" stroke-width="0.3"/>\n` +
        placed.map((pr) => pieceMarkup(pieces[pr.piece], pr.rings, pr.label, map, font)).join("\n") +
        `\n  </g>`,
    );
  });
  return svgDoc(w, h, parts);
}

export type PackedPreviewMode = "sheets" | "assembly";

/** Cut paths per packed sheet, kept while the sheet and its pieces live. The
 *  preview redraws on every zoom and pan step, and deduplicating a sheet's
 *  lines is the only expensive part of drawing it. */
const sheetCutsCache = new WeakMap<object, { pieces: PackPiece[]; cuts: Pt[][] }>();

function cachedSheetCuts(pieces: PackPiece[], sheet: PackResult["sheets"][number]): Pt[][] {
  const hit = sheetCutsCache.get(sheet);
  if (hit && hit.pieces === pieces) return hit.cuts;
  const cuts = packedSheetCuts(pieces, sheet);
  sheetCutsCache.set(sheet, { pieces, cuts });
  return cuts;
}

/**
 * Draws the packed sheets (each piece filled, the deduplicated cut path over
 * it, numbers where they are big enough to read) or the numbered assembly map.
 * The mats preview is `renderMulticolorPreview`'s, which already tiles one
 * black mat per copy in this layout.
 */
export function renderPackedPreview(
  canvas: HTMLCanvasElement,
  plan: MulticolorPlan,
  pieces: PackPiece[],
  pack: PackResult | null,
  mode: PackedPreviewMode,
  options: MulticolorOptions,
  w: number,
  h: number,
  gridRotation = 0,
  view: PreviewView = FIT_VIEW,
): void {
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, w, h);
  applyPreviewView(ctx, view);
  ctx.lineWidth = 1 / view.zoom;

  const draw = (loops: Pt[][], map: (p: Pt) => [number, number], close: boolean) => {
    ctx.beginPath();
    for (const loop of loops) {
      loop.forEach((p, j) => {
        const [x, y] = map(p);
        if (j === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      if (close) ctx.closePath();
    }
  };
  const labelPx = (fit: number) => labelMm(plan) * fit;
  // `px` is the label in fitted canvas pixels; on screen it is `px · zoom`,
  // so zooming in is what brings the small pieces' numbers out.
  const number = (piece: PackPiece, at: [number, number], px: number) => {
    if (px * view.zoom < 6) return;
    ctx.font = `${Math.min(px, 28 / view.zoom)}px sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = textOn(piece.hex);
    ctx.fillText(String(piece.id), at[0], at[1]);
  };
  const pad = 8;

  if (mode === "assembly") {
    const matW = options.paperWidthMm;
    const matH = options.paperHeightMm;
    const fit = Math.min((w - 2 * pad) / matW, (h - 2 * pad) / matH);
    if (!(fit > 0)) return;
    const ox = (w - matW * fit) / 2;
    const oy = (h - matH * fit) / 2;
    const dm = docMap(plan, gridRotation);
    const cx = (matW - plan.designWmm) / 2;
    const cy = (matH - plan.designHmm) / 2;
    const map = (p: Pt): [number, number] => {
      const t = dm.turn(p);
      return [
        ox + ((t.x - dm.minX) * dm.scale + cx) * fit,
        oy + ((t.y - dm.minY) * dm.scale + cy) * fit,
      ];
    };
    ctx.strokeStyle = "rgba(160,160,160,0.6)";
    ctx.strokeRect(ox, oy, matW * fit, matH * fit);
    for (const p of pieces) {
      draw(p.rings, map, true);
      ctx.fillStyle = p.hex;
      ctx.fill();
      ctx.strokeStyle = "rgba(0,0,0,0.5)";
      ctx.stroke();
    }
    for (const p of pieces) number(p, map(p.label), labelPx(fit));
    return;
  }

  if (!pack || pack.sheets.length === 0) return;
  const { w: tileW, h: tileH, margin } = packedSheetSize(options);
  const gap = options.pageSpacingMm;
  const { cols, rows } = layerCount(pack.sheets.length);
  const { w: totalW, h: totalH } = totalSize(cols, rows, tileW, tileH, gap);
  const fit = Math.min((w - 2 * pad) / (totalW || 1), (h - 2 * pad) / (totalH || 1));
  if (!(fit > 0)) return;
  const ox0 = (w - totalW * fit) / 2;
  const oy0 = (h - totalH * fit) / 2;

  pack.sheets.forEach((sheet, i) => {
    const { ox, oy } = layoutCell(i, cols, tileW, tileH, gap);
    const tx = ox0 + ox * fit;
    const ty = oy0 + oy * fit;
    const map = (p: Pt): [number, number] => [
      tx + (margin + p.x * plan.scale) * fit,
      ty + (margin + p.y * plan.scale) * fit,
    ];
    // The paper, faintly in its own colour, so a sheet reads as card.
    ctx.globalAlpha = 0.18;
    ctx.fillStyle = sheet.hex;
    ctx.fillRect(tx, ty, tileW * fit, tileH * fit);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = "rgba(160,160,160,0.8)";
    ctx.lineWidth = 1.5 / view.zoom;
    ctx.strokeRect(tx, ty, tileW * fit, tileH * fit);
    ctx.lineWidth = 1 / view.zoom;

    const placed = placedRings(pieces, sheet);
    for (const pr of placed) {
      draw(pr.rings, map, true);
      ctx.fillStyle = sheet.hex;
      ctx.fill();
    }
    draw(cachedSheetCuts(pieces, sheet), map, false);
    ctx.strokeStyle = edgeOn(sheet.hex);
    ctx.stroke();
    for (const pr of placed) number(pieces[pr.piece], map(pr.label), labelPx(fit));
  });
}
