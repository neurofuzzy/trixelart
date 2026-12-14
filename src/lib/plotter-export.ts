import { stringToTri } from "@/lib/grid-math";
import { rotatePoint } from "@/lib/crop";
import { layerKind, type Layer } from "@/hooks/use-history";
import { hexWedgeIndex, triToHex } from "@/lib/hex-flower";
import { oklabLightness } from "@/lib/tri-pattern";
import {
  applyPreviewView,
  FIT_VIEW,
  type PreviewView,
} from "@/lib/preview-view";
import { decodeColor, resolveColor } from "@/lib/constants";
import {
  DIR_BIT,
  MAX_DENSITY,
  MIN_DENSITY,
  arcSegmentsInTri,
  clipSegmentToTriangle,
  decodeHatch,
  encodeHatch,
  groupHatchMarks,
  hatchLinesInBox,
  hatchStep,
  hatchU,
  trisBox,
  type HatchDir,
  type Seg,
} from "@/lib/hatch";
import { WEDGE_DIR } from "@/lib/hatchify";
import { fmt } from "@/lib/svg-export";
import {
  H,
  getTriVertices,
  triCenter,
  triEdgeNeighbors,
  triToString,
  worldToTri,
  type TriKey,
} from "@/lib/grid-math";
import { ROUND_RADIUS_AT_FULL } from "@/lib/round-corners";
import { layersRoundFraction } from "@/lib/hatch-render";
import {
  loadClipper,
  type ClipperApi,
  type PlotPoly,
} from "@/lib/clipper-offset";
import { spiralRings } from "@/lib/plot-spiral";
import {
  RD_CELLS_PER_SPACING,
  RD_GROW_SPACINGS,
  reactionDiffusionLines,
  type RdPiece,
} from "@/lib/reaction-diffusion";
import {
  boundaryStrokes,
  colorBorderStrokes,
  closeRing,
  contourFill,
  pointInRing,
  regionPolys,
  regionShapes,
  splitConvexShapes,
  trimAlongBoundary,
  type PlotRegion,
} from "@/lib/plot-geometry";
import {
  along,
  joinRuns,
  outlineSegments,
  segToPoints,
  type RawSeg,
} from "@/lib/region-outline";

/**
 * Single-pen plotter export.
 *
 * A plotter draws strokes, carries one pen, and charges for every pen-down
 * millimetre — so unlike the fabric exports this one cares about two things the
 * others do not: the line work must be **joined** into the longest possible
 * continuous strokes, and it must contain **no overdraw**, because a retraced
 * line is a visible blot of doubled ink as well as wasted time.
 *
 * Tone is reproduced as line density under either fill style. **Hatch** takes
 * its direction from the hex wedges, exactly as `hatchify.ts` does — this is
 * that feature aimed at paper instead of at a layer. **Contour** fills each
 * region with concentric insets of its own boundary instead, at the spacing that
 * density denotes, so the two styles lay down the same ink per unit area and
 * share the whole tone ladder.
 *
 * **Corner rounding is honoured**, and it is what forced the second geometry
 * path. Everything here used to work in `RawSeg` space — a line family, which
 * line of it, and an interval along that line — which is what makes `joinRuns`
 * a one-dimensional interval union rather than a segment-chaining problem, and
 * is exactly why it cannot express an arc. When there is a radius to honour, or
 * a contour fill to draw, the export switches to the polygon representation in
 * `plot-geometry.ts` and joins by welding vertices instead. The plain
 * square-cornered hatch keeps the original path untouched, so the common case
 * neither changes nor pays for Clipper.
 *
 * **Deliberately not cropped.** The fabric exports exist to cut a seamless
 * repeat tile out of the artwork; a plot is a drawing on a sheet, so it takes
 * the whole artwork and derives its own bounds from what is actually painted.
 * That is why this shares no state with `ExportPanel` and has its own dialog.
 *
 * Pure: no DOM, no React.
 */

export type PenMode = "black-on-white" | "white-on-black";

export const PEN_INK: Record<PenMode, string> = {
  "black-on-white": "#000000",
  "white-on-black": "#ffffff",
};
export const PEN_PAPER: Record<PenMode, string> = {
  "black-on-white": "#ffffff",
  "white-on-black": "#000000",
};

/**
 * Named sheets, in inches, **portrait**: `landscape` swaps them, so each size is
 * stored once and there is no way for the two orientations to disagree.
 * `"fit"` is not a sheet at all — it sizes the page from the artwork.
 */
export type PageSizeId =
  | "fit"
  | "a5"
  | "a4"
  | "a3"
  | "a2"
  | "4.5x6.5"
  | "5x7"
  | "letter"
  | "legal"
  | "tabloid"
  | "custom";

/** Sheet limits, inches. A2 is the largest preset; the ceiling leaves room for
 *  roll-fed plotters without letting a typo produce a mile-wide document. */
export const MIN_PAGE_IN = 1;
export const MAX_PAGE_IN = 60;
export const MAX_MARGIN_IN = 4;

export const PAGE_SIZES: {
  id: PageSizeId;
  label: string;
  w: number;
  h: number;
}[] = [
  { id: "fit", label: "Fit artwork", w: 0, h: 0 },
  { id: "a5", label: "A5", w: 5.83, h: 8.27 },
  { id: "a4", label: "A4", w: 8.27, h: 11.69 },
  { id: "a3", label: "A3", w: 11.69, h: 16.54 },
  { id: "a2", label: "A2", w: 16.54, h: 23.39 },
  { id: "4.5x6.5", label: "4.5 × 6.5", w: 4.5, h: 6.5 },
  { id: "5x7", label: "5 × 7", w: 5, h: 7 },
  { id: "letter", label: "US Letter", w: 8.5, h: 11 },
  { id: "legal", label: "US Legal", w: 8.5, h: 14 },
  { id: "tabloid", label: "US Tabloid", w: 11, h: 17 },
  { id: "custom", label: "Custom", w: 0, h: 0 },
];

/**
 * How a tone is laid down.
 *
 * `hatch` is the original: parallel lines on the lattice's division lines, their
 * direction taken from the hex wedge each trixel falls in. `contour` fills each
 * region with concentric insets of its own boundary, which is the fill that
 * follows a rounded silhouette rather than fighting it — and the only one that
 * can be drawn without a hex lattice to take a direction from.
 *
 * `reaction` grows a Gray-Scott labyrinth in each shape and draws the edges of
 * its stripes (`reaction-diffusion.ts`). Its stripes settle at a fixed spacing
 * in grid cells, so each shape's grid is scaled from its rung's hatch spacing
 * and the ladder carries over like the contour's. Like the contour it needs
 * no lattice. Unlike it, it fills any shape, notches and holes included,
 * because nothing is inset: the pattern grows inside walls.
 *
 * `drawn` is not a tone at all: it plots the **hatch layers as authored**, so
 * the line work is whatever was drawn on screen rather than anything derived
 * from the fills. It exists as a third style rather than as a toggle on top of
 * the other two because the alignments disagree — a generated tone sits on the
 * lattice's division lines and an authored mark sits centred between them, and
 * two ladders half a division apart on one sheet read as a misprint. Being
 * mutually exclusive is what keeps that from ever happening. The tone ladder
 * (`minDensity`, `maxDensity`, `blankLightest`) and the two hatch trims
 * (`hatchInsetMm`, `linkHatchEnds`) are all inert here: density and weight come
 * from each mark, and there are no regions to erode.
 */
export type FillStyle = "hatch" | "contour" | "reaction" | "drawn";

export interface PlotterSettings {
  pen: PenMode;
  /** Parallel lines, or concentric insets. See `FillStyle`. */
  fillStyle: FillStyle;
  /** The tone ramp's two ends, in divisions per triangle. Every integer between
   *  them is a tone level — the plotter's hatch sits on the lattice's division
   *  lines, where every density already contains the lattice ladder, so there is
   *  nothing for a skip to buy (it existed to keep coincident lines joinable
   *  under the centred scheme). */
  minDensity: number;
  maxDensity: number;
  /** Leave the no-ink end of the ramp unhatched — outlines only. That is the
   *  lightest tone with a black pen and the darkest with a white one. */
  blankLightest: boolean;
  /** The physical nib, in millimetres. Drives the SVG `stroke-width` only — it
   *  never changes which lines are drawn. */
  strokeWidthMm: number;
  /** Clearance held between the hatch and every outline, **millimetres on the
   *  page**. A plotter blots where it dwells, and every hatch line ends on a
   *  boundary an outline is already drawing, so the two bleed together; this
   *  buys a gap. Physical, hence millimetres like the nib rather than world
   *  units that would change size with the sheet. `0` disables it and means the
   *  original geometry exactly. Reaction fills use it the same way, since
   *  their stripes end on the walls too. Contour fills ignore it — their rings
   *  are closed loops one spacing in, with no ends to blot. */
  hatchInsetMm: number;
  /** Chain adjacent hatch lines into one pen-down, connecting them at
   *  alternating ends — a boustrophedon. Trades a little ink for a lot of pen
   *  travel. Unlike `orderForTravel` this **does** change what is drawn: a
   *  connector is a stroke. Hatch only; a contour ring is already one stroke. */
  linkHatchEnds: boolean;
  /** What becomes of the closed rings linking makes, where a shape's hatch
   *  lines weld end to end all the way round (a hexagon's six wedges).
   *  Off: nested rings spiral into one seamless stroke (`spiralRings`).
   *  On: they stay true rings, exactly parallel to the edges as hatch is,
   *  each starting at its own pseudo-random point so their blots scatter
   *  instead of lining up. Hatch only; inert unless linking is on. */
  randomRingStarts: boolean;
  /** Reaction fill only: mixed into every shape's seeds, so each value grows
   *  a different pattern. The dialog's reseed button bumps it. Saved with the
   *  other settings, so a pattern worth plotting stays put. */
  reactionSeed: number;
  /** Colour output: each hatch stroke is drawn in the palette colour of the
   *  artwork it fills (the mark's own colour under `drawn`), and each colour
   *  goes in its own layer so it can be plotted with its own pen. Outlines stay
   *  in the pen's ink. Off, the hatch is one `hatch` layer in the ink colour,
   *  exactly as before. */
  colorHatch: boolean;
  /** Which sheet the plot is laid out on. */
  pageSize: PageSizeId;
  /** The `custom` sheet, portrait inches. */
  customWidthIn: number;
  customHeightIn: number;
  /** Swaps the sheet's two dimensions. Meaningless under `fit`, where the page
   *  takes the artwork's own aspect. */
  landscape: boolean;
  /** Unprintable border, inches, on all four sides. The artwork is scaled to fit
   *  what is left and centred in it. */
  marginIn: number;
  /** `fit` only: how wide the *drawing* is, inches. On a real sheet the size is
   *  the sheet's, so this is ignored. */
  artWidthIn: number;
}

/**
 * Ceiling on the hatch inset, millimetres.
 *
 * Well past the bleed of any pen this export is aimed at — the point of the cap
 * is that an inset larger than the hatch spacing erodes a region's fill away
 * entirely, and 2 mm is already generous enough to show that in the preview
 * before it can be reached by accident.
 */
export const MAX_HATCH_INSET_MM = 2;

export const DEFAULT_PLOTTER: PlotterSettings = {
  pen: "black-on-white",
  fillStyle: "hatch",
  minDensity: MIN_DENSITY,
  maxDensity: 10,
  blankLightest: false,
  strokeWidthMm: 0.5,
  hatchInsetMm: 0,
  linkHatchEnds: false,
  randomRingStarts: false,
  reactionSeed: 0,
  colorHatch: false,
  pageSize: "letter",
  customWidthIn: 8,
  customHeightIn: 10,
  landscape: false,
  marginIn: 0.5,
  artWidthIn: 8,
};

/** A pen-down run. Two points on the `RawSeg` path, where a merged run is
 *  collinear by construction; an arbitrary polyline on the polygon path, where
 *  `boundaryStrokes` chains through corners and a contour is a closed loop. */
export interface PlotterStroke {
  pts: [number, number][];
}

/** One pen's worth of line work: every stroke drawn in one colour. */
export interface PlotterHatchGroup {
  color: string;
  /** The hatch in this colour. */
  strokes: PlotterStroke[];
  /** Colour output only: the borders this colour draws — every seam where it
   *  is the darker side, and its stretch of the artwork's outer edge. Empty in
   *  mono, where the boundaries are `outlines` in the ink. */
  borders: PlotterStroke[];
}

