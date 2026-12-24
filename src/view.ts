/**
 * Turns longitude and latitude into screen points: Web Mercator, fitted to the window, then the
 * camera's zoom and pan. Zoom changes glide toward a target, so a mouse wheel, a trackpad pinch or a
 * double click all feel smooth.
 */

import type { Network, Segment } from './network';

export type Pt = [number, number];

export const lerpPt = (a: Pt, b: Pt, t: number): Pt => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];

/** Web Mercator in radians: x from -π to π, y from -π (north) to π (south). */
export function mercator(lon: number, lat: number): Pt {
  const r = Math.PI / 180;
  return [lon * r, -Math.log(Math.tan(Math.PI / 4 + (lat * r) / 2))];
}

export const MIN_ZOOM = 1;
export const MAX_ZOOM = 90;

export interface SegmentShape {
  key: string;
  seg: Segment;
  /** True when lanes run b to a (track is oriented away from the middle of the network). */
  flip: boolean;
  /** Base (unzoomed) points, a to b. */
  base: Pt[];
}

/** Orients every segment away from West Oakland, so a line keeps its side of a shared track along a branch. */
function orientations(net: Network, root = 'WOAK'): Record<string, boolean> {
  const adj: Record<string, { key: string; other: string; fromA: boolean }[]> = {};
  for (const [key, s] of Object.entries(net.segments)) {
    (adj[s.a] ??= []).push({ key, other: s.b, fromA: true });
    (adj[s.b] ??= []).push({ key, other: s.a, fromA: false });
  }
  const flip: Record<string, boolean> = {};
  const seen = new Set([root]);
  const queue = [root];
  while (queue.length) {
    const c = queue.shift()!;
    for (const e of adj[c] ?? []) {
      if (e.key in flip) continue;
      flip[e.key] = !e.fromA;
      if (!seen.has(e.other)) {
        seen.add(e.other);
        queue.push(e.other);
      }
    }
  }
  return flip;
}

export class View {
  net: Network;
  w = 1;
  h = 1;
  zoom = 1;
  panX = 0;
  panY = 0;
  /** Where zoom is gliding to, and the screen point that stays put meanwhile. */
  targetZoom = 1;
  zoomAnchor: Pt = [0, 0];
  /** Base pixels per mercator radian (before zoom). */
  scale = 1;
  private ox = 0;
  private oy = 0;
  segments: SegmentShape[] = [];
  stationBase: Record<string, Pt> = {};
  land: Pt[][][] = [];
  private flips: Record<string, boolean>;

  constructor(net: Network) {
    this.net = net;
    this.flips = orientations(net);
  }

  resize(w: number, h: number, pad = { t: 70, r: 24, b: 24, l: 24 }) {
    this.w = w;
    this.h = h;
    const net = this.net;
    const pts = Object.values(net.stations).map((s) => mercator(s.lon, s.lat));
    const x0 = Math.min(...pts.map((p) => p[0])), x1 = Math.max(...pts.map((p) => p[0]));
    const y0 = Math.min(...pts.map((p) => p[1])), y1 = Math.max(...pts.map((p) => p[1]));
    const m = 0.04 * Math.max(x1 - x0, y1 - y0);
    const aw = w - pad.l - pad.r, ah = h - pad.t - pad.b;
    this.scale = Math.min(aw / (x1 - x0 + 2 * m), ah / (y1 - y0 + 2 * m));
    this.ox = pad.l + (aw - (x1 - x0) * this.scale) / 2 - x0 * this.scale;
    this.oy = pad.t + (ah - (y1 - y0) * this.scale) / 2 - y0 * this.scale;

    const base = (lon: number, lat: number) => this.toBase(mercator(lon, lat));
    for (const [code, s] of Object.entries(net.stations)) this.stationBase[code] = base(s.lon, s.lat);
    this.segments = Object.entries(net.segments).map(([key, seg]) => ({
      key,
      seg,
      flip: this.flips[key] ?? false,
      base: seg.geo.map(([lon, lat]) => base(lon, lat)),
    }));
    this.land = net.land.map((poly) => poly.map((ring) => ring.map(([lon, lat]) => base(lon, lat))));
  }

