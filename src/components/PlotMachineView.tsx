"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeft,
  Check,
  Minus,
  Pause,
  Play,
  Plus,
  Square,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  PAGE_SIZES,
  type PlotterLayout,
  type PlotterPlot,
} from "@/lib/plotter-export";
import {
  MACHINE_ENVELOPES,
  envelopeViolation,
  estimatePassSeconds,
  formatDuration,
  isPlottingSupported,
  layoutSheet,
  placePasses,
  plotterArtwork,
  pageCell,
  drawingCell,
  cutMarks,
  withCutMarks,
  retraceArtwork,
  retraceStrokes,
  speedToMms,
  type PlotPass,
} from "@/lib/plot/plot";
import {
  Simulator,
  hexToRgba,
  legibleOn,
  jobTimeline,
  type SimScene,
} from "@/lib/plot/simulator";
import {
  connectPlotter,
  homeMachine,
  loadRig,
  loadSheetPrefs,
  MAX_COPIES,
  rigProfile,
  saveRig,
  saveSheetPrefs,
  toggleMotors,
  usePlotSession,
  type PlotRig,
  type PlotSheetPrefs,
} from "@/hooks/use-plot-session";

/**
 * Plot an export straight to an AxiDraw, one pen at a time — its own large
 * modal, laid out like watertight-svg's Preview & Plot: the simulator fills
 * the left with its playback bar beneath, every control is in the sidebar.
 *
 * Opened from the Plotter export dialog with its finished plot and layout. The
 * **drawing** is the export's, at the export's size (`plotterArtwork`); this
 * modal only chooses the **sheet** it goes on — paper size, how many copies,
 * their spacing — and turns the copies 90° on its own when that fits better
 * (`layoutSheet`). Each colour is a **pass** over every copy, plotted in the
 * export's order, lightest first, on a sheet that never moves: a finished pass
 * homes the arm, the pen is swapped, the next pass is plotted.
 *
 * The rules this follows are watertight-svg's, where this flow came from:
 * bounds **block** rather than warn, and are checked against every pass at
 * once; one long-lived session (see `use-plot-session.ts`); no relative home;
 * follow-along driven by the machine's own stroke events.
 */

/** Passes plotted so far, per plot and per sheet layout. Keyed on the plot
 *  object, so a trip back to the settings that changes nothing keeps them, and
 *  any change there — which builds a new plot — starts the sequence over. So
 *  does a different sheet: it is a different job. */
const doneByJob = new WeakMap<PlotterPlot, Map<string, Set<number>>>();

/** Playback multiples of the *real* plot: 1x runs as long as the estimate. */
const SIM_SPEEDS = [1, 5, 10, 25, 50, 100];

type StatusKind = "info" | "warning" | "error";

function Section({
  title,
  aside,
  children,
}: {
  title: string;
  aside?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="space-y-2.5 px-4 py-4">
      <div className="flex items-baseline justify-between gap-2">
        <h4 className="text-[10px] font-semibold uppercase tracking-widest text-muted-foreground/60">
          {title}
        </h4>
        {aside}
      </div>
      {children}
    </section>
  );
}

function Slider({
  label,
  value,
  min,
  max,
  step,
  display,
  disabled,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  display: string;
  disabled?: boolean;
  onChange: (v: number) => void;
}) {
  return (
    <label className="flex items-center gap-2">
      <span className="text-xs uppercase tracking-wide text-muted-foreground w-24 shrink-0 whitespace-nowrap">
        {label}
      </span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(Number(e.target.value))}
        className="flex-1 min-w-0 h-2 accent-amber-400 disabled:opacity-40"
      />
      <span className="text-xs font-mono text-muted-foreground tabular-nums w-16 text-right shrink-0">
        {display}
      </span>
    </label>
  );
}

const selectCls =
  "w-full h-8 rounded-md border border-input bg-background px-1.5 text-xs text-foreground outline-none focus:border-ring focus:ring-1 focus:ring-ring disabled:opacity-50";
const smallBtn =
  "h-8 px-2.5 rounded-md text-xs border border-white/10 hover:bg-accent disabled:opacity-40 disabled:hover:bg-transparent";

const fmtIn = (mm: number) => `${+(mm / 25.4).toFixed(2)}`;