export interface PlotterPlot {
  /** Kept apart all the way to the file so each lands in its own Inkscape
   *  layer and can be re-pen'd, reordered or plotted separately. Every hatch
   *  stroke, in plot order — `hatchGroups` flattened. */
  hatch: PlotterStroke[];
  /** The line work by pen colour, in plot order. A single hatch group in the
   *  ink colour unless `colored`; with it, one group per palette colour,
   *  lightest first — the order inks are normally laid down in — each holding
   *  that colour's hatch and its borders. */
  hatchGroups: PlotterHatchGroup[];
  /** Colour output was on: each group is its own layer in the file, and
   *  `outlines` is empty — the borders replace it. */
  colored: boolean;
  outlines: PlotterStroke[];
  /** World units, pen down. */
  penDownLength: number;
  /** World units travelled between strokes, in emit order. */
  penUpLength: number;
  /** Segments before joining, for reporting how much the join won. */
  rawSegments: number;
  /** Page extent in world units — the artwork's own bounds, in display space.
   *  Strokes are already offset so the page starts at (0, 0). */
  width: number;
  height: number;
  /** The offset that was taken off: the rotated artwork's min corner, in
   *  world units. Geometry built outside the plot (`plotterMatWindow`) takes
   *  the same rotation and this offset to land in register with it. */
  origin: [number, number];
  ink: string;
  paper: string;
}

const clamp = (v: number, lo: number, hi: number) =>
  Math.min(hi, Math.max(lo, v));

/**
 * The tone ladder, lightest first: every density from `min` to `max`, optionally
 * led by `0` — the "leave it blank" rung, which is outlines only.
 *
 * Unlike hatchify's `reachableDensities` there is no skip. That existed so the
 * reachable densities would share lines under the centred scheme; on the
 * division lines every density already contains the lattice ladder, so a skip
 * would only throw away tone levels.
 */
export function plotterDensities(s: PlotterSettings): number[] {
  const lo = clamp(Math.round(s.minDensity), MIN_DENSITY, MAX_DENSITY);
  const hi = clamp(Math.round(s.maxDensity), lo, MAX_DENSITY);
  const out: number[] = s.blankLightest ? [0] : [];
  for (let d = lo; d <= hi; d++) out.push(d);
  return out;
}

/** Merges the visible layers of one kind into a single map, bottom to top. */
function mergeKind(layers: Layer[], kind: "fill" | "hatch") {
  const out: Record<string, string> = {};
  for (const layer of layers) {
    if (!layer.visible || layerKind(layer) !== kind) continue;
    Object.assign(out, layer.painted);
  }
  return out;
}

/**
 * The tone ladder rung each **resolved** colour in the artwork plots at.
 *
 * Keyed on the resolved hex rather than the encoded value, deliberately breaking
 * the usual rule for the same reason `region-outline.ts` does: two swatches from
 * different palettes that resolve to the same colour are one tone on paper and
 * one region on the sheet, so they must not be able to land on different rungs.
 * That is also what lets the contour fill look a region's density up by the very
 * key `regionRings` grouped it under.
 *
 * The range is normalised to what is actually painted, so the darkest colour
 * present always plots at the top of the ladder and the lightest at the bottom.
 * Absolute lightness wastes most of the ramp: the palettes span roughly 12%–88%,
 * and four of them top out at 68%, so a piece drawn from one of those would
 * never reach either end of the density range.
 */
export function plotterTones(
  fills: Record<string, string>,
  s: PlotterSettings,
): Map<string, number> {
  const out = new Map<string, number>();
  const ladder = plotterDensities(s);
  if (ladder.length === 0) return out;

  // Lightness per *encoded* colour, not per trixel: an artwork uses a handful of
  // swatches over thousands of cells, and this is two colour-space conversions.
  const seen = new Map<string, { hex: string; l: number }>();
  for (const key in fills) {
    const encoded = fills[key];
    if (seen.has(encoded)) continue;
    // Rejects a hatch value structurally — it has pipes and no valid "p,c" —
    // and a NO_PRINT marker along with it.
    if (!decodeColor(encoded)) continue;
    // A cell that cannot be placed cannot be drawn, so it must not widen the
    // range either; the ramp is normalised to what actually reaches the paper.
    const tri = stringToTri(key);
    if (!Number.isFinite(tri.q) || !Number.isFinite(tri.r)) continue;
    const hex = resolveColor(encoded);
    seen.set(encoded, { hex, l: oklabLightness(hex) });
  }

  let lo = Infinity;
  let hi = -Infinity;
  for (const { l } of seen.values()) {
    if (l < lo) lo = l;
    if (l > hi) hi = l;
  }
  if (!Number.isFinite(lo)) return out;
  const span = hi - lo;

  // **The blank rung belongs to the lightest colour alone**, picked by its own
  // brightness — not to whatever share of the range rounds down onto it. Spread
  // across `[0, lo … hi]` it took a whole bin: with min = max the ladder is
  // `[0, d]`, and every colour in the lighter half of the artwork went blank.
  // So the blank is decided first, and everything else lands on the hatched
  // rungs exactly where it would with the option off — turning it on changes
  // the lightest colour and nothing else. "Lightest" is in ink terms: the
  // colour that needs the least ink, which on black paper is the darkest one.
  // A single-tone piece has no lightest-of-several to single out, so it keeps
  // its hatch rather than plotting as bare outlines.
  const hatched = ladder[0] === 0 ? ladder.slice(1) : ladder;
  const blank = ladder[0] === 0 && span > 1e-6;
  if (hatched.length === 0) return out;
  const inkOf = (l: number) => {
    // 1 = the darkest thing in the artwork, 0 = the lightest. A single-tone
    // piece has no range to normalise against, so it falls back to absolute
    // lightness rather than dividing by zero and plotting one arbitrary density.
    const dark = span > 1e-6 ? (hi - l) / span : 1 - l;
    // Black pen on white paper: dark artwork needs more ink. White on black is
    // the exact reverse — the paper is already the darkest thing on the page.
    return s.pen === "black-on-white" ? dark : 1 - dark;
  };
  let leastInk = Infinity;
  for (const { l } of seen.values()) leastInk = Math.min(leastInk, inkOf(l));

  for (const { hex, l } of seen.values()) {
    const a = inkOf(l);
    // Ties included: two swatches equally light are the same tone on paper.
    if (blank && a <= leastInk + 1e-9) {
      out.set(hex, 0);
      continue;
    }
    const j = clamp(
      Math.round(a * (hatched.length - 1)),
      0,
      hatched.length - 1,
    );
    out.set(hex, hatched[j]);
  }

  return out;
}

/**
 * The hatch direction a trixel takes, from the hex wedge it falls in.
 *
 * Purely geometric — it never consults `painted` — which is what lets the
 * overhang fringe (`fringeCells`) ask the same question of an *empty* cell and
 * get the answer the artwork would have given if that cell had been painted.
 */
function wedgeDir(tri: TriKey, gridDivisions: number): HatchDir {
  const { c, k } = triToHex(tri.q, tri.r, tri.type, gridDivisions);
  return WEDGE_DIR[hexWedgeIndex(tri, c, k, gridDivisions)];
}

/**
 * Turns the whole artwork into hatch marks, all in the pen's colour.
 *
 * Driven by the painted keys rather than by a scan over a region: a plot has no
 * crop, so there is no box to enumerate, and walking what exists is both exact
 * and cheaper than sweeping an area that is mostly empty.
 *
 * **Hatch layers are ignored here**, unlike every other export. A generated tone
 * puts its lines on the lattice's division lines (see `rawSegments`), while an
 * authored hatch layer is centred between them; mixing the two schemes on one
 * sheet reads as a mistake, not as emphasis. So the two are kept mutually
 * exclusive rather than merged: this function serves the `hatch` and `contour`
 * styles, which derive every line from the fills, and the `drawn` style bypasses
 * it entirely for `drawnHatchGeometry`, which plots the authored marks alone.
 */
export function plotterMarks(
  layers: Layer[],
  gridDivisions: number,
  s: PlotterSettings,
): Record<string, string> {
  const marks: Record<string, string> = {};
  if (gridDivisions <= 0) return marks;

  const fills = mergeKind(layers, "fill");
  const ink = PEN_INK[s.pen];
  const tones = plotterTones(fills, s);
  if (tones.size === 0) return marks;

  for (const key in fills) {
    const encoded = fills[key];
    if (!decodeColor(encoded)) continue;
    const tri = stringToTri(key);
    if (!Number.isFinite(tri.q) || !Number.isFinite(tri.r)) continue;

    const density = tones.get(resolveColor(encoded)) ?? 0;
    // Density 0 is the `blankLightest` rung: outlines only, no hatching.
    if (density <= 0) continue;

    marks[key] = encodeHatch({
      dirMask: DIR_BIT[wedgeDir(tri, gridDivisions)],
      density,
      weight: 1,
      color: ink,
    });
  }

  return marks;
}

/**
 * Every hatch segment the marks produce. Clipped to their triangles only —
 * there is no crop rectangle to trim against.
 *
 * **Grid-aligned, not centred** — the one place the plotter's line work differs
 * in *geometry* from the screen's. On paper the shape boundaries are already
 * drawn, as outlines, so a centred hatch sits half a division from them and the
 * tone crowds at every boundary. On the division lines the ladder is uniform
 * straight across an edge.
 *
 * The lattice's own lines are **kept**, not skipped. Dropping them looks right
 * only where an outline happens to stand in for the missing line, and an edge
 * between two cells of the same colour has no outline on it — so skipping opens
 * a double gap every `density` lines through the middle of every flat region.
 * Keeping them means a hatch span can coincide with an outline; `joinRuns`
 * subtracts the outlines from the hatch, which is where the no-overdraw
 * guarantee now comes from.
 */
function rawSegments(marks: Record<string, string>): RawSeg[] {
  const out: RawSeg[] = [];
  for (const g of groupHatchMarks(marks).groups) {
    // Arcs are not expressible as `RawSeg`, which is a collinear span on a
    // family line — `u` plus a range along it — and the whole run-joining and
    // linking pipeline below depends on that collinearity. Skipping them keeps
    // arcs out of the plot rather than emitting them as the straight lines
    // `hatchLinesInBox` would otherwise return for this group.
    if (g.kind === "arc") continue;
    const gen = trisBox(g.tris);
    if (!gen) continue;

    const lines = hatchLinesInBox(g.dir, g.density, gen, "grid");
    if (lines.length === 0) continue;

    for (const t of g.tris) {
      for (const line of lines) {
        const seg = clipSegmentToTriangle(line, t.q, t.r, t.type);
        if (!seg) continue;
        const [x0, y0, x1, y1] = seg;
        const a = along(g.dir, x0, y0);
        const b = along(g.dir, x1, y1);
        out.push({
          dir: g.dir,
          u: hatchU(g.dir, x0, y0),
          t0: Math.min(a, b),
          t1: Math.max(a, b),
        });
      }
    }
  }
  return out;
}

/**
 * Greedily chains segments that share endpoints into the longest polylines it
 * can, so a field of arcs plots as a few long strokes rather than as thousands
 * of separate pen-downs.
 *
 * `joinRuns` is the equivalent for straight work, but it cannot be reused: it
 * operates in `RawSeg` space — a line family, which line of it, and an interval
 * along that line — and merges by overlapping intervals on a shared `u`. Arcs
 * are not collinear with anything, so there is no `u` to group them by. What
 * they do have is exact endpoint coincidence: the radius ladder is symmetric
 * about `SIDE/2`, so an arc entering an edge always meets its neighbour's arc at
 * the same point. That is the only relation this needs.
 *
 * Coordinates are snapped to a thousandth of a world unit to index them, which
 * is coarse next to the ~1e-9 drift that clipping leaves behind and fine next to
 * the ~0.5 spacing of anything meant to be distinct.
 */
function chainSegments(segs: Seg[]): PlotPoly[] {
  const key = (x: number, y: number) =>
    `${Math.round(x * 1000)}:${Math.round(y * 1000)}`;

  // Every segment end, indexed by where it is.
  const ends = new Map<string, number[]>();
  const push = (k: string, i: number) => {
    const l = ends.get(k);
    if (l) l.push(i);
    else ends.set(k, [i]);
  };
  segs.forEach((s, i) => {
    push(key(s[0], s[1]), i);
    push(key(s[2], s[3]), i);
  });

  const used = new Array<boolean>(segs.length).fill(false);

  /** An unused segment touching `k`, and its far end. */
  const step = (k: string): { i: number; to: [number, number] } | null => {
    for (const i of ends.get(k) ?? []) {
      if (used[i]) continue;
      const s = segs[i];
      const atStart = key(s[0], s[1]) === k;
      return { i, to: atStart ? [s[2], s[3]] : [s[0], s[1]] };
    }
    return null;
  };

  const out: PlotPoly[] = [];
  for (let i = 0; i < segs.length; i++) {
    if (used[i]) continue;
    used[i] = true;
    const s = segs[i];
    const pts: [number, number][] = [
      [s[0], s[1]],
      [s[2], s[3]],
    ];

    // Forward from the tail, then backward from the head, so a chain found from
    // its middle still comes out as one polyline.
    for (;;) {
      const tail = pts[pts.length - 1];
      const n = step(key(tail[0], tail[1]));
      if (!n) break;
      used[n.i] = true;
      pts.push(n.to);
    }
    for (;;) {
      const head = pts[0];
      const n = step(key(head[0], head[1]));
      if (!n) break;
      used[n.i] = true;
      pts.unshift(n.to);
    }
    out.push(pts);
  }
  return out;
}

