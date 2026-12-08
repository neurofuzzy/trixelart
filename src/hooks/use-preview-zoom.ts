"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  FIT_VIEW,
  panBy,
  zoomAbout,
  type PreviewView,
} from "@/lib/preview-view";

/**
 * Zoom and pan for an export dialog's preview canvas.
 *
 * - **Wheel** zooms about the cursor (a native, non-passive listener, so the
 *   browser's own ctrl-wheel page zoom is suppressed over the preview).
 * - **Drag** pans, with pointer capture so a drag that leaves the box keeps
 *   going.
 * - **Two fingers** pinch-zoom about their midpoint and pan with it.
 * - **Double-click** returns to the fit.
 *
 * The view is in canvas device pixels (`PreviewView`); every pointer position
 * is converted by `devicePixelRatio` before it is used. It resets to the fit
 * whenever `resetKey` changes — a new page or layout makes the old view
 * meaningless — and survives everything else, so a setting can be tuned while
 * looking at a zoomed-in detail.
 */
export function usePreviewZoom(
  target: RefObject<HTMLElement | null>,
  enabled: boolean,
  resetKey: string,
) {
  const [view, setView] = useState<PreviewView>(FIT_VIEW);
  // Reset on a new key during render, React's pattern for state derived from a
  // prop change — no effect, so no frame drawn with the stale view.
  const [key, setKey] = useState(resetKey);
  if (key !== resetKey) {
    setKey(resetKey);
    setView(FIT_VIEW);
  }

  useEffect(() => {
    const el = target.current;
    if (!enabled || !el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      // Lines and pages are scaled to pixels so a mouse wheel and a trackpad
      // zoom at comparable rates.
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
      const factor = Math.exp(-e.deltaY * unit * 0.0015);
      const m = measure(el, e.clientX, e.clientY);
      setView((v) => zoomAbout(v, factor, m.x, m.y, m.w, m.h));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [enabled, target]);

  /** Live pointers, client coordinates — two of them is a pinch. */
  const pointers = useRef(new Map<number, { x: number; y: number }>());

  const onPointerDown = useCallback((e: React.PointerEvent) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
  }, []);

  const onPointerMove = useCallback(
    (e: React.PointerEvent) => {
      const el = e.currentTarget as HTMLElement;
      const map = pointers.current;
      const prev = map.get(e.pointerId);
      if (!prev) return;
      const dpr = window.devicePixelRatio || 1;
      if (map.size >= 2) {
        // Pinch: compare the pair before and after this pointer moved. The
        // midpoint's travel pans, the spread's ratio zooms about it.
        const [a, b] = [...map.entries()].slice(0, 2);
        const other = a[0] === e.pointerId ? b[1] : a[1];
        const before = Math.hypot(prev.x - other.x, prev.y - other.y);
        const after = Math.hypot(e.clientX - other.x, e.clientY - other.y);
        const mid0 = { x: (prev.x + other.x) / 2, y: (prev.y + other.y) / 2 };
        const mid1 = { x: (e.clientX + other.x) / 2, y: (e.clientY + other.y) / 2 };
        const m = measure(el, mid1.x, mid1.y);
        setView((v) => {
          const panned = panBy(v, (mid1.x - mid0.x) * dpr, (mid1.y - mid0.y) * dpr, m.w, m.h);
          return before > 0 ? zoomAbout(panned, after / before, m.x, m.y, m.w, m.h) : panned;
        });
      } else {
        const m = measure(el, e.clientX, e.clientY);
        const dx = (e.clientX - prev.x) * dpr;
        const dy = (e.clientY - prev.y) * dpr;
        setView((v) => panBy(v, dx, dy, m.w, m.h));
      }
      map.set(e.pointerId, { x: e.clientX, y: e.clientY });
    },
    [],
  );

  const onPointerUp = useCallback((e: React.PointerEvent) => {
    pointers.current.delete(e.pointerId);
  }, []);

  const reset = useCallback(() => setView(FIT_VIEW), []);

  return {
    view,
    reset,
    zoomed: view.zoom > 1,
    bind: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel: onPointerUp,
      onDoubleClick: reset,
    },
  };
}

/** Canvas size and pointer position, in device pixels. */
function measure(el: HTMLElement, clientX: number, clientY: number) {
  const dpr = window.devicePixelRatio || 1;
  const r = el.getBoundingClientRect();
  return {
    x: (clientX - r.left) * dpr,
    y: (clientY - r.top) * dpr,
    w: el.clientWidth * dpr,
    h: el.clientHeight * dpr,
  };
}
