/**
 * Bridge between the plotter export and the vendored nib EBB backend — plots
 * straight to an AxiDraw over WebSerial.
 *
 * Copied from watertight-svg (`src/plot/plot.ts`), which is where the session,
 * bounds and homing rules below were worked out; its geometry adapter
 * (`pathsToStrokes` / `placeForMachine`) is replaced by `plotterArtwork`,
 * `layoutSheet` and `placePasses`, which read a `PlotterPlot` instead. See docs/exports.md, "Plotting to an AxiDraw".
 *
 * Main thread only: WebSerial lives on `navigator`.
 */

import { EBBBackend } from "./vendor/ebb.ts";
import { PlotEmitter } from "./vendor/events.ts";
import { WebSerialTransport, requestEbbPort } from "./vendor/web-serial.ts";
import type { EbbTransport } from "./vendor/transport.ts";
import type { Stroke } from "./vendor/stroke.ts";
import type { Profile, ResolvedProfile } from "./vendor/job.ts";
import { MACHINE_ENVELOPES, type Envelope } from "./vendor/envelope.ts";
import type {
  PlotterLayout,
  PlotterPlot,
  PlotterStroke,
} from "@/lib/plotter-export";

export type { Profile, EbbTransport, Envelope, Stroke };
export { WebSerialTransport, requestEbbPort, MACHINE_ENVELOPES };

/** WebSerial is Chromium-only; the plot controls stay hidden without it. */
export function isPlottingSupported(): boolean {
  return typeof navigator !== "undefined" && "serial" in navigator;
}

/** Page rectangle in mm. */
export interface Page {
  widthMM: number;
  heightMM: number;
}

/**
 * Rotate a placed stroke list 90° counter-clockwise, carrying the page with it.
 *
 * `(x, y) -> (y, pageWidth - x)`. A true rotation, not a mirror. The page's
 * original **top-right** corner lands on the new origin, which is what makes
 * this the right direction: the machine homes at the origin, and turning a
 * portrait sheet counter-clockwise onto the bed puts its top-right corner
 * under the parked pen.
 */
export function rotateStrokesCCW(
  strokes: Stroke[],
  page: Page,
): { strokes: Stroke[]; page: Page } {
  const w = page.widthMM;
  return {
    strokes: strokes.map((s) => ({
      ...s,
      points: s.points.map((p) => ({ x: p.y, y: w - p.x })),
    })),
    page: { widthMM: page.heightMM, heightMM: page.widthMM },
  };
}

/**
 * Lay the page landscape, always.
 *
 * An AxiDraw's X travel is the gantry and is the longer axis — the A4 model is
 * 280x218, sized for US Letter *landscape*. Rather than deciding per-document
 * whether a rotation is needed, portrait pages are simply turned 90°
 * counter-clockwise every time. One rule, one orientation, nothing to
 * configure and nothing to get wrong: the paper always goes on the bed the
 * same way round.
 */
export function orientLandscape(
  strokes: Stroke[],
  page: Page,
): { strokes: Stroke[]; page: Page; rotated: boolean } {
  if (page.widthMM >= page.heightMM) return { strokes, page, rotated: false };
  return { ...rotateStrokesCCW(strokes, page), rotated: true };
}

/** One pen's share of the plot: everything drawn in one colour, in order. */
export interface PlotPass {
  color: string;
  /** What the pass draws, when the colour alone does not say: mono's hatch
   *  and edges share one ink. Absent for a colour pass. */
  label?: string;
  /** Absolute mm on the machine bed, sheet corner on the origin. */
  strokes: Stroke[];
  /** Pen-down length, mm. */
  drawMm: number;
  /** Pen-up travel, mm, from the origin through every stroke and back. */
  travelMm: number;
}

/**
 * The drawing as the export built it, before it is put on any sheet: one
 * stroke list per pen, in millimetres from the drawing's own top-left.
 *
 * **Same geometry as the file**: every point goes through the scale
 * `plotterSVG` writes on its groups (inches per world unit), then into mm —
 * only the page offset is left out, because the plot modal chooses its own
 * sheet. **Same order as the file**: colour groups as `hatchGroups` lists them
 * (lightest first), each its hatch then its borders; in mono there are two
 * passes in the one ink, the hatch then the edges, so the edges can be drawn
 * with a different pen (or redone) on their own.
 *
 * The size is the export's on purpose. Hatch spacing and the edge gap are set
 * in millimetres at that scale, so a different sheet must never rescale the
 * drawing — it only decides where the drawing goes, and how many fit.
 */