/**
 * The authored hatch layers as plottable geometry: straight families in
 * `RawSeg` space, arcs as chained polylines.
 *
 * Mirrors `rawSegments`, with the one deliberate difference that gives this
 * style its name — the ladder is **centred**, `"center"`, exactly as authored,
 * not snapped to the lattice like a generated tone. That also removes a step the
 * generated path needs: a centred line sits at `(n + ½)·step` and a lattice line
 * at a whole multiple of it, so a drawn mark can never lie along an outline and
 * there is nothing to mask against. Arcs meet the lattice only at single points,
 * so they cannot overdraw either.
 */
function drawnHatchGeometry(marks: Record<string, string>): {
  straight: RawSeg[];
  arcs: PlotPoly[];
} {
  const straight: RawSeg[] = [];
  const arcSegs: Seg[] = [];

  for (const g of groupHatchMarks(marks).groups) {
    if (g.kind === "arc") {
      for (const t of g.tris) {
        for (const seg of arcSegmentsInTri(
          g.dir,
          g.density,
          t.q,
          t.r,
          t.type,
        )) {
          // The outermost radii bulge past the opposite edge; clipping each
          // flattened piece trims them exactly as it trims an over-long line.
          const clipped = clipSegmentToTriangle(seg, t.q, t.r, t.type);
          if (clipped) arcSegs.push(clipped);
        }
      }
      continue;
    }

    const gen = trisBox(g.tris);
    if (!gen) continue;
    const lines = hatchLinesInBox(g.dir, g.density, gen, "center");
    for (const t of g.tris) {
      for (const line of lines) {
        const seg = clipSegmentToTriangle(line, t.q, t.r, t.type);
        if (!seg) continue;
        const a = along(g.dir, seg[0], seg[1]);
        const b = along(g.dir, seg[2], seg[3]);
        straight.push({
          dir: g.dir,
          u: hatchU(g.dir, seg[0], seg[1]),
          t0: Math.min(a, b),
          t1: Math.max(a, b),
        });
      }
    }
  }

  return { straight, arcs: chainSegments(arcSegs) };
}

const dist = (ax: number, ay: number, bx: number, by: number) =>
  Math.hypot(ax - bx, ay - by);

const isClosed = (pts: [number, number][]) =>
  pts.length > 2 &&
  pts[0][0] === pts[pts.length - 1][0] &&
  pts[0][1] === pts[pts.length - 1][1];

/**
 * A closed stroke re-cut to start at whichever of its points is nearest the pen.
 *
 * A loop has no natural beginning, so leaving it where the geometry happened to
 * produce one makes the pen fly to an arbitrary point on a contour it may
 * already be standing next to. Only worth doing once the stroke has been chosen
 * — this is linear in the stroke, where scoring every point of every candidate
 * would be quadratic in the whole plot.
 */
