/**
 * Turns stations, track and trains into screen points for the two views, and for every moment
 * between them: the map (Web Mercator) and the diagram (schematic grid) are each fitted to the
 * window, and a morph value from 0 (map) to 1 (diagram) blends the two point by point.
 */

import type { Network, Segment } from './network';

export type Pt = [number, number];

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const lerpPt = (a: Pt, b: Pt, t: number): Pt => [lerp(a[0], b[0], t), lerp(a[1], b[1], t)];

function mercator(lon: number, lat: number): Pt {
  const r = Math.PI / 180;
  return [lon * r, -Math.log(Math.tan(Math.PI / 4 + (lat * r) / 2))];
}

/** Evenly spaced (by length) points along a polyline. */
function resample(pts: Pt[], n: number): Pt[] {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  const total = cum[cum.length - 1] || 1;
  const out: Pt[] = [];
  let j = 0;
  for (let k = 0; k < n; k++) {
    const d = (k / (n - 1)) * total;
    while (j < pts.length - 2 && cum[j + 1] < d) j++;
    const span = cum[j + 1] - cum[j] || 1;
    out.push(lerpPt(pts[j], pts[j + 1], Math.min(1, (d - cum[j]) / span)));
  }
  return out;
}

class Fit {
  scale = 1;
  ox = 0;
  oy = 0;
  constructor(bounds: [number, number, number, number], w: number, h: number, pad: { t: number; r: number; b: number; l: number }) {
    const [x0, y0, x1, y1] = bounds;
    const aw = w - pad.l - pad.r;
    const ah = h - pad.t - pad.b;
    this.scale = Math.min(aw / (x1 - x0), ah / (y1 - y0));
    this.ox = pad.l + (aw - (x1 - x0) * this.scale) / 2 - x0 * this.scale;
    this.oy = pad.t + (ah - (y1 - y0) * this.scale) / 2 - y0 * this.scale;
  }
  apply(p: Pt): Pt {
    return [p[0] * this.scale + this.ox, p[1] * this.scale + this.oy];
  }
}

function boundsOf(pts: Pt[]): [number, number, number, number] {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of pts) {
    x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
  }
  return [x0, y0, x1, y1];
}

export interface SegmentShape {
  key: string;
  seg: Segment;
  /** True when lanes and offsets run b to a (track is oriented away from the middle of the network). */
  flip: boolean;
  geo: Pt[];
  schem: Pt[];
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
  /** 0 = map, 1 = diagram. */
  morph = 0;
  zoom = 1;
  panX = 0;
  panY = 0;
  segments: SegmentShape[] = [];
  stationGeo: Record<string, Pt> = {};
  stationSchem: Record<string, Pt> = {};
  land: Pt[][][] = [];
  private flips: Record<string, boolean>;
  private geoFit!: Fit;
  private schemFit!: Fit;

  constructor(net: Network) {
    this.net = net;
    this.flips = orientations(net);
  }

  resize(w: number, h: number, pad = { t: 70, r: 24, b: 24, l: 24 }) {
    this.w = w;
    this.h = h;
    const net = this.net;
    const st = Object.values(net.stations);
    const geoPts = st.map((s) => mercator(s.lon, s.lat));
    const [gx0, gy0, gx1, gy1] = boundsOf(geoPts);
    const gp = 0.06 * Math.max(gx1 - gx0, gy1 - gy0);
    this.geoFit = new Fit([gx0 - gp, gy0 - gp, gx1 + gp, gy1 + gp], w, h, pad);
    const [sx0, sy0, sx1, sy1] = boundsOf(st.map((s) => [s.sx, s.sy] as Pt));
    // Room for labels on either side of the diagram.
    this.schemFit = new Fit([sx0 - 4.5, sy0 - 1.2, sx1 + 4.5, sy1 + 1.2], w, h, pad);

    for (const [code, s] of Object.entries(net.stations)) {
      this.stationGeo[code] = this.geoFit.apply(mercator(s.lon, s.lat));
      this.stationSchem[code] = this.schemFit.apply([s.sx, s.sy]);
    }
    this.segments = Object.entries(net.segments).map(([key, seg]) => {
      const geo = seg.geo.map(([lon, lat]) => this.geoFit.apply(mercator(lon, lat)));
      const n = Math.min(96, Math.max(12, geo.length * 2));
      const a = this.stationSchem[seg.a];
      const b = this.stationSchem[seg.b];
      return { key, seg, flip: this.flips[key] ?? false, geo: resample(geo, n), schem: resample([a, b], n) };
    });
    this.land = net.land.map((poly) => poly.map((ring) => ring.map(([lon, lat]) => this.geoFit.apply(mercator(lon, lat)))));
  }

  /** Smoothed morph, for drawing. */
  get m(): number {
    const t = this.morph;
    return t * t * (3 - 2 * t);
  }

  /** Base (unzoomed) point for the current morph to screen. */
  cam(p: Pt): Pt {
    return [(p[0] - this.w / 2) * this.zoom + this.w / 2 + this.panX, (p[1] - this.h / 2) * this.zoom + this.h / 2 + this.panY];
  }

  /** Screen to base point. */
  uncam(p: Pt): Pt {
    return [(p[0] - this.panX - this.w / 2) / this.zoom + this.w / 2, (p[1] - this.panY - this.h / 2) / this.zoom + this.h / 2];
  }

  station(code: string): Pt {
    return this.cam(lerpPt(this.stationGeo[code], this.stationSchem[code], this.m));
  }

  /** The segment's points on screen, oriented a to b. */
  segmentPoints(s: SegmentShape): Pt[] {
    const m = this.m;
    return s.geo.map((g, i) => this.cam(lerpPt(g, s.schem[i], m)));
  }

  zoomAt(screen: Pt, factor: number) {
    const before = this.uncam(screen);
    this.zoom = Math.min(14, Math.max(1, this.zoom * factor));
    const after = this.cam(before);
    this.panX += screen[0] - after[0];
    this.panY += screen[1] - after[1];
    this.clampPan();
  }

  clampPan() {
    const maxX = (this.w * (this.zoom - 1)) / 2 + this.w * 0.25;
    const maxY = (this.h * (this.zoom - 1)) / 2 + this.h * 0.25;
    this.panX = Math.max(-maxX, Math.min(maxX, this.panX));
    this.panY = Math.max(-maxY, Math.min(maxY, this.panY));
  }
}

/** Point and direction at a share `f` (0..1) of the way along an evenly resampled polyline. */
export function along(pts: Pt[], f: number): { p: Pt; dir: Pt } {
  const x = Math.min(1, Math.max(0, f)) * (pts.length - 1);
  const i = Math.min(pts.length - 2, Math.floor(x));
  const a = pts[i];
  const b = pts[i + 1];
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const L = Math.hypot(dx, dy) || 1;
  return { p: lerpPt(a, b, x - i), dir: [dx / L, dy / L] };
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