export interface PlotArtwork {
  passes: { color: string; label?: string; strokes: Stroke[] }[];
  widthMm: number;
  heightMm: number;
}

export function plotterArtwork(
  plot: PlotterPlot,
  layout: PlotterLayout,
): PlotArtwork {
  const k = layout.scale * 25.4;
  const toStrokes = (list: PlotterStroke[]): Stroke[] => {
    const out: Stroke[] = [];
    for (const st of list) {
      if (st.pts.length < 2) continue;
      out.push({ points: st.pts.map(([x, y]) => ({ x: x * k, y: y * k })) });
    }
    return out;
  };
  const passes = (
    plot.colored
      ? plot.hatchGroups.map((g) => ({
          color: g.color,
          strokes: [...toStrokes(g.strokes), ...toStrokes(g.borders)],
        }))
      : [
          { color: plot.ink, label: "Hatch", strokes: toStrokes(plot.hatch) },
          {
            color: plot.ink,
            label: "Edges",
            strokes: toStrokes(plot.outlines),
          },
        ]
  ).filter((p) => p.strokes.length > 0);
  return { passes, widthMm: plot.width * k, heightMm: plot.height * k };
}

/** The sheet the drawing goes on, and how many copies to put there. */
export interface SheetSpec {
  /** The paper, mm, either way round — it is always laid landscape. */
  widthMm: number;
  heightMm: number;
  marginMm: number;
  /** Space between copies, mm. */
  gapMm: number;
  copies: number;
}

export interface SheetLayout {
  /** The sheet on the bed, mm: always landscape, top-left on the origin. */
  page: Page;
  /** Each copy turned 90° clockwise, because that fits the copies better. */
  rotated: boolean;
  cols: number;
  rows: number;
  /** Top-left of each copy on the sheet, in plot order (serpentine). */
  origins: { x: number; y: number }[];
  /** The most copies this sheet holds, at the better rotation. */
  capacity: number;
  /** Copies actually placed: `min(copies, capacity)`. */
  placed: number;
}

/**
 * Lay copies of a `w × h` drawing out on a sheet.
 *
 * **The sheet is always landscape**, watertight's one rule: an AxiDraw's long
 * travel is the gantry, so the paper goes on the bed the same way round every
 * time, top-left corner under the parked pen, and nothing needs configuring.
 * It is the *drawing* that turns instead — 90° clockwise, chosen automatically:
 * upright whenever upright holds the copies asked for, turned when only turned
 * does (or when neither does, whichever holds more). The block of copies is
 * centred in the margins.
 *
 * Copies are numbered in a serpentine — left to right, then back — so that
 * each pass's travel between copies is a step, not a carriage return.
 */
export function layoutSheet(
  widthMm: number,
  heightMm: number,
  spec: SheetSpec,
): SheetLayout {
  const L = Math.max(spec.widthMm, spec.heightMm);
  const S = Math.min(spec.widthMm, spec.heightMm);
  const fit = (w: number, h: number) => {
    const cols =
      w > 0
        ? Math.max(
            0,
            Math.floor(
              (L - 2 * spec.marginMm + spec.gapMm + 1e-6) / (w + spec.gapMm),
            ),
          )
        : 0;
    const rows =
      h > 0
        ? Math.max(
            0,
            Math.floor(
              (S - 2 * spec.marginMm + spec.gapMm + 1e-6) / (h + spec.gapMm),
            ),
          )
        : 0;
    return { cols, rows, cap: cols * rows };
  };
  const want = Math.max(1, Math.round(spec.copies));
  const up = fit(widthMm, heightMm);
  const turned = fit(heightMm, widthMm);
  const rotated =
    up.cap >= want ? false : turned.cap >= want ? true : turned.cap > up.cap;
  const g = rotated ? turned : up;
  const w = rotated ? heightMm : widthMm;
  const h = rotated ? widthMm : heightMm;

  const placed = Math.min(want, g.cap);
  const cols = Math.min(g.cols, placed);
  const rows = cols > 0 ? Math.ceil(placed / cols) : 0;
  const blockW = cols * w + Math.max(0, cols - 1) * spec.gapMm;
  const blockH = rows * h + Math.max(0, rows - 1) * spec.gapMm;
  const x0 = (L - blockW) / 2;
  const y0 = (S - blockH) / 2;
  const origins: { x: number; y: number }[] = [];
  for (let r = 0; r < rows; r++) {
    for (let i = 0; i < cols && origins.length < placed; i++) {
      const c = r % 2 === 0 ? i : cols - 1 - i;
      origins.push({
        x: x0 + c * (w + spec.gapMm),
        y: y0 + r * (h + spec.gapMm),
      });
    }
  }
  return {
    page: { widthMM: L, heightMM: S },
    rotated,
    cols,
    rows,
    origins,
    capacity: Math.max(up.cap, turned.cap),
    placed,
  };
}