function rotateClosed(
  pts: [number, number][],
  cx: number,
  cy: number,
): [number, number][] {
  const ring = pts.slice(0, -1); // drop the repeated closing point
  let best = 0;
  let bestD = Infinity;
  for (let i = 0; i < ring.length; i++) {
    const d = dist(cx, cy, ring[i][0], ring[i][1]);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  if (best === 0) return pts;
  const rotated = [...ring.slice(best), ...ring.slice(0, best)];
  rotated.push(rotated[0]);
  return rotated;
}

/**
 * Greedy nearest-neighbour ordering, reversing a stroke when its far end is the
 * nearer one and re-cutting a closed one to start where the pen already is.
 * Ordering only — it cannot change what is drawn, only how long the pen spends
 * in the air getting there.
 *
 * O(n^2), and skipped above `MAX_TRAVEL_N` where that would stall the export.
 * A hatched crop runs in the low thousands of strokes, well inside the cap; a
 * contour fill produces far fewer, since a whole ring is one stroke.
 */
const MAX_TRAVEL_N = 8000;

function orderForTravel(
  strokes: PlotterStroke[],
  keepSeams = false,
): PlotterStroke[] {
  if (strokes.length > MAX_TRAVEL_N) return strokes;
  const used = new Array(strokes.length).fill(false);
  const out: PlotterStroke[] = [];
  let cx = 0;
  let cy = 0;

  for (let n = 0; n < strokes.length; n++) {
    let best = -1;
    let bestD = Infinity;
    let bestFlip = false;
    for (let i = 0; i < strokes.length; i++) {
      if (used[i]) continue;
      const p = strokes[i].pts;
      const a = p[0];
      const b = p[p.length - 1];
      const da = dist(cx, cy, a[0], a[1]);
      if (da < bestD) {
        bestD = da;
        best = i;
        bestFlip = false;
      }
      const db = dist(cx, cy, b[0], b[1]);
      if (db < bestD) {
        bestD = db;
        best = i;
        bestFlip = true;
      }
    }
    if (best < 0) break;
    used[best] = true;
    const chosen = strokes[best].pts;
    const pts = isClosed(chosen)
      ? keepSeams
        ? chosen
        : rotateClosed(chosen, cx, cy)
      : bestFlip
        ? [...chosen].reverse()
        : chosen;
    out.push({ pts });
    const end = pts[pts.length - 1];
    cx = end[0];
    cy = end[1];
  }

  return out;
}

/** One trixel emitting hatch for one region: either a painted cell, or a fringe
 *  cell the region's rounded ring bulges into. */
interface HatchCell {
  tri: TriKey;
  dir: HatchDir;
  density: number;
  region: number;
}

/**
 * The trixels a region's rounded ring can reach that the region does not own.
 *
 * A rounded corner leaves the lattice in **two** directions. Where it is convex
 * it cuts into the region's own trixels, and clipping the hatch to the ring is
 * the whole fix. Where it is **reflex** it does the opposite: the ring bulges
 * *past* the trixels into a neighbouring cell, which no painted cell hatches —
 * so the outline drew an arc around blank paper. The excursion is not small: at
 * a 60° reflex wedge the arc stands a full `r` clear of the vertex, and `r`
 * runs to one cell stride (`ROUND_RADIUS_AT_FULL`).
 *
 * So give the overhang a source cell. Every neighbour within reach emits hatch
 * at **the region's** density and **its own** wedge direction — the same
 * `wedgeDir` painted cells use, which needs no paint to answer — and the region
 * clip in `rawSegmentsInRegions` then trims it to exactly the crescent.
 *
 * Whole cells, not a dilated triangle. Inflating a painted triangle's clip
 * half-planes is a smaller change but spills into same-region neighbours whose
 * wedge direction differs, cross-hatching along every wedge seam inside a
 * region; and the two cells flanking a reflex wedge both reach into it, with
 * different directions, so they overlap. A lattice cell has exactly one wedge,
 * so cell-sized extensions are disjoint by construction.
 *
 * The extension costs no strokes. `hatchLinesInBox(…, "grid")` places lines at
 * absolute `n·step`, so a fringe cell's lines are collinear continuations of
 * the ones they abut and `joinRuns` merges the two into a single run.
 *
 * Cells of *another* colour are candidates too: where A is reflex, B is convex
 * and cut back by the same arc (`cornerAt` takes `acos(dot)`, which is
 * orientation-independent), so the two abut rather than overlap. A `NO_PRINT`
 * marker is a candidate for the same reason, and forces its corner sharp
 * upstream anyway, so it produces no bulge to fill.
 */
function fringeCells(
  fills: Record<string, string>,
  indexFor: (encoded: string | undefined) => number | undefined,
  densities: number[],
  radius: number,
  gridDivisions: number,
): HatchCell[] {
  const world = radius * ROUND_RADIUS_AT_FULL;
  if (!(world > 0) || gridDivisions <= 0) return [];
  // How far the bulge can reach, in edge steps: the arc stands at most `world`
  // clear of the vertex and one step advances at least `H`, so this covers it
  // whatever the corner. Over-reaching costs Clipper time and nothing else —
  // a cell the ring does not actually cover clips away to nothing.
  const depth = 1 + Math.ceil(world / H);

  const own = new Map<number, TriKey[]>();
  for (const key in fills) {
    const region = indexFor(fills[key]);
    if (region === undefined) continue;
    const tri = stringToTri(key);
    if (!Number.isFinite(tri.q) || !Number.isFinite(tri.r)) continue;
    const list = own.get(region);
    if (list) list.push(tri);
    else own.set(region, [tri]);
  }

  const out: HatchCell[] = [];
  for (const [region, cells] of own) {
    const density = densities[region] ?? 0;
    // Density 0 is the `blankLightest` rung: outlines only, so nothing to
    // extend. Same test `plotterMarks` applies to a painted cell.
    if (density <= 0) continue;

    // Seeding `seen` with the region's own cells is what makes every trixel the
    // walk reaches a cell the region does not own — unpainted, NO_PRINT, or
    // another colour.
    const seen = new Set(cells.map(triToString));
    let frontier = cells;
    for (let step = 0; step < depth; step++) {
      const next: TriKey[] = [];
      for (const t of frontier) {
        for (const n of triEdgeNeighbors(t)) {
          const k = triToString(n);
          if (seen.has(k)) continue;
          seen.add(k);
          next.push(n);
          out.push({
            tri: n,
            dir: wedgeDir(n, gridDivisions),
            density,
            region,
          });
        }
      }
      frontier = next;
    }
  }
  return out;
}

/**
 * The hatch, clipped to the **rounded** regions rather than to bare triangles.
 *
 * The lines are generated exactly as `rawSegments` generates them, and still
 * clipped to their own triangle first — that is what keeps each trixel drawing
 * the direction its hex wedge asks for. The extra pass is what rounding needs:
 * at a rounded corner the region's edge has left the lattice, so a
 * triangle-clipped line pokes straight through the arc the outline is drawing.
 *
 * The emitting cells are the painted trixels **plus** `fringeCells` — the ones
 * a reflex corner bulges into, which no painted trixel would otherwise hatch.
 * Both kinds go through the same clip, so the region ring decides the extent of
 * every line in both directions.
 *
 * Clipping is batched **per region and line family**, not per segment: Clipper
 * costs far more to set up than to run, and a region's whole hatch goes through
 * in one call. Lines are generated per **(family, density)** rather than per
 * mark group, because a fringe cell carries its region's density and its own
 * direction and so need not match any group the marks produced.
 *
 * Clipper drops a line lying exactly *on* the clip boundary, which is why this
 * path passes no mask to `joinRuns`. The grid-aligned hatch sits on the lattice
 * and an outline is already drawing every boundary stretch of it; the clip
 * removes precisely those spans, and it does so against the true rounded
 * boundary rather than against the straight lattice edge the outline has left.
 */
/** One region's hatch in one line family, still as intervals on their lines.
 *  `density` is the region's, so it is the same for every segment here — which
 *  is what gives the family a single line spacing to reason about. */
interface HatchBucket {
  dir: RawSeg["dir"];
  density: number;
  region: number;
  segs: RawSeg[];
}

/**
 * Every `(trixel, density)` pair the plot lays hatch on.
 *
 * The lattice's own account of the tone map, and the only thing the linker needs
 * to decide whether a connector is ink its tone already owns — see
 * `connectorInTone`. Painted cells and the rounding fringe are both in it,
 * because both hatch; a trixel in neither draws nothing.
 *
 * **A pair, not a lookup from trixel to density**, because one trixel can carry
 * two. Where a region's rounded ring bulges past the lattice at a reflex corner
 * the fringe hatches the crescent it left behind — inside a cell that is painted
 * some other colour, at *the region's* density rather than that cell's. Keyed by
 * the trixel alone, one of the two silently wins, and under rounding that
 * refused every connector the fringe had a hand in: measured on basketweave at
 * radius 0.6, **all** 2280 of them.
 */
type ToneMap = Set<string>;

const toneKey = (tri: TriKey, density: number) =>
  `${triToString(tri)}|${density}`;

function hatchBuckets(
  marks: Record<string, string>,
  fills: Record<string, string>,
  regions: PlotRegion[],
  densities: number[],
  radius: number,
  gridDivisions: number,
  api: ClipperApi,
  /** Only these cells hatch — how a contour plot hatches just the shapes a
   *  contour cannot fill. All of them when absent. */
  keep?: (cell: HatchCell) => boolean,
): {
  buckets: HatchBucket[];
  toneOf: ToneMap;
  toneByRegion: Map<number, ToneMap>;
} {
  const regionOf = new Map<string, number>();
  regions.forEach((r, i) => regionOf.set(r.fill, i));
  const resolved = new Map<string, number | undefined>();
  const indexFor = (encoded: string | undefined) => {
    if (encoded === undefined) return undefined;
    if (!resolved.has(encoded)) {
      resolved.set(
        encoded,
        decodeColor(encoded) ? regionOf.get(resolveColor(encoded)) : undefined,
      );
    }
    return resolved.get(encoded);
  };

  const cells: HatchCell[] = [];
  for (const g of groupHatchMarks(marks).groups) {
    if (g.kind === "arc") continue; // see `rawSegments`
    for (const t of g.tris) {
      const region = indexFor(fills[triToString(t)]);
      if (region === undefined) continue;
      cells.push({ tri: t, dir: g.dir, density: g.density, region });
    }
  }
  cells.push(...fringeCells(fills, indexFor, densities, radius, gridDivisions));
  if (keep) {
    const kept = cells.filter(keep);
    cells.length = 0;
    cells.push(...kept);
  }

  const toneOf: ToneMap = new Set();
  // The same, one colour at a time, for colour output: there a connector may
  // only run over cells its own pen is hatching, so a neighbour of another
  // colour at the same density must refuse it rather than admit it.
  const toneByRegion = new Map<number, ToneMap>();
  for (const cell of cells) {
    const key = toneKey(cell.tri, cell.density);
    toneOf.add(key);
    let own = toneByRegion.get(cell.region);
    if (!own) toneByRegion.set(cell.region, (own = new Set()));
    own.add(key);
  }

  /** Emitting cells bucketed by the line geometry they share. */
  const families = new Map<
    string,
    { dir: HatchDir; density: number; cells: HatchCell[] }
  >();
  for (const cell of cells) {
    const fk = `${cell.dir}|${cell.density}`;
    const family = families.get(fk);
    if (family) family.cells.push(cell);
    else
      families.set(fk, { dir: cell.dir, density: cell.density, cells: [cell] });
  }

  /** Triangle-clipped lines, bucketed by the region and family they belong to.
   *  A region is one resolved colour, so `density` is the same for every cell
   *  in a bucket — which is what lets the emit loop below snap `u`. */
  const buckets = new Map<
    string,
    { dir: RawSeg["dir"]; density: number; region: number; segs: Seg[] }
  >();

  for (const f of families.values()) {
    const gen = trisBox(f.cells.map((c) => c.tri));
    if (!gen) continue;

    const lines = hatchLinesInBox(f.dir, f.density, gen, "grid");
    if (lines.length === 0) continue;

    for (const { tri, region } of f.cells) {
      const bk = `${region}|${f.dir}`;
      let bucket = buckets.get(bk);
      if (!bucket) {
        bucket = { dir: f.dir, density: f.density, region, segs: [] };
        buckets.set(bk, bucket);
      }
      for (const line of lines) {
        const seg = clipSegmentToTriangle(line, tri.q, tri.r, tri.type);
        if (seg) bucket.segs.push(seg);
      }
    }
  }

  const out: HatchBucket[] = [];
  for (const { dir, density, region, segs } of buckets.values()) {
    // `u` is snapped back onto the ladder it was generated on. Clipper is an
    // integer library and rounds every coordinate to `1/CLIPPER_SCALE`; for the
    // horizontal family `u` is `y` and that rounding is shared by every point
    // on the line, but for the two diagonals `u` is `x ∓ y·SKEW` — a
    // *combination* of two independently rounded coordinates, read at a
    // different point on each piece. Measured spread: 1.5e-3, against
    // `joinRuns`' `U_TOL` of 1e-4. So a diagonal line arrived as fifteen
    // different lines and `joinRuns` could not merge any of it — not the
    // fringe's continuations, and not the pieces every arc had already split.
    //
    // Exact, not a widened tolerance: every line here was generated at `n·step`
    // by `hatchLinesInBox(…, "grid")`, and `step` is at least `H/MAX_DENSITY`
    // ≈ 2.2 world units, so the snap is unambiguous by three orders of
    // magnitude.
    const step = hatchStep(dir, density);
    const clipped: RawSeg[] = [];
    for (const [x0, y0, x1, y1] of api.clipLines(segs, regions[region].rings)) {
      const a = along(dir, x0, y0);
      const b = along(dir, x1, y1);
      const u = hatchU(dir, x0, y0);
      clipped.push({
        dir,
        u: step > 0 ? Math.round(u / step) * step : u,
        t0: Math.min(a, b),
        t1: Math.max(a, b),
      });
    }
    if (clipped.length > 0) out.push({ dir, density, region, segs: clipped });
  }
  return { buckets: out, toneOf, toneByRegion };
}

/** A joined run as a two-point polyline, so both geometry paths hand the
 *  placement stage the same shape. */
const segPoly = (seg: RawSeg): PlotPoly => {
  const [a, b] = segToPoints(seg);
  return [a, b];
};

/**
 * How far apart two adjacent line ends may be and still be linked, as a
 * multiple of the perpendicular line spacing.
 *
 * Adjacent lines are one spacing apart by construction, so a connector across a
 * boundary running square to the hatch is one spacing long and a shallow one is
 * longer. On the lattice a turn is `1/sin 60°` = 1.155 spacings, because a
 * boundary is a lattice direction and the hatch runs along another; two admits
 * that with room to spare and still refuses a turn along a boundary shallow
 * enough that the connector would read as a drawn line rather than a join. The
 * leap across a notch — the other thing a cap catches — is now refused before
 * this, by the walk: runs that do not overlap in `t` are not stacked, so they
 * are never each other's continuation.
 */
const LINK_MAX_SPACINGS = 2;

/**
 * How close two hatch line ends must be to count as already joined, world
 * units.
 *
 * Well above Clipper's `1/CLIPPER_SCALE` quantum and the arithmetic that
 * rebuilds an endpoint from its snapped `(u, t)`, and two orders of magnitude
 * below the tightest line spacing (`H/MAX_DENSITY` ≈ 2.2), so it can neither
 * miss a real junction nor invent one between neighbouring lines.
 */
const WELD_TOL = 0.05;

/**
 * How finely `connectorInTone` walks a connector, world units.
 *
 * A sixteenth of a cell stride. The thing being looked for is a trixel of the
 * wrong tone under the connector, and a trixel is `H` tall — so the only way to
 * cross one between two samples is to clip a corner, and a corner narrower than
 * this carries no ink worth the pen lifting for. A connector is at most
 * `LINK_MAX_SPACINGS` spacings long, so this is a handful of lattice lookups
 * against the Clipper call it replaced.
 */
const TONE_SAMPLE = H / 16;

/**
 * How far to either side of a sample `connectorInTone` looks, world units.
 *
 * **A connector's whole length usually lies exactly on a lattice edge**, since
 * that is where the hatch lines it joins stopped, so the sample points sit on
 * the one locus where "which trixel is this" has no answer — `worldToTri` hands
 * back whichever side the arithmetic rounds into, which is the wrong one half
 * the time. Asking both sides is the honest question anyway: an edge is shared,
 * and ink laid along it belongs to a tone if *either* neighbour hatches at it.
 *
 * A thousandth of a cell stride. Seven orders above the noise in a coordinate
 * that has been through Clipper, and far below anything the lattice can
 * distinguish, so the only points where the two probes disagree are the ones
 * genuinely on an edge.
 */
const EDGE_PROBE = H / 1000;

/**
 * Is the connector `p → q` ink this tone already owns?
 *
 * **The lattice answers this, not a polygon.** Every point of a connector falls
 * in exactly one trixel, `worldToTri` says which, and `ToneMap` says what that
 * trixel hatches at — so the question "may the pen draw here" reduces to "does
 * the artwork hatch here, at this density", which is the same question the tone
 * ladder already answered for every cell. No offset, no containment, no
 * tolerance on a boundary, and nothing that depends on how Clipper rounded a
 * ring.
 *
 * That is a different question from the polygon containment this replaced, and
 * a better one in both directions. It **refuses** the connector that leaps a
 * notch of another colour even when the two ends are close and the leap is
 * inside the colour's own bounding ring, because the notch's trixels answer
 * with a different density. And it **admits** the connector that runs from one
 * colour into its neighbour where both landed on the same rung of the ladder —
 * one field of tone that happens to be painted in two colours, which a
 * per-region ring cannot see is one field.
 *
 * Only interior samples are taken. The ends sit on the tone's boundary by
 * construction (that is where a hatch line stops), so asking which trixel owns
 * them is asking which side of an edge a point exactly on it falls, and the
 * answer is arbitrary.
 */
function connectorInTone(
  p: [number, number],
  q: [number, number],
  density: number,
  toneOf: ToneMap,
): boolean {
  const dx = q[0] - p[0];
  const dy = q[1] - p[1];
  const len = Math.hypot(dx, dy);
  if (!(len > 0)) return false;

  // The normal, so the two probes straddle the edge a connector running along
  // one lies on. Along the connector they would both fall on the same side.
  const nx = (-dy / len) * EDGE_PROBE;
  const ny = (dx / len) * EDGE_PROBE;

  const hatches = (x: number, y: number) =>
    toneOf.has(toneKey(worldToTri(x, y), density));

  const n = Math.max(3, Math.ceil(len / TONE_SAMPLE));
  for (let k = 1; k < n; k++) {
    const t = k / n;
    const x = p[0] + dx * t;
    const y = p[1] + dy * t;
    if (!hatches(x + nx, y + ny) && !hatches(x - nx, y - ny)) return false;
  }
  return true;
}

/**
 * Adjacent hatch lines chained into one pen-down, joined at alternating ends.
 *
 * The saving is in pen-up travel, and it is large: a hatch band of *n* lines is
 * *n* strokes and *n* lifts, and comes out as one stroke and none. It also cuts
 * the stroke count, which is what `MAX_TRAVEL_N` gates the travel ordering on,
 * so a piece over that cap can drop back under it and get its ordering back.
 *
 * **A connector is drawn ink**, which makes this the one option here that
 * changes the picture rather than just the route — `orderForTravel` cannot, and
 * says so. Two rules keep that honest:
 *
 * - **The connector must be ink its tone already owns**, which `connectorInTone`
 *   asks of the lattice rather than of a polygon.
 * - **The hop is capped** at `LINK_MAX_SPACINGS`, so a link is always a short
 *   step to the neighbouring line and never a traverse of the region.
 *
 * Each line end hosts at most one link, so a run has degree ≤ 2 and the accepted
 * set is a union of simple paths. A union-find refuses the closing link of a
 * cycle, which would otherwise strand a ring of runs with no end to start the
 * pen at — belt and braces next to the walk, which cannot propose one.
 *
 * **A tone at a time, not a colour at a time.** What fixes the line spacing —
 * and so what makes two runs neighbours at all — is the density, and a density
 * is a rung of the ladder that any number of colours can land on. Grouping by
 * colour split a run in half at a boundary where the tone did not change,
 * turned the pen round on both sides of it, and drew two connectors along an
 * edge that reads as the middle of a flat field. Grouping by tone means the
 * lattice's own answer — *does the trixel across this edge hatch at the same
 * density?* — decides it, and where the answer is yes there is no join to make:
 * `joinRuns` has already merged the two into one run, because the hatch was
 * clipped to the tone's outline rather than to each colour's.
 */
function linkHatchRuns(buckets: HatchBucket[], toneOf: ToneMap): PlotPoly[] {
  const out: PlotPoly[] = [];

  // A tone at a time, across **all** its line families: a natural junction is
  // where two families meet, so it is invisible from inside one of them.
  const byTone = new Map<number, Map<HatchDir, RawSeg[]>>();
  for (const b of buckets) {
    let fams = byTone.get(b.density);
    if (!fams) byTone.set(b.density, (fams = new Map()));
    const segs = fams.get(b.dir);
    if (segs) segs.push(...b.segs);
    else fams.set(b.dir, [...b.segs]);
  }

  for (const [density, fams] of byTone) {
    /** A joined run, tagged with the family and the line of it that it sits on
     *  — only runs on neighbouring lines of one family can be connected. */
    interface Run {
      /** `[0]` is the low-`t` end, `[1]` the high-`t` one — the order
       *  `segToPoints` produces, which is what makes "the same end" mean the
       *  same side of the band for every run of a family. */
      ends: [[number, number], [number, number]];
      fam: number;
      line: number;
      t0: number;
      t1: number;
    }
    const runs: Run[] = [];
    const dirs = [...fams.keys()];
    dirs.forEach((dir, fam) => {
      const step = hatchStep(dir, density);
      // Joined across every region on this rung of the ladder, which is what
      // carries a run through a colour boundary the tone does not change at.
      for (const seg of joinRuns(fams.get(dir) as RawSeg[])) {
        const [a, c] = segToPoints(seg);
        runs.push({
          ends: [a, c],
          fam,
          line: step > 0 ? Math.round(seg.u / step) : 0,
          t0: seg.t0,
          t1: seg.t1,
        });
      }
    });
    if (runs.length === 0) continue;

    // ---- Weld the endpoints, to find where lines already meet -------------
    //
    // Two hatch lines that already share a point are already joined: the pen
    // can run through the junction and out the other side for free. Drawing a
    // connector there instead lays a bar across a join that exists — which is
    // what this used to do for 20-44% of its connectors, and it reads as
    // clutter exactly where the artwork is at its tidiest.
    const nEnds = runs.length * 2;
    const at = (id: number) => runs[id >> 1].ends[id & 1];
    const parentE = new Array<number>(nEnds);
    for (let i = 0; i < nEnds; i++) parentE[i] = i;
    const findE = (i: number): number =>
      parentE[i] === i ? i : (parentE[i] = findE(parentE[i]));

    const cells = new Map<string, number[]>();
    for (let id = 0; id < nEnds; id++) {
      const [x, y] = at(id);
      const gx = Math.round(x / WELD_TOL);
      const gy = Math.round(y / WELD_TOL);
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (const other of cells.get(`${gx + dx},${gy + dy}`) ?? []) {
            const [ox, oy] = at(other);
            if (Math.hypot(x - ox, y - oy) <= WELD_TOL) {
              parentE[findE(id)] = findE(other);
            }
          }
        }
      }
      const key = `${gx},${gy}`;
      const list = cells.get(key);
      if (list) list.push(id);
      else cells.set(key, [id]);
    }
    const welded = new Map<number, number[]>();
    for (let id = 0; id < nEnds; id++) {
      const r = findE(id);
      const list = welded.get(r);
      if (list) list.push(id);
      else welded.set(r, [id]);
    }

    // ---- Selection: free joins first, then connectors ---------------------
    const parent = runs.map((_, i) => i);
    const find = (i: number): number =>
      parent[i] === i ? i : (parent[i] = find(parent[i]));
    const taken = runs.map(() => [false, false]);
    const nbr: ({ j: number; je: number } | null)[][] = runs.map(() => [
      null,
      null,
    ]);
    const join = (i: number, ie: number, j: number, je: number) => {
      if (taken[i][ie] || taken[j][je]) return false;
      const ri = find(i);
      const rj = find(j);
      if (ri === rj) return false; // would close a loop
      parent[ri] = rj;
      taken[i][ie] = true;
      taken[j][je] = true;
      nbr[i][ie] = { j, je };
      nbr[j][je] = { j: i, je: ie };
      return true;
    };

    // A junction of exactly two ends is an unambiguous continuation, and it
    // costs nothing — the two points are the same point. Three or more is a
    // crossing with no obvious way through, so it is left alone: it already
    // reads as joined, which is the whole reason not to touch it.
    for (const group of welded.values()) {
      if (group.length !== 2) continue;
      const [a, b] = group;
      if (a >> 1 === b >> 1) continue; // a run meeting itself
      join(a >> 1, a & 1, b >> 1, b & 1);
    }

    // Connectors, only between ends that are genuinely free — an end welded to
    // anything else is spoken for, whether or not the join above took it.
    const isFree = (id: number) => (welded.get(findE(id)) ?? []).length === 1;

    // ---- The serpentine ---------------------------------------------------
    //
    // **A boustrophedon is walked, not matched.** The pen enters a run at one
    // end, leaves by the other, and turns into its neighbour on the line above:
    // so the end a run links *up* on is simply the end it has left, which is
    // whichever of the two nothing has claimed yet. Lines are taken in order, so
    // by the time a run is reached the link down into it has already been made
    // and its exit end is decided.
    //
    // **Matching them by length is what went wrong.** Every candidate in a band
    // is the same length — one spacing across the band, `1/sin 60°` of it along
    // the boundary — so shortest-first was an arbitrary order, and arbitrary
    // orders disagree: run 4 links left to run 5, run 2 links right to run 3,
    // and runs 3 and 4 are left with one free end each on opposite sides and
    // nothing that can join them. Measured on two trixels, 13 runs came out as 4
    // strokes where 2 were possible, and it degraded with size, because a
    // collision anywhere splits the band there. An exit end cannot collide: it
    // is free by definition, and taking it is what makes the next one free.
    const byLine = new Map<string, number[]>();
    const linesOf = new Map<number, number[]>();
    runs.forEach((r, i) => {
      const key = `${r.fam}|${r.line}`;
      const list = byLine.get(key);
      if (list) list.push(i);
      else {
        byLine.set(key, [i]);
        const ls = linesOf.get(r.fam);
        if (ls) ls.push(r.line);
        else linesOf.set(r.fam, [r.line]);
      }
    });

    const maxHop = LINK_MAX_SPACINGS * (H / Math.max(1, density));
    /** Free to host a connector: not already linked, and not welded to
     *  anything — an end that meets another run is spoken for either way. */
    const open = (i: number, e: number) => !taken[i][e] && isFree(i * 2 + e);

    for (const [fam, lines] of linesOf) {
      for (const line of lines.sort((a, b) => a - b)) {
        const next = byLine.get(`${fam}|${line + 1}`);
        if (!next) continue;
        // One run on the line above is one run's continuation, so a line that
        // arrives as two runs either side of a notch does not send both into
        // the same neighbour.
        const spoken = new Set<number>();

        for (const i of byLine.get(`${fam}|${line}`) as number[]) {
          // The exit: the end the pen has not already left by. Both free means
          // this run starts a chain and either will do — `line & 1` so that an
          // untouched band turns on alternating sides, which is the shape the
          // walk produces everywhere else.
          const e = open(i, line & 1)
            ? line & 1
            : open(i, 1 - (line & 1))
              ? 1 - (line & 1)
              : -1;
          if (e < 0) continue;

          // Which run above is this one's continuation: the one it shares the
          // most of its span with. That is a question about the intervals — a
          // line crossing a notch should carry on into whatever is actually
          // above the stretch it is leaving, not into whichever endpoint
          // happens to be nearest. No overlap at all means the two are not
          // stacked and there is no band to turn in.
          let best = -1;
          let bestOverlap = 0;
          for (const j of next) {
            if (spoken.has(j) || !open(j, e)) continue;
            const overlap =
              Math.min(runs[i].t1, runs[j].t1) -
              Math.max(runs[i].t0, runs[j].t0);
            if (overlap > bestOverlap) {
              bestOverlap = overlap;
              best = j;
            }
          }
          if (best < 0) continue;

          const p = runs[i].ends[e];
          const q = runs[best].ends[e];
          if (Math.hypot(p[0] - q[0], p[1] - q[1]) > maxHop) continue;
          if (!connectorInTone(p, q, density, toneOf)) continue;
          if (join(i, e, best, e)) spoken.add(best);
        }
      }
    }

    // ---- Walk each path from an end nothing links into --------------------
    const done = runs.map(() => false);
    const emit = (start: number, startEnd: number) => {
      const pts: PlotPoly = [];
      const push = (p: [number, number]) => {
        const last = pts[pts.length - 1];
        // A free join is two names for one point; emitting both would leave a
        // zero-length segment in the file.
        if (last && Math.hypot(last[0] - p[0], last[1] - p[1]) <= WELD_TOL)
          return;
        pts.push(p);
      };
      let i = start;
      let entry = startEnd;
      for (;;) {
        done[i] = true;
        const exit = 1 - entry;
        push(runs[i].ends[entry]);
        push(runs[i].ends[exit]);
        const link = nbr[i][exit];
        if (!link || done[link.j]) break;
        i = link.j;
        entry = link.je;
      }
      if (pts.length >= 2) out.push(pts);
    };
    for (let i = 0; i < runs.length; i++) {
      if (done[i]) continue;
      if (!taken[i][0]) emit(i, 0);
      else if (!taken[i][1]) emit(i, 1);
    }
    // Nothing should be left — the accepted set is acyclic, so every path has a
    // free end — but a run stranded by a future change must still be drawn.
    for (let i = 0; i < runs.length; i++) if (!done[i]) emit(i, 0);
  }

  return out;
}

