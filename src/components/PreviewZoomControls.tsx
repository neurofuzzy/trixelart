"use client";

/**
 * The corner overlay on a zoomable export preview: a faint hint while the
 * view is at its fit, and the zoom level with a way back once it is not.
 *
 * The button stops its own pointer-down: the preview captures the pointer on
 * press to pan, and a captured press would retarget the click away from it.
 */
export function PreviewZoomControls({
  zoom,
  onFit,
}: {
  zoom: number;
  onFit: () => void;
}) {
  return (
    <div className="absolute bottom-1.5 right-1.5 pointer-events-none">
      {zoom > 1 ? (
        <button
          onPointerDown={(e) => e.stopPropagation()}
          onClick={onFit}
          className="pointer-events-auto rounded bg-black/60 px-2 py-0.5 text-[11px] tabular-nums text-amber-100 hover:bg-black/80"
        >
          {Math.round(zoom * 100)}% · Fit
        </button>
      ) : (
        <span className="text-[10px] text-muted-foreground/50">
          Scroll to zoom · drag to pan
        </span>
      )}
    </div>
  );
}
