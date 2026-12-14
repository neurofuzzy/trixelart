/**
 * Reaction-diffusion fill for the plotter: a Gray-Scott labyrinth grown inside
 * each shape, its stripe edges traced into strokes.
 *
 * **Why these parameters.** Gray-Scott's look is set by feed and kill alone.
 * The "maze" pair (`RD_FEED`, `RD_KILL`) was chosen over coral, worms and the
 * other labyrinth pairs because it is the only one that fills from sparse seeds
 * in a few hundred steps and settles with the stripes covering exactly half the
 * area. The coral and worm pairs were still mostly empty after 3000 steps.
 * Half coverage is what makes the tone work: a stripe's two edges are traced,
 * and with stripe and gap equal in width every edge is the same distance from
 * the next, so the lines are evenly spaced like a hatch's.
 *
 * **Tone is line spacing, as it is for hatch and contour.** At these
 * diffusion rates the traced lines settle `RD_CELLS_PER_SPACING` grid cells
 * apart, so a shape's grid cell is its hatch spacing divided by that, and the
 * ladder carries over unchanged.
 *
 * **Shapes are walled off from each other** with reflective (zero-flux) walls:
 * a cell's neighbour outside its domain reads as the cell itself. The domain
 * is normally the shape enlarged (`RdPiece.domain`, `RD_GROW_SPACINGS`), and
 * the caller trims the lines back to the real outline. Walls held at
 * the "feed" state instead force a stripe along every edge, which would plot
 * as a second line hugging every outline. Reflective walls let stripes meet the
 * edge, and they make every shape independent of its neighbours. That is what
 * allows each shape to be **packed into its own rectangle** of a shared
 * texture at its own scale, so the simulation covers the shapes and not the
 * page: 1.3M cells for pinwheel instead of 4.4M, 15M for mandala instead
 * of 65M.
 *
 * **GPU first.** One step is a fragment-shader pass over a float texture
 * (WebGL2 with `EXT_color_buffer_float`, no compute shaders needed). The CPU
 * fallback runs exactly the same arithmetic, and is what headless tests use.
 * Packing, seeding and tracing are shared, so the two differ only in floating
 * point rounding.
 */

import type { PlotPoly } from "./clipper-offset";
import { mulberry32, shapeSeed } from "./seeded-random";

/** Gray-Scott feed rate: the "maze" pair. See the module note. */
export const RD_FEED = 0.029;
/** Gray-Scott kill rate: the "maze" pair. */
export const RD_KILL = 0.057;
/**
 * Diffusion rates: Sims' 1.0 and 0.5, scaled by 0.36. Weaker diffusion makes
 * narrower stripes, so a line spacing takes fewer cells (4.7 instead of 8.1),
 * and the pattern settles in fewer steps (1000 instead of 1500): about a
 * quarter of the work for the same labyrinth. The simulation is bound by
 * memory bandwidth, so cells times steps is the whole cost.
 */
const RD_DU = 0.36;
/**
 * Time step. The mean spacing settles early, but the pattern goes on evening
 * out long after: at step 1, 1000 steps left a worst gap of 1.09 spacings
 * between lines, and 3000 brought it to 0.73. Weakening the diffusion left
 * room for a bigger step (it diverges at about 3.4), so 1000 steps of 2
 * cover that same time at the old cost: worst gap 0.73–0.76, 99th percentile
 * 0.56 of a spacing, across seeds.
 */
const RD_DT = 2;
const RD_DV = 0.18;
/** Grid cells between neighbouring traced lines once the pattern settles.
 *  Measured, not derived — see `docs/exports.md`. */
export const RD_CELLS_PER_SPACING = 4.74;
/** Steps simulated, of `RD_DT` each. */
export const RD_STEPS = 1000;
/** The traced level of the second chemical: midway through its range once the
 *  pattern has settled, where stripes cover half the area. */
export const RD_THRESHOLD = 0.17;
/**
 * How far past its outline a shape's pattern grows, in line spacings, before
 * the lines are trimmed back to the outline. Grown inside the shape itself,
 * the walls bent the stripes away from every acute corner and left it empty,
 * and a shape a few spacings across could not hold a pattern at all: a
 * triangle 2 spacings on a side never grew one, and at 3 to 5 one seed in six
 * died out. Enlarged, every shape is a window onto a labyrinth big enough to
 * live, and the stripes run straight through its corners.
 */
export const RD_GROW_SPACINGS = 1.5;
/** Share of a shape's cells seeded with the second chemical at the start. */
const SEED_FRACTION = 0.02;
/** Pages are this many cells square unless one shape needs more. */
const PAGE = 2048;