/**
 * Into display space. Bounds are always taken *after* this, never before: with
 * no crop to inherit an origin from the page is exactly the artwork's own
 * extent, and measuring first would size it wrongly under a quarter turn, where
 * width and height swap.
 */
const rotate = (polys: PlotPoly[], gridRotation: number): PlotPoly[] =>
  polys.map((poly) =>
    poly.map(([x, y]) => rotatePoint(x, y, gridRotation) as [number, number]),
  );

/** World extent of a set of polylines; the zero box when there are none. */
function boundsOf(polys: PlotPoly[]) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const poly of polys) {
    for (const [x, y] of poly) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  return Number.isFinite(minX)
    ? { minX, minY, maxX, maxY }
    : { minX: 0, minY: 0, maxX: 0, maxY: 0 };
}

/**
 * World units per millimetre on the page, or 0 when there is no valid layout.
 *
 * The conversion needs `PlotterLayout.scale`, which is inches per world unit
 * and is normally read off a finished plot — but the hatch inset has to be
 * known *while* the hatch is being built. It can be: `plotterLayout` reads
 * nothing but the extent, and on this path the hatch is clipped inside the
 * region rings while the outlines **are** those rings, so the outlines alone
 * bound the plot and give the identical figure. An invalid layout (the margin
 * has eaten the page) yields no scale; nothing can be exported there anyway.
 */
function worldPerMm(
  outlinePolys: PlotPoly[],
  gridRotation: number,
  s: PlotterSettings,
): number {
  const b = boundsOf(rotate(outlinePolys, gridRotation));
  const { scale } = plotterLayout(
    { width: b.maxX - b.minX, height: b.maxY - b.minY },
    s,
  );
  return scale > 0 ? 1 / 25.4 / scale : 0;
}

/** A mark map split by colour, in first-seen order; a `null` colour drops
 *  the mark. */
function splitBy(
  marks: Record<string, string>,
  colorOf: (value: string, key: string) => string | null,
): Map<string, Record<string, string>> {
  const out = new Map<string, Record<string, string>>();
  for (const key in marks) {
    const color = colorOf(marks[key], key);
    if (color === null) continue;
    let subset = out.get(color);
    if (!subset) out.set(color, (subset = {}));
    subset[key] = marks[key];
  }
  return out;
}

/**
 * The plot: what the pen draws, in world units, with the page's origin at
 * (0, 0).
 *
 * **Async** because the polygon path loads Clipper on demand — see
 * `clipper-offset.ts`. A square-cornered hatch takes the original `RawSeg` path
 * and resolves without ever touching it.
 */
