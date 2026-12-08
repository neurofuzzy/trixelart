/**
 * WebGL plot simulator: draws a pen pass progressively, in machine space, so
 * a plot can be watched before — or followed while — the real pen draws it.
 *
 * Adapted from watertight-svg (`src/ui/simulator.ts`). Kept from there as is:
 * the distance model (`buildDistanceTable`), playback, and the follow API
 * (`pathRange` / `syncTo` / `followTo` / `setSpeedMms`) that ties the animation
 * to the machine's own `pen:down` / `pen:up` events. Changed for trixelart:
 *
 * - **Colour is per stroke**, carried in a vertex attribute, not looked up from
 *   a nesting depth — each pass is drawn in its pen's colour.
 * - **The timeline is the whole job**: every pass, in plot order, one after
 *   another on one distance axis. Playing it shows the sheet built up the way
 *   the plotter will build it. (It used to animate the selected pass alone,
 *   with the other passes drawn statically — and since the first pen is
 *   often a few pale borders, pressing play showed almost nothing move and
 *   then the hatching of the later pens appear all at once.) `passRange` and
 *   `passPathRange` address one pass within it, which is what follow-along
 *   needs: the board numbers strokes within the pass it was sent.
 * - **The sheet is filled in the plot's paper colour**, so inks read true.
 * - No ink blots, no layer reordering — the draw order is the plot order.
 */

/** An open polyline in mm (a closed one carries its first point again). */
export interface SimPath {
  points: { x: number; y: number }[];
  closed?: boolean;
}

export type RGBA = [number, number, number, number];

/** Parses `#rrggbb` into 0–1 channels. */
export function hexToRgba(hex: string, alpha = 1): RGBA {
  const n = parseInt(hex.replace("#", "").slice(0, 6), 16);
  if (!Number.isFinite(n)) return [0, 0, 0, alpha];
  return [
    ((n >> 16) & 255) / 255,
    ((n >> 8) & 255) / 255,
    (n & 255) / 255,
    alpha,
  ];
}

