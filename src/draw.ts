/** Draws one frame: water and land (map) or a dotted grid (diagram), the lines, stations, trains. */

import { findSegment } from './network';
import type { ShownTrain } from './trains';
import { splitProgress } from './trains';
import { along, lerpPt, offsetLine, type Pt, type SegmentShape, type View } from './view';

export interface Palette {
  water: string;
  land: string;
  coast: string;
  paper: string;
  grid: string;
  ink: string;
  halo: string;
  stationFill: string;
  night: number;
}

const DAY: Palette = {
  water: '#a9d3ee', land: '#f6efdf', coast: '#d9cdb2', paper: '#f7f4ec', grid: '#e2dccd',
  ink: '#27314a', halo: 'rgba(255,255,255,0.85)', stationFill: '#ffffff', night: 0,
};
const NIGHT: Palette = {
  water: '#0f2240', land: '#1d2b45', coast: '#2c3d5e', paper: '#16203a', grid: '#24314f',
  ink: '#e6ebf7', halo: 'rgba(16,24,44,0.85)', stationFill: '#e9eefb', night: 1,
};

function mixColor(a: string, b: string, t: number): string {
  const pa = parse(a), pb = parse(b);
  const c = pa.map((v, i) => v + (pb[i] - v) * t);
  return c.length === 4 ? `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${c[3].toFixed(2)})` : `rgb(${c[0] | 0},${c[1] | 0},${c[2] | 0})`;
}
function parse(c: string): number[] {
  if (c.startsWith('#')) return [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
  return c.replace(/[^\d.,]/g, '').split(',').map(Number);
}

/**
 * How dark it is in the Bay Area at time t (0 day, 1 night), from a rough sunrise and sunset for
 * the date (good to a quarter hour or so, plenty for picking colors).
 */
export function darkness(t: number): number {
  const d = new Date(t * 1000);
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: 'numeric', hourCycle: 'h23', month: 'numeric', day: 'numeric', timeZoneName: 'short' }).formatToParts(d);
  const get = (k: string) => parts.find((p) => p.type === k)?.value ?? '0';
  const hour = Number(get('hour')) + Number(get('minute')) / 60;
  const dst = get('timeZoneName').includes('PDT') ? 1 : 0;
  const start = Date.UTC(d.getUTCFullYear(), 0, 1);
  const doy = (d.getTime() - start) / 86400000;
  const half = 6 + 1.2 * Math.sin((2 * Math.PI * (doy - 80)) / 365); // half the day length, hours
  const noon = 12.2 + dst;
  const fromNoon = Math.abs(hour - noon);
  // Light from sunrise to sunset, with about 40 minutes of twilight either side.
  return Math.min(1, Math.max(0, (fromNoon - half + 0.35) / 0.7));
}

export function palette(dark: number): Palette {
  const out = {} as Palette;
  for (const k of Object.keys(DAY) as (keyof Palette)[]) {
    if (k === 'night') continue;
    out[k] = mixColor(DAY[k], NIGHT[k], dark);
  }
  out.night = dark;
  return out;
}

export interface Hit {
  train: ShownTrain;
  p: Pt;
}

const MAJOR = new Set(['SFIA', 'MLBR', 'DALY', 'EMBR', 'MCAR', 'RICH', 'ANTC', 'DUBL', 'BERY', 'BAYF', 'OAKL', 'WOAK', 'CIVC', 'WCRK', 'FRMT', 'DBRK']);