export async function buildPlotterPlot(
  layers: Layer[],
  gridRotation: number,
  gridDivisions: number,
  s: PlotterSettings,
): Promise<PlotterPlot> {
  const ink = PEN_INK[s.pen];
  const paper = PEN_PAPER[s.pen];

  // The merged map is fed to the region walk **with its NO_PRINT markers
  // intact**: they never draw (every consumer here rejects them through
  // `decodeColor`), but `boundaryVertexDegrees` deliberately admits them, and
  // that is the entire mechanism by which a marker forces a corner to stay
  // sharp. Stripping them would silently round the corners the artist kinked.
  const fills = mergeKind(layers, "fill");
  // One radius for the whole plot. This export merges the fill stack before it
  // looks at any geometry, so a per-layer radius cannot survive — same rule, and
  // same reasoning, as every other export that takes a merged map.
  const radius = layersRoundFraction(layers);

  let hatchPolys: PlotPoly[];
  let outlinePolys: PlotPoly[];
  let rawCount: number;
  // Colour output only: the hatch split by the colour each stroke is drawn in.
  // Split **before** joining and linking, never after — a joined run is free
  // to cross a colour boundary wherever both sides share a tone and a
  // direction, and a linked one is built to. Mono output never fills this and
  // keeps its original path untouched.
  const colored = s.colorHatch;
  let hatchSets: Map<string, PlotPoly[]> | null = colored ? new Map() : null;

  if (s.fillStyle === "drawn") {
    // Nothing here is derived from tone, so there are no regions, no ladder and
    // no Clipper on the straight path — the fills are consulted only for the
    // outlines that make the shapes read under the drawn line work.
    const hatchMarks = mergeKind(layers, "hatch");
    const { straight, arcs } = drawnHatchGeometry(hatchMarks);
    if (colored) {
      // An authored mark carries its own colour; that is the pen it plots in.
      hatchSets = new Map();
      for (const [color, subset] of splitBy(hatchMarks, (v) => {
        const h = decodeHatch(v);
        return h && decodeColor(h.color) ? resolveColor(h.color) : null;
      })) {
        const geo = drawnHatchGeometry(subset);
        hatchSets.set(color, [
          ...joinRuns(geo.straight).map(segPoly),
          ...geo.arcs,
        ]);
      }
    }

    if (radius > 0) {
      // Rounding is a fill effect and still applies to the outlines, which are
      // the only fill-derived geometry left. `regionPolys` flattens the rounded
      // rings itself, so this path stays clear of Clipper — nothing here erodes
      // a polygon, which is the only thing Clipper was ever loaded for.
      outlinePolys = boundaryStrokes(regionPolys(fills, radius));
    } else {
      outlinePolys = joinRuns(outlineSegments(fills)).map(segPoly);
    }

    // No outline mask, unlike the generated hatch: a centred mark cannot lie
    // along a lattice edge, so it cannot retrace an outline. See
    // `drawnHatchGeometry`.
    hatchPolys = [...joinRuns(straight).map(segPoly), ...arcs];
    rawCount = straight.length + arcs.length + outlinePolys.length;
  } else if (
    radius <= 0 &&
    s.fillStyle === "hatch" &&
    s.hatchInsetMm <= 0 &&
    !s.linkHatchEnds
  ) {
    // The original path, untouched: square corners and parallel lines need no
    // polygons, no welding and no Clipper. An inset does need them — it is a
    // polygon erosion — so a square-cornered plot that asks for one goes the
    // other way, where `regionPolys(fills, 0)` hands back the plain lattice
    // rings. With the inset off this is the condition it has always been.
    const marks = plotterMarks(layers, gridDivisions, s);
    // Joined separately so the two stay separable all the way to the file. It
    // costs nothing: an outline sits on a grid line and a hatch line never does
    // (see `edgeDir`), so a shared pass could not have merged them anyway.
    const rawHatch = rawSegments(marks);
    // Always drawn: with the hatch on the division lines, the outlines are what
    // bound each tone — without them the coarse ladder reads as an open field of
    // parallel lines rather than as shapes.
    const rawOutline = outlineSegments(fills);
    const joinedOutline = joinRuns(rawOutline);
    // Masked by the joined outlines: a grid-aligned hatch line lies on the
    // lattice and an outline may already be drawing part of it.
    const joinedHatch = joinRuns(rawHatch, joinedOutline);
    if (colored) {
      hatchSets = new Map();
      for (const [color, subset] of splitBy(marks, (_v, key) =>
        decodeColor(fills[key] ?? "") ? resolveColor(fills[key]) : null,
      )) {
        hatchSets.set(
          color,
          joinRuns(rawSegments(subset), joinedOutline).map(segPoly),
        );
      }
    }

    hatchPolys = joinedHatch.map(segPoly);
    outlinePolys = joinedOutline.map(segPoly);
    rawCount = rawHatch.length + rawOutline.length;
  } else {
    const api = await loadClipper();
    const regions = regionPolys(fills, radius);
    // The closed rings linking welds — within `WELD_TOL`, so they only nearly
    // close — spiralled, or kept with scattered starts. See `randomRingStarts`.
    // Their outer ring sits a whole step in from the boundary, like a contour
    // fill's (measured: median exactly 1), so the spiral starts on it.
    const linkedRings = (polys: PlotPoly[]) =>
      spiralRings(polys, {
        outerReach: 1,
        closeTol: WELD_TOL,
        rings: s.randomRingStarts ? "random" : "spiral",
      });
    // A region's rings *are* its boundaries — an edge interior to one colour
    // never appears in one — so this is the same edge set `outlineSegments`
    // produces, with the shared boundaries drawn once instead of twice.
    outlinePolys = boundaryStrokes(regions);
    rawCount = regions.reduce(
      (n, r) => n + r.rings.reduce((m, ring) => m + ring.length, 0),
      0,
    );

    // The ladder, indexed the way both fills want it. A region *is* a resolved
    // colour, so its density is uniform — which is what lets the hatch fringe
    // give an unpainted cell the density of the region overhanging it.
    const tones = plotterTones(fills, s);
    const densities = regions.map((r) => tones.get(r.fill) ?? 0);

    if (s.fillStyle === "contour") {
      hatchPolys = [];
      /** Per region, the shapes a contour cannot fill, rings and holes. */
      const concaveShapes = new Map<number, PlotPoly[]>();
      regions.forEach((region, i) => {
        const density = densities[i];
        // Density 0 is the `blankLightest` rung: outlines only, no fill.
        if (density <= 0) return;
        // Convex shapes only: a shape with a notch or a hole is hatched
        // below. See `splitConvexShapes`.
        const { convex, concave } = splitConvexShapes(region.rings);
        if (concave.length > 0) concaveShapes.set(i, concave);
        if (convex.length === 0) return;
        // `H / density` is the perpendicular spacing the hatch would have used
        // at this rung — the same for all three families — so a contour lays
        // down the same ink per unit area and the tone ladder carries over.
        // One region's rings at a time: they only nest within their own
        // region, and a spiral needs them nested. A whole step of outer
        // reach: the first ring sits that far in, so the spiral starts on the
        // boundary and leaves no wedge.
        const rings = spiralRings(
          contourFill(convex, H / density, api).map(closeRing),
          { outerReach: 1 },
        );
        hatchPolys.push(...rings);
        if (colored) {
          hatchSets ??= new Map();
          const set = hatchSets.get(region.fill);
          if (set) set.push(...rings);
          else hatchSets.set(region.fill, rings);
        }
      });

      // The rest is hatched exactly as the hatch style would hatch it, cell
      // by cell, for the cells inside a concave shape. A cell is in when its
      // centre or a point near any of its corners is: a rounded region's
      // fringe cells — the only ones outside its own trixels — sit at its
      // inward corners, so they belong to a concave shape, though their
      // centre can fall just outside the rounded ring.
      if (concaveShapes.size > 0) {
        const inShape = (pt: [number, number], shapes: PlotPoly[]) => {
          let inside = false;
          for (const ring of shapes)
            if (pointInRing(pt, ring)) inside = !inside;
          return inside;
        };
        const { buckets, toneOf, toneByRegion } = hatchBuckets(
          plotterMarks(layers, gridDivisions, s),
          fills,
          regions,
          densities,
          radius,
          gridDivisions,
          api,
          (cell) => {
            const shapes = concaveShapes.get(cell.region);
            if (!shapes) return false;
            const { q, r, type } = cell.tri;
            const c = triCenter(q, r, type);
            if (inShape([c.x, c.y], shapes)) return true;
            return getTriVertices(q, r, type).some((v) =>
              inShape(
                [v.x + 0.1 * (c.x - v.x), v.y + 0.1 * (c.y - v.y)],
                shapes,
              ),
            );
          },
        );
        rawCount += buckets.reduce((n, b) => n + b.segs.length, 0);
        const hatchOf = (own: HatchBucket[], tone: ToneMap) =>
          s.linkHatchEnds
            ? linkedRings(linkHatchRuns(own, tone))
            : joinRuns(own.flatMap((b) => b.segs)).map(segPoly);
        hatchPolys.push(...hatchOf(buckets, toneOf));
        if (colored) {
          hatchSets ??= new Map();
          const byRegion = new Map<number, HatchBucket[]>();
          for (const b of buckets) {
            const list = byRegion.get(b.region);
            if (list) list.push(b);
            else byRegion.set(b.region, [b]);
          }
          for (const [region, own] of byRegion) {
            const lines = hatchOf(own, toneByRegion.get(region) ?? new Set());
            const set = hatchSets.get(regions[region].fill);
            if (set) set.push(...lines);
            else hatchSets.set(regions[region].fill, lines);
          }
        }
      }
      rawCount += hatchPolys.length;
    } else if (s.fillStyle === "reaction") {
      // The edge gap applies as it does to the hatch, by eroding the region:
      // the stripes end on the walls, and a pen dwells at an end.
      const inset =
        s.hatchInsetMm > 0
          ? s.hatchInsetMm * worldPerMm(outlinePolys, gridRotation, s)
          : 0;
      const pieces: RdPiece[] = [];
      regions.forEach((region, i) => {
        const density = densities[i];
        // Density 0 is the `blankLightest` rung: outlines only, no fill.
        if (density <= 0) return;
        const rings =
          inset > 0 ? api.offset(region.rings, -inset) : region.rings;
        // `H / density` is the rung's hatch spacing.
        const spacing = H / density;
        // Each shape is grown on its own, so a region's separate islands do
        // not share a pattern across the gap between them. It grows in the
        // shape enlarged by `RD_GROW_SPACINGS` and is trimmed back to it.
        for (const shape of regionShapes(rings)) {
          pieces.push({
            rings: shape,
            domain: api.offset(shape, RD_GROW_SPACINGS * spacing),
            // The pattern settles with its lines this many cells apart.
            cell: spacing / RD_CELLS_PER_SPACING,
            key: i,
          });
        }
      });
      const grown = await reactionDiffusionLines(pieces, {
        seed: s.reactionSeed,
      });
      // Trimmed per piece, to that piece's own outline.
      const byPiece = new Map<number, PlotPoly[]>();
      for (const l of grown) {
        const list = byPiece.get(l.piece);
        if (list) list.push(l.pts);
        else byPiece.set(l.piece, [l.pts]);
      }
      hatchPolys = [];
      for (const [k, paths] of byPiece) {
        // Joined along the outline rather than cut: a cut is a pen lift.
        const trimmed = trimAlongBoundary(paths, pieces[k].rings);
        hatchPolys.push(...trimmed);
        if (colored) {
          hatchSets ??= new Map();
          const fill = regions[pieces[k].key].fill;
          const set = hatchSets.get(fill);
          if (set) set.push(...trimmed);
          else hatchSets.set(fill, trimmed);
        }
      }
      rawCount += hatchPolys.length;
    } else {
      // Holding the hatch clear of the outline is an **erosion of the region**,
      // not a trim off each line's ends. That is what makes the clearance
      // perpendicular: every line stops the same distance from the boundary
      // whatever angle it meets it at, which is the distance ink actually
      // bleeds across. Trimming a fixed length along each line would leave a
      // shallow crossing far closer to the outline than a square one — exactly
      // the case that blots.
      //
      // `api.offset` is the primitive `contourFill` insets with, and it returns
      // empty when a shape is consumed: a region thinner than the gap simply
      // plots as its own outline, which is the honest answer.
      //
      // **Linking erodes nothing of its own.** A gap of 0 means the hatch
      // reaches the outline, whether or not the ends are being chained, so the
      // ink a linked plot lays down is the ink the unlinked one lays down plus
      // the connectors — and where a connector then runs along a boundary it
      // runs along a line the outline layer is drawing anyway. What used to
      // stand in the way was `connectorInTone` having to name the trixel under
      // a sample sitting exactly on a lattice edge; it asks both sides now.
      const inset =
        s.hatchInsetMm > 0
          ? s.hatchInsetMm * worldPerMm(outlinePolys, gridRotation, s)
          : 0;
      const hatchRegions =
        inset > 0
          ? regions.map((r) => ({ ...r, rings: api.offset(r.rings, -inset) }))
          : regions;

      const marks = plotterMarks(layers, gridDivisions, s);
      const { buckets, toneOf, toneByRegion } = hatchBuckets(
        marks,
        fills,
        hatchRegions,
        densities,
        radius,
        gridDivisions,
        api,
      );
      rawCount += buckets.reduce((n, b) => n + b.segs.length, 0);

      // Linking welds a hexagon's six wedges into closed rings, nested one in
      // the next: `spiralRings` makes each stack one seamless stroke.
      hatchPolys = s.linkHatchEnds
        ? linkedRings(linkHatchRuns(buckets, toneOf))
        : joinRuns(buckets.flatMap((b) => b.segs)).map(segPoly);
      if (colored) {
        // A region is one resolved colour, so a bucket already knows its pen.
        hatchSets = new Map();
        const byRegion = new Map<number, HatchBucket[]>();
        for (const b of buckets) {
          const list = byRegion.get(b.region);
          if (list) list.push(b);
          else byRegion.set(b.region, [b]);
        }
        for (const [region, own] of byRegion) {
          hatchSets.set(
            regions[region].fill,
            s.linkHatchEnds
              ? linkedRings(
                  linkHatchRuns(own, toneByRegion.get(region) ?? new Set()),
                )
              : joinRuns(own.flatMap((b) => b.segs)).map(segPoly),
          );
        }
      }
    }
  }

  const rotHatch = rotate(hatchPolys, gridRotation);
  const rotOutline = rotate(outlinePolys, gridRotation);
  const { minX, minY, maxX, maxY } = boundsOf([...rotHatch, ...rotOutline]);

  const place = (polys: PlotPoly[], keepSeams = false): PlotterStroke[] => {
    const out: PlotterStroke[] = polys.map((poly) => ({
      pts: poly.map(([x, y]) => [x - minX, y - minY] as [number, number]),
    }));
    // Ordered within its own layer: the plotter draws one layer at a time, so
    // interleaving them would only add travel. Unconditional — it cannot change
    // what is drawn, only how long the pen spends in the air, so there is
    // nothing to opt out of.
    //
    // **Fill rings keep their seams.** Re-cutting each closed ring to start
    // at the vertex nearest the pen starts nested rings at the same corner,
    // and their blots line up into a ray. `spiralRings` staggers the starts
    // of the rings it cannot spiral; ordering must leave them be.
    return orderForTravel(out, keepSeams);
  };

  // Colour output draws no outline layer. Every boundary is drawn instead in
  // the darker of the two colours it separates — the colour the eye reads the
  // edge in — and joined with that colour's other borders, on that colour's
  // pen. Built from the same region rings the outlines are, rounding and all;
  // the outline set itself is still what masks the hatch and sizes the page,
  // and it covers exactly the same edges.
  const borderSets = colored
    ? colorBorderStrokes(regionPolys(fills, radius), (a, b) => {
        const la = oklabLightness(a);
        const lb = oklabLightness(b);
        return la < lb || (la === lb && a < b) ? a : b;
      })
    : null;

  // Lightest first: the order inks are normally laid down in, so a dark pen
  // never drags through a light one still wet.
  const hatchGroups: PlotterHatchGroup[] = colored
    ? [
        ...new Set([
          ...(hatchSets?.keys() ?? []),
          ...(borderSets?.keys() ?? []),
        ]),
      ]
        .sort(
          (a, b) => oklabLightness(b) - oklabLightness(a) || (a < b ? -1 : 1),
        )
        .map((color) => ({
          color,
          strokes: place(
            rotate(hatchSets?.get(color) ?? [], gridRotation),
            true,
          ),
          borders: place(rotate(borderSets?.get(color) ?? [], gridRotation)),
        }))
        .filter((g) => g.strokes.length > 0 || g.borders.length > 0)
    : [{ color: ink, strokes: place(rotHatch, true), borders: [] }];
  const hatch = hatchGroups.flatMap((g) => g.strokes);
  const outlines = colored ? [] : place(rotOutline);

  let penDownLength = 0;
  let penUpLength = 0;
  let cx = 0;
  let cy = 0;
  // In pen order: each colour's hatch then its borders, then the outlines.
  const drawn = hatchGroups.flatMap((g) => [...g.strokes, ...g.borders]);
  for (const st of [...drawn, ...outlines]) {
    penUpLength += dist(cx, cy, st.pts[0][0], st.pts[0][1]);
    for (let i = 1; i < st.pts.length; i++) {
      penDownLength += dist(
        st.pts[i - 1][0],
        st.pts[i - 1][1],
        st.pts[i][0],
        st.pts[i][1],
      );
    }
    const end = st.pts[st.pts.length - 1];
    cx = end[0];
    cy = end[1];
  }

  return {
    hatch,
    hatchGroups,
    colored,
    outlines,
    penDownLength,
    penUpLength,
    rawSegments: rawCount,
    width: maxX - minX,
    height: maxY - minY,
    origin: [minX, minY],
    ink,
    paper,
  };
}

