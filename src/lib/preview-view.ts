/**
 * The zoom and pan of an export dialog's preview canvas.
 *
 * Applied **on top of** each renderer's own fit-to-canvas transform, in canvas
 * device pixels: a point the renderer would draw at `p` lands at
 * `zoom · p + (x, y)`. So the renderers keep their fit logic untouched and only
 * have to set this transform first — and divide anything meant to stay a fixed
 * size on screen (hairlines, dash lengths, label thresholds) by `zoom`.
 *
 * Pure data; the interaction lives in `usePreviewZoom`.
 */
export interface PreviewView {
  zoom: number;
  x: number;
  y: number;
}

/** The renderer's own fit, untouched. */
export const FIT_VIEW: PreviewView = { zoom: 1, x: 0, y: 0 };

export const MIN_PREVIEW_ZOOM = 1;
export const MAX_PREVIEW_ZOOM = 64;

/** Sets `view` as the context's base transform. Call after clearing and
 *  before drawing; the renderer's own `translate`/`scale` compose on top. */
export function applyPreviewView(ctx: CanvasRenderingContext2D, view: PreviewView): void {
  ctx.setTransform(view.zoom, 0, 0, view.zoom, view.x, view.y);
}

/**
 * Zooms by `factor` about the device-pixel point `(cx, cy)` — the point under
 * the cursor stays under the cursor — then clamps to a canvas of `w × h`
 * device pixels.
 */
export function zoomAbout(
  view: PreviewView,
  factor: number,
  cx: number,
  cy: number,
  w: number,
  h: number,
): PreviewView {
  const zoom = Math.min(MAX_PREVIEW_ZOOM, Math.max(MIN_PREVIEW_ZOOM, view.zoom * factor));
  const f = zoom / view.zoom;
  return clampView({ zoom, x: cx - (cx - view.x) * f, y: cy - (cy - view.y) * f }, w, h);
}

/** Moves the view by `(dx, dy)` device pixels, clamped. */
export function panBy(view: PreviewView, dx: number, dy: number, w: number, h: number): PreviewView {
  return clampView({ ...view, x: view.x + dx, y: view.y + dy }, w, h);
}

/**
 * Keeps the zoomed canvas covering the viewport: the fitted picture can be
 * panned to any of its edges but never dragged off into empty space. At zoom 1
 * that pins the view to the fit exactly.
 */
export function clampView(view: PreviewView, w: number, h: number): PreviewView {
  const minX = w - w * view.zoom;
  const minY = h - h * view.zoom;
  return {
    zoom: view.zoom,
    x: Math.min(0, Math.max(minX, view.x)),
    y: Math.min(0, Math.max(minY, view.y)),
  };
}