/** One shape to fill: an outer ring and its holes, in world units. */
export interface RdPiece {
  rings: PlotPoly[];
  /** Where the pattern grows, when that is not `rings` itself: typically the
   *  shape enlarged, so its lines can be trimmed back to the real outline
   *  (see `docs/exports.md`). Seeds still come from `rings`. */
  domain?: PlotPoly[];
  /** Grid cell size, world units. */
  cell: number;
  /** Returned with each of this piece's lines. */
  key: number;
}

export interface RdLine {
  key: number;
  /** Index of the piece in the array the lines were grown from. */
  piece: number;
  pts: PlotPoly;
}

export interface RdOptions {
  steps?: number;
  /** Mixed into every shape's seeds: a different value grows a different
   *  pattern in every shape. 0 is the default pattern. */
  seed?: number;
  /** `cpu` forces the fallback, for tests. */
  backend?: "auto" | "cpu";
  /** Off leaves islands as grown, for tests. See `joinIslands`. */
  joinIslands?: boolean;
}

/** A piece rasterised and placed on a page. */
interface Placed {
  piece: RdPiece;
  index: number;
  w: number;
  h: number;
  /** World position of cell (0, 0)'s lower corner. */
  x0: number;
  y0: number;
  inside: Uint8Array;
  page: number;
  ox: number;
  oy: number;
}

interface Page {
  w: number;
  h: number;
}

/** Thrown by a simulation that a newer call superseded. */
export class RdSuperseded extends Error {
  constructor() {
    super("Reaction-diffusion superseded by a newer request");
  }
}

let latest: { key: string; promise: Promise<RdLine[]> } | null = null;
let generation = 0;

/**
 * Grow the pattern in every piece and trace its stripe edges. Lines are in
 * world units; closed lines repeat their first point. The result is shared
 * with any later call for the same pieces, so callers must not mutate it.
 *
 * **The newest call wins.** The plotter dialog rebuilds on every settings
 * change. Most changes (nib, pen, page) leave the shapes alone and get the
 * last result back for nothing, because it is keyed on the pieces' geometry.
 * A change that does move them starts a new simulation, and the one in flight
 * stops at its next checkpoint, rejecting with `RdSuperseded`. The dialog
 * already ignores a build that is not its latest request.
 */
export function reactionDiffusionLines(
  pieces: RdPiece[],
  opts: RdOptions = {},
): Promise<RdLine[]> {
  const key = cacheKey(pieces, opts);
  if (latest?.key === key) return latest.promise;
  const gen = ++generation;
  const promise = grow(pieces, opts, () => gen !== generation);
  latest = { key, promise };
  promise.catch(() => {
    if (latest?.promise === promise) latest = null;
  });
  return promise;
}

function cacheKey(pieces: RdPiece[], opts: RdOptions): string {
  let h = 2166136261;
  const mix = (n: number) => {
    h = Math.imul(h ^ Math.round(n * 1000), 16777619);
  };
  for (const p of pieces) {
    mix(p.cell);
    mix(p.key);
    for (const rings of [p.rings, p.domain ?? []]) {
      mix(rings.length);
      for (const ring of rings) {
        mix(ring.length);
        for (const [x, y] of ring) {
          mix(x);
          mix(y);
        }
      }
    }
  }
  return `${h >>> 0}:${pieces.length}:${opts.steps ?? RD_STEPS}:${opts.seed ?? 0}:${opts.backend ?? "auto"}:${opts.joinIslands !== false}`;
}

async function grow(
  pieces: RdPiece[],
  opts: RdOptions,
  superseded: () => boolean,
): Promise<RdLine[]> {
  const steps = opts.steps ?? RD_STEPS;
  const placed = pieces
    .map((piece, i) => rasterise(piece, i))
    .filter((p) => p !== null);
  const pages = pack(placed);
  const states = pages.map((page, i) =>
    initialState(page, placed, i, opts.seed ?? 0),
  );

  const gpu = opts.backend === "cpu" ? null : GpuSim.create();
  try {
    for (let i = 0; i < pages.length; i++) {
      if (gpu) {
        await gpu.run(states[i], pages[i], steps, superseded);
      } else {
        // In slices, yielding between them: synchronous, a page would freeze
        // the tab for as long as it took.
        const slice = Math.max(1, Math.floor(4e6 / (pages[i].w * pages[i].h)));
        for (let done = 0; done < steps; done += slice) {
          if (superseded()) throw new RdSuperseded();
          cpuRun(states[i], pages[i], Math.min(slice, steps - done));
          if (typeof window !== "undefined") {
            await new Promise((r) => setTimeout(r, 0));
          }
        }
      }
    }
  } finally {
    gpu?.dispose();
  }

  const out: RdLine[] = [];
  for (const p of placed) {
    const state = states[p.page];
    const W = pages[p.page].w;
    const u = new Float32Array(p.w * p.h);
    const v = new Float32Array(p.w * p.h);
    for (let j = 0; j < p.h; j++) {
      for (let i = 0; i < p.w; i++) {
        const c = 2 * ((p.oy + j) * W + p.ox + i);
        u[j * p.w + i] = state[c];
        v[j * p.w + i] = state[c + 1];
      }
    }
    if (opts.joinIslands !== false) {
      const shape = p.piece.domain
        ? fillMask(p.piece.rings, p.x0, p.y0, p.piece.cell, p.w, p.h)
        : null;
      joinIslands(u, v, p.inside, shape, p.w, p.h);
    }
    for (const line of trace(v, p.inside, p.w, p.h, RD_THRESHOLD)) {
      const pts = simplify(line, 0.1).map(
        ([x, y]) =>
          [
            p.x0 + (x + 0.5) * p.piece.cell,
            p.y0 + (y + 0.5) * p.piece.cell,
          ] as [number, number],
      );
      if (pts.length >= 2) out.push({ key: p.piece.key, piece: p.index, pts });
    }
  }
  return out;
}