/** Every pen-down run, in plot order. */
export function allStrokes(plot: PlotterPlot): PlotterStroke[] {
  return [
    ...plot.hatchGroups.flatMap((g) => [...g.strokes, ...g.borders]),
    ...plot.outlines,
  ];
}

/** Colour output's border strokes, all colours. */
export function borderStrokes(plot: PlotterPlot): PlotterStroke[] {
  return plot.hatchGroups.flatMap((g) => g.borders);
}

/** The page, and where the artwork sits on it. All lengths in inches, except
 *  `scale`, which converts world units to inches. */
export interface PlotterLayout {
  pageW: number;
  pageH: number;
  /** The printable box, i.e. the page inset by the margin. */
  innerW: number;
  innerH: number;
  margin: number;
  /** Inches per world unit. */
  scale: number;
  /** Drawn size of the artwork. */
  artW: number;
  artH: number;
  /** Where the plot's (0, 0) lands on the page. */
  offsetX: number;
  offsetY: number;
  /** The margin left no room to draw in — nothing can be exported. */
  invalid: boolean;
}

/** The sheet, portrait inches, before the orientation swap. */
export function pageSizeInches(s: PlotterSettings): { w: number; h: number } {
  if (s.pageSize === "custom") {
    return { w: s.customWidthIn, h: s.customHeightIn };
  }
  const def = PAGE_SIZES.find((p) => p.id === s.pageSize);
  return def && def.w > 0 ? { w: def.w, h: def.h } : { w: 0, h: 0 };
}

/**
 * Lays the plot out on its page: auto-scaled to fit inside the margins, and
 * centred there.
 *
 * Two modes, and the difference is which one is the free variable. On a named
 * sheet the **page** is given and the drawing is scaled down to fit inside it —
 * so a plot always fits the paper actually loaded in the machine. Under `fit`
 * the **drawing** is given (`artWidthIn`) and the page grows to hold it plus its
 * margins, which is the original behaviour: a page that is exactly the artwork.
 *
 * The margin is floored at half a nib. The stroke is centred on its path, so a
 * cap on an edge stroke would otherwise be sliced in half by the page edge —
 * this is the same half-nib the SVG used to carry as an implicit bleed, now
 * expressed as the smallest legal margin.
 *
 * Never scales past what fits: with a big sheet and a small artwork the drawing
 * is enlarged to fill the margins, since world units have no physical size of
 * their own to preserve.
 */
export function plotterLayout(
  // Only the extent is read, and `buildPlotterPlot` needs the scale *before* it
  // has a finished plot to hand — the hatch inset is set in millimetres on the
  // page, so it cannot be resolved to world units until the scale is known.
  plot: { width: number; height: number },
  s: PlotterSettings,
): PlotterLayout {
  const nib = s.strokeWidthMm / 25.4;
  const margin = Math.max(s.marginIn, nib / 2);
  const aw = plot.width;
  const ah = plot.height;

  if (s.pageSize === "fit") {
    const scale = aw > 0 ? s.artWidthIn / aw : 0;
    const artW = aw * scale;
    const artH = ah * scale;
    return {
      pageW: artW + 2 * margin,
      pageH: artH + 2 * margin,
      innerW: artW,
      innerH: artH,
      margin,
      scale,
      artW,
      artH,
      offsetX: margin,
      offsetY: margin,
      invalid: scale <= 0,
    };
  }

  const sheet = pageSizeInches(s);
  const pageW = s.landscape ? sheet.h : sheet.w;
  const pageH = s.landscape ? sheet.w : sheet.h;
  const innerW = pageW - 2 * margin;
  const innerH = pageH - 2 * margin;

  if (innerW <= 0 || innerH <= 0 || aw <= 0 || ah <= 0) {
    return {
      pageW,
      pageH,
      innerW: Math.max(0, innerW),
      innerH: Math.max(0, innerH),
      margin,
      scale: 0,
      artW: 0,
      artH: 0,
      offsetX: margin,
      offsetY: margin,
      invalid: true,
    };
  }

  const scale = Math.min(innerW / aw, innerH / ah);
  const artW = aw * scale;
  const artH = ah * scale;
  return {
    pageW,
    pageH,
    innerW,
    innerH,
    margin,
    scale,
    artW,
    artH,
    offsetX: (pageW - artW) / 2,
    offsetY: (pageH - artH) / 2,
    invalid: false,
  };
}

/** For the numbers that are *scales* rather than coordinates — a page dimension
 *  in inches, or the world-to-inch factor. `fmt`'s three decimals are calibrated
 *  for world units, where they are a rounding error; on a factor of ~0.019 they
 *  are a 7% error in the size of the plot. */
function fmtHi(n: number): string {
  return String(Number(n.toPrecision(12)));
}

const INKSCAPE_NS = "http://www.inkscape.org/namespaces/inkscape";
const SODIPODI_NS = "http://sodipodi.sourceforge.net/DTD/sodipodi-0.0.dtd";

/**
 * Stroke-only SVG at true physical size, in Inkscape layers.
 *
 * The document **is** the page: its `viewBox` is the sheet, measured in inches,
 * and the artwork rides on the layout's transform inside it. So the file opens
 * at the size of the paper the plot was designed for, not at the size of the
 * marks that happen to be on it.
 *
 * Paper, hatch and outlines are three `inkscape:groupmode="layer"` groups rather
 * than one flat pile of paths, so each can be hidden, re-penned, reordered or
 * sent to the plotter on its own — which is how a two-pen or two-pass plot is
 * actually produced. The namespace declaration is what makes Inkscape read them
 * as layers instead of as anonymous groups.
 *
 * The paper is a filled `<rect>` with no stroke: plotter software follows
 * strokes, so it is ignored on the machine, but it is what makes a
 * white-on-black plot legible on screen before anyone commits a pen to paper —
 * and being its own layer it can simply be switched off.
 */
