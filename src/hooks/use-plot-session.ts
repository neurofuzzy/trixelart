"use client";

import { useSyncExternalStore } from "react";
import {
  PlotSession,
  requestEbbPort,
  MACHINE_ENVELOPES,
  DEFAULT_PROFILE,
  type Profile,
} from "@/lib/plot/plot";

/**
 * The one connected plotter, shared by every mount of the plot view.
 *
 * **Module state, not component state, on purpose.** The backend tracks the
 * arm's position purely in software, and the origin is wherever the user parked
 * the pen and re-enabled the motors. Both exist only as long as the
 * `PlotSession` that accumulated them. Changing pens between colour passes,
 * going back to the export settings, or closing the dialog must not lose that,
 * so the session lives here and is only closed when the page goes away. This is
 * watertight-svg's one-session rule, carried over (see
 * `src/lib/plot/plot.ts`).
 */
interface SessionState {
  session: PlotSession | null;
  /** Steppers off: the arm can be moved by hand, and has no origin yet. */
  motorsReleased: boolean;
  /** Non-empty when the firmware cannot do LM moves, or did not answer. */
  firmwareNote: string;
  firmwareError: boolean;
}

let state: SessionState = {
  session: null,
  motorsReleased: false,
  firmwareNote: "",
  firmwareError: false,
};
const listeners = new Set<() => void>();

function set(patch: Partial<SessionState>) {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

const SERVER_STATE = state;

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => {
    void state.session?.close().catch(() => undefined);
  });
}

/**
 * Read the board's identity into the view.
 *
 * Always shows the raw `V` response, because a board answering with an
 * unparseable string and a board not answering at all both end up as version
 * 0.0.0 with every capability off — indistinguishable from genuinely old
 * firmware unless you can see what it actually said.
 */
async function reportFirmware(session: PlotSession) {
  let raw: string;
  try {
    raw = (await session.firmwareString()).trim();
  } catch (e) {
    set({
      firmwareNote: `Board did not answer the V (version) command: ${e instanceof Error ? e.message : String(e)}`,
      firmwareError: true,
    });
    return;
  }
  const caps = session.capabilities;
  if (caps.lm) {
    set({ firmwareNote: "", firmwareError: false });
    return;
  }
  set({
    firmwareNote:
      `${raw} — parsed as ${caps.firmware.join(".")}. No LM motion planning ` +
      `(needs 2.7.0); every move falls back to SM, capped near 13mm/s.`,
    firmwareError: false,
  });
}

/** Opens the browser's port picker and connects. Throws on a real failure;
 *  a dismissed picker resolves to `false`. */
export async function connectPlotter(): Promise<boolean> {
  try {
    await state.session?.close().catch(() => undefined);
    set({ session: null });
    const session = new PlotSession(await requestEbbPort());
    set({ session, motorsReleased: false });
    await reportFirmware(session);
    return true;
  } catch (e) {
    set({ session: null });
    const msg = e instanceof Error ? e.message : String(e);
    // A user dismissing the browser's port picker throws; that is not an error.
    if (/No port selected|cancel/i.test(msg)) return false;
    throw e;
  }
}

/** Motors off lets the carriage be pushed to the paper corner by hand; motors
 *  on re-arms and makes that position the origin. */
export async function toggleMotors(): Promise<"released" | "armed"> {
  const s = state.session;
  if (!s) throw new Error("Not connected.");
  if (state.motorsReleased) {
    await s.reenableMotors();
    set({ motorsReleased: false });
    return "armed";
  }
  await s.releaseMotors();
  set({ motorsReleased: true });
  return "released";
}

/**
 * Seek the machine's own home corner (firmware `HM`). Absolute, so it is right
 * even after a Stop has left software tracking stale — the recovery path. It
 * redefines the origin as the machine corner, so the paper origin is gone.
 *
 * nib's relative `home()` is deliberately not exposed: after an abort the
 * tracked position is the end of the last *completed* stroke while the arm sits
 * mid-stroke, so a relative return travels the wrong delta.
 */
export async function homeMachine(): Promise<void> {
  const s = state.session;
  if (!s) throw new Error("Not connected.");
  await s.homeMachine();
  set({ motorsReleased: false });
}

export function usePlotSession(): SessionState {
  return useSyncExternalStore(
    subscribe,
    () => state,
    () => SERVER_STATE,
  );
}

// ─── Rig settings ────────────────────────────────────────────────────────────

/**
 * Machine model and pen calibration. Persisted to localStorage, not the
 * project: they describe a physical rig that outlives any one drawing, and
 * re-picking them every time is exactly how a wrong envelope gets selected.
 */
export interface PlotRig {
  /** A `MACHINE_ENVELOPES` key, or "" until one is chosen — no default, since a
   *  permissive envelope is worse than none: it reads as validation. */
  machine: string;
  speedDown: number;
  speedUp: number;
  penDown: number;
  penUp: number;
  /** Extra settle time, ms, on top of the servo's own travel. */
  delayUp: number;
  delayDown: number;
  follow: boolean;
}

export const RIG_KEY = "trixel-plot-machine";