// ── Rasterising and packing ──────────────────────────────────────────────────

function rasterise(piece: RdPiece, index: number): Placed | null {
  const rings = piece.domain ?? piece.rings;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const ring of rings) {
    for (const [x, y] of ring) {
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }
  if (!Number.isFinite(minX)) return null;
  const c = piece.cell;
  // One cell of outside all round, so no inside cell is on the box edge and
  // every neighbour a step reads is inside the piece's own box.
  const x0 = minX - c;
  const y0 = minY - c;
  const w = Math.ceil((maxX - minX) / c) + 2;
  const h = Math.ceil((maxY - minY) / c) + 2;
  const inside = fillMask(rings, x0, y0, c, w, h);
  return { piece, index, w, h, x0, y0, inside, page: 0, ox: 0, oy: 0 };
}

/** Cells whose centres are inside the rings: even-odd scanline fill over
 *  every ring, so holes cancel. */
function fillMask(
  rings: PlotPoly[],
  x0: number,
  y0: number,
  c: number,
  w: number,
  h: number,
): Uint8Array {
  const mask = new Uint8Array(w * h);
  const xs: number[] = [];
  for (let j = 0; j < h; j++) {
    const y = y0 + (j + 0.5) * c;
    xs.length = 0;
    for (const ring of rings) {
      for (let a = 0, b = ring.length - 1; a < ring.length; b = a++) {
        const [xa, ya] = ring[a];
        const [xb, yb] = ring[b];
        if (ya > y !== yb > y) xs.push(xa + ((y - ya) * (xb - xa)) / (yb - ya));
      }
    }
    xs.sort((p, q) => p - q);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const i0 = Math.max(0, Math.ceil((xs[k] - x0) / c - 0.5));
      const i1 = Math.min(w - 1, Math.floor((xs[k + 1] - x0) / c - 0.5));
      for (let i = i0; i <= i1; i++) mask[j * w + i] = 1;
    }
  }
  return mask;
}

/** Shelf packing, tallest first. A piece wider or taller than a page gets a
 *  page of its own, sized to it. */
function pack(placed: Placed[]): Page[] {
  const pages: Page[] = [];
  const order = [...placed].sort((a, b) => b.h - a.h);
  let page = -1;
  let x = 0;
  let y = 0;
  let shelf = 0;
  for (const p of order) {
    if (p.w > PAGE || p.h > PAGE) {
      pages.push({ w: p.w, h: p.h });
      p.page = pages.length - 1;
      p.ox = 0;
      p.oy = 0;
      continue;
    }
    if (page < 0 || x + p.w > PAGE) {
      x = 0;
      y += shelf;
      shelf = 0;
    }
    if (page < 0 || y + p.h > PAGE) {
      pages.push({ w: PAGE, h: PAGE });
      page = pages.length - 1;
      x = 0;
      y = 0;
      shelf = 0;
    }
    p.page = page;
    p.ox = x;
    p.oy = y;
    x += p.w;
    shelf = Math.max(shelf, p.h);
  }
  // Trim each shared page to what it uses.
  for (let i = 0; i < pages.length; i++) {
    let w = 0;
    let h = 0;
    for (const p of placed) {
      if (p.page !== i) continue;
      w = Math.max(w, p.ox + p.w);
      h = Math.max(h, p.oy + p.h);
    }
    pages[i] = { w: Math.max(1, w), h: Math.max(1, h) };
  }
  return pages;
}