export function plotterSVG(
  plot: PlotterPlot,
  layout: PlotterLayout,
  strokeWidthMm: number,
): string {
  // One user unit is one inch: the page is a physical thing here, not a lattice,
  // so measuring the document in the same unit the user set it in keeps every
  // number in the file readable and the nib conversion trivial.
  const pageW = fmtHi(layout.pageW);
  const pageH = fmtHi(layout.pageH);
  const nib = strokeWidthMm / 25.4;

  const open =
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:inkscape="${INKSCAPE_NS}" ` +
    `xmlns:sodipodi="${SODIPODI_NS}" ` +
    `viewBox="0 0 ${pageW} ${pageH}" ` +
    `width="${pageW}in" height="${pageH}in">`;

  const layer = (
    id: string,
    label: string,
    body: string,
    attrs = "",
  ): string =>
    body
      ? `  <g inkscape:groupmode="layer" id="${id}" inkscape:label="${label}"${attrs}>\n${body}\n  </g>`
      : "";

  const pathsOf = (strokes: PlotterStroke[]) =>
    strokes
      .map((st) => {
        const d = st.pts
          .map((p, i) => `${i === 0 ? "M" : "L"}${fmt(p[0])},${fmt(p[1])}`)
          .join(" ");
        return `      <path d="${d}"/>`;
      })
      .join("\n");

  // Strokes stay in world coordinates and the placement rides on one transform,
  // so re-sizing the page changes exactly one number per layer rather than every
  // path. `stroke-width` is divided by the scale because it is applied in the
  // group's own space — the nib comes out at its true physical width.
  //
  // The transform is emitted at full precision, **not** through `fmt`: the shared
  // 3-decimal rounding is meant for world coordinates, and a scale of ~0.019
  // inches per world unit would lose 7% of the drawing's size to it. Path
  // coordinates keep using `fmt`, where a thousandth of a world unit is 20 nm on
  // the page.
  const place =
    layout.scale > 0
      ? ` transform="translate(${fmtHi(layout.offsetX)},${fmtHi(layout.offsetY)}) scale(${fmtHi(layout.scale)})"`
      : "";
  const penAttrs =
    ` fill="none" stroke="${plot.ink}"` +
    ` stroke-width="${fmtHi(layout.scale > 0 ? nib / layout.scale : nib)}"` +
    ` stroke-linecap="round"`;

  const inked = (
    id: string,
    label: string,
    strokes: PlotterStroke[],
    attrs = penAttrs,
  ) => {
    const body = pathsOf(strokes);
    if (!body) return "";
    return layer(id, label, `    <g${place}${attrs}>\n${body}\n    </g>`);
  };

  // Colour output: one layer per pen colour, stroked in that colour, holding
  // everything that pen draws — its hatch, then its borders, as two labelled
  // groups — so the plotter software can be sent one colour at a time.
  const hatchLayers = plot.colored
    ? plot.hatchGroups.map((g, i) => {
        const attrs = penAttrs.replace(
          ` stroke="${plot.ink}"`,
          ` stroke="${g.color}"`,
        );
        const group = (label: string, strokes: PlotterStroke[]) => {
          const body = pathsOf(strokes);
          return body
            ? `    <g inkscape:label="${label}"${place}${attrs}>\n${body}\n    </g>`
            : "";
        };
        const body = [group("Hatch", g.strokes), group("Borders", g.borders)]
          .filter(Boolean)
          .join("\n");
        return layer(`color-${i + 1}`, `Color ${i + 1} — ${g.color}`, body);
      })
    : [inked("hatch", "Hatch", plot.hatch)];

  const parts = [
    layer(
      "paper",
      "Paper",
      `    <rect x="0" y="0" width="${pageW}" height="${pageH}" fill="${plot.paper}" stroke="none"/>`,
    ),
    ...hatchLayers,
    inked("outlines", "Outlines", plot.outlines),
  ].filter(Boolean);

  return `${open}\n${parts.join("\n")}\n</svg>`;
}

/**
 * The mat's window: the outline of every occupied trixel, as closed rings in
 * the plot's own placed coordinates (rotated and offset exactly as the plot's
 * strokes are, so it registers with them).
 *
 * The union of the same regions the plotter's outlines are drawn from —
 * `regionPolys` over the merged fill stack at the plot's corner radius — so the
 * window follows the drawn edge, rounded corners included. Rounding per colour
 * region and then merging is deliberate: rounding the merged silhouette would
 * round every outer corner where two colours meet, which the artwork keeps
 * sharp. `NO_PRINT` cells are not occupied: `regionPolys` skips them like
 * every other consumer, while still letting them pin corners sharp.
 *
 * An unpainted pocket inside the artwork comes back as a hole in the union,
 * so in the mat it is an island of mat inside the window — exactly "sheet minus
 * occupied".
 */
export async function plotterMatWindow(
  layers: Layer[],
  gridRotation: number,
  plot: PlotterPlot,
): Promise<PlotterStroke[]> {
  const fills = mergeKind(layers, "fill");
  const regions = regionPolys(fills, layersRoundFraction(layers));
  if (regions.length === 0) return [];
  const api = await loadClipper();
  const union = api.union(regions.flatMap((r) => r.rings));
  const [ox, oy] = plot.origin;
  return rotate(union, gridRotation).map((ring) => ({
    pts: ring.map(([x, y]) => [x - ox, y - oy] as [number, number]),
  }));
}

/** Twice the signed area of a ring (shoelace); the sign is its winding. */
function signedArea2(pts: [number, number][]): number {
  let a = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    a += (pts[j][0] - pts[i][0]) * (pts[j][1] + pts[i][1]);
  }
  return a;
}

/**
 * The mat as a file: the sheet's outline minus the outline of every occupied
 * trixel, as **one compound path** — the page rectangle and the window rings
 * (`plotterMatWindow`) as sub-paths of a single `<path>`.
 *
 * Same document as `plotterSVG` — the page in inches, the same size — so the
 * mat and the plot lie on top of each other. Unlike there, the window's points
 * are written in page inches rather than under a transform: the rectangle is
 * the page itself, and one path cannot carry two coordinate systems.
 *
 * Wound for **either fill rule**. `fill-rule="evenodd"` is set, but cutter and
 * plotter software does not all honour it, so the window's outer rings also
 * wind against the rectangle and its holes with it: under non-zero the mat is
 * then the rectangle minus the window plus the islands, the same shape.
 */
export function plotterMatSVG(
  windowRings: PlotterStroke[],
  layout: PlotterLayout,
  strokeWidthMm: number,
  ink: string,
): string {
  const W = layout.pageW;
  const H = layout.pageH;
  const toPage = ([x, y]: [number, number]): [number, number] => [
    layout.offsetX + x * layout.scale,
    layout.offsetY + y * layout.scale,
  ];
  // Rings without a repeated closing point; `Z` closes them.
  const rings = windowRings.map((st) => {
    const pts = st.pts.map(toPage);
    const [a, b] = [pts[0], pts[pts.length - 1]];
    return a[0] === b[0] && a[1] === b[1] ? pts.slice(0, -1) : pts;
  });
  const rect: [number, number][] = [
    [0, 0],
    [W, 0],
    [W, H],
    [0, H],
  ];
  // Union output winds outer rings one way and holes the other; the largest
  // ring is an outer one. Flip them all if it winds with the rectangle.
  const largest = rings.reduce<[number, number][] | null>(
    (best, r) =>
      !best || Math.abs(signedArea2(r)) > Math.abs(signedArea2(best))
        ? r
        : best,
    null,
  );
  const flip =
    largest !== null &&
    Math.sign(signedArea2(largest)) === Math.sign(signedArea2(rect));
  const n = (v: number) => String(Number(v.toFixed(5)));
  const sub = (pts: [number, number][]) =>
    "M" + pts.map(([x, y]) => `${n(x)},${n(y)}`).join(" L") + " Z";
  const d = [rect, ...rings.map((r) => (flip ? [...r].reverse() : r))]
    .map(sub)
    .join(" ");

  const pageW = fmtHi(W);
  const pageH = fmtHi(H);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" ` +
    `viewBox="0 0 ${pageW} ${pageH}" width="${pageW}in" height="${pageH}in">\n` +
    `  <path d="${d}" fill="none" fill-rule="evenodd" stroke="${ink}" ` +
    `stroke-width="${fmtHi(strokeWidthMm / 25.4)}" stroke-linejoin="round"/>\n` +
    `</svg>\n`
  );
}

/** Clamps a persisted settings blob back into range. */
export function normalizePlotterSettings(raw: unknown): PlotterSettings {
  const r = (raw ?? {}) as Partial<Record<keyof PlotterSettings, unknown>>;
  const num = (v: unknown, lo: number, hi: number, dflt: number) =>
    typeof v === "number" && Number.isFinite(v) ? clamp(v, lo, hi) : dflt;

  const minDensity = Math.round(
    num(r.minDensity, MIN_DENSITY, MAX_DENSITY, DEFAULT_PLOTTER.minDensity),
  );
  return {
    pen: r.pen === "white-on-black" ? "white-on-black" : "black-on-white",
    fillStyle:
      r.fillStyle === "contour" ||
      r.fillStyle === "reaction" ||
      r.fillStyle === "drawn"
        ? r.fillStyle
        : "hatch",
    minDensity,
    maxDensity: Math.round(
      num(
        r.maxDensity,
        minDensity,
        MAX_DENSITY,
        Math.max(minDensity, DEFAULT_PLOTTER.maxDensity),
      ),
    ),
    blankLightest:
      typeof r.blankLightest === "boolean"
        ? r.blankLightest
        : DEFAULT_PLOTTER.blankLightest,
    strokeWidthMm: num(r.strokeWidthMm, 0.05, 5, DEFAULT_PLOTTER.strokeWidthMm),
    hatchInsetMm: num(
      r.hatchInsetMm,
      0,
      MAX_HATCH_INSET_MM,
      DEFAULT_PLOTTER.hatchInsetMm,
    ),
    linkHatchEnds:
      typeof r.linkHatchEnds === "boolean"
        ? r.linkHatchEnds
        : DEFAULT_PLOTTER.linkHatchEnds,
    randomRingStarts:
      typeof r.randomRingStarts === "boolean"
        ? r.randomRingStarts
        : DEFAULT_PLOTTER.randomRingStarts,
    reactionSeed:
      typeof r.reactionSeed === "number" && Number.isInteger(r.reactionSeed)
        ? r.reactionSeed
        : DEFAULT_PLOTTER.reactionSeed,
    colorHatch:
      typeof r.colorHatch === "boolean"
        ? r.colorHatch
        : DEFAULT_PLOTTER.colorHatch,
    pageSize: PAGE_SIZES.some((p) => p.id === r.pageSize)
      ? (r.pageSize as PageSizeId)
      : DEFAULT_PLOTTER.pageSize,
    customWidthIn: num(
      r.customWidthIn,
      MIN_PAGE_IN,
      MAX_PAGE_IN,
      DEFAULT_PLOTTER.customWidthIn,
    ),
    customHeightIn: num(
      r.customHeightIn,
      MIN_PAGE_IN,
      MAX_PAGE_IN,
      DEFAULT_PLOTTER.customHeightIn,
    ),
    landscape:
      typeof r.landscape === "boolean"
        ? r.landscape
        : DEFAULT_PLOTTER.landscape,
    marginIn: num(r.marginIn, 0, MAX_MARGIN_IN, DEFAULT_PLOTTER.marginIn),
    artWidthIn: num(
      r.artWidthIn,
      MIN_PAGE_IN,
      MAX_PAGE_IN,
      DEFAULT_PLOTTER.artWidthIn,
    ),
  };
}

/**
 * Canvas preview: the plot as it will be drawn, on its sheet.
 *
 * The paper is drawn at the *page's* aspect, not the box's. Flooding the whole
 * canvas would misrepresent the sheet — and on a white-on-black plot it would
 * read as a black background rather than as black paper. The margin is drawn as
 * a dashed guide, since on a fixed sheet it is the thing that decides how big
 * the drawing comes out and is otherwise invisible.
 */
export function renderPlotterPreview(
  canvas: HTMLCanvasElement,
  plot: PlotterPlot,
  layout: PlotterLayout,
  pxW: number,
  pxH: number,
  strokeWidthMm: number = DEFAULT_PLOTTER.strokeWidthMm,
  view: PreviewView = FIT_VIEW,
): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  canvas.width = pxW;
  canvas.height = pxH;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, pxW, pxH);
  if (layout.pageW <= 0 || layout.pageH <= 0) return;
  // Zoom and pan ride under everything below; only what must stay a fixed
  // size on screen divides by the zoom.
  applyPreviewView(ctx, view);

  // Pixels per inch of page.
  const pad = 8;
  const ppi = Math.min(
    (pxW - 2 * pad) / layout.pageW,
    (pxH - 2 * pad) / layout.pageH,
  );
  if (!(ppi > 0)) return;
  const ox = (pxW - layout.pageW * ppi) / 2;
  const oy = (pxH - layout.pageH * ppi) / 2;

  ctx.save();
  ctx.translate(ox, oy);
  ctx.fillStyle = plot.paper;
  ctx.fillRect(0, 0, layout.pageW * ppi, layout.pageH * ppi);

  if (layout.margin > 0 && layout.innerW > 0 && layout.innerH > 0) {
    ctx.save();
    ctx.strokeStyle = plot.ink;
    ctx.globalAlpha = 0.25;
    ctx.setLineDash([4 / view.zoom, 4 / view.zoom]);
    ctx.lineWidth = 1 / view.zoom;
    ctx.strokeRect(
      layout.margin * ppi,
      layout.margin * ppi,
      layout.innerW * ppi,
      layout.innerH * ppi,
    );
    ctx.restore();
  }

  if (layout.scale > 0 && plot.width > 0) {
    // World units → page inches → preview pixels.
    const s = layout.scale * ppi;
    ctx.translate(layout.offsetX * ppi, layout.offsetY * ppi);
    ctx.scale(s, s);
    ctx.strokeStyle = plot.ink;
    // **The real nib**, converted the same way the SVG converts it: millimetres
    // → inches → world units through `layout.scale`. The preview is the only
    // place the nib can be judged before plotting, and it used to be a fixed
    // hairline here, so widening the pen changed the file and nothing on
    // screen.
    //
    // Floored, not replaced, at a hairline: a fine nib on a large sheet lands
    // well under a pixel, and letting it render that thin hides the density
    // differences the preview exists to judge. So the floor still applies, and
    // above it the stroke tracks the setting.
    const nibWorld = layout.scale > 0 ? strokeWidthMm / 25.4 / layout.scale : 0;
    // The hairline floor is a size on *screen*, so it shrinks in world units as
    // the view zooms in — which is what lets a zoomed preview show the true
    // nib, and whether the dense tones close up, at any page size.
    ctx.lineWidth = Math.max(0.4 / view.zoom, 0.9 / (s * view.zoom), nibWorld);
    ctx.lineCap = "round";
    // A pen has no mitres. Matters only once the nib is wide enough to see,
    // which is exactly when it started being drawn at its true width.
    ctx.lineJoin = "round";
    // One path per pen: the hatch groups in their own colours (a single ink
    // group unless colour output is on), then the outlines in the ink.
    const strokeAll = (strokes: PlotterStroke[], color: string) => {
      ctx.strokeStyle = color;
      ctx.beginPath();
      for (const st of strokes) {
        ctx.moveTo(st.pts[0][0], st.pts[0][1]);
        for (let i = 1; i < st.pts.length; i++) {
          ctx.lineTo(st.pts[i][0], st.pts[i][1]);
        }
      }
      ctx.stroke();
    };
    for (const g of plot.hatchGroups) {
      strokeAll(g.strokes, g.color);
      strokeAll(g.borders, g.color);
    }
    strokeAll(plot.outlines, plot.ink);
  }
  ctx.restore();
}
