"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Layers, Map as MapIcon, Palette, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn, normalizeProjectFilename } from "@/lib/utils";
import { downloadBlob } from "@/lib/png-export";
import type { Pt } from "@/lib/mesh-export";
import {
  buildMulticolorMatsSVG,
  buildMulticolorSVG,
  buildPackedMapSVG,
  buildPackedSheetsSVG,
  computeMatOutline,
  CUT_MAT_MM,
  matTiles,
  packedSheetSize,
  paginateCutTiles,
  MAX_PACKED_COPIES,
  MIN_MAT_OUTLINE_MM,
  multicolorMetrics,
  packedSummary,
  packMulticolor,
  planMulticolor,
  renderMulticolorPreview,
  renderPackedPreview,
  type MulticolorLayout,
  type MulticolorOptions,
} from "@/lib/multicolor-export";
import { buildPackPieces, type PackResult } from "@/lib/multicolor-pack";
import { strToU8, zipSync } from "fflate";
import { usePreviewZoom } from "@/hooks/use-preview-zoom";
import { PreviewZoomControls } from "@/components/PreviewZoomControls";

/**
 * Multicolor ("flat") cutting export dialog.
 *
 * A sibling of the cut export and the interlock export. The stack cut nests
 * one sheet per colour level and joins them; this one cuts each colour as a
 * flat silhouette sheet whose cut lines land exactly where two colours meet —
 * the same region polygons the standard SVG export draws. Every sheet carries
 * every polygon, so cutting the whole design out of each colour of card leaves
 * all polygons in all colours, ready for colour-cycled assembly with zero
 * paper wasted. See `multicolor-export.ts`.
 *
 * The **Packed** layout instead cuts each colour's own pieces, × a number of
 * copies, nested tight on separate colour paper; the paper fields then size the
 * mat, which sets the finished scale. See `multicolor-pack.ts`.
 */

/** Preview tabs. `sheets` is the colour sheets of whichever layout is on;
 *  `assembly` exists only in the packed layout. */
type PreviewMode = "sheets" | "mats" | "assembly";

type Unit = "mm" | "in";

/** Inches per millimetre. The dialog stores everything in mm; the unit toggle
 *  only changes how the fields are read and written. */
const IN_PER_MM = 1 / 25.4;

/** Rounds a length for display in the selected unit, dropping float noise. */
function fmtLen(mm: number, unit: Unit): string {
  const v = unit === "mm" ? mm : mm * IN_PER_MM;
  return String(Math.round(v * 100) / 100);
}

function Section({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section className="space-y-2.5 py-4 first:pt-0 last:pb-0">
      <h4 className="text-[10px] font-semibold uppercase tracking-widest text-muted-foreground/60">
        {title}
      </h4>
      {children}
    </section>
  );
}

/** A length field. The value it carries is always in mm; when `unit` is "in"
 *  it is converted for display and the typed value is converted back on commit.
 *  The draft always mirrors what is in the box, so partial values like a
 *  trailing "7." survive keystroke by keystroke. Downstream sees changes
 *  live — spinner steps, arrow keys and any typed value already inside
 *  [min, max] notify onChange immediately — but an out-of-range half-typed
 *  "1" on the way to "150" stays local until blur or Enter clamps it, so
 *  nothing is ever snapped away underneath. */