/**
 * What one copy is: the box `layoutSheet` tiles, and where the drawing sits in
 * it. For a bare drawing the box is the drawing and the offset is zero. For a
 * **whole page** it is the export's page, with the drawing at the export's own
 * offset — so each copy is that page exactly as the file would print it, and a
 * sheet of them cuts apart into the pages.
 */
export interface CopyCell {
  widthMm: number;
  heightMm: number;
  offsetX: number;
  offsetY: number;
}

export function drawingCell(art: PlotArtwork): CopyCell {
  return {
    widthMm: art.widthMm,
    heightMm: art.heightMm,
    offsetX: 0,
    offsetY: 0,
  };
}

export function pageCell(layout: PlotterLayout): CopyCell {
  return {
    widthMm: layout.pageW * 25.4,
    heightMm: layout.pageH * 25.4,
    offsetX: layout.offsetX * 25.4,
    offsetY: layout.offsetY * 25.4,
  };
}

/**
 * The machine-ready passes for a sheet: each pen's strokes for every copy, in
 * copy order. One pass draws its colour on all the copies before the pen is
 * changed, so a sheet of six costs no more pen swaps than a sheet of one —
 * and every pass shares the one layout, which is what keeps the colours in
 * register.
 */
export function placePasses(
  art: PlotArtwork,
  sheet: SheetLayout,
  cell: CopyCell = drawingCell(art),
): PlotPass[] {
  const h = cell.heightMm;
  return art.passes.map((pass) => {
    const strokes: Stroke[] = [];
    for (const o of sheet.origins) {
      for (const st of pass.strokes) {
        strokes.push({
          // Clockwise quarter turn of the copy, about its own cell:
          // (x, y) → (h − y, x), so the turned copy is h wide.
          points: st.points.map((p) => {
            const x = p.x + cell.offsetX;
            const y = p.y + cell.offsetY;
            return sheet.rotated
              ? { x: o.x + (h - y), y: o.y + x }
              : { x: o.x + x, y: o.y + y };
          }),
        });
      }
    }
    return withLengths({ color: pass.color, label: pass.label, strokes });
  });
}

function withLengths(p: {
  color: string;
  label?: string;
  strokes: Stroke[];
}): PlotPass {
  return {
    ...p,
    drawMm: drawLength(p.strokes),
    travelMm: travelLength(p.strokes),
  };
}

/** Cut-mark ticks: this long, and kept this far off the cards so a mark never
 *  lands on one. */
export const CUT_MARK_MM = 6;
export const CUT_MARK_OFFSET_MM = 1.5;

/**
 * Trim marks for a sheet of copies: a short tick in line with every edge of
 * every copy, drawn **outside the block** of copies — in the sheet's border,
 * never across a card — so the sheet can be trimmed and cut apart with a ruler.
 * A gutter between copies (spacing > 0) has two edges, and gets a tick for
 * each.
 *
 * Ticks shrink to the border they have, and vanish below 2 mm: a block that
 * runs to the edge of the sheet has nowhere to put them, which is reported
 * (null) rather than drawn off the page.
 */