/**
 * (u, v) per cell, interleaved. Outside cells hold u = −1, the sentinel both
 * simulators read as a wall. Seeds come from a generator keyed on the piece's
 * own geometry, so a shape grows the same pattern however the rest of the
 * artwork changes, and every shape gets at least one seed.
 */
function initialState(
  page: Page,
  placed: Placed[],
  index: number,
  seed: number,
) {
  const state = new Float32Array(page.w * page.h * 2);
  for (let i = 0; i < page.w * page.h; i++) state[2 * i] = -1;
  for (const p of placed) {
    if (p.page !== index) continue;
    const rand = mulberry32(shapeSeed(p.piece.rings, seed));
    const cells: number[] = [];
    for (let j = 0; j < p.h; j++) {
      for (let i = 0; i < p.w; i++) {
        if (!p.inside[j * p.w + i]) continue;
        const at = (p.oy + j) * page.w + p.ox + i;
        cells.push(at);
        state[2 * at] = 1;
        state[2 * at + 1] = 0;
      }
    }
    if (cells.length === 0) continue;
    let seeded = 0;
    for (const at of cells) {
      if (rand() < SEED_FRACTION) {
        state[2 * at] = 0;
        state[2 * at + 1] = 1;
        seeded++;
      }
    }
    if (seeded === 0) {
      const at = cells[Math.floor(rand() * cells.length)];
      state[2 * at] = 0;
      state[2 * at + 1] = 1;
    }
  }
  return state;
}

// ── CPU simulator ────────────────────────────────────────────────────────────

/**
 * Karl Sims' 3×3 Laplacian (centre −1, sides 0.2, corners 0.05), unrolled: as
 * a loop over a table of offsets it ran at 4M cells a step per second.
 */
function cpuRun(state: Float32Array, page: Page, steps: number): void {
  const { w, h } = page;
  let a: Float32Array = state;
  // A copy, not zeros: outside cells are skipped, so their sentinel must
  // already be in both buffers.
  let b: Float32Array = state.slice();
  const F = RD_FEED;
  const FK = RD_KILL + RD_FEED;
  for (let s = 0; s < steps; s++) {
    for (let j = 1; j + 1 < h; j++) {
      for (let i = 1; i + 1 < w; i++) {
        const c = 2 * (j * w + i);
        const u = a[c];
        const v = a[c + 1];
        if (u < 0) continue;
        // Inside cells are never on the page edge (see `rasterise`); a
        // neighbour outside the shape reads as the cell itself.
        const e = c + 2;
        const W = c - 2;
        const n = c + 2 * w;
        const S = c - 2 * w;
        let su = 0;
        let sv = 0;
        let cu = 0;
        let cv = 0;
        let x: number;
        x = a[e];
        if (x < 0) {
          su += u;
          sv += v;
        } else {
          su += x;
          sv += a[e + 1];
        }
        x = a[W];
        if (x < 0) {
          su += u;
          sv += v;
        } else {
          su += x;
          sv += a[W + 1];
        }
        x = a[n];
        if (x < 0) {
          su += u;
          sv += v;
        } else {
          su += x;
          sv += a[n + 1];
        }
        x = a[S];
        if (x < 0) {
          su += u;
          sv += v;
        } else {
          su += x;
          sv += a[S + 1];
        }
        x = a[n + 2];
        if (x < 0) {
          cu += u;
          cv += v;
        } else {
          cu += x;
          cv += a[n + 3];
        }
        x = a[n - 2];
        if (x < 0) {
          cu += u;
          cv += v;
        } else {
          cu += x;
          cv += a[n - 1];
        }
        x = a[S + 2];
        if (x < 0) {
          cu += u;
          cv += v;
        } else {
          cu += x;
          cv += a[S + 3];
        }
        x = a[S - 2];
        if (x < 0) {
          cu += u;
          cv += v;
        } else {
          cu += x;
          cv += a[S - 1];
        }
        const lu = -u + 0.2 * su + 0.05 * cu;
        const lv = -v + 0.2 * sv + 0.05 * cv;
        const uvv = u * v * v;
        b[c] = u + RD_DT * (RD_DU * lu - uvv + F * (1 - u));
        b[c + 1] = v + RD_DT * (RD_DV * lv + uvv - FK * v);
      }
    }
    const t = a;
    a = b;
    b = t;
  }
  if (a !== state) state.set(a);
}

// ── GPU simulator ────────────────────────────────────────────────────────────

const VERT = `#version 300 es
in vec2 p;
void main() { gl_Position = vec4(p, 0.0, 1.0); }`;