function NumberMm({
  label,
  value,
  min,
  max,
  unit,
  onChange,
}: {
  label: string;
  /** The field's value, in mm. */
  value: number;
  /** Clamp bounds, in mm. */
  min: number;
  max: number;
  unit: Unit;
  onChange: (v: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const factor = unit === "mm" ? 1 : IN_PER_MM;
  const commit = (raw: string) => {
    const n = Number(raw);
    setDraft(null);
    if (Number.isFinite(n)) onChange(Math.min(max, Math.max(min, n / factor)));
  };
  const update = (raw: string) => {
    setDraft(raw);
    const n = Number(raw);
    if (
      Number.isFinite(n) &&
      n >= min * factor &&
      n <= max * factor
    ) {
      onChange(Math.min(max, Math.max(min, n / factor)));
    }
  };
  const shown = (n: number) => Math.round(n * 100) / 100;
  return (
    <label className="flex items-center gap-2">
      <span className="text-xs uppercase tracking-wide text-muted-foreground flex-1 min-w-0">
        {label}
      </span>
      <input
        type="number"
        min={shown(min * factor)}
        max={shown(max * factor)}
        step={unit === "mm" ? 1 : 0.1}
        value={draft ?? String(shown(value * factor))}
        onChange={(e) => update(e.target.value)}
        onBlur={(e) => commit(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit((e.target as HTMLInputElement).value);
        }}
        className="w-20 shrink-0 h-8 rounded-md border border-input bg-background px-1.5 text-xs text-foreground tabular-nums outline-none focus:border-ring focus:ring-1 focus:ring-ring"
      />
      <span className="text-xs text-muted-foreground/60 w-6 shrink-0">{unit}</span>
    </label>
  );
}

/** A whole-number field, live like `NumberMm` but without units. */
function NumberCount({
  label,
  value,
  min,
  max,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (v: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const clamp = (n: number) => Math.min(max, Math.max(min, Math.round(n)));
  const commit = (raw: string) => {
    const n = Number(raw);
    setDraft(null);
    if (Number.isFinite(n)) onChange(clamp(n));
  };
  return (
    <label className="flex items-center gap-2">
      <span className="text-xs uppercase tracking-wide text-muted-foreground flex-1 min-w-0">
        {label}
      </span>
      <input
        type="number"
        min={min}
        max={max}
        step={1}
        value={draft ?? String(value)}
        onChange={(e) => {
          setDraft(e.target.value);
          const n = Number(e.target.value);
          if (Number.isInteger(n) && n >= min && n <= max) onChange(n);
        }}
        onBlur={(e) => commit(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit((e.target as HTMLInputElement).value);
        }}
        className="w-20 shrink-0 h-8 rounded-md border border-input bg-background px-1.5 text-xs text-foreground tabular-nums outline-none focus:border-ring focus:ring-1 focus:ring-ring"
      />
      <span className="w-6 shrink-0" />
    </label>
  );
}

function Check({
  checked,
  onChange,
  children,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  children: React.ReactNode;
}) {
  return (
    <label className="flex items-center gap-2.5 cursor-pointer">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="size-4 rounded accent-amber-400"
      />
      <span className="text-xs text-muted-foreground">{children}</span>
    </label>
  );
}

export function MulticolorDialog({
  open,
  onOpenChange,
  painted,
  roundFraction = 0,
  projectName,
  gridRotation = 0,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Merged fill stack — the same map the cut, interlock and 3D exports take. */
  painted: Record<string, string>;
  /** Corner-rounding effect, as the 0-1 slider fraction. See `round-corners.ts`. */
  roundFraction?: number;
  projectName: string;
  /** The lattice's quarter turn, so a pointy-top design cuts the way it is drawn. */
  gridRotation?: number;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const [paperWidthMm, setPaperWidthMm] = useState(210);
  const [paperHeightMm, setPaperHeightMm] = useState(297);
  const [marginMm, setMarginMm] = useState(15);
  const [spacingMm, setSpacingMm] = useState(6);
  const [unit, setUnit] = useState<Unit>("mm");
  const [mat, setMat] = useState(false);
  const [matOutline, setMatOutline] = useState(false);
  const [matOutlineMm, setMatOutlineMm] = useState(MIN_MAT_OUTLINE_MM);
  const [matOuterEdge, setMatOuterEdge] = useState(false);
  // The outlined-mat geometry, computed by `computeMatOutline` (Clipper loads
  // on demand). Null while pending or when outlines are off; the builders then
  // fall back to the plain mat. Same request-id + debounce shape as
  // PlotterDialog's async plot: a superseded request never lands, and typing a
  // new thickness does not recompute per keystroke.
  const [matLoops, setMatLoops] = useState<Pt[][] | null>(null);
  const [matPending, setMatPending] = useState(false);
  const matRequestRef = useRef(0);
  const [mode, setMode] = useState<PreviewMode>("sheets");
  const [busy, setBusy] = useState(false);

  // The packed layout. The paper fields above become the mat; these are the
  // colour paper the pieces nest on.
  const [layout, setLayout] = useState<MulticolorLayout>("rotated");
  const [copies, setCopies] = useState(1);
  const [sheetWidthMm, setSheetWidthMm] = useState(210);
  const [sheetHeightMm, setSheetHeightMm] = useState(297);
  const [sheetMarginMm, setSheetMarginMm] = useState(10);
  // Packing is async and can take a moment on a big design, so it runs like
  // the mat outline: debounced, and a superseded run never lands.
  const [pack, setPack] = useState<PackResult | null>(null);
  const [packPending, setPackPending] = useState(false);
  const packRequestRef = useRef(0);
  const packed = layout === "packed";

  const options = useMemo<MulticolorOptions>(
    () => ({
      // The rotated layout's options stay exactly what they were, so its
      // files do not change.
      ...(packed
        ? {
            layout: "packed" as const,
            copies,
            sheetWidthMm,
            sheetHeightMm,
            sheetMarginMm,
          }
        : {}),
      paperWidthMm,
      paperHeightMm,
      marginMm,
      pageSpacingMm: spacingMm,
      mat,
      matOutlineMm: matOutline
        ? Math.max(MIN_MAT_OUTLINE_MM, matOutlineMm)
        : 0,
      matOutlineOuter: matOutline && matOuterEdge,
    }),
    [
      packed,
      copies,
      sheetWidthMm,
      sheetHeightMm,
      sheetMarginMm,
      paperWidthMm,
      paperHeightMm,
      marginMm,
      spacingMm,
      mat,
      matOutline,
      matOutlineMm,
      matOuterEdge,
    ],
  );

  const plan = useMemo(
    () => (open ? planMulticolor(painted, options, roundFraction, gridRotation) : null),
    [open, painted, options, roundFraction, gridRotation],
  );
  const metrics = useMemo(
    () => (plan ? multicolorMetrics(plan, options) : null),
    [plan, options],
  );

  const outlineOn = (options.matOutlineMm ?? 0) >= MIN_MAT_OUTLINE_MM;
  // In the packed layout the mats are part of the point, not an extra.
  const matsOn = packed || mat;

  // The cut pieces depend on the artwork and the scale only — not on the mat
  // outline or the colour paper — so neither of those rebuilds them.
  const scale = plan?.scale ?? 0;
  const pieces = useMemo(
    () => (open && packed && scale > 0 ? buildPackPieces(painted, roundFraction, scale) : null),
    [open, packed, painted, roundFraction, scale],
  );

  useEffect(() => {
    if (!open || !pieces) {
      setPack(null);
      setPackPending(false);
      return;
    }
    const id = ++packRequestRef.current;
    setPackPending(true);
    const packOptions: MulticolorOptions = {
      paperWidthMm: 0,
      paperHeightMm: 0,
      marginMm: 0,
      pageSpacingMm: 0,
      mat: false,
      layout: "packed",
      copies,
      sheetWidthMm,
      sheetHeightMm,
      sheetMarginMm,
    };
    const timer = setTimeout(() => {
      packMulticolor(scale, pieces, packOptions, () => packRequestRef.current !== id)
        .then((result) => {
          if (packRequestRef.current !== id) return;
          setPack(result);
          setPackPending(false);
        })
        .catch(() => {
          if (packRequestRef.current !== id) return;
          setPack(null);
          setPackPending(false);
        });
    }, 200);
    return () => clearTimeout(timer);
  }, [open, pieces, scale, copies, sheetWidthMm, sheetHeightMm, sheetMarginMm]);

  useEffect(() => {
    if (!open || !plan || !outlineOn) {
      setMatLoops(null);
      setMatPending(false);
      return;
    }
    const id = ++matRequestRef.current;
    setMatPending(true);
    const timer = setTimeout(() => {
      computeMatOutline(plan, options, gridRotation)
        .then((loops) => {
          if (matRequestRef.current !== id) return;
          setMatLoops(loops);
          setMatPending(false);
        })
        .catch(() => {
          if (matRequestRef.current !== id) return;
          setMatLoops(null);
          setMatPending(false);
        });
    }, 120);
    return () => clearTimeout(timer);
  }, [open, plan, outlineOn, options, gridRotation]);

  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onOpenChange(false);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [open, onOpenChange]);

  // A different picture — layout or tab — starts back at the fit; changing a
  // setting while zoomed in keeps the view, which is the point of zooming.
  const preview = usePreviewZoom(wrapRef, open, `${layout}|${mode}`);
  const previewView = preview.view;

  useEffect(() => {
    if (!open) return;
    const wrap = wrapRef.current;
    if (!wrap) return;
    const draw = () => {
      const c = canvasRef.current;
      if (!c || !plan) return;
      const dpr = window.devicePixelRatio || 1;
      const pw = Math.max(1, Math.round(wrap.clientWidth * dpr));
      const ph = Math.max(1, Math.round(wrap.clientHeight * dpr));
      if (packed && mode !== "mats") {
        renderPackedPreview(
          c,
          plan,
          pieces ?? [],
          pack,
          mode,
          options,
          pw,
          ph,
          gridRotation,
          previewView,
        );
      } else {
        renderMulticolorPreview(
          c,
          plan,
          mode === "mats" ? "mats" : "sheets",
          options,
          pw,
          ph,
          gridRotation,
          matLoops,
          previewView,
        );
      }
      c.style.width = `${wrap.clientWidth}px`;
      c.style.height = `${wrap.clientHeight}px`;
    };
    // One draw per frame: a wheel or drag burst changes the view many times a
    // frame, and each change re-runs this effect — the cleanup cancels the
    // frame the last run scheduled, so only the latest view is ever drawn.
    let frame = requestAnimationFrame(draw);
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(draw);
    });
    ro.observe(wrap);
    return () => {
      cancelAnimationFrame(frame);
      ro.disconnect();
    };
  }, [open, plan, mode, options, gridRotation, matLoops, packed, pieces, pack, previewView]);

  const handleExport = (file: "sheets" | "mats" | "map") => {
    if (!plan) return;
    if (file === "mats" && matPending) return;
    if (packed && file !== "mats" && (packPending || !pack || !pieces)) return;
    setBusy(true);
    try {
      // Cut files come back one SVG per cutting-mat load; the map is for
      // viewing and is always one file.
      let svgs: string[] | null;
      if (file === "mats") svgs = buildMulticolorMatsSVG(plan, options, gridRotation, matLoops);
      else if (!packed) svgs = buildMulticolorSVG(plan, options, gridRotation);
      else if (file === "sheets") svgs = buildPackedSheetsSVG(plan, pieces!, pack!, options);
      else {
        const map = buildPackedMapSVG(plan, pieces!, pack!, options, gridRotation);
        svgs = map ? [map] : null;
      }
      if (!svgs || svgs.length === 0) return;
      const base = normalizeProjectFilename(projectName) || "trixel";
      const stem = packed ? "packed" : "multicolor";
      const name = `${base}-${stem}${file === "sheets" ? "" : `-${file}`}`;
      if (svgs.length === 1) {
        downloadBlob(new Blob([svgs[0]], { type: "image/svg+xml" }), `${name}.svg`);
      } else {
        // One download rather than a burst the browser would block: every
        // mat-load as its own SVG, numbered in cutting order, in one zip.
        const width = String(svgs.length).length;
        const entries: Record<string, Uint8Array> = {};
        svgs.forEach((svg, k) => {
          entries[`${name}-${String(k + 1).padStart(width, "0")}.svg`] = strToU8(svg);
        });
        const zip = zipSync(entries);
        downloadBlob(new Blob([zip as BlobPart], { type: "application/zip" }), `${name}.zip`);
      }
      onOpenChange(false);
    } finally {
      setBusy(false);
    }
  };

  if (!open) return null;

  const modes: [PreviewMode, string][] = packed
    ? [
        ["sheets", "Packed sheets"],
        ["assembly", "Assembly"],
        ["mats", "Mats"],
      ]
    : [
        ["sheets", "Color sheets"],
        ...(mat ? [["mats", "Mats"] as [PreviewMode, string]] : []),
      ];
  const usableW = paperWidthMm - 2 * marginMm;
  const usableH = paperHeightMm - 2 * marginMm;
  const fits = usableW > 0 && usableH > 0;
  const sheetFits = sheetWidthMm - 2 * sheetMarginMm > 0 && sheetHeightMm - 2 * sheetMarginMm > 0;
  const summary = packed && pieces && pack ? packedSummary(pieces, pack, options) : null;
  const unplaced = pack?.unplaced.length ?? 0;
  const packBlocked = packed && (packPending || !pack || !pieces);

  // How the cut files split across loads of the cutting mat.
  const sheetPaper = packed ? packedSheetSize(options) : { w: paperWidthMm, h: paperHeightMm };
  const sheetCount = packed ? (pack?.sheets.length ?? 0) : (plan?.sheets.length ?? 0);
  const sheetPages =
    sheetCount > 0
      ? paginateCutTiles(sheetCount, sheetPaper.w, sheetPaper.h, spacingMm)
      : null;
  const matCount = plan && matsOn ? matTiles(plan, options).length : 0;
  const matPages =
    matCount > 0 ? paginateCutTiles(matCount, paperWidthMm, paperHeightMm, spacingMm) : null;
  const matLabel = `${fmtLen(CUT_MAT_MM.w, unit)} × ${fmtLen(CUT_MAT_MM.h, unit)} ${unit}`;
  const splitNote = [
    sheetPages && sheetPages.pages.length > 1 ? `sheets into ${sheetPages.pages.length} files` : null,
    matPages && matPages.pages.length > 1 ? `mats into ${matPages.pages.length} files` : null,
  ].filter(Boolean);
  const turned =
    (sheetPages?.pages[0]?.slots[0]?.turned ?? false) ||
    (matPages?.pages[0]?.slots[0]?.turned ?? false);
  const oversize = (sheetPages?.oversize ?? false) || (matPages?.oversize ?? false);

  return createPortal(
    <>
      <div
        className="fixed inset-0 z-50 bg-black/20"
        onClick={() => onOpenChange(false)}
      />
      <div
        className="fixed z-50 p-4 bg-card/95 backdrop-blur-md border rounded-xl shadow-2xl flex flex-col gap-3 w-[46rem] max-w-[calc(100vw-2rem)] h-[40rem] max-h-[calc(100vh-2rem)]"
        style={{ top: "50%", left: "50%", transform: "translate(-50%, -50%)" }}
        onPointerDown={(e) => e.stopPropagation()}
        onPointerMove={(e) => e.stopPropagation()}
        onWheel={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between shrink-0">
          <h3 className="font-semibold text-sm">Export multicolor cut</h3>
          <div className="flex items-center gap-2">
            <div className="flex rounded-md overflow-hidden border border-white/10">
              {(
                [
                  ["rotated", "Rotated colors"],
                  ["packed", "Packed"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  onClick={() => {
                    setLayout(id);
                    // Each layout has its own tabs; start on the sheets.
                    setMode("sheets");
                  }}
                  className={cn(
                    "px-2.5 py-1 text-xs transition-colors",
                    layout === id
                      ? "bg-amber-400/20 text-amber-200"
                      : "text-muted-foreground hover:bg-accent",
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="flex rounded-md overflow-hidden border border-white/10">
              {(["mm", "in"] as const).map((u) => (
                <button
                  key={u}
                  onClick={() => setUnit(u)}
                  className={cn(
                    "px-2.5 py-1 text-xs transition-colors",
                    unit === u
                      ? "bg-amber-400/20 text-amber-200"
                      : "text-muted-foreground hover:bg-accent",
                  )}
                >
                  {u}
                </button>
              ))}
            </div>
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7"
              onClick={() => onOpenChange(false)}
            >
              <X className="w-3.5 h-3.5" />
            </Button>
          </div>
        </div>

        <div className="flex-1 min-h-0 flex flex-col sm:flex-row gap-4">
          <div className="flex-1 min-w-0 min-h-0 flex flex-col gap-2">
            <div className="flex rounded-md overflow-hidden border border-white/10 shrink-0">
              {modes.map(([id, label]) => (
                <button
                  key={id}
                  onClick={() => setMode(id)}
                  className={cn(
                    "flex-1 py-1.5 text-xs transition-colors",
                    mode === id
                      ? "bg-amber-400/20 text-amber-200"
                      : "text-muted-foreground hover:bg-accent",
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
            <div
              ref={wrapRef}
              {...preview.bind}
              className={cn(
                "flex-1 min-w-0 min-h-0 relative rounded-lg border border-white/10 bg-black/30 overflow-hidden touch-none select-none",
                preview.zoomed ? "cursor-grab active:cursor-grabbing" : "cursor-zoom-in",
              )}
            >
              <canvas ref={canvasRef} className="absolute inset-0" />
              {plan && <PreviewZoomControls zoom={previewView.zoom} onFit={preview.reset} />}
              {plan && packed && mode === "sheets" && !pack && (
                <div className="absolute inset-0 grid place-items-center text-xs text-muted-foreground">
                  {packPending
                    ? "Packing…"
                    : sheetFits
                      ? "Nothing to pack."
                      : "Can't fit — margin eats the whole colour sheet."}
                </div>
              )}
              {!plan &&
                (Object.keys(painted).length === 0 ? (
                  <div className="absolute inset-0 grid place-items-center text-xs text-muted-foreground">
                    Nothing painted yet.
                  </div>
                ) : (
                  <div className="absolute inset-0 grid place-items-center text-xs text-muted-foreground">
                    Can&apos;t fit — margin eats the whole sheet.
                  </div>
                ))}
            </div>
            {metrics && !packed && (
              <p className="text-[11px] text-muted-foreground/70 leading-relaxed shrink-0">
                Design comes out at {fmtLen(metrics.designWmm, unit)} ×{" "}
                {fmtLen(metrics.designHmm, unit)} {unit} on a{" "}
                {fmtLen(metrics.usableWmm, unit)} × {fmtLen(metrics.usableHmm, unit)}{" "}
                {unit} usable area.
              </p>
            )}
            {metrics && packed && (
              <p className="text-[11px] text-muted-foreground/70 leading-relaxed shrink-0">
                Design comes out at {fmtLen(metrics.designWmm, unit)} ×{" "}
                {fmtLen(metrics.designHmm, unit)} {unit} on the mat
                {pack && pack.sheets.length > 0
                  ? ` · ${pack.sheets.length} colour sheet${pack.sheets.length === 1 ? "" : "s"} for ${copies} cop${copies === 1 ? "y" : "ies"}`
                  : ""}
                .
              </p>
            )}
          </div>

          <div className="sm:w-72 shrink-0 min-h-0 overflow-y-auto pr-1 divide-y divide-white/10">
            {(splitNote.length > 0 || oversize) && (
              <Section title="Cutting mat">
                {splitNote.length > 0 && (
                  <p className="text-[11px] text-muted-foreground/70 leading-relaxed">
                    Too big for one {matLabel} mat — {splitNote.join(" and ")}, zipped
                    {turned ? ", sheets turned 90° to fit more per mat" : ""}.
                  </p>
                )}
                {oversize && (
                  <p className="text-[11px] text-red-400 leading-relaxed">
                    A sheet is larger than the {matLabel} cutting mat either way round.
                  </p>
                )}
              </Section>
            )}
            <Section title={packed ? "Mat" : "Paper"}>
              <NumberMm
                key={`width-${unit}`}
                label="Width"
                value={paperWidthMm}
                min={50}
                max={1200}
                unit={unit}
                onChange={setPaperWidthMm}
              />
              <NumberMm
                key={`height-${unit}`}
                label="Height"
                value={paperHeightMm}
                min={50}
                max={1200}
                unit={unit}
                onChange={setPaperHeightMm}
              />
              <NumberMm
                key={`margin-${unit}`}
                label="Margin"
                value={marginMm}
                min={0}
                max={50}
                unit={unit}
                onChange={setMarginMm}
              />
              <NumberMm
                key={`spacing-${unit}`}
                label="Spacing"
                value={spacingMm}
                min={0}
                max={50}
                unit={unit}
                onChange={setSpacingMm}
              />
              {!fits && (
                <p className="text-[11px] text-red-400 leading-relaxed">
                  The margins meet — shrink the margin or enlarge the sheet.
                </p>
              )}
              {packed && (
                <p className="text-[11px] text-muted-foreground/60 leading-relaxed">
                  The finished size: the design fits inside the mat, minus the margin.
                </p>
              )}
            </Section>

            {packed && (
              <Section title="Colour paper">
                <NumberMm
                  key={`sheet-width-${unit}`}
                  label="Width"
                  value={sheetWidthMm}
                  min={50}
                  max={1200}
                  unit={unit}
                  onChange={setSheetWidthMm}
                />
                <NumberMm
                  key={`sheet-height-${unit}`}
                  label="Height"
                  value={sheetHeightMm}
                  min={50}
                  max={1200}
                  unit={unit}
                  onChange={setSheetHeightMm}
                />
                <NumberMm
                  key={`sheet-margin-${unit}`}
                  label="Margin"
                  value={sheetMarginMm}
                  min={0}
                  max={50}
                  unit={unit}
                  onChange={setSheetMarginMm}
                />
                <NumberCount
                  label="Total copies"
                  value={copies}
                  min={1}
                  max={MAX_PACKED_COPIES}
                  onChange={setCopies}
                />
                {!sheetFits && (
                  <p className="text-[11px] text-red-400 leading-relaxed">
                    The margins meet — shrink the margin or enlarge the paper.
                  </p>
                )}
                {unplaced > 0 && (
                  <p className="text-[11px] text-red-400 leading-relaxed">
                    {unplaced} piece{unplaced === 1 ? " is" : "s are"} larger than the colour
                    paper and left out — enlarge the paper or shrink the mat.
                  </p>
                )}
                <p className="text-[11px] text-muted-foreground/60 leading-relaxed">
                  Each colour&apos;s pieces, × copies, nested on the triangle grid. Touching
                  pieces share one cut line; the blade&apos;s kerf is the clearance.
                </p>
              </Section>
            )}

            <Section title="Mats">
              {packed ? (
                <p className="text-[11px] text-muted-foreground/60 leading-relaxed">
                  One black mat per copy, in its own file.
                </p>
              ) : (
                <Check checked={mat} onChange={setMat}>
                  Mats (separate file)
                </Check>
              )}
              {matsOn && (
                <>
                  <Check checked={matOutline} onChange={setMatOutline}>
                    Shape outlines
                  </Check>
                  {matOutline && (
                    <NumberMm
                      key={`outline-${unit}`}
                      label="Thickness"
                      value={Math.max(MIN_MAT_OUTLINE_MM, matOutlineMm)}
                      min={MIN_MAT_OUTLINE_MM}
                      max={30}
                      unit={unit}
                      onChange={setMatOutlineMm}
                    />
                  )}
                  {matOutline && (
                    <Check checked={matOuterEdge} onChange={setMatOuterEdge}>
                      Outer edge, no page frame
                    </Check>
                  )}
                  {matOutline && (
                    <p className="text-[11px] text-muted-foreground/60 leading-relaxed">
                      {matOuterEdge
                        ? "Cuts just the outline network in the design's own shape — the artwork's edge is the boundary, not a rectangle."
                        : "Keeps a band of this width along every color boundary. Bands that would float free of the mat are left out."}
                    </p>
                  )}
                </>
              )}
            </Section>

            {summary && (
              <Section title="Sheets">
                <ul className="space-y-1">
                  {summary.map((row) => (
                    <li
                      key={row.hex}
                      className="flex items-center gap-2 text-xs text-muted-foreground"
                    >
                      <span
                        className="size-3 rounded-sm shrink-0 border border-white/20"
                        style={{ background: row.hex }}
                      />
                      <span className="flex-1 tabular-nums">{row.pieces} pieces</span>
                      <span className="text-muted-foreground/60 tabular-nums">
                        {row.sheets} sheet{row.sheets === 1 ? "" : "s"}
                      </span>
                    </li>
                  ))}
                </ul>
              </Section>
            )}
            {plan && !packed && (
              <Section title="Sheets">
                <ul className="space-y-1">
                  {plan.sheets.map((sheet, i) => (
                    <li
                      key={`${sheet.hex}-${i}`}
                      className="flex items-center gap-2 text-xs text-muted-foreground"
                    >
                      <span
                        className="size-3 rounded-sm shrink-0 border border-white/20"
                        style={{ background: sheet.hex }}
                      />
                      <span className="flex-1 tabular-nums">{plan.polygons.length} polygons</span>
                      <span className="text-muted-foreground/60">sheet</span>
                    </li>
                  ))}
                </ul>
              </Section>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <span className="flex-1 min-w-0 text-[11px] text-muted-foreground truncate">
            {packed
              ? pieces && pack
                ? `${pack.sheets.length} sheet${pack.sheets.length === 1 ? "" : "s"} · ${pieces.length} piece${pieces.length === 1 ? "" : "s"} × ${copies}`
                : packPending
                  ? "Packing…"
                  : null
              : plan
                ? `${plan.colorCount} sheet${plan.colorCount === 1 ? "" : "s"} · ${plan.polygons.length} polygon${plan.polygons.length === 1 ? "" : "s"} each`
                : null}
          </span>
          <button
            onClick={() => onOpenChange(false)}
            className="px-3 py-2 rounded-md text-sm text-muted-foreground hover:bg-accent"
          >
            Cancel
          </button>
          {packed && (
            <button
              onClick={() => handleExport("map")}
              disabled={!plan || busy || packBlocked}
              className="flex items-center gap-2 px-4 py-2 rounded-md bg-amber-400/15 hover:bg-amber-400/25 disabled:opacity-40 text-sm text-amber-100"
            >
              <MapIcon className="w-4 h-4" />
              Export map
            </button>
          )}
          {matsOn && (
            <button
              onClick={() => handleExport("mats")}
              disabled={!plan || busy || (matOutline && matPending)}
              className="flex items-center gap-2 px-4 py-2 rounded-md bg-amber-400/15 hover:bg-amber-400/25 disabled:opacity-40 text-sm text-amber-100"
            >
              <Palette className="w-4 h-4" />
              {busy ? "Building…" : matOutline && matPending ? "Outlining…" : "Export mats"}
            </button>
          )}
          <button
            onClick={() => handleExport("sheets")}
            disabled={!plan || busy || packBlocked}
            className="flex items-center gap-2 px-4 py-2 rounded-md bg-amber-400/15 hover:bg-amber-400/25 disabled:opacity-40 text-sm text-amber-100"
          >
            <Layers className="w-4 h-4" />
            {busy ? "Building…" : packed && packPending ? "Packing…" : packed ? "Export sheets" : "Export color sheets"}
          </button>
        </div>
      </div>
    </>,
    document.body,
  );
}