export function cutMarks(
  sheet: SheetLayout,
  cell: CopyCell,
  gapMm: number,
): Stroke[] | null {
  if (sheet.placed === 0) return [];
  const w = sheet.rotated ? cell.heightMm : cell.widthMm;
  const h = sheet.rotated ? cell.widthMm : cell.heightMm;
  const left = Math.min(...sheet.origins.map((o) => o.x));
  const top = Math.min(...sheet.origins.map((o) => o.y));
  const right = left + sheet.cols * w + (sheet.cols - 1) * gapMm;
  const bottom = top + sheet.rows * h + (sheet.rows - 1) * gapMm;
  const lenX = Math.min(
    CUT_MARK_MM,
    left - CUT_MARK_OFFSET_MM,
    sheet.page.widthMM - right - CUT_MARK_OFFSET_MM,
  );
  const lenY = Math.min(
    CUT_MARK_MM,
    top - CUT_MARK_OFFSET_MM,
    sheet.page.heightMM - bottom - CUT_MARK_OFFSET_MM,
  );
  if (lenX < 2 || lenY < 2) return null;

  // Every edge position along each axis, de-duplicated (abutting copies
  // share an edge, so it is cut once and marked once).
  const edges = (start: number, n: number, size: number) => {
    const out: number[] = [];
    for (let i = 0; i < n; i++) {
      const a = start + i * (size + gapMm);
      for (const v of [a, a + size]) {
        if (!out.some((u) => Math.abs(u - v) < 0.01)) out.push(v);
      }
    }
    return out;
  };
  const xs = edges(left, sheet.cols, w);
  const ys = edges(top, sheet.rows, h);
  const seg = (ax: number, ay: number, bx: number, by: number): Stroke => ({
    points: [
      { x: ax, y: ay },
      { x: bx, y: by },
    ],
  });
  const o = CUT_MARK_OFFSET_MM;
  const out: Stroke[] = [];
  // Above the block left to right, down the right side, below right to
  // left, up the left side: one lap of the sheet, no back-tracking.
  for (const x of xs) out.push(seg(x, top - o - lenY, x, top - o));
  for (const y of ys) out.push(seg(right + o, y, right + o + lenX, y));
  for (const x of [...xs].reverse())
    out.push(seg(x, bottom + o, x, bottom + o + lenY));
  for (const y of [...ys].reverse())
    out.push(seg(left - o - lenX, y, left - o, y));
  return out;
}

/**
 * `pass` with the cut marks drawn **first**, in its own pen. Every pen
 * opens on the same marks, so they prime the pen on paper that will be
 * trimmed away, and show registration before any artwork is drawn: a pen
 * that lands beside the previous pen's marks is off. The marks begin at the
 * block's top-left corner, nearest the origin the pen starts from.
 */
export function withCutMarks(pass: PlotPass, marks: Stroke[]): PlotPass {
  if (marks.length === 0) return pass;
  return withLengths({
    color: pass.color,
    label: pass.label,
    strokes: [...marks, ...pass.strokes],
  });
}

/** Above this many strokes the O(n²) reorder in `retraceStrokes` is skipped,
 *  as `orderForTravel` skips its own. */
const MAX_RETRACE_ORDER_N = 8000;

/**
 * Strokes drawn **back and forth**: each runs to its end and then retraces
 * itself to where the pen came down, in one pen-down — a second coat of ink
 * for a pen that lays down too little in one go, at no extra lifts.
 *
 * **Re-ordered for it.** `orderForTravel` chose each stroke's direction so it
 * would finish near the next one, but a retraced stroke finishes where it
 * began. Linked hatch makes that expensive — one stroke zigzags across a whole
 * region, so its two ends are far apart — and keeping the old order more than
 * tripled pinwheel's pen-up travel. So this is the same greedy nearest
 * neighbour, for a pen that comes back to the end it went down at: the next
 * stroke is the one with either end nearest that point, started from that end.
 */