export function PlotMachineView({
  plot,
  layout,
  onBack,
  onClose,
}: {
  plot: PlotterPlot;
  layout: PlotterLayout;
  onBack: () => void;
  onClose: () => void;
}) {
  const supported = useMemo(() => isPlottingSupported(), []);
  const { session, motorsReleased, firmwareNote, firmwareError } =
    usePlotSession();

  const [rig, setRigState] = useState<PlotRig>(loadRig);
  const setRig = (patch: Partial<PlotRig>) => {
    const next = { ...rig, ...patch };
    setRigState(next);
    saveRig(next);
  };
  const envelope = MACHINE_ENVELOPES[rig.machine] ?? null;

  // ─── Sheet ─────────────────────────────────────────────────────────────────
  const [sheetPrefs, setSheetPrefsState] =
    useState<PlotSheetPrefs>(loadSheetPrefs);
  const setSheetPrefs = (patch: Partial<PlotSheetPrefs>) => {
    const next = { ...sheetPrefs, ...patch };
    setSheetPrefsState(next);
    saveSheetPrefs(next);
  };
  const copies = sheetPrefs.copies;
  const setCopies = (n: number) => setSheetPrefs({ copies: n });
  const pageTiles = sheetPrefs.tile === "page";
  // The sheet's own margin, set here: the copies' size is fixed, so on this
  // sheet the margin only decides how much room they get — and a quarter inch
  // can be the difference between one copy and two. Whole pages start at 0,
  // since each already carries the export's margin inside it; bare drawings
  // start at the export's.
  const defaultMargin = (tile: PlotSheetPrefs["tile"]) =>
    tile === "page" ? 0 : +layout.margin.toFixed(2);
  const marginIn =
    (pageTiles ? sheetPrefs.pageMarginIn : sheetPrefs.drawingMarginIn) ??
    defaultMargin(sheetPrefs.tile);
  const setMarginIn = (v: number) =>
    setSheetPrefs(pageTiles ? { pageMarginIn: v } : { drawingMarginIn: v });
  const setTile = (tile: PlotSheetPrefs["tile"]) => setSheetPrefs({ tile });
  const gapIn = pageTiles ? sheetPrefs.pageGapIn : sheetPrefs.gapIn;
  const setGapIn = (v: number) =>
    setSheetPrefs(pageTiles ? { pageGapIn: v } : { gapIn: v });

  const paperOptions = useMemo(
    () => [
      {
        id: "export",
        name: "the export's page",
        label: `Same as export — ${+layout.pageW.toFixed(2)} × ${+layout.pageH.toFixed(2)} in`,
        w: layout.pageW,
        h: layout.pageH,
      },
      ...PAGE_SIZES.filter((p) => p.w > 0).map((p) => ({
        id: p.id as string,
        name: p.label,
        label: `${p.label} — ${p.w} × ${p.h} in`,
        w: p.w,
        h: p.h,
      })),
    ],
    [layout.pageW, layout.pageH],
  );
  const paper =
    paperOptions.find((p) => p.id === sheetPrefs.paper) ?? paperOptions[0];

  // Back and forth re-orders the strokes, so it is applied to the drawing,
  // before it is laid out; `drawingCell` is unchanged by it, since a
  // retraced stroke covers exactly the same points.
  const art = useMemo(() => {
    const a = plotterArtwork(plot, layout);
    return rig.retrace ? retraceArtwork(a) : a;
  }, [plot, layout, rig.retrace]);
  const cell = useMemo(
    () => (pageTiles ? pageCell(layout) : drawingCell(art)),
    [pageTiles, layout, art],
  );
  const sheet = useMemo(
    () =>
      layoutSheet(cell.widthMm, cell.heightMm, {
        widthMm: paper.w * 25.4,
        heightMm: paper.h * 25.4,
        marginMm: marginIn * 25.4,
        gapMm: gapIn * 25.4,
        copies,
      }),
    [cell, paper.w, paper.h, marginIn, gapIn, copies],
  );

  // The copy count is a *request*: + is never capped at what fits, because
  // asking for one more is how you find out what it would take. When the sheet
  // falls short, this works out the fix — the largest spacing that fits the
  // request at this margin, or failing that the largest margin that fits it
  // with no spacing — so a sheet 0.2 in too small says so, and offers it.
  const moreHint = useMemo(() => {
    if (sheet.capacity < 1 || copies <= sheet.capacity) return null;
    const n = copies;
    const holds = (gapIn: number, mIn: number) =>
      layoutSheet(cell.widthMm, cell.heightMm, {
        widthMm: paper.w * 25.4,
        heightMm: paper.h * 25.4,
        marginMm: mIn * 25.4,
        gapMm: gapIn * 25.4,
        copies: n,
      }).capacity >= n;
    // Largest value in [0, hi] (to the slider's 0.01 in) that still holds n.
    const largest = (hi: number, ok: (v: number) => boolean) => {
      let lo = 0;
      for (let i = 0; i < 30; i++) {
        const mid = (lo + hi) / 2;
        if (ok(mid)) lo = mid;
        else hi = mid;
      }
      return Math.floor(lo * 100) / 100;
    };
    if (holds(0, marginIn)) {
      const g = largest(gapIn, (v) => holds(v, marginIn));
      return {
        n,
        text: `with spacing ${g.toFixed(2)} in or less`,
        apply: () => setGapIn(g),
      };
    }
    if (holds(0, 0)) {
      const m = largest(marginIn, (v) => holds(0, v));
      return {
        n,
        text: `with no spacing and a margin of ${m.toFixed(2)} in or less`,
        // One write: two setSheetPrefs calls would each spread the same
        // stale prefs, and the second would undo the first.
        apply: () =>
          setSheetPrefs(
            pageTiles
              ? { pageGapIn: 0, pageMarginIn: m }
              : { gapIn: 0, drawingMarginIn: m },
          ),
      };
    }
    // Nothing on this paper will do: name the smallest paper that holds the
    // request as things stand, rather than a bare "choose a larger paper".
    const area = (q: { w: number; h: number }) => q.w * q.h;
    const bigger = paperOptions
      .filter((q) => q.id !== paper.id)
      .sort((a, b) => area(a) - area(b))
      .find(
        (q) =>
          layoutSheet(cell.widthMm, cell.heightMm, {
            widthMm: q.w * 25.4,
            heightMm: q.h * 25.4,
            marginMm: marginIn * 25.4,
            gapMm: gapIn * 25.4,
            copies: n,
          }).capacity >= n,
      );
    if (bigger) {
      return {
        n,
        text: `on ${bigger.name} paper`,
        apply: () => setSheetPrefs({ paper: bigger.id }),
      };
    }
    return { n, text: null, apply: null };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setSheetPrefs is a fresh closure over the same state
  }, [
    cell,
    paper.id,
    paper.w,
    paper.h,
    paperOptions,
    marginIn,
    gapIn,
    sheet.capacity,
    copies,
  ]);

  // Cut marks: null when the copies run to the sheet's edge and there is no
  // border left to put them in.
  const marks = useMemo(
    () => (sheetPrefs.cutMarks ? cutMarks(sheet, cell, gapIn * 25.4) : []),
    [sheetPrefs.cutMarks, sheet, cell, gapIn],
  );
  // Back and forth covers the cut marks too: they prime the pen, and should
  // show what it will lay down.
  const passes = useMemo(() => {
    const placed = placePasses(art, sheet, cell);
    if (!marks) return placed;
    const m = rig.retrace ? retraceStrokes(marks) : marks;
    return placed.map((p) => withCutMarks(p, m));
  }, [art, sheet, cell, marks, rig.retrace]);

  // ─── Sequence ──────────────────────────────────────────────────────────────
  const jobKey = `${sheetPrefs.tile}|${paper.id}|${sheet.placed}|${gapIn}|${marginIn}|${sheet.rotated}|${passes.length}|${sheetPrefs.cutMarks}`;
  const [, setDoneTick] = useState(0);
  const done = doneByJob.get(plot)?.get(jobKey) ?? new Set<number>();
  const markDone = (i: number) => {
    const jobs = doneByJob.get(plot) ?? new Map<string, Set<number>>();
    jobs.set(jobKey, new Set(done).add(i));
    doneByJob.set(plot, jobs);
    setDoneTick((t) => t + 1);
  };
  /** A fresh sheet: forget what this job has plotted, unlocking the sheet. */
  const startOver = () => {
    doneByJob.get(plot)?.delete(jobKey);
    setDoneTick((t) => t + 1);
    setStatus("");
  };
  const nextPass = passes.findIndex((_, i) => !done.has(i));
  // Mono's two passes share one ink, so they go by what they draw instead.
  const labelled = passes.some((p) => p.label);
  const passName = (p: PlotPass) => p.label ?? p.color;
  const allPlotted = `All ${passes.length} ${labelled ? "passes" : "colors"} plotted.`;

  const [running, setRunning] = useState(false);
  const runningRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const [status, setStatusState] = useState<{ msg: string; kind: StatusKind }>({
    msg: "",
    kind: "info",
  });
  const setStatus = (msg: string, kind: StatusKind = "info") =>
    setStatusState({ msg, kind });
  const [plotProgress, setPlotProgress] = useState(0);
  const [busy, setBusy] = useState(false);

  // ─── Bounds ────────────────────────────────────────────────────────────────
  // Every pass at once: a later colour must not be found off the bed halfway
  // through the sequence, with the earlier pens already on the paper.
  const violation = useMemo(
    () =>
      envelope
        ? envelopeViolation(
            passes.flatMap((p) => p.strokes),
            envelope,
          )
        : null,
    [passes, envelope],
  );

  // ─── Simulator ─────────────────────────────────────────────────────────────
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const simRef = useRef<Simulator | null>(null);
  const [simError, setSimError] = useState<string | null>(null);
  const [simProgress, setSimProgress] = useState(1);
  const [playing, setPlaying] = useState(false);
  const [simSpeed, setSimSpeed] = useState(10);
  const [travel, setTravel] = useState(true);

  useEffect(() => {
    const canvas = canvasRef.current;
    const box = boxRef.current;
    if (!canvas || !box) return;
    let sim: Simulator;
    try {
      sim = new Simulator(canvas);
    } catch (e) {
      setSimError(e instanceof Error ? e.message : String(e));
      return;
    }
    simRef.current = sim;
    // The simulator's own clock runs at the playback multiplier; the readout
    // below is the estimated *plot* time instead, so only progress is taken.
    sim.onProgress = (p) => setSimProgress(p);
    sim.onComplete = () => setPlaying(false);
    // The canvas has no size until laid out; resize() re-fits on every change.
    const ro = new ResizeObserver(() => sim.resize());
    ro.observe(box);
    return () => {
      ro.disconnect();
      sim.dispose();
      simRef.current = null;
    };
  }, []);

  // The whole job on one timeline, every pen in plot order: play shows the
  // sheet built up as the plotter will build it. A pale ink is darkened just
  // enough to read on the paper — a near-white pen on white is true to life
  // and useless to watch.
  const sceneFor = (): SimScene => {
    return {
      passes: passes.map((p) => ({
        paths: p.strokes,
        color: legibleOn(hexToRgba(p.color), hexToRgba(plot.paper)),
      })),
      page: { width: sheet.page.widthMM, height: sheet.page.heightMM },
      paper: hexToRgba(plot.paper),
      machine: envelope
        ? { width: envelope.widthMm, height: envelope.heightMm }
        : undefined,
    };
  };

  // Estimated plot time per pass, at the rig's real speeds — the readout under
  // the simulator and the figure on each colour row.
  const profileNow = rigProfile(rig);
  const passSecs = passes.map((p) => estimatePassSeconds(p, profileNow));
  const totalSecs = passSecs.reduce((a, b) => a + b, 0);
  // Where each pass sits on the simulator's timeline — computed here from the
  // same function the simulator uses, so render never has to ask it.
  const timeline = useMemo(
    () => jobTimeline(passes.map((p) => p.strokes)),
    [passes],
  );
  const totalDist = timeline.table.totalDistance;
  // Each pass's "real time" rate: its stretch of the distance axis (pen-down
  // and travel together) over its estimated plot time, so 1x plays the job in
  // the estimate. Per pass, since passes differ in how much of their time is
  // lifting and landing.
  const passMms = timeline.spans.map((sp, i) =>
    passSecs[i] > 0 ? (sp.endDist - sp.startDist) / passSecs[i] : 0,
  );
  const passMmsSig = passMms.map((v) => v.toFixed(3)).join(",");
  /** Plot time at a playhead: whole passes behind it, plus its share of the
   *  pass it is in. */
  const timeAt = (progress: number) => {
    const d = progress * totalDist;
    return timeline.spans.reduce((t, sp, i) => {
      const len = sp.endDist - sp.startDist;
      if (len <= 0) return t;
      return (
        t + passSecs[i] * Math.min(1, Math.max(0, (d - sp.startDist) / len))
      );
    }, 0);
  };
  /** The pass the playhead is in, for the row highlight. */
  const atPass = (() => {
    const d = simProgress * totalDist;
    const i = timeline.spans.findIndex((sp) => sp.count > 0 && d < sp.endDist);
    return i >= 0 ? i : passes.length - 1;
  })();

  // Rebuild the scene whenever what it shows changes — except mid-plot, where
  // the machine owns the timeline and a reload would throw follow-along off.
  useEffect(() => {
    const sim = simRef.current;
    if (!sim || runningRef.current) return;
    sim.setData(sceneFor());
    sim.setTravel(travel);
    // Open on the finished pass: a print preview first, an animation second.
    sim.syncTo(1);
    setSimProgress(1);
    setPlaying(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- sceneFor reads exactly these
  }, [passes, envelope, plot, running, sheet]);

  useEffect(() => {
    simRef.current?.setTravel(travel);
  }, [travel]);
  useEffect(() => {
    const sim = simRef.current;
    if (!sim || runningRef.current) return;
    sim.setPassSpeeds(passMms);
    sim.setSpeed(simSpeed);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- passMmsSig is passMms by value
  }, [simSpeed, passMmsSig, running]);

  /** Put the playhead where pen `i` starts, so play runs from that pen on. */
  const seekToPass = (i: number) => {
    const sim = simRef.current;
    const span = sim?.passRange(i);
    if (!sim || !span) return;
    sim.syncTo(span.start);
    setSimProgress(span.start);
    setPlaying(false);
  };

  const togglePlay = () => {
    const sim = simRef.current;
    if (!sim) return;
    if (playing) {
      sim.pause();
      setPlaying(false);
    } else {
      if (simProgress >= 1) sim.setProgress(0);
      sim.setPassSpeeds(passMms);
      sim.setSpeed(simSpeed);
      sim.play();
      setPlaying(true);
    }
  };

  // ─── Plotting ──────────────────────────────────────────────────────────────
  const blocker =
    sheet.placed === 0
      ? `The drawing (${fmtIn(art.widthMm)} × ${fmtIn(art.heightMm)} in) does not fit this sheet inside its margin — pick a larger paper, or shrink it in the export settings.`
      : copies > sheet.capacity
        ? `Only ${sheet.capacity} of ${copies} copies fit this sheet${moreHint?.text ? ` — they would ${moreHint.text}` : " — choose a larger paper or fewer copies"}.`
        : !supported
          ? "Plotting needs Chrome or Edge (WebSerial)."
          : !envelope
            ? "Select your machine — the envelope is the only bounds check."
            : violation
              ? `${violation} The machine reaches ${envelope.widthMm}×${envelope.heightMm}mm — use a smaller sheet or fewer copies.`
              : !session
                ? "Connect the plotter."
                : motorsReleased
                  ? "Motors are off — park the pen on the sheet's corner, then Set origin here."
                  : null;

  const runPass = async (i: number) => {
    const sim = simRef.current;
    const pass = passes[i];
    if (!session || !envelope || !pass) return;
    // Re-check immediately before moving: the last point where nothing has.
    const v = envelopeViolation(
      passes.flatMap((p) => p.strokes),
      envelope,
    );
    if (v) {
      setStatus(`${v} Refusing to plot.`, "error");
      return;
    }

    const abort = new AbortController();
    abortRef.current = abort;
    runningRef.current = true;
    setRunning(true);
    setPlotProgress(0);
    setStatus(`Plotting ${passName(pass)} — ${pass.strokes.length} strokes…`);

    // Follow-along: the machine owns the timeline. Playback is never play()ed;
    // each leg is anchored by a real pen event and animated at the profile's
    // actual mm/s, so drift is corrected at every stroke boundary. Stroke
    // ordinal is the only sync signal that survives nib's move simplification.
    const profile = rigProfile(rig);
    let follow: { down: (k: number) => void; up: (k: number) => void } | null =
      null;
    // The pass is followed within the job's timeline: the pens before it show
    // as drawn, the ones after it not yet.
    const span = sim?.passRange(i);
    if (sim && span && rig.follow) {
      sim.syncTo(span.start);
      setSimProgress(span.start);
      const downMms = speedToMms(profile.speedPendown, true);
      const upMms = speedToMms(profile.speedPenup, false);
      follow = {
        down: (k) => {
          const r = sim.passPathRange(i, k);
          if (!r) return;
          sim.syncTo(r.start);
          sim.followTo(r.end, downMms);
        },
        up: (k) => {
          const r = sim.passPathRange(i, k);
          if (!r) return;
          sim.syncTo(r.end);
          const next = sim.passPathRange(i, k + 1);
          if (next) sim.followTo(next.start, upMms);
        },
      };
    }

    try {
      const result = await session.plot(pass.strokes, {
        profile,
        envelope,
        signal: abort.signal,
        onProgress: (fraction) => {
          setPlotProgress(fraction);
          setStatus(
            `Plotting ${passName(pass)}… ${Math.round(fraction * 100)}%`,
          );
        },
        onPenDown: follow ? (k) => follow.down(k) : undefined,
        onPenUp: follow ? (k) => follow.up(k) : undefined,
      });
      if (result.aborted) {
        // A stopped plot deliberately does not home, and its tracked position
        // is stale: the only trustworthy recovery is the absolute HM seek.
        setStatus(
          `Stopped at ${Math.round(result.stoppedAt * 100)}%. Arm position is no longer tracked — use Home machine.`,
          "warning",
        );
      } else {
        const nextDone = new Set(done).add(i);
        markDone(i);
        const n = passes.findIndex((_, j) => !nextDone.has(j));
        if (n >= 0) {
          setStatus(`${passName(pass)} done — the arm is back at the origin.`);
        } else {
          setStatus(passes.length === 1 ? "Plot complete." : allPlotted);
        }
      }
    } catch (e) {
      setStatus(e instanceof Error ? e.message : String(e), "error");
    } finally {
      abortRef.current = null;
      runningRef.current = false;
      setRunning(false);
    }
  };

  const guard = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setStatus(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setBusy(false);
    }
  };

  const onConnect = () =>
    guard(async () => {
      setStatus("Waiting for device selection…");
      const ok = await connectPlotter();
      setStatus(ok ? "Connected." : "");
    });
  const onMotors = () =>
    guard(async () => {
      const r = await toggleMotors();
      setStatus(
        r === "released"
          ? "Motors released — move the pen to the sheet's corner."
          : "Motors on — this position is now the origin.",
      );
    });
  const onHome = () =>
    guard(async () => {
      setStatus("Returning to the origin…");
      await homeMachine(rigProfile(rig));
      setStatus("At the origin — ready to plot.");
    });

  // Close leaves the session open and the motors energised: de-energising
  // would let the arm drift and lose the origin set by hand. A running plot is
  // stopped, though — nothing would be left on screen to stop it with.
  useEffect(() => () => abortRef.current?.abort(), []);

  const allDone = passes.length > 0 && nextPass < 0;
  const prompt =
    blocker || running || allDone || passes.length === 0
      ? null
      : passes.length === 1
        ? "Load the pen, then Plot."
        : passes[nextPass].label
          ? `Load the pen for the ${passes[nextPass].label.toLowerCase()}, then Plot.`
          : `Load the ${passes[nextPass].color} pen, then Plot.`;
  const statusMsg = status.msg || (blocker && supported ? blocker : "");
  const statusKind: StatusKind = status.msg
    ? status.kind
    : violation || sheet.placed === 0
      ? "error"
      : "warning";

  const sheetEditable = !running && done.size === 0;

  return createPortal(
    <>
      <div className="fixed inset-0 z-50 bg-black/60" />
      <div
        className="fixed z-50 inset-2 sm:inset-6 flex flex-col sm:flex-row overflow-hidden rounded-xl border bg-card shadow-2xl"
        onPointerDown={(e) => e.stopPropagation()}
        onPointerMove={(e) => e.stopPropagation()}
        onWheel={(e) => e.stopPropagation()}
      >
        {/* ─── Preview ─────────────────────────────────────────────────── */}
        <div className="flex-1 min-w-0 min-h-0 flex flex-col bg-black/40">
          <div className="h-10 shrink-0 px-4 flex items-center gap-3 border-b border-white/10 text-[11px] text-muted-foreground">
            <span className="truncate">
              {fmtIn(sheet.page.widthMM)} × {fmtIn(sheet.page.heightMM)} in
              sheet, landscape — top-left corner under the parked pen
            </span>
            <span className="ml-auto shrink-0 tabular-nums">
              {copies > sheet.placed && sheet.placed > 0
                ? `${sheet.placed} of ${copies} copies fit`
                : sheet.placed > 1
                  ? `${sheet.placed} copies, ${sheet.cols} × ${sheet.rows}`
                  : sheet.placed === 1
                    ? "1 copy"
                    : "doesn't fit"}
              {sheet.rotated && sheet.placed > 0 ? " · turned 90°" : ""}
            </span>
          </div>
          <div ref={boxRef} className="flex-1 min-h-0 relative">
            <canvas
              ref={canvasRef}
              className="absolute inset-0 w-full h-full"
            />
            {simError && (
              <div className="absolute inset-0 grid place-items-center text-xs text-muted-foreground">
                The simulator needs WebGL2 ({simError}).
              </div>
            )}
            {!envelope && !simError && (
              <div className="absolute top-3 left-4 text-[11px] text-amber-200/80">
                Choose a machine to see the sheet on its bed.
              </div>
            )}
          </div>
          <div className="shrink-0 px-4 py-3 flex items-center gap-3 border-t border-white/10">
            <button
              onClick={togglePlay}
              disabled={running}
              className="size-10 shrink-0 grid place-items-center rounded-full border-2 border-amber-400/70 text-amber-100 hover:bg-amber-400/10 disabled:opacity-40"
              title={playing ? "Pause" : "Play"}
            >
              {playing ? (
                <Pause className="w-4 h-4" />
              ) : (
                <Play className="w-4 h-4 translate-x-px" />
              )}
            </button>
            <span className="text-xs font-mono tabular-nums text-muted-foreground shrink-0">
              {formatDuration(timeAt(simProgress))} /{" "}
              {formatDuration(totalSecs)}
            </span>
            <input
              type="range"
              min={0}
              max={1000}
              value={Math.round(simProgress * 1000)}
              disabled={running}
              onChange={(e) => {
                const p = Number(e.target.value) / 1000;
                simRef.current?.setProgress(p);
                setSimProgress(p);
              }}
              className="flex-1 min-w-0 h-2 accent-amber-400 disabled:opacity-40"
            />
            <label className="flex items-center gap-1.5 text-xs text-muted-foreground shrink-0">
              Speed
              <select
                value={simSpeed}
                disabled={running}
                onChange={(e) => setSimSpeed(Number(e.target.value))}
                className="h-7 rounded-md border border-input bg-background px-1 text-xs text-foreground"
              >
                {SIM_SPEEDS.map((s) => (
                  <option key={s} value={s}>
                    {s}x
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-1.5 text-xs text-muted-foreground shrink-0">
              <input
                type="checkbox"
                checked={travel}
                onChange={(e) => setTravel(e.target.checked)}
                className="size-3.5 accent-amber-400"
              />
              Travel
            </label>
          </div>
        </div>

        {/* ─── Sidebar ─────────────────────────────────────────────────── */}
        <aside className="sm:w-[22rem] shrink-0 min-h-0 max-h-[55%] sm:max-h-none flex flex-col border-t sm:border-t-0 sm:border-l border-white/10">
          <div className="shrink-0 px-4 pt-4 pb-2 flex items-start justify-between gap-2">
            <div className="min-w-0">
              <h3 className="font-semibold">Plot to AxiDraw</h3>
              <button
                onClick={onBack}
                disabled={running}
                className="mt-1 flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground disabled:opacity-40"
              >
                <ArrowLeft className="w-3 h-3" />
                Export settings
              </button>
            </div>
            <button
              onClick={onClose}
              className="size-8 shrink-0 grid place-items-center rounded-full hover:bg-accent"
              title="Close"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-white/10">
            <Section
              title={
                passes.length === 1
                  ? "Pen pass"
                  : labelled
                    ? "Passes, in plot order"
                    : "Colors, in plot order"
              }
              aside={
                done.size > 0 && !running ? (
                  <button
                    onClick={startOver}
                    className="text-[11px] text-muted-foreground hover:text-foreground"
                    title="Clear the check marks for a new sheet"
                  >
                    New sheet
                  </button>
                ) : undefined
              }
            >
              <ul className="space-y-1">
                {passes.map((p, i) => {
                  const isDone = done.has(i);
                  const isNext = i === nextPass;
                  return (
                    <li
                      key={i}
                      onClick={() => !running && seekToPass(i)}
                      title="Play from this pen"
                      className={cn(
                        "flex items-center gap-2 rounded-md px-1.5 py-1 cursor-pointer",
                        // The pen the playhead is in; none at rest on the
                        // finished sheet.
                        simProgress < 1 && i === atPass
                          ? "bg-white/10"
                          : "hover:bg-white/5",
                      )}
                    >
                      <span className="w-4 shrink-0 grid place-items-center text-amber-300">
                        {isDone ? (
                          <Check className="w-3.5 h-3.5 text-emerald-400" />
                        ) : isNext ? (
                          "▶"
                        ) : null}
                      </span>
                      <span
                        className="size-3.5 shrink-0 rounded-sm border border-white/20"
                        style={{ background: p.color }}
                      />
                      <span className="flex-1 min-w-0 text-[11px] leading-tight">
                        {p.label && <span>{p.label} </span>}
                        <span
                          className={cn(
                            "font-mono",
                            p.label && "text-muted-foreground/70",
                          )}
                        >
                          {p.color}
                        </span>
                        <span className="block text-muted-foreground/70 tabular-nums">
                          {p.strokes.length} strokes ·{" "}
                          {(p.drawMm / 1000).toFixed(1)} m · ~
                          {formatDuration(passSecs[i])}
                        </span>
                      </span>
                      {supported && (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            void runPass(i);
                          }}
                          disabled={!!blocker || running || busy}
                          className={cn(
                            smallBtn,
                            isNext &&
                              "border-amber-400/40 bg-amber-400/15 text-amber-100",
                          )}
                        >
                          {isDone ? "Redo" : "Plot"}
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
              {passes.length === 0 && (
                <p className="text-[11px] text-muted-foreground">
                  Nothing to plot.
                </p>
              )}
              {prompt && (
                <p className="text-[11px] text-amber-200/90">{prompt}</p>
              )}
              {allDone && !running && (
                <p className="text-[11px] text-emerald-300/90">
                  {passes.length === 1 ? "Plotted." : allPlotted}
                </p>
              )}
            </Section>

            <Section
              title="Sheet"
              aside={
                <span className="text-[10px] text-muted-foreground/60 tabular-nums">
                  one copy: {fmtIn(cell.widthMm)} × {fmtIn(cell.heightMm)} in{" "}
                  {pageTiles ? "page" : "drawing"}
                </span>
              }
            >
              {/* Labelled rows, because "5 × 7" in the paper menu read as the
                  card size — it is the paper loaded in the plotter. The card
                  size is the export's page, and comes from the export. */}
              <div className="flex items-center gap-2">
                <span className="text-xs uppercase tracking-wide text-muted-foreground w-24 shrink-0">
                  Paper
                </span>
                <select
                  value={paper.id}
                  disabled={!sheetEditable}
                  onChange={(e) => setSheetPrefs({ paper: e.target.value })}
                  className={selectCls}
                  title="The paper loaded in the plotter"
                >
                  {paperOptions.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-xs uppercase tracking-wide text-muted-foreground w-24 shrink-0">
                  Each copy
                </span>
                <div className="flex-1 flex rounded-md border border-white/10 p-0.5 text-xs">
                  {(
                    [
                      ["page", "Whole page"],
                      ["drawing", "Drawing only"],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      onClick={() => setTile(id)}
                      disabled={!sheetEditable}
                      className={cn(
                        "flex-1 h-7 rounded disabled:opacity-50",
                        sheetPrefs.tile === id
                          ? "bg-amber-400/15 text-amber-100"
                          : "text-muted-foreground hover:bg-white/5",
                      )}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-xs uppercase tracking-wide text-muted-foreground w-24 shrink-0">
                  Copies
                </span>
                <button
                  onClick={() => setCopies(Math.max(1, copies - 1))}
                  disabled={!sheetEditable || copies <= 1}
                  className={cn(smallBtn, "w-8 px-0 grid place-items-center")}
                  title="Fewer"
                >
                  <Minus className="w-3.5 h-3.5" />
                </button>
                <span
                  className={cn(
                    "w-8 text-center text-sm tabular-nums",
                    copies > sheet.capacity && "text-amber-300",
                  )}
                >
                  {copies}
                </span>
                <button
                  onClick={() => setCopies(Math.min(MAX_COPIES, copies + 1))}
                  disabled={!sheetEditable || copies >= MAX_COPIES}
                  className={cn(smallBtn, "w-8 px-0 grid place-items-center")}
                  title="More"
                >
                  <Plus className="w-3.5 h-3.5" />
                </button>
                <button
                  onClick={() => setCopies(Math.max(1, sheet.capacity))}
                  disabled={
                    !sheetEditable ||
                    sheet.capacity < 1 ||
                    copies === sheet.capacity
                  }
                  className={cn(smallBtn, "ml-auto")}
                  title="As many as the sheet holds"
                >
                  Fill · {sheet.capacity}
                </button>
              </div>
              {/* Both stay live at one copy: they are what makes room for the
                  second, so disabling them until it exists was a dead end. */}
              <Slider
                label="Spacing"
                value={gapIn}
                min={0}
                max={1}
                step={0.01}
                disabled={!sheetEditable}
                display={`${gapIn.toFixed(2)} in`}
                onChange={setGapIn}
              />
              <Slider
                label="Margin"
                value={marginIn}
                min={0}
                max={1.5}
                step={0.01}
                disabled={!sheetEditable}
                display={`${marginIn.toFixed(2)} in`}
                onChange={setMarginIn}
              />
              {moreHint && sheetEditable && (
                <p className="text-[11px] leading-snug text-amber-200/90">
                  This paper holds {sheet.capacity}.{" "}
                  {moreHint.text && moreHint.apply ? (
                    <>
                      {moreHint.n} fit {moreHint.text}.{" "}
                      <button
                        onClick={moreHint.apply}
                        className="underline underline-offset-2 hover:text-amber-100"
                      >
                        Use that
                      </button>
                    </>
                  ) : (
                    <>
                      None of the papers holds {moreHint.n} — shrink the drawing
                      in the export settings.
                    </>
                  )}
                </p>
              )}
              <label className="flex items-center gap-2.5 cursor-pointer text-xs">
                <input
                  type="checkbox"
                  checked={sheetPrefs.cutMarks}
                  disabled={!sheetEditable}
                  onChange={(e) =>
                    setSheetPrefs({ cutMarks: e.target.checked })
                  }
                  className="size-4 rounded accent-amber-400"
                />
                Cut marks — each pen draws them first
              </label>
              {sheetPrefs.cutMarks && marks && marks.length > 0 && (
                <p className="text-[11px] leading-snug text-muted-foreground">
                  Every pen opens on the same marks, off the cards: they prime
                  the pen, and a pen out of register shows on them before it
                  touches the drawing.
                </p>
              )}
              {sheetPrefs.cutMarks && marks === null && (
                <p className="text-[11px] leading-snug text-amber-200/90">
                  The copies run to the sheet&apos;s edge — there is no border
                  left for cut marks.
                </p>
              )}
              <p className="text-[11px] leading-snug text-muted-foreground">
                {pageTiles
                  ? "Each copy is the whole export page, drawing where the file puts it — cut the sheet apart into pages. "
                  : "Each copy is just the drawing. "}
                Nothing is rescaled: the hatch spacing is set at the
                export&apos;s size. Copies turn 90° on their own when that fits
                more; each pen draws every copy before the next pen.
                {!sheetEditable && !running
                  ? " The sheet is locked once a color is on it."
                  : ""}
              </p>
            </Section>

            <Section title="Machine">
              <select
                value={rig.machine}
                disabled={running}
                onChange={(e) => setRig({ machine: e.target.value })}
                className={selectCls}
              >
                <option value="">Choose your machine…</option>
                <option value="Mini">AxiDraw Mini (152 × 101 mm)</option>
                <option value="V3">AxiDraw V3 / SE — A4 (280 × 218 mm)</option>
                <option value="V3A3">
                  AxiDraw V3/A3 / SE-A3 (430 × 297 mm)
                </option>
                <option value="V3XL">AxiDraw V3 XL (595 × 218 mm)</option>
              </select>
              {supported ? (
                <>
                  <div className="grid grid-cols-2 gap-1.5">
                    <button
                      onClick={onConnect}
                      disabled={running || busy}
                      className={smallBtn}
                    >
                      {session ? "Reconnect" : "Connect"}
                    </button>
                    <button
                      onClick={onMotors}
                      disabled={!session || running || busy}
                      className={smallBtn}
                    >
                      {motorsReleased ? "Set origin here" : "Release motors"}
                    </button>
                    <button
                      onClick={onHome}
                      disabled={!session || running || busy}
                      className={smallBtn}
                    >
                      Home machine
                    </button>
                  </div>
                  {firmwareNote && (
                    <p
                      className={cn(
                        "text-[11px] leading-snug",
                        firmwareError ? "text-red-400" : "text-amber-200/80",
                      )}
                    >
                      {firmwareNote}
                    </p>
                  )}
                </>
              ) : (
                <p className="text-[11px] leading-snug text-amber-200/80">
                  Plotting needs Chrome or Edge (WebSerial). The simulator still
                  works.
                </p>
              )}
            </Section>

            {supported && (
              <Section title="Pen">
                <Slider
                  label="Draw speed"
                  value={rig.speedDown}
                  min={1}
                  max={100}
                  step={1}
                  disabled={running}
                  display={`${speedToMms(rig.speedDown, true).toFixed(0)} mm/s`}
                  onChange={(v) => setRig({ speedDown: v })}
                />
                <Slider
                  label="Travel speed"
                  value={rig.speedUp}
                  min={1}
                  max={100}
                  step={1}
                  disabled={running}
                  display={`${speedToMms(rig.speedUp, false).toFixed(0)} mm/s`}
                  onChange={(v) => setRig({ speedUp: v })}
                />
                <Slider
                  label="Pen down"
                  value={rig.penDown}
                  min={0}
                  max={100}
                  step={1}
                  disabled={running}
                  display={`${rig.penDown}%`}
                  onChange={(v) => setRig({ penDown: v })}
                />
                <Slider
                  label="Pen up"
                  value={rig.penUp}
                  min={0}
                  max={100}
                  step={1}
                  disabled={running}
                  display={`${rig.penUp}%`}
                  onChange={(v) => setRig({ penUp: v })}
                />
                <Slider
                  label="Settle down"
                  value={rig.delayDown}
                  min={0}
                  max={1000}
                  step={10}
                  disabled={running}
                  display={`${rig.delayDown} ms`}
                  onChange={(v) => setRig({ delayDown: v })}
                />
                <Slider
                  label="Settle up"
                  value={rig.delayUp}
                  min={0}
                  max={1000}
                  step={10}
                  disabled={running}
                  display={`${rig.delayUp} ms`}
                  onChange={(v) => setRig({ delayUp: v })}
                />
                <label className="flex items-center gap-2.5 cursor-pointer text-xs">
                  <input
                    type="checkbox"
                    checked={rig.follow}
                    disabled={running}
                    onChange={(e) => setRig({ follow: e.target.checked })}
                    className="size-4 rounded accent-amber-400"
                  />
                  Follow the pen in the preview
                </label>
                <label
                  className="flex items-center gap-2.5 cursor-pointer text-xs"
                  title="Each stroke runs to its end and retraces back to its start before the pen lifts"
                >
                  <input
                    type="checkbox"
                    checked={rig.retrace}
                    disabled={running}
                    onChange={(e) => setRig({ retrace: e.target.checked })}
                    className="size-4 rounded accent-amber-400"
                  />
                  Draw every line back and forth
                </label>
              </Section>
            )}
          </div>

          <div className="shrink-0 border-t border-white/10 px-4 py-3 space-y-2">
            <p
              className={cn(
                "text-xs leading-snug min-h-[1rem]",
                statusKind === "error"
                  ? "text-red-400"
                  : statusKind === "warning"
                    ? "text-amber-200/90"
                    : "text-muted-foreground",
              )}
            >
              {statusMsg}
            </p>
            {running && (
              <>
                <div className="h-1 rounded bg-white/10 overflow-hidden">
                  <div
                    className="h-full bg-amber-400 transition-[width]"
                    style={{ width: `${plotProgress * 100}%` }}
                  />
                </div>
                <button
                  onClick={() => {
                    abortRef.current?.abort();
                    setStatus("Stopping…");
                  }}
                  className="w-full flex items-center justify-center gap-2 h-9 rounded-md bg-red-500/15 hover:bg-red-500/25 text-sm text-red-100"
                >
                  <Square className="w-3.5 h-3.5" />
                  Stop
                </button>
              </>
            )}
          </div>
        </aside>
      </div>
    </>,
    document.body,
  );
}