export const DEFAULT_RIG: PlotRig = {
  machine: "",
  speedDown: DEFAULT_PROFILE.speedPendown,
  speedUp: DEFAULT_PROFILE.speedPenup,
  penDown: DEFAULT_PROFILE.penPosDown,
  penUp: DEFAULT_PROFILE.penPosUp,
  delayUp: 0,
  delayDown: 0,
  follow: true,
};

export function loadRig(): PlotRig {
  try {
    const raw = JSON.parse(localStorage.getItem(RIG_KEY) ?? "null") as Partial<
      Record<keyof PlotRig, unknown>
    > | null;
    if (!raw) return DEFAULT_RIG;
    const num = (v: unknown, lo: number, hi: number, d: number) =>
      typeof v === "number" && Number.isFinite(v)
        ? Math.min(hi, Math.max(lo, v))
        : d;
    return {
      // Only a machine that still exists: a renamed option falls back to
      // "choose one" rather than silently selecting the wrong envelope.
      machine:
        typeof raw.machine === "string" && raw.machine in MACHINE_ENVELOPES
          ? raw.machine
          : "",
      speedDown: num(raw.speedDown, 1, 100, DEFAULT_RIG.speedDown),
      speedUp: num(raw.speedUp, 1, 100, DEFAULT_RIG.speedUp),
      penDown: num(raw.penDown, 0, 100, DEFAULT_RIG.penDown),
      penUp: num(raw.penUp, 0, 100, DEFAULT_RIG.penUp),
      delayUp: num(raw.delayUp, 0, 2000, DEFAULT_RIG.delayUp),
      delayDown: num(raw.delayDown, 0, 2000, DEFAULT_RIG.delayDown),
      follow: typeof raw.follow === "boolean" ? raw.follow : DEFAULT_RIG.follow,
    };
  } catch {
    return DEFAULT_RIG;
  }
}

export function saveRig(rig: PlotRig) {
  try {
    localStorage.setItem(RIG_KEY, JSON.stringify(rig));
  } catch {
    // Private browsing or a full quota — settings just will not persist.
  }
}

export function rigProfile(rig: PlotRig): Profile {
  return {
    ...DEFAULT_PROFILE,
    speedPendown: rig.speedDown,
    speedPenup: rig.speedUp,
    penPosDown: rig.penDown,
    penPosUp: rig.penUp,
    // Settle time either side of a pen transition (axicli pen_delay_up /
    // pen_delay_down), honoured as hard waits before the next movement.
    penDelayUp: rig.delayUp,
    penDelayDown: rig.delayDown,
  };
}

// ─── Sheet ───────────────────────────────────────────────────────────────────

/**
 * The paper the plot modal lays copies on. `paper` is a `PAGE_SIZES` id, or
 * `"export"` for the export's own page. Persisted beside the rig, since the
 * paper in the drawer tends to stay the same from plot to plot; the copy count
 * is not, being a per-job decision.
 */
export interface PlotSheetPrefs {
  paper: string;
  /**
   * What one copy is. `page`: the whole export page, drawing where the file
   * puts it — tiles that cut apart into pages (a 5×7 export becomes 5×7
   * cards). `drawing`: just the drawing, packed with its own spacing.
   */
  tile: "page" | "drawing";
  /** Space between drawings, inches — the unit the export dialog speaks. */
  gapIn: number;
  /** Space between pages. Kept apart from `gapIn` because the two want
   *  different defaults: pages abut and share a cut, drawings need air. */
  pageGapIn: number;
  /** Trim ticks around a sheet of copies, plotted as a last pass. */
  cutMarks: boolean;
}

export const SHEET_KEY = "trixel-plot-sheet";
export const DEFAULT_SHEET: PlotSheetPrefs = {
  // Letter rather than the export's own page: with whole-page copies the
  // export's page holds exactly one, which makes tiling look broken.
  paper: "letter",
  tile: "page",
  gapIn: 0.25,
  pageGapIn: 0,
  cutMarks: false,
};

export function loadSheetPrefs(): PlotSheetPrefs {
  try {
    const raw = JSON.parse(
      localStorage.getItem(SHEET_KEY) ?? "null",
    ) as Partial<Record<keyof PlotSheetPrefs, unknown>> | null;
    if (!raw) return DEFAULT_SHEET;
    const inches = (v: unknown, d: number) =>
      typeof v === "number" && Number.isFinite(v)
        ? Math.min(2, Math.max(0, v))
        : d;
    return {
      paper: typeof raw.paper === "string" ? raw.paper : DEFAULT_SHEET.paper,
      tile: raw.tile === "drawing" ? "drawing" : "page",
      gapIn: inches(raw.gapIn, DEFAULT_SHEET.gapIn),
      pageGapIn: inches(raw.pageGapIn, DEFAULT_SHEET.pageGapIn),
      cutMarks:
        typeof raw.cutMarks === "boolean"
          ? raw.cutMarks
          : DEFAULT_SHEET.cutMarks,
    };
  } catch {
    return DEFAULT_SHEET;
  }
}

export function saveSheetPrefs(prefs: PlotSheetPrefs) {
  try {
    localStorage.setItem(SHEET_KEY, JSON.stringify(prefs));
  } catch {
    // Settings just will not persist.
  }
}