export function drawFrame(ctx: CanvasRenderingContext2D, view: View, trains: ShownTrain[], pal: Palette, selected: string | null, nowS: number): Hit[] {
  const { w, h } = view;
  const m = view.m;
  const net = view.net;
  const zoomScale = Math.sqrt(view.zoom);
  const lane = 3.4 * zoomScale; // width of one line
  const gap = lane * 1.05;

  // Background: water and land fade into the diagram's paper.
  ctx.fillStyle = mixColor(pal.water, pal.paper, m);
  ctx.fillRect(0, 0, w, h);
  if (m < 1) {
    ctx.save();
    ctx.globalAlpha = 1 - m;
    ctx.beginPath();
    for (const poly of view.land) {
      for (const ring of poly) {
        ring.forEach((p, i) => {
          const [x, y] = view.cam(p);
          if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y);
        });
        ctx.closePath();
      }
    }
    ctx.fillStyle = pal.land;
    ctx.fill('evenodd');
    ctx.strokeStyle = pal.coast;
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.restore();
  }
  if (m > 0) {
    ctx.save();
    ctx.globalAlpha = m;
    ctx.fillStyle = pal.grid;
    const step = 28 * view.zoom;
    const ox = ((view.panX % step) + step) % step;
    const oy = ((view.panY % step) + step) % step;
    for (let x = ox; x < w; x += step) for (let y = oy; y < h; y += step) ctx.fillRect(x - 1, y - 1, 2, 2);
    ctx.restore();
  }

  // Lines: each segment carries its lines side by side.
  const shapes = new Map<string, { s: SegmentShape; pts: Pt[] }>();
  for (const s of view.segments) shapes.set(s.key, { s, pts: view.segmentPoints(s) });
  const laneOffset = (s: SegmentShape, line: string) => {
    const n = s.seg.lines.length;
    const i = s.seg.lines.indexOf(line);
    return (i - (n - 1) / 2) * gap * (s.flip ? -1 : 1);
  };
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  // A soft casing under all the lines.
  for (const { s, pts } of shapes.values()) {
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.strokeStyle = pal.halo;
    ctx.lineWidth = s.seg.lines.length * gap + lane * 0.9;
    ctx.stroke();
  }
  for (const { s, pts } of shapes.values()) {
    for (const line of s.seg.lines) {
      const off = offsetLine(pts, laneOffset(s, line));
      ctx.beginPath();
      off.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.strokeStyle = net.lines[line]?.color ?? '#888';
      ctx.lineWidth = lane;
      ctx.stroke();
    }
  }

  // Stations.
  const lanesAt: Record<string, number> = {};
  for (const s of view.segments) {
    for (const c of [s.seg.a, s.seg.b]) lanesAt[c] = Math.max(lanesAt[c] ?? 0, s.seg.lines.length);
  }
  for (const code of Object.keys(net.stations)) {
    const [x, y] = view.station(code);
    const big = Math.max(lane * 1.1, ((lanesAt[code] ?? 1) * gap) / 2 + lane * 0.35);
    const r = big * (0.62 + 0.38 * m);
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = pal.stationFill;
    ctx.fill();
    ctx.lineWidth = Math.max(1.5, lane * 0.5);
    ctx.strokeStyle = pal.ink;
    ctx.stroke();
  }

  // Labels: every station on the diagram; on the map only the big ones until zoomed in.
  ctx.font = `600 ${Math.round(11 + 1.5 * Math.min(3, zoomScale - 1))}px system-ui, -apple-system, "Segoe UI", sans-serif`;
  ctx.textBaseline = 'middle';
  // Big stations first; on the map a label that would overlap one already drawn is left out.
  const placed: [number, number, number, number][] = [];
  const labelOrder = Object.entries(net.stations).sort(([a], [b]) => Number(MAJOR.has(b)) - Number(MAJOR.has(a)));
  for (const [code, st] of labelOrder) {
    const alpha = MAJOR.has(code) || view.zoom > 2.2 ? 1 : m;
    if (alpha <= 0.02) continue;
    const [x, y] = view.station(code);
    const r = ((lanesAt[code] ?? 1) * gap) / 2 + 7;
    const side = st.label;
    ctx.globalAlpha = alpha;
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = pal.halo;
    ctx.fillStyle = pal.ink;
    if (side === 'd') {
      ctx.save();
      ctx.translate(x + r * 0.45, y - r * 0.45);
      ctx.rotate(-0.6);
      ctx.textAlign = 'left';
      ctx.strokeText(st.short, 0, 0);
      ctx.fillText(st.short, 0, 0);
      ctx.restore();
      continue;
    }
    const dx = side.includes('r') ? 1 : side.includes('l') ? -1 : 0;
    const dy = side.includes('t') ? -1 : side.includes('b') ? 1 : 0;
    const k = dx && dy ? 0.75 : 1;
    ctx.textAlign = dx > 0 ? 'left' : dx < 0 ? 'right' : 'center';
    const lx = x + dx * r * k;
    const ly = y + dy * (r + 3) * k;
    const tw = ctx.measureText(st.short).width;
    const th = 14;
    const left = dx > 0 ? lx : dx < 0 ? lx - tw : lx - tw / 2;
    const box: [number, number, number, number] = [left, ly - th / 2, left + tw, ly + th / 2];
    if (m < 0.5 && placed.some((q) => box[0] < q[2] && box[2] > q[0] && box[1] < q[3] && box[3] > q[1])) continue;
    placed.push(box);
    ctx.strokeText(st.short, lx, ly);
    ctx.fillText(st.short, lx, ly);
  }
  ctx.globalAlpha = 1;

  // Trains.
  const hits: Hit[] = [];
  const carLen = lane * 4.6;
  const carW = lane * 2.1;
  const order = [...trains].sort((a, b) => Number(a.data.id === selected) - Number(b.data.id === selected));
  for (const t of order) {
    if (t.shown === null || t.alpha <= 0) continue;
    const stops = t.data.stops;
    const { i, frac } = splitProgress(t.shown, stops.length);
    let p: Pt;
    let dir: Pt = [1, 0];
    let moving = false;
    const from = stops[i][0];
    const to = stops[i + 1]?.[0];
    const found = to ? findSegment(net, from, to) : null;
    const shape = found ? shapes.get(found.key) : undefined;
    if (found && shape) {
      const f = found.reversed ? 1 - frac : frac;
      const off = offsetLine(shape.pts, laneOffset(shape.s, t.data.line));
      const a = along(off, f);
      p = a.p;
      dir = found.reversed ? [-a.dir[0], -a.dir[1]] : a.dir;
      moving = frac > 0;
    } else if (to && net.stations[to]) {
      p = lerpPt(view.station(from), view.station(to), frac);
      const q = view.station(to);
      const L = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
      dir = [(q[0] - p[0]) / L, (q[1] - p[1]) / L];
      moving = frac > 0;
    } else {
      if (!net.stations[from]) continue;
      p = view.station(from);
      // At the end of the line: face the way it came in.
      const before = stops[i - 1]?.[0];
      if (before && net.stations[before]) {
        const q = view.station(before);
        const L = Math.hypot(p[0] - q[0], p[1] - q[1]) || 1;
        dir = [(p[0] - q[0]) / L, (p[1] - q[1]) / L];
      }
    }
    // Trains keep to the right of their line, so ones going opposite ways pass side by side.
    const side = lane * 0.55;
    p = [p[0] - dir[1] * side, p[1] + dir[0] * side];
    drawTrain(ctx, p, dir, carLen, carW, net.lines[t.data.line]?.color ?? '#888', pal, t.alpha, t.data.id === selected, moving, nowS);
    hits.push({ train: t, p });
  }
  return hits;
}