export function retraceStrokes(strokes: Stroke[]): Stroke[] {
  const n = strokes.length;
  // Both ends of every stroke, flat: [ax, ay, bx, by] per stroke. The scan is
  // n² distance tests, so it reads typed arrays and allocates nothing.
  const ends = new Float64Array(n * 4);
  strokes.forEach((s, i) => {
    const a = s.points[0];
    const b = s.points[s.points.length - 1];
    ends.set([a.x, a.y, b.x, b.y], i * 4);
  });
  /** Squared distance from (x, y) to stroke i's nearer end; flip if it is b. */
  const d2 = (i: number, x: number, y: number) => {
    const dax = ends[i * 4] - x;
    const day = ends[i * 4 + 1] - y;
    const dbx = ends[i * 4 + 2] - x;
    const dby = ends[i * 4 + 3] - y;
    const da = dax * dax + day * day;
    const db = dbx * dbx + dby * dby;
    return db < da ? -db : da; // sign carries the flip
  };

  const out: Stroke[] = [];
  let x = 0;
  let y = 0;
  const take = (i: number, flip: boolean) => {
    const fwd = flip ? [...strokes[i].points].reverse() : strokes[i].points;
    out.push({ points: [...fwd, ...fwd.slice(0, -1).reverse()] });
    x = fwd[0].x;
    y = fwd[0].y;
  };

  if (n > MAX_RETRACE_ORDER_N) {
    for (let i = 0; i < n; i++) take(i, d2(i, x, y) < 0);
    return out;
  }
  // Strokes not yet taken; a taken one is swapped out with the last, so each
  // scan only visits what is left. That shuffles the scan order, so a tie —
  // common on lattice geometry — goes to the earlier stroke explicitly: the
  // incoming order is already travel-ordered, and following it on a tie is
  // worth a tenth of the pen-up travel on pinwheel.
  const left = Int32Array.from({ length: n }, (_, i) => i);
  for (let m = n; m > 0; m--) {
    let bestK = 0;
    let bestD = Infinity;
    let bestFlip = false;
    for (let k = 0; k < m; k++) {
      const s = d2(left[k], x, y);
      const d = Math.abs(s);
      if (d < bestD || (d === bestD && left[k] < left[bestK])) {
        bestD = d;
        bestK = k;
        bestFlip = s < 0;
      }
    }
    const i = left[bestK];
    left[bestK] = left[m - 1];
    take(i, bestFlip);
  }
  return out;
}

/** The drawing with every pass drawn back and forth (`retraceStrokes`). Done
 *  on the drawing, before `placePasses`, so the reorder costs one drawing's
 *  strokes however many copies the sheet holds. */
export function retraceArtwork(art: PlotArtwork): PlotArtwork {
  return {
    ...art,
    passes: art.passes.map((p) => ({
      ...p,
      strokes: retraceStrokes(p.strokes),
    })),
  };
}

/** Pen-up distance for a pass: out from the origin, between strokes, and home
 *  again — a finished plot returns there. */
function travelLength(strokes: Stroke[]): number {
  let d = 0;
  let at = { x: 0, y: 0 };
  for (const s of strokes) {
    const a = s.points[0];
    d += Math.hypot(a.x - at.x, a.y - at.y);
    at = s.points[s.points.length - 1];
  }
  return d + Math.hypot(at.x, at.y);
}

/**
 * Rough plot time, seconds: cruise speed over pen-down and pen-up distance,
 * plus a pen lift and drop per stroke. It ignores acceleration, so it runs a
 * little short on dense hatching; it is a planning figure, not a countdown.
 */
export function estimatePassSeconds(pass: PlotPass, profile: Profile): number {
  const down = Math.max(1, speedToMms(profile.speedPendown, true));
  const up = Math.max(1, speedToMms(profile.speedPenup, false));
  // ~150 ms of servo travel each way at the default rate, plus the settle waits.
  const perStroke =
    0.3 + ((profile.penDelayUp ?? 0) + (profile.penDelayDown ?? 0)) / 1000;
  return (
    pass.drawMm / down + pass.travelMm / up + pass.strokes.length * perStroke
  );
}