  toBase(m: Pt): Pt {
    return [m[0] * this.scale + this.ox, m[1] * this.scale + this.oy];
  }

  /** Screen point to mercator radians. */
  toMercator(screen: Pt): Pt {
    const b = this.uncam(screen);
    return [(b[0] - this.ox) / this.scale, (b[1] - this.oy) / this.scale];
  }

  /** Base point to screen. */
  cam(p: Pt): Pt {
    return [(p[0] - this.w / 2) * this.zoom + this.w / 2 + this.panX, (p[1] - this.h / 2) * this.zoom + this.h / 2 + this.panY];
  }

  /** Screen to base point. */
  uncam(p: Pt): Pt {
    return [(p[0] - this.panX - this.w / 2) / this.zoom + this.w / 2, (p[1] - this.panY - this.h / 2) / this.zoom + this.h / 2];
  }

  /**
   * Changes whenever a place on the map lands on a different screen point. Includes the fit
   * (scale and origin), which resize can change through its padding alone.
   */
  get key(): string {
    return [this.w, this.h, this.scale, this.ox, this.oy, this.zoom, this.panX, this.panY].join('|');
  }

  station(code: string): Pt {
    return this.cam(this.stationBase[code]);
  }

  segmentPoints(s: SegmentShape): Pt[] {
    return s.base.map((p) => this.cam(p));
  }

  /** Screen pixels per meter at the middle of the network. */
  get pxPerMeter(): number {
    return (this.scale * this.zoom) / (6_378_137 * Math.cos((37.8 * Math.PI) / 180));
  }

  /** Zoom right away by `factor` about a screen point. */
  zoomAt(screen: Pt, factor: number) {
    const before = this.uncam(screen);
    this.zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, this.zoom * factor));
    const after = this.cam(before);
    this.panX += screen[0] - after[0];
    this.panY += screen[1] - after[1];
    this.clampPan();
  }

  /** Glide toward `factor` times the current target, about a screen point. */
  zoomToward(screen: Pt, factor: number) {
    this.targetZoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, this.targetZoom * factor));
    this.zoomAnchor = screen;
  }

  /** One frame of the zoom glide. */
  step(dt: number) {
    if (Math.abs(this.targetZoom / this.zoom - 1) < 1e-3) {
      if (this.zoom !== this.targetZoom) this.zoomAt(this.zoomAnchor, this.targetZoom / this.zoom);
      return;
    }
    const k = 1 - Math.exp(-dt / 0.09);
    this.zoomAt(this.zoomAnchor, Math.pow(this.targetZoom / this.zoom, k));
  }

  /** Stop any glide where it is (for pinches and drags, which zoom directly). */
  settle() {
    this.targetZoom = this.zoom;
  }

  clampPan() {
    const maxX = (this.w * (this.zoom - 1)) / 2 + this.w * 0.25;
    const maxY = (this.h * (this.zoom - 1)) / 2 + this.h * 0.25;
    this.panX = Math.max(-maxX, Math.min(maxX, this.panX));
    this.panY = Math.max(-maxY, Math.min(maxY, this.panY));
  }
}

/** Point and direction at a share `f` (0..1) of the way along a polyline, by length. */
export function along(pts: Pt[], f: number): { p: Pt; dir: Pt } {
  let total = 0;
  for (let i = 1; i < pts.length; i++) total += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  let d = Math.min(1, Math.max(0, f)) * total;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (d <= L || i === pts.length - 1) {
      const t = L ? Math.min(1, d / L) : 0;
      return { p: lerpPt(a, b, t), dir: L ? [(b[0] - a[0]) / L, (b[1] - a[1]) / L] : [1, 0] };
    }
    d -= L;
  }
  return { p: pts[0], dir: [1, 0] };
}

/** A polyline shifted sideways by `d` (positive = left of its direction, in screen terms). */
export function offsetLine(pts: Pt[], d: number): Pt[] {
  if (d === 0) return pts;
  const out: Pt[] = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[Math.max(0, i - 1)];
    const b = pts[Math.min(pts.length - 1, i + 1)];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const L = Math.hypot(dx, dy) || 1;
    out.push([pts[i][0] + (dy / L) * d, pts[i][1] - (dx / L) * d]);
  }
  return out;
}