function drawTrain(ctx: CanvasRenderingContext2D, p: Pt, dir: Pt, len: number, wid: number, color: string, pal: Palette, alpha: number, selected: boolean, moving: boolean, nowS: number) {
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.translate(p[0], p[1]);
  ctx.rotate(Math.atan2(dir[1], dir[0]));
  if (selected) {
    const pulse = 0.5 + 0.5 * Math.sin(nowS * 4);
    ctx.beginPath();
    ctx.arc(0, 0, len * (0.85 + 0.15 * pulse), 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255,255,255,0.25)';
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = pal.ink;
    ctx.stroke();
  }
  if (pal.night > 0.3 && moving) {
    // Headlights.
    const g = ctx.createRadialGradient(len * 0.55, 0, 0, len * 0.55, 0, len * 1.1);
    g.addColorStop(0, `rgba(255,236,150,${0.45 * pal.night})`);
    g.addColorStop(1, 'rgba(255,244,190,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.moveTo(len * 0.5, 0);
    ctx.arc(len * 0.5, 0, len * 1.1, -0.45, 0.45);
    ctx.closePath();
    ctx.fill();
  }
  // Body: a rounded capsule with a pointed nose at the front.
  const hl = len / 2, hw = wid / 2, r = hw;
  ctx.beginPath();
  ctx.moveTo(-hl + r, -hw);
  ctx.lineTo(hl - r * 1.3, -hw);
  ctx.quadraticCurveTo(hl + r * 0.2, -hw, hl + r * 0.2, 0);
  ctx.quadraticCurveTo(hl + r * 0.2, hw, hl - r * 1.3, hw);
  ctx.lineTo(-hl + r, hw);
  ctx.arc(-hl + r, 0, hw, Math.PI / 2, (3 * Math.PI) / 2);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
  ctx.lineWidth = Math.max(1.2, wid * 0.18);
  ctx.strokeStyle = '#1b2236';
  ctx.stroke();
  // Windows.
  ctx.fillStyle = pal.night > 0.5 ? 'rgba(255,240,180,0.95)' : 'rgba(255,255,255,0.9)';
  const n = 3;
  for (let k = 0; k < n; k++) {
    const x = -hl + r * 0.9 + (k * (len - r * 2.6)) / n;
    ctx.fillRect(x, -hw * 0.38, (len - r * 2.6) / n - wid * 0.18, hw * 0.76);
  }
  // Windshield.
  ctx.fillStyle = '#1b2236';
  ctx.beginPath();
  ctx.moveTo(hl - r * 0.9, -hw * 0.6);
  ctx.quadraticCurveTo(hl, -hw * 0.5, hl, 0);
  ctx.quadraticCurveTo(hl, hw * 0.5, hl - r * 0.9, hw * 0.6);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}