// highp throughout: Apple GPUs really do run mediump as half floats, and the
// chemistry needs more than three significant figures.
const FRAG = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D s;
out vec4 o;
vec2 at(ivec2 p, vec2 self) {
  vec2 q = texelFetch(s, p, 0).rg;
  return q.r < 0.0 ? self : q;
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec2 c = texelFetch(s, p, 0).rg;
  if (c.r < 0.0) { o = vec4(c, 0.0, 1.0); return; }
  vec2 l = -c
    + 0.2 * (at(p + ivec2(1, 0), c) + at(p + ivec2(-1, 0), c)
           + at(p + ivec2(0, 1), c) + at(p + ivec2(0, -1), c))
    + 0.05 * (at(p + ivec2(1, 1), c) + at(p + ivec2(1, -1), c)
            + at(p + ivec2(-1, 1), c) + at(p + ivec2(-1, -1), c));
  float uvv = c.r * c.g * c.g;
  o = vec4(
    c.r + ${RD_DT.toFixed(4)} * (${RD_DU.toFixed(4)} * l.r - uvv + ${RD_FEED.toFixed(4)} * (1.0 - c.r)),
    c.g + ${RD_DT.toFixed(4)} * (${RD_DV.toFixed(4)} * l.g + uvv - ${(RD_KILL + RD_FEED).toFixed(4)} * c.g),
    0.0, 1.0);
}`;

class GpuSim {
  private constructor(
    private gl: WebGL2RenderingContext,
    private program: WebGLProgram,
    private buffer: WebGLBuffer,
  ) {}

  /** A simulator, or null when this browser cannot render to float textures. */
  static create(): GpuSim | null {
    try {
      const canvas: HTMLCanvasElement | OffscreenCanvas | null =
        typeof OffscreenCanvas !== "undefined"
          ? new OffscreenCanvas(1, 1)
          : typeof document !== "undefined"
            ? document.createElement("canvas")
            : null;
      if (!canvas) return null;
      const gl = canvas.getContext("webgl2", {
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false,
      }) as WebGL2RenderingContext | null;
      if (!gl || !gl.getExtension("EXT_color_buffer_float")) return null;
      const program = link(gl);
      const buffer = gl.createBuffer();
      if (!program || !buffer) return null;
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      // One triangle that covers the viewport.
      gl.bufferData(
        gl.ARRAY_BUFFER,
        new Float32Array([-1, -1, 3, -1, -1, 3]),
        gl.STATIC_DRAW,
      );
      return new GpuSim(gl, program, buffer);
    } catch {
      return null;
    }
  }

  async run(
    state: Float32Array,
    page: Page,
    steps: number,
    superseded: () => boolean,
  ): Promise<void> {
    const { gl } = this;
    const { w, h } = page;
    const tex = [0, 1].map(() => {
      const t = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RG32F, w, h);
      return t;
    });
    gl.bindTexture(gl.TEXTURE_2D, tex[0]);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RG, gl.FLOAT, state);
    const fbo = [0, 1].map((i) => {
      const f = gl.createFramebuffer()!;
      gl.bindFramebuffer(gl.FRAMEBUFFER, f);
      gl.framebufferTexture2D(
        gl.FRAMEBUFFER,
        gl.COLOR_ATTACHMENT0,
        gl.TEXTURE_2D,
        tex[i],
        0,
      );
      return f;
    });
    try {
      if (
        gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE
      ) {
        throw new Error("Reaction-diffusion: float render target unsupported");
      }
      gl.useProgram(this.program);
      gl.uniform1i(gl.getUniformLocation(this.program, "s"), 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
      const loc = gl.getAttribLocation(this.program, "p");
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      gl.viewport(0, 0, w, h);
      gl.activeTexture(gl.TEXTURE0);
      let src = 0;
      for (let s = 0; s < steps; s++) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo[1 - src]);
        gl.bindTexture(gl.TEXTURE_2D, tex[src]);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        src = 1 - src;
        // Let the GPU drain now and then, off the main thread's clock, so a
        // large page neither stalls the page nor piles up a long queue.
        if (s % 100 === 99) {
          await this.settle();
          if (superseded()) throw new RdSuperseded();
        }
      }
      // Read back in strips: a whole page as RGBA floats is 64 MB.
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo[src]);
      const rows = Math.max(1, Math.floor((1 << 20) / w));
      const strip = new Float32Array(w * rows * 4);
      for (let y = 0; y < h; y += rows) {
        const n = Math.min(rows, h - y);
        gl.readPixels(0, y, w, n, gl.RGBA, gl.FLOAT, strip);
        for (let k = 0; k < w * n; k++) {
          state[2 * (y * w + k)] = strip[4 * k];
          state[2 * (y * w + k) + 1] = strip[4 * k + 1];
        }
      }
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      fbo.forEach((f) => gl.deleteFramebuffer(f));
      tex.forEach((t) => gl.deleteTexture(t));
    }
  }

  private settle(): Promise<void> {
    const { gl } = this;
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    return new Promise((resolve) => {
      const poll = () => {
        const r = sync ? gl.clientWaitSync(sync, 0, 0) : gl.ALREADY_SIGNALED;
        if (r === gl.TIMEOUT_EXPIRED) setTimeout(poll, 4);
        else {
          if (sync) gl.deleteSync(sync);
          resolve();
        }
      };
      poll();
    });
  }

  dispose(): void {
    const { gl } = this;
    gl.deleteProgram(this.program);
    gl.deleteBuffer(this.buffer);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
}

function link(gl: WebGL2RenderingContext): WebGLProgram | null {
  const compile = (type: number, src: string) => {
    const sh = gl.createShader(type)!;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      throw new Error(gl.getShaderInfoLog(sh) ?? "shader compile failed");
    }
    return sh;
  };
  const program = gl.createProgram();
  if (!program) return null;
  gl.attachShader(program, compile(gl.VERTEX_SHADER, VERT));
  gl.attachShader(program, compile(gl.FRAGMENT_SHADER, FRAG));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(gl.getProgramInfoLog(program) ?? "program link failed");
  }
  return program;
}

// ── Tracing ──────────────────────────────────────────────────────────────────

/**
 * Marching squares over cell centres, the level-`t` edges of `v`, stitched
 * into polylines in grid units. Only squares whose four cells are all inside
 * the shape are traced, so lines stop about a cell short of the boundary
 * instead of running along it: the outline is drawn there already.
 */
// ── Joining islands ──────────────────────────────────────────────────────────

/** Rounds of bridge, relax and relabel; a bridge the relaxing pinches off
 *  again is tried afresh in the next. */
const ISLAND_ROUNDS = 8;
/** Steps the simulation runs round a new bridge, and the margin of cells
 *  round it that it runs over. */
const RELAX_STEPS = 300;
const RELAX_MARGIN = 8;

/**
 * Join every island to the pattern round it. An island is a patch of stripe
 * (a dot, a short closed stripe) or of gap (a hole) that the other phase
 * encloses completely, inside the shape. Traced, it is a closed line in the
 * middle of the fill: a spot where the labyrinth reads as a run of
 * corridors, and a pen lift. Dropping it would leave a blank in the tone,
 * so it is joined instead. Cut a bridge from it across the enclosing phase
 * to the nearest patch of its own phase, then run the simulation a few
 * hundred steps in a window round the bridge so it settles into an ordinary
 * junction: a dot becomes a stripe's end. Cutting the ring that encloses an
 * island once leaves that ring connected, so a bridge cannot make a new
 * island of it.
 *
 * Components are 4-connected in both phases. Marching squares resolves a
 * saddle by the centre average, so now and then two cells touching only at
 * a corner trace as one line where they were counted as two components;
 * that only costs a bridge that was not needed.
 *
 * `shape` marks the cells inside the real outline when the domain is larger
 * (grow-and-trim): a patch that reaches outside it is cut open by the trim and
 * is no island. Without it, the domain's walls are the outline, and a patch
 * touching them traces as an open line.
 */
function joinIslands(
  u: Float32Array,
  v: Float32Array,
  inside: Uint8Array,
  shape: Uint8Array | null,
  w: number,
  h: number,
): void {
  const n = w * h;
  const label = new Int32Array(n);
  const stack: number[] = [];
  for (let round = 0; round < ISLAND_ROUNDS; round++) {
    // Label components of each phase.
    label.fill(-1);
    const comps: { phase: number; cells: number[]; island: boolean }[] = [];
    for (let c0 = 0; c0 < n; c0++) {
      if (!inside[c0] || label[c0] >= 0) continue;
      const phase = v[c0] > RD_THRESHOLD ? 1 : 0;
      const id = comps.length;
      const cells: number[] = [];
      let island = true;
      label[c0] = id;
      stack.push(c0);
      while (stack.length) {
        const c = stack.pop()!;
        cells.push(c);
        const i = c % w;
        if (shape ? !shape[c] : false) island = false;
        for (const d of [c - 1, c + 1, c - w, c + w]) {
          if ((d === c - 1 && i === 0) || (d === c + 1 && i === w - 1))
            continue;
          if (d < 0 || d >= n) continue;
          // Touching a wall: without a larger domain, the line ends there.
          if (!inside[d]) {
            if (!shape) island = false;
            continue;
          }
          if (label[d] >= 0 || (v[d] > RD_THRESHOLD ? 1 : 0) !== phase)
            continue;
          label[d] = id;
          stack.push(d);
        }
      }
      comps.push({ phase, cells, island });
    }
    const islands = comps.filter((k) => k.island);
    if (!islands.length || comps.length < 2) return;

    const touched = new Uint8Array(n);
    // One search array for every island, reset over the cells each visits.
    const prev = new Int32Array(n).fill(-2);
    for (const isl of islands) {
      const id = label[isl.cells[0]];
      // Breadth-first across the other phase to the nearest cell of this
      // phase that is not this island.
      const queue: number[] = [];
      for (const c of isl.cells) {
        prev[c] = -1;
        queue.push(c);
      }
      let hit = -1;
      for (let q = 0; q < queue.length && hit < 0; q++) {
        const c = queue[q];
        const i = c % w;
        for (const d of [c - 1, c + 1, c - w, c + w]) {
          if ((d === c - 1 && i === 0) || (d === c + 1 && i === w - 1))
            continue;
          if (d < 0 || d >= n || !inside[d] || prev[d] !== -2) continue;
          prev[d] = c;
          if (label[d] !== id && (v[d] > RD_THRESHOLD ? 1 : 0) === isl.phase) {
            hit = d;
            break;
          }
          queue.push(d);
        }
      }
      const path: number[] = [];
      if (hit >= 0) {
        for (let c = prev[hit]; c >= 0 && prev[c] !== -1; c = prev[c])
          path.push(c);
      }
      for (const c of queue) prev[c] = -2;
      if (hit >= 0) prev[hit] = -2;
      if (hit < 0) continue;
      // The phase's own values to paint the bridge with: from the island's
      // deepest cell.
      let src = isl.cells[0];
      for (const c of isl.cells) {
        if (isl.phase ? v[c] > v[src] : v[c] < v[src]) src = c;
      }
      const bu = u[src];
      const bv = v[src];
      // The path, widened by a cell each side: about a stripe's width.
      for (const c of path) {
        const i = c % w;
        for (let dj = -1; dj <= 1; dj++) {
          for (let di = -1; di <= 1; di++) {
            if (i + di < 0 || i + di >= w) continue;
            const d = c + dj * w + di;
            if (d < 0 || d >= n || !inside[d]) continue;
            u[d] = bu;
            v[d] = bv;
            touched[d] = 1;
          }
        }
      }
    }
    relaxAround(u, v, inside, touched, w, h);
  }
}

/** Run the simulation over the cells within `RELAX_MARGIN` of a touched one,
 *  holding the rest fixed. */
function relaxAround(
  u: Float32Array,
  v: Float32Array,
  inside: Uint8Array,
  touched: Uint8Array,
  w: number,
  h: number,
): void {
  // Box-dilate the touched cells into the region to run.
  const run = new Uint8Array(w * h);
  const cells: number[] = [];
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      if (!touched[j * w + i]) continue;
      for (let dj = -RELAX_MARGIN; dj <= RELAX_MARGIN; dj++) {
        const y = j + dj;
        if (y < 0 || y >= h) continue;
        for (let di = -RELAX_MARGIN; di <= RELAX_MARGIN; di++) {
          const x = i + di;
          if (x < 0 || x >= w) continue;
          const d = y * w + x;
          if (run[d] || !inside[d]) continue;
          run[d] = 1;
          cells.push(d);
        }
      }
    }
  }
  if (!cells.length) return;
  const nu = new Float32Array(cells.length);
  const nv = new Float32Array(cells.length);
  const F = RD_FEED;
  const FK = RD_KILL + RD_FEED;
  // A neighbour outside the domain reads as the cell itself, as in the
  // simulators. Inside cells are never on the box edge (see `rasterise`).
  const at = (arr: Float32Array, d: number, c: number) =>
    inside[d] ? arr[d] : arr[c];
  for (let s = 0; s < RELAX_STEPS; s++) {
    for (let k = 0; k < cells.length; k++) {
      const c = cells[k];
      const lu =
        -u[c] +
        0.2 *
          (at(u, c + 1, c) +
            at(u, c - 1, c) +
            at(u, c + w, c) +
            at(u, c - w, c)) +
        0.05 *
          (at(u, c + w + 1, c) +
            at(u, c + w - 1, c) +
            at(u, c - w + 1, c) +
            at(u, c - w - 1, c));
      const lv =
        -v[c] +
        0.2 *
          (at(v, c + 1, c) +
            at(v, c - 1, c) +
            at(v, c + w, c) +
            at(v, c - w, c)) +
        0.05 *
          (at(v, c + w + 1, c) +
            at(v, c + w - 1, c) +
            at(v, c - w + 1, c) +
            at(v, c - w - 1, c));
      const uvv = u[c] * v[c] * v[c];
      nu[k] = u[c] + RD_DT * (RD_DU * lu - uvv + F * (1 - u[c]));
      nv[k] = v[c] + RD_DT * (RD_DV * lv + uvv - FK * v[c]);
    }
    for (let k = 0; k < cells.length; k++) {
      u[cells[k]] = nu[k];
      v[cells[k]] = nv[k];
    }
  }
}

export function trace(
  v: Float32Array,
  inside: Uint8Array,
  w: number,
  h: number,
  t: number,
): PlotPoly[] {
  // Edge ids: 2·cell for the edge to the right of a cell, 2·cell+1 for the
  // edge above it.
  const point = new Map<number, [number, number]>();
  const edgePoint = (id: number): [number, number] => {
    let p = point.get(id);
    if (p) return p;
    const c = id >> 1;
    const i = c % w;
    const j = (c - i) / w;
    const a = v[c];
    const b = id & 1 ? v[c + w] : v[c + 1];
    const f = (t - a) / (b - a);
    p = id & 1 ? [i, j + f] : [i + f, j];
    point.set(id, p);
    return p;
  };
  // Each edge touches at most two segments.
  const links = new Map<number, number[]>();
  const link = (a: number, b: number) => {
    const la = links.get(a);
    if (la) la.push(b);
    else links.set(a, [b]);
    const lb = links.get(b);
    if (lb) lb.push(a);
    else links.set(b, [a]);
  };
  for (let j = 0; j + 1 < h; j++) {
    for (let i = 0; i + 1 < w; i++) {
      const c = j * w + i;
      if (
        !inside[c] ||
        !inside[c + 1] ||
        !inside[c + w] ||
        !inside[c + w + 1]
      ) {
        continue;
      }
      const v0 = v[c];
      const v1 = v[c + 1];
      const v2 = v[c + w + 1];
      const v3 = v[c + w];
      const code =
        (v0 > t ? 1 : 0) |
        (v1 > t ? 2 : 0) |
        (v2 > t ? 4 : 0) |
        (v3 > t ? 8 : 0);
      if (code === 0 || code === 15) continue;
      const bottom = 2 * c;
      const right = 2 * (c + 1) + 1;
      const top = 2 * (c + w);
      const left = 2 * c + 1;
      switch (code) {
        case 1:
        case 14:
          link(left, bottom);
          break;
        case 2:
        case 13:
          link(bottom, right);
          break;
        case 3:
        case 12:
          link(left, right);
          break;
        case 4:
        case 11:
          link(right, top);
          break;
        case 6:
        case 9:
          link(bottom, top);
          break;
        case 7:
        case 8:
          link(left, top);
          break;
        case 5:
        case 10: {
          // A saddle: the centre's average decides which corners connect.
          const centreHigh = (v0 + v1 + v2 + v3) / 4 > t;
          if ((code === 5) === centreHigh) {
            link(left, top);
            link(bottom, right);
          } else {
            link(left, bottom);
            link(right, top);
          }
          break;
        }
      }
    }
  }
  // Walk open chains from their ends first, then what is left is loops.
  const used = new Set<string>();
  const key = (a: number, b: number) => (a < b ? `${a},${b}` : `${b},${a}`);
  const walk = (start: number): PlotPoly => {
    const ids = [start];
    let prev = -1;
    let cur = start;
    for (;;) {
      const next = (links.get(cur) ?? []).find(
        (n) => n !== prev && !used.has(key(cur, n)),
      );
      if (next === undefined) break;
      used.add(key(cur, next));
      ids.push(next);
      prev = cur;
      cur = next;
      if (cur === start) break;
    }
    return ids.map(edgePoint);
  };
  const out: PlotPoly[] = [];
  for (const [id, ns] of links) {
    if (ns.length === 1 && !used.has(key(id, ns[0]))) out.push(walk(id));
  }
  for (const [id, ns] of links) {
    for (const n of ns) {
      if (!used.has(key(id, n))) {
        const line = walk(id);
        if (line.length > 2) out.push(line);
      }
    }
  }
  return out;
}

/** Douglas-Peucker, keeping a closed line closed. */
function simplify(pts: PlotPoly, tol: number): PlotPoly {
  if (pts.length <= 2) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;
  const stack: [number, number][] = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    const [ax, ay] = pts[a];
    const [bx, by] = pts[b];
    const dx = bx - ax;
    const dy = by - ay;
    const len = Math.hypot(dx, dy);
    let worst = -1;
    let at = -1;
    for (let i = a + 1; i < b; i++) {
      const [px, py] = pts[i];
      const d =
        len > 1e-12
          ? Math.abs(dx * (ay - py) - dy * (ax - px)) / len
          : Math.hypot(px - ax, py - ay);
      if (d > worst) {
        worst = d;
        at = i;
      }
    }
    if (worst > tol) {
      keep[at] = 1;
      stack.push([a, at], [at, b]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}