export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`
    : `${m}:${String(sec).padStart(2, "0")}`;
}

function drawLength(strokes: Stroke[]): number {
  let d = 0;
  for (const s of strokes) {
    for (let i = 1; i < s.points.length; i++) {
      d += Math.hypot(
        s.points[i].x - s.points[i - 1].x,
        s.points[i].y - s.points[i - 1].y,
      );
    }
  }
  return d;
}

/** Extent of a stroke list in mm, measured from the origin. */
export function strokeBounds(strokes: Stroke[]): {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
} {
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const s of strokes) {
    for (const p of s.points) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
  }
  return { minX, minY, maxX, maxY };
}

/**
 * Pre-flight bounds check on the actual geometry, not the page.
 *
 * nib checks the envelope per-move and aborts on violation, but by then the
 * carriage is already at the boundary. Checking up front means an oversize job
 * is refused before the pen ever moves. Returns null when the job is safe, or a
 * human-readable reason when it is not.
 */
export function envelopeViolation(
  strokes: Stroke[],
  envelope: Envelope,
): string | null {
  if (strokes.length === 0) return null;
  const b = strokeBounds(strokes);
  const over: string[] = [];
  if (b.minX < -0.1) over.push(`${(-b.minX).toFixed(0)}mm left of the origin`);
  if (b.minY < -0.1) over.push(`${(-b.minY).toFixed(0)}mm above the origin`);
  if (b.maxX > envelope.widthMm + 0.1) {
    over.push(
      `${(b.maxX - envelope.widthMm).toFixed(0)}mm past the ${envelope.widthMm}mm X travel`,
    );
  }
  if (b.maxY > envelope.heightMm + 0.1) {
    over.push(
      `${(b.maxY - envelope.heightMm).toFixed(0)}mm past the ${envelope.heightMm}mm Y travel`,
    );
  }
  if (over.length === 0) return null;
  return `Drawing is ${b.maxX.toFixed(0)}×${b.maxY.toFixed(0)}mm — ${over.join(", ")}.`;
}

/**
 * Speeds are percentages of nib's LM caps, not absolute rates — 50% pen-down is
 * 25mm/s, 100% pen-up is 100mm/s. Percentages are not comparable to axicli's,
 * which scale against different internal maxima, so `speedToMms` exists to show
 * the real figure in the UI.
 */
export const LM_PENDOWN_MAX_MMS = 50;
export const LM_PENUP_MAX_MMS = 100;

/** Resolve a profile speed percentage to mm/s on the LM path. */
export function speedToMms(percent: number, penDown: boolean): number {
  return (percent / 100) * (penDown ? LM_PENDOWN_MAX_MMS : LM_PENUP_MAX_MMS);
}

/**
 * Starting point for a fineliner; the UI lets these be edited.
 *
 * 25mm/s pen-down is the usual comfortable rate for a fineliner on smooth
 * paper. Pen-up runs at the cap — there is no reason to travel slowly with the
 * pen off the page, and it dominates plot time on sparse drawings.
 */
export const DEFAULT_PROFILE: Profile = {
  speedPendown: 50, // 25 mm/s
  speedPenup: 100, // 100 mm/s
  penPosDown: 30,
  penPosUp: 60,
  accel: 75,
};

export interface PlotRunOptions {
  profile: Profile;
  envelope?: Envelope;
  /** Plot only this nesting depth. Omit to plot every layer in one pass. */
  layer?: number;
  /**
   * Douglas-Peucker tolerance in mm applied to the move list. Leave it unset
   * for trixelart plots: their strokes are exact lattice geometry, with no
   * sampled curves for it to thin (watertight used 0.05 for its parser's).
   */
  simplifyMm?: number;
  onProgress?: (fraction: number, etaSeconds: number) => void;
  /** Fires as the pen lands on stroke N, before it is drawn. */
  onPenDown?: (strokeIndex: number) => void;
  /** Fires as the pen lifts off stroke N, before the travel to N+1. */
  onPenUp?: (strokeIndex: number) => void;
  signal?: AbortSignal;
}

export interface PlotResult {
  aborted: boolean;
  /** Fraction of the plot completed, 0-1. */
  stoppedAt: number;
}

/**
 * One connected plotter, alive across multiple plots.
 *
 * The session owns a single `EBBBackend` on purpose. The backend tracks arm
 * position in software — there is no "where are you?" query that survives, and
 * the firmware's own HM homes to *mechanical* home rather than the origin the
 * user parked. So position only exists for as long as the instance that
 * accumulated it. Creating a backend per plot would silently reset that to
 * (0,0) and make `home()` a no-op that strands the arm mid-page.
 *
 * Motors therefore stay energised between plots, and are only released by
 * `releaseMotors()` or `close()`.
 */
export class PlotSession {
  private backend: EBBBackend;
  private connected = false;

  constructor(transport: EbbTransport) {
    this.backend = new EBBBackend(transport);
  }

  private async ensureConnected(): Promise<void> {
    if (!this.connected) {
      await this.backend.connect();
      this.connected = true;
    }
  }

  /** Arm position in mm relative to the origin, as tracked in software. */
  get position(): { x: number; y: number } {
    return this.backend.currentPosition;
  }

  /**
   * Firmware capabilities, populated by `connect()`.
   *
   * `lm` is the one that matters for speed: without it every move falls back
   * to the SM command, which has no acceleration ramp and is therefore capped
   * at 10mm/s pen-down and 13mm/s pen-up regardless of the profile. LM needs
   * firmware >= 2.7.0. Note that `connect()` swallows a failed version query
   * and leaves every flag false, so "no LM" can also mean "the board did not
   * answer" rather than "old firmware".
   */
  get capabilities() {
    return this.backend.caps;
  }

  /**
   * Raw response to the EBB `V` command, e.g.
   * `EBBv13_and_above EB Firmware Version 2.8.1`.
   *
   * Use this rather than `capabilities.firmware` when diagnosing: a board
   * that answers with an unparseable string and a board that does not answer
   * at all both surface as version 0.0.0 with every capability disabled.
   */
  async firmwareString(): Promise<string> {
    await this.ensureConnected();
    return this.backend.commands.version();
  }

  /**
   * Plot a stroke list.
   *
   * `optimize` is pinned to 0: `buildPlotterPlot` has already ordered the
   * strokes for travel (`orderForTravel`), and nib's nearest-neighbour
   * reorder would only undo it — and would break follow-along, which indexes
   * the simulator by stroke ordinal.
   *
   * A plot that runs to completion homes itself, as does one aborted by an
   * envelope violation. A plot stopped via `signal` does *not* — see
   * `returnHome: false` in nib's `safeAbort`, which leaves the arm parked for
   * a possible resume. Call `home()` after an aborted plot.
   */
  async plot(strokes: Stroke[], options: PlotRunOptions): Promise<PlotResult> {
    const profile: ResolvedProfile = { name: "trixelart", ...options.profile };
    const emitter = new PlotEmitter();

    if (options.onProgress) {
      emitter.on("progress", options.onProgress);
    }
    // The events carry no index, so they are counted here. nib emits one of
    // each per stroke, and pen:up only fires when the pen was actually
    // down, so the two counters stay aligned with the stroke list.
    if (options.onPenDown) {
      let i = 0;
      emitter.on("pen:down", () => options.onPenDown!(i++));
    }
    if (options.onPenUp) {
      let i = 0;
      emitter.on("pen:up", () => options.onPenUp!(i++));
    }

    await this.ensureConnected();
    try {
      const result = await this.backend.runStrokes(
        profile,
        strokes,
        emitter,
        options.signal,
        {
          optimize: 0,
          envelope: options.envelope,
          layer: options.layer,
          simplifyMm: options.simplifyMm,
        },
      );
      return { aborted: result.aborted, stoppedAt: result.stoppedAt };
    } finally {
      emitter.removeAllListeners();
      // Deliberately not shutdown() here — that disables the motors, and
      // the arm has to stay energised for home() to mean anything.
      await this.backend.liftPen().catch(() => undefined);
    }
  }

  /**
   * Return to the origin — where the motors were last enabled, i.e. the
   * paper corner set with "Set origin here" — by the firmware's own step
   * count. Absolute rather than relative, so unlike nib's `home()` this is
   * correct even after an emergency stop has invalidated software tracking:
   * it is the recovery path. The origin is unchanged; plotting can resume.
   *
   * With the profile, and firmware that has LM, the move back is accelerated
   * at its pen-up speed; otherwise it falls back to the firmware's slower HM,
   * which goes to the same place (EBB firmware >= 2.6.2, else it throws).
   */
  async homeMachine(profile?: Profile): Promise<void> {
    await this.ensureConnected();
    await this.backend.homeMachine(
      profile ? { name: "trixelart", ...profile } : undefined,
    );
  }

  /** De-energise the steppers so the arm can be positioned by hand. */
  async releaseMotors(): Promise<void> {
    await this.ensureConnected();
    await this.backend.releaseMotors();
  }

  /** Re-energise the steppers, making the current position the new origin. */
  async reenableMotors(): Promise<void> {
    await this.ensureConnected();
    await this.backend.reenableMotors();
  }

  /** Park the pen up, release the motors, and close the serial port. */
  async close(): Promise<void> {
    try {
      await this.backend.disconnect();
    } finally {
      this.connected = false;
    }
  }
}