/** WCAG relative luminance of 0–1 channels. */
function luminance([r, g, b]: RGBA): number {
  const lin = (c: number) =>
    c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/**
 * `ink` as the preview should draw it on `paper`: unchanged when it already
 * reads, otherwise stepped toward black (on light paper) or white (on dark)
 * until it reaches 3:1 contrast — the lines are a single pixel wide, so
 * they need more than text would. A near-white pen on white paper is true to
 * life and useless to watch — the animated pass is the one thing the preview
 * must show. Only the pass being drawn is adjusted; finished passes keep
 * their real colour.
 */
export function legibleOn(ink: RGBA, paper: RGBA, minContrast = 3): RGBA {
  const lp = luminance(paper);
  const contrast = (c: RGBA) => {
    const l = luminance(c);
    return (Math.max(l, lp) + 0.05) / (Math.min(l, lp) + 0.05);
  };
  if (contrast(ink) >= minContrast) return ink;
  const toward = lp > 0.5 ? 0 : 1;
  let c = ink;
  for (let t = 0.05; t <= 1.0001; t += 0.05) {
    c = [
      ink[0] + (toward - ink[0]) * t,
      ink[1] + (toward - ink[1]) * t,
      ink[2] + (toward - ink[2]) * t,
      ink[3],
    ];
    if (contrast(c) >= minContrast) break;
  }
  return c;
}

export interface SimScene {
  /** The job in plot order. Each pass's paths are exactly the strokes the
   *  board will be sent for it, in order. */
  passes: { paths: SimPath[]; color: RGBA }[];
  /** The sheet, mm, with its top-left on the machine origin. */
  page: { width: number; height: number };
  paper: RGBA;
  /** Machine travel, mm; omitted until a machine is chosen. */
  machine?: { width: number; height: number };
}

// Vertex types. Lines and fills share one layout.
const T_TRAVEL = 0;
const T_DRAW = 1;
const T_PAPER_EDGE = 2;
const T_MACHINE_EDGE = 3;
const T_BED = 4;
const T_PAPER = 5;
const T_ORIGIN = 6;

/** x, y, cumDist, type, r, g, b, a */
const FLOATS = 8;

/** Cumulative pen travel at the start and end of each drawn path. */
export interface DistanceTable {
  /** Distance when the pen lands on path i — i.e. after travelling to it. */
  startDist: number[];
  /** Distance when the pen lifts off path i. */
  endDist: number[];
  totalDistance: number;
}

/**
 * Walk a path list the way the plotter does — travel to each path, draw it,
 * lift — accumulating distance.
 *
 * This is the single source of truth for the simulator's `progress` axis, which
 * is measured in distance rather than time. Kept pure and exported so the
 * contract can be tested without a WebGL context, and so `setData` derives its
 * per-vertex distances from the same numbers rather than a parallel walk that
 * could drift.
 *
 * Paths with fewer than two points are skipped, matching what actually gets
 * drawn; the returned arrays are indexed by *drawn* path order.
 */
export function buildDistanceTable(paths: SimPath[]): DistanceTable {
  const startDist: number[] = [];
  const endDist: number[] = [];
  let cumDist = 0;
  let lastPoint: { x: number; y: number } | null = null;

  for (const path of paths) {
    if (path.points.length < 2) continue;

    const first = path.points[0];
    const last = path.points[path.points.length - 1];

    // Pen-up travel from wherever the previous path ended.
    if (lastPoint) {
      cumDist += Math.hypot(first.x - lastPoint.x, first.y - lastPoint.y);
    }
    startDist.push(cumDist);

    for (let i = 0; i < path.points.length - 1; i++) {
      const p1 = path.points[i];
      const p2 = path.points[i + 1];
      cumDist += Math.hypot(p2.x - p1.x, p2.y - p1.y);
    }
    if (path.closed) {
      cumDist += Math.hypot(first.x - last.x, first.y - last.y);
      lastPoint = first;
    } else {
      lastPoint = last;
    }

    endDist.push(cumDist);
  }

  return { startDist, endDist, totalDistance: cumDist };
}

/** A pass's place on the job's timeline, in mm along the distance axis. */
export interface PassSpan {
  /** Where the previous pass's last stroke lifts — so the travel to this
   *  pass's first stroke belongs to it. */
  startDist: number;
  endDist: number;
  /** Its run of drawn paths, in the table's (drawn-path) indices. */
  first: number;
  count: number;
}

/**
 * Lay a job's passes end to end on one distance axis. The one definition of
 * where each pass sits on the timeline: the simulator builds its vertex data
 * from it, and the view reads it to turn a playhead into a pass and a plot
 * time without asking the simulator during render.
 */
export function jobTimeline(passes: SimPath[][]): {
  paths: SimPath[];
  table: DistanceTable;
  spans: PassSpan[];
} {
  const paths = passes.flat();
  const table = buildDistanceTable(paths);
  const spans: PassSpan[] = [];
  let drawn = 0;
  for (const pass of passes) {
    const first = drawn;
    for (const p of pass) if (p.points.length >= 2) drawn++;
    const count = drawn - first;
    const startDist = first > 0 ? table.endDist[first - 1] : 0;
    const endDist = count > 0 ? table.endDist[first + count - 1] : startDist;
    spans.push({ startDist, endDist, first, count });
  }
  return { paths, table, spans };
}

export class Simulator {
  private canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext;
  private program: WebGLProgram;

  private vertexBuffer: WebGLBuffer;
  private totalDistance: number = 0;
  private vertexCount: number = 0;
  private fillBuffer: WebGLBuffer;
  private fillCount: number = 0;

  // Animation State
  private isPlaying: boolean = false;
  private speed: number = 10;
  private progress: number = 0; // 0 to 1
  private animationFrameId: number | null = null;
  private showTravel: boolean = true;

  public onProgress: (percent: number, timeStr: string) => void = () => {};
  public onComplete: () => void = () => {};

  /** Region to frame, kept for resize: the union of sheet and bed. */
  private currentBounds = { minX: 0, minY: 0, width: 1, height: 1 };

  /**
   * Cumulative distance at the start/end of each drawn path, in draw order —
   * what lets a caller sync playback to the plotter's per-stroke events
   * without reimplementing the distance model.
   */
  private pathStartDist: number[] = [];
  private pathEndDist: number[] = [];
  /** Each pass's place on the timeline. */
  private spans: PassSpan[] = [];
  /**
   * Manual playback speed, per pass: the pass's real mm/s times the
   * multiplier. Per pass because passes plot at different effective rates —
   * a pass of short hatch dashes spends more of its time lifting and
   * landing than one of long linked strokes — so one rate for the job would
   * run some pens fast and others slow against the plot-time readout.
   */
  private passSpeeds: number[] | null = null;
  private multiplier = 1;

  /**
   * Progress to stop at, for externally-driven playback. When set, `animate`
   * halts here instead of running to 1 and does not fire `onComplete` — the
   * plot is not finished, this stroke is.
   */
  private followTarget: number | null = null;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const gl = canvas.getContext("webgl2", { alpha: false, antialias: true });
    if (!gl) throw new Error("WebGL2 not supported");
    this.gl = gl;
    this.program = this.createProgram(
      this.vertexShaderSource,
      this.fragmentShaderSource,
    );
    this.vertexBuffer = gl.createBuffer()!;
    this.fillBuffer = gl.createBuffer()!;
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0.04, 0.04, 0.05, 1.0);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  }

  private vertexShaderSource = `#version 300 es
    in vec2 a_position;
    in float a_cumDist;
    in float a_type;
    in vec4 a_color;

    uniform vec2 u_resolution;
    uniform vec2 u_scale;
    uniform vec2 u_offset;

    out float v_cumDist;
    out float v_type;
    out vec4 v_color;

    void main() {
        vec2 position = (a_position * u_scale + u_offset);
        vec2 clipSpace = (position / u_resolution) * 2.0 - 1.0;
        gl_Position = vec4(clipSpace * vec2(1, -1), 0, 1);
        v_cumDist = a_cumDist;
        v_type = a_type;
        v_color = a_color;
    }`;

  // highp, not watertight's mediump. Apple GPUs honour mediump as a real
  // half float (11 bits), and the progress gate compares distances along
  // the pass in millimetres: 10 m in, a half float steps in 8 mm, 40 m in
  // in 32 mm, past 65 m it is infinite — whole hatch blocks popped in at
  // once instead of being drawn line by line. (Software GL silently runs
  // mediump at full precision, which is why a headless test never saw it.)
  private fragmentShaderSource = `#version 300 es
    precision highp float;

    in float v_cumDist;
    in float v_type;
    in vec4 v_color;

    uniform float u_maxDist;
    uniform bool u_showTravel;

    out vec4 outColor;

    void main() {
        // Fills (4, 5), edges (2, 3) and the origin (6) are never
        // progress-gated: they are the sheet, not the job.
        if (v_type > 5.5) { outColor = vec4(0.98, 0.75, 0.14, 1.0); return; }
        if (v_type > 4.5) { outColor = v_color; return; }
        if (v_type > 3.5) { outColor = vec4(0.11, 0.11, 0.13, 1.0); return; }
        if (v_type > 2.5) { outColor = vec4(0.38, 0.38, 0.44, 1.0); return; }
        if (v_type > 1.5) { outColor = vec4(0.62, 0.62, 0.66, 1.0); return; }

        if (v_cumDist > u_maxDist) discard;
        if (v_type > 0.5) { outColor = v_color; return; }
        // Travel (pen up)
        if (!u_showTravel) discard;
        outColor = vec4(1.0, 0.2, 0.4, 0.35);
    }`;

  private createProgram(vsSource: string, fsSource: string): WebGLProgram {
    const gl = this.gl;
    const vs = this.compileShader(gl.VERTEX_SHADER, vsSource);
    const fs = this.compileShader(gl.FRAGMENT_SHADER, fsSource);
    const program = gl.createProgram()!;
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(program)!);
    }
    return program;
  }

  private compileShader(type: number, source: string): WebGLShader {
    const gl = this.gl;
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      throw new Error(gl.getShaderInfoLog(shader)!);
    }
    return shader;
  }

  /**
   * Load a scene. Everything is in machine mm with the origin — where the pen
   * parks and the sheet's corner sits — at the top-left of the view.
   * Playback position is reset to 0; callers restore one with `syncTo`.
   */
  public setData(scene: SimScene) {
    const { page, machine } = scene;
    const lines: number[] = [];
    const vert = (x: number, y: number, d: number, type: number, c: RGBA) => {
      lines.push(x, y, d, type, c[0], c[1], c[2], c[3]);
    };
    const NONE: RGBA = [0, 0, 0, 0];
    const seg = (
      ax: number,
      ay: number,
      bx: number,
      by: number,
      type: number,
      c: RGBA = NONE,
      d = -1,
    ) => {
      vert(ax, ay, d, type, c);
      vert(bx, by, d, type, c);
    };
    const rect = (w: number, h: number, type: number) => {
      seg(0, 0, w, 0, type);
      seg(w, 0, w, h, type);
      seg(w, h, 0, h, type);
      seg(0, h, 0, 0, type);
    };

    // One timeline for the whole job. Distances come from the shared walk
    // so playback position and vertex data can never disagree. Pass bounds
    // are kept in *drawn*-path indices, the ones the table is indexed by.
    const { paths, table, spans } = jobTimeline(
      scene.passes.map((p) => p.paths),
    );
    const colors = scene.passes.flatMap((p) => p.paths.map(() => p.color));
    this.spans = spans;
    this.pathStartDist = table.startDist;
    this.pathEndDist = table.endDist;
    let k = -1;
    let last: { x: number; y: number } | null = null;
    for (let n = 0; n < paths.length; n++) {
      const path = paths[n];
      const color = colors[n];
      if (path.points.length < 2) continue;
      k++;
      const first = path.points[0];
      if (last) {
        // Travel from the previous stroke's end: revealed as the pen
        // crosses it, from the end of one stroke to the start of this.
        vert(last.x, last.y, table.endDist[k - 1], T_TRAVEL, color);
        vert(first.x, first.y, table.startDist[k], T_TRAVEL, color);
      }
      let d = table.startDist[k];
      for (let i = 0; i + 1 < path.points.length; i++) {
        const a = path.points[i],
          b = path.points[i + 1];
        vert(a.x, a.y, d, T_DRAW, color);
        d += Math.hypot(b.x - a.x, b.y - a.y);
        vert(b.x, b.y, d, T_DRAW, color);
      }
      if (path.closed) {
        const end = path.points[path.points.length - 1];
        vert(end.x, end.y, d, T_DRAW, color);
        d += Math.hypot(first.x - end.x, first.y - end.y);
        vert(first.x, first.y, d, T_DRAW, color);
        last = first;
      } else {
        last = path.points[path.points.length - 1];
      }
    }

    // Edges and the origin bracket on top of the strokes.
    if (machine) rect(machine.width, machine.height, T_MACHINE_EDGE);
    rect(page.width, page.height, T_PAPER_EDGE);
    if (machine) {
      const arm = Math.max(machine.width, machine.height) * 0.05;
      seg(0, 0, arm, 0, T_ORIGIN);
      seg(0, 0, 0, arm, T_ORIGIN);
    }

    // Filled bed + sheet, drawn beneath the lines. Two triangles each.
    const fills: number[] = [];
    const quad = (w: number, h: number, type: number, c: RGBA) => {
      for (const [x, y] of [
        [0, 0],
        [w, 0],
        [w, h],
        [0, 0],
        [w, h],
        [0, h],
      ]) {
        fills.push(x, y, -1, type, c[0], c[1], c[2], c[3]);
      }
    };
    if (machine) quad(machine.width, machine.height, T_BED, NONE);
    quad(page.width, page.height, T_PAPER, scene.paper);

    this.totalDistance = table.totalDistance;
    this.vertexCount = lines.length / FLOATS;
    this.fillCount = fills.length / FLOATS;

    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vertexBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(lines), gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.fillBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(fills), gl.STATIC_DRAW);

    // Frame the union of sheet and bed so neither is cropped.
    const width = Math.max(page.width, machine?.width ?? 0);
    const height = Math.max(page.height, machine?.height ?? 0);
    this.currentBounds = { minX: 0, minY: 0, width, height };
    this.fitView(this.currentBounds);
    this.progress = 0;
    this.draw();
  }

  public setTravel(enabled: boolean) {
    this.showTravel = enabled;
    this.draw();
  }

  /**
   * Stop playback and free the GPU objects. Deliberately **not**
   * `WEBGL_lose_context`: a canvas hands back the same context on every
   * `getContext`, so a lost one poisons the next simulator built on that
   * canvas — which is exactly what React's StrictMode remount does. The
   * context itself goes when the canvas does.
   */
  public dispose() {
    this.pause();
    const gl = this.gl;
    gl.deleteBuffer(this.vertexBuffer);
    gl.deleteBuffer(this.fillBuffer);
    gl.deleteProgram(this.program);
  }

  private fitView(bounds: {
    minX: number;
    minY: number;
    width: number;
    height: number;
  }) {
    const gl = this.gl;
    gl.useProgram(this.program);

    this.canvas.width = this.canvas.clientWidth;
    this.canvas.height = this.canvas.clientHeight;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);

    const uRes = gl.getUniformLocation(this.program, "u_resolution");
    gl.uniform2f(uRes, this.canvas.width, this.canvas.height);

    // Generous padding: the machine bed runs right to the edge of the
    // bounds, and flush against the canvas it reads as a crop rather than a
    // footprint.
    const padding = 44;
    const scaleX = (this.canvas.width - padding * 2) / bounds.width;
    const scaleY = (this.canvas.height - padding * 2) / bounds.height;
    const scale = Math.min(scaleX, scaleY);
    // this.pixelScale = scale; // Store for line width calc

    // The shader does `pos * scale + offset`, so the min corner is folded
    // into the offset rather than subtracted per vertex.
    const offsetX =
      (this.canvas.width - bounds.width * scale) / 2 - bounds.minX * scale;
    const offsetY =
      (this.canvas.height - bounds.height * scale) / 2 - bounds.minY * scale;

    const uScale = gl.getUniformLocation(this.program, "u_scale");
    const uOffset = gl.getUniformLocation(this.program, "u_offset");

    gl.uniform2f(uScale, scale, scale);
    gl.uniform2f(uOffset, offsetX, offsetY);
  }

  public resize() {
    if (!this.gl) return;
    const gl = this.gl;
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;

    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
      gl.viewport(0, 0, width, height);
      // Recalculate scale/offset with stored bounds for proper fit
      this.fitView(this.currentBounds);
      this.draw();
    }
  }

  public play() {
    if (this.isPlaying) return;
    // Manual playback runs to the end; drop any follow leg still pending.
    this.followTarget = null;
    this.isPlaying = true;
    this.lastFrameTime = performance.now();
    this.animate();
  }

  public pause() {
    this.isPlaying = false;
    if (this.animationFrameId) {
      cancelAnimationFrame(this.animationFrameId);
      this.animationFrameId = null;
    }
  }

  /**
   * Playback speed as a UI multiplier — 1x is 100 units/s, not 1mm/s.
   * Use `setSpeedMms` when you mean a real machine speed.
   */
  public setSpeed(multiplier: number) {
    const baseSpeed = 100;
    this.multiplier = multiplier;
    this.speed = baseSpeed * multiplier;
  }

  /** Playback speed in real mm/s, for tracking an actual plot. */
  public setSpeedMms(mms: number) {
    this.speed = Math.max(0.1, mms);
  }

  /**
   * Where the Nth drawn path starts and ends, as progress fractions.
   *
   * Stroke ordinal is the only signal that survives nib's move
   * simplification: its `progress` fraction is measured over a rewritten move
   * list the caller never sees, while stroke count is preserved. Returns null
   * for an out-of-range index so a desync degrades to "stop animating"
   * rather than throwing mid-plot.
   */
  /** Real mm/s of each pass, for manual playback (`setSpeed` multiplies). */
  public setPassSpeeds(mmPerSec: number[] | null) {
    this.passSpeeds = mmPerSec;
  }

  public pathRange(index: number): { start: number; end: number } | null {
    if (index < 0 || index >= this.pathEndDist.length) return null;
    if (this.totalDistance <= 0) return null;
    return {
      start: this.pathStartDist[index] / this.totalDistance,
      end: this.pathEndDist[index] / this.totalDistance,
    };
  }

  /**
   * Where pass `i` starts and ends on the timeline, as progress fractions.
   * It starts where the previous pass's last stroke lifts, so the travel to
   * its first stroke belongs to it.
   */
  public passRange(i: number): { start: number; end: number } | null {
    const b = this.spans[i];
    if (!b || this.totalDistance <= 0) return null;
    return {
      start: b.startDist / this.totalDistance,
      end: b.endDist / this.totalDistance,
    };
  }

  /** `pathRange` for stroke `k` *of pass `i`* — the board's own numbering,
   *  which restarts with every pass it is sent. Null past the pass's end. */
  public passPathRange(
    i: number,
    k: number,
  ): { start: number; end: number } | null {
    const b = this.spans[i];
    if (!b || k < 0 || k >= b.count) return null;
    return this.pathRange(b.first + k);
  }

  private passAt(progress: number): number {
    const d = progress * this.totalDistance;
    const i = this.spans.findIndex((b) => b.count > 0 && d < b.endDist);
    return i >= 0 ? i : this.spans.length - 1;
  }

  /** Number of drawn paths, for callers syncing against an external stream. */
  public get pathCount(): number {
    return this.pathEndDist.length;
  }

  /**
   * Animate forward to `target` at a real machine speed, then stop there.
   *
   * Unlike `play()`, this halts at the target without firing `onComplete` —
   * it is one leg of an externally-driven playback, not the end of the plot.
   */
  public followTo(target: number, mmPerSec: number) {
    this.setSpeedMms(mmPerSec);
    this.followTarget = Math.max(0, Math.min(1, target));
    if (this.progress >= this.followTarget) {
      // Already there (or past it after a resync) — nothing to animate.
      this.pause();
      return;
    }
    this.isPlaying = true;
    this.lastFrameTime = performance.now();
    this.animate();
  }

  /**
   * Hard-set playback position without animating, cancelling any follow leg.
   * Used to resync to the machine at each stroke boundary.
   */
  public syncTo(percent: number) {
    this.followTarget = null;
    this.pause();
    this.setProgress(percent);
  }

  public setProgress(percent: number) {
    this.progress = Math.max(0, Math.min(1, percent));
    this.draw();
    this.updateTimeDisplay();
  }

  private lastFrameTime = 0;

  private animate = () => {
    if (!this.isPlaying) return;

    const now = performance.now();
    const dt = (now - this.lastFrameTime) / 1000;
    this.lastFrameTime = now;

    // Manual playback runs each pass at its own real rate; a follow leg runs
    // at the machine speed it was given.
    const perPass =
      this.followTarget === null && this.passSpeeds
        ? this.passSpeeds[this.passAt(this.progress)]
        : undefined;
    const speed = perPass ? perPass * this.multiplier : this.speed;
    const distTraveled = speed * dt;
    const percentDelta = distTraveled / this.totalDistance;

    this.progress += percentDelta;

    // A follow leg ends at its target, not at the end of the plot, so it
    // stops without announcing completion.
    if (this.followTarget !== null && this.progress >= this.followTarget) {
      this.progress = this.followTarget;
      this.pause();
      this.draw();
      this.updateTimeDisplay();
      this.onProgress(this.progress, this.formatTime(this.progress));
      return;
    }

    if (this.progress >= 1) {
      this.progress = 1;
      this.pause();
      this.onComplete();
    }

    this.draw();
    this.updateTimeDisplay();
    this.onProgress(this.progress, this.formatTime(this.progress));
    this.animationFrameId = requestAnimationFrame(this.animate);
  };

  private draw() {
    const gl = this.gl;
    if (gl.isContextLost()) return;
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.program);

    gl.uniform1f(
      gl.getUniformLocation(this.program, "u_maxDist"),
      this.totalDistance * this.progress,
    );
    gl.uniform1i(
      gl.getUniformLocation(this.program, "u_showTravel"),
      this.showTravel ? 1 : 0,
    );

    const stride = FLOATS * 4;
    const posLoc = gl.getAttribLocation(this.program, "a_position");
    const distLoc = gl.getAttribLocation(this.program, "a_cumDist");
    const typeLoc = gl.getAttribLocation(this.program, "a_type");
    const colorLoc = gl.getAttribLocation(this.program, "a_color");
    const bind = (buffer: WebGLBuffer) => {
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.enableVertexAttribArray(posLoc);
      gl.enableVertexAttribArray(distLoc);
      gl.enableVertexAttribArray(typeLoc);
      gl.enableVertexAttribArray(colorLoc);
      gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, stride, 0);
      gl.vertexAttribPointer(distLoc, 1, gl.FLOAT, false, stride, 8);
      gl.vertexAttribPointer(typeLoc, 1, gl.FLOAT, false, stride, 12);
      gl.vertexAttribPointer(colorLoc, 4, gl.FLOAT, false, stride, 16);
    };
    // WebGL caps line width at 1px on most platforms, so the nib is not
    // simulated here — the export preview is the place to judge it.
    gl.lineWidth(1.0);

    if (this.fillCount > 0) {
      bind(this.fillBuffer);
      gl.drawArrays(gl.TRIANGLES, 0, this.fillCount);
    }
    bind(this.vertexBuffer);
    gl.drawArrays(gl.LINES, 0, this.vertexCount);
  }

  private updateTimeDisplay() {
    // handled via callback
  }

  private formatTime(progress: number): string {
    const totalSeconds =
      this.totalDistance > 0 ? this.totalDistance / this.speed : 0;
    const currentSeconds = totalSeconds * progress;
    return `${this.formatSeconds(currentSeconds)} / ${this.formatSeconds(totalSeconds)}`;
  }

  private formatSeconds(s: number): string {
    const m = Math.floor(s / 60);
    const sec = Math.floor(s % 60);
    return `${m}:${sec.toString().padStart(2, "0")}`;
  }
}
