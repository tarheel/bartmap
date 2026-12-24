/** Draws one frame: the ground (drawn map or satellite), fog away from the lines, the lines, stations, trains, and you. */

import { findSegment } from './network';
import type { ShownTrain } from './trains';
import { splitProgress } from './trains';
import type { TileLayer } from './tiles';
import { along, lerpPt, offsetLine, type Pt, type SegmentShape, type View } from './view';

export interface Palette {
  water: string;
  land: string;
  coast: string;
  fog: string;
  ink: string;
  halo: string;
  stationFill: string;
  night: number;
}

const DAY: Palette = {
  water: '#a9d3ee', land: '#f6efdf', coast: '#d9cdb2', fog: 'rgba(247,244,236,0.78)',
  ink: '#27314a', halo: 'rgba(255,255,255,0.85)', stationFill: '#ffffff', night: 0,
};
const NIGHT: Palette = {
  water: '#0f2240', land: '#1d2b45', coast: '#2c3d5e', fog: 'rgba(14,20,38,0.8)',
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

export interface FrameState {
  trains: ShownTrain[];
  selected: string | null;
  /** Only this line is shown (others faint, their trains hidden); null shows all. */
  focus: string | null;
  satellite: TileLayer | null;
  dpr: number;
  /** The viewer's place, if they asked for it. */
  you: { lon: number; lat: number; accuracy: number } | null;
}

let fogCanvas: HTMLCanvasElement | null = null;
/** Safari before 18 has no canvas filters. */
const CAN_BLUR: boolean = typeof CanvasRenderingContext2D !== 'undefined' && 'filter' in CanvasRenderingContext2D.prototype;
const FOG_SCALE = 0.25; // the fog is drawn at a quarter of the size and stretched: it's all soft edges anyway

/** Fog over everything except a soft-edged band a few kilometers either side of the track. */
function drawFog(ctx: CanvasRenderingContext2D, view: View, shapes: { pts: Pt[] }[], color: string) {
  const k = FOG_SCALE;
  const W = Math.ceil(view.w * k), H = Math.ceil(view.h * k);
  fogCanvas ??= document.createElement('canvas');
  if (fogCanvas.width !== W || fogCanvas.height !== H) {
    fogCanvas.width = W;
    fogCanvas.height = H;
  }
  const f = fogCanvas.getContext('2d')!;
  f.setTransform(1, 0, 0, 1, 0, 0);
  f.globalCompositeOperation = 'source-over';
  if (CAN_BLUR) f.filter = 'none';
  f.clearRect(0, 0, W, H);
  f.fillStyle = color;
  f.fillRect(0, 0, W, H);
  f.setTransform(k, 0, 0, k, 0, 0);
  f.globalCompositeOperation = 'destination-out';
  f.lineCap = 'round';
  f.lineJoin = 'round';
  f.beginPath();
  for (const { pts } of shapes) pts.forEach(([x, y], i) => (i ? f.lineTo(x, y) : f.moveTo(x, y)));
  const r = Math.max(40, 3000 * view.pxPerMeter);
  if (CAN_BLUR) {
    // One stroke, blurred: a smooth edge.
    f.filter = `blur(${Math.round(r * 0.45 * k)}px)`;
    f.lineWidth = 2 * r;
    f.stroke();
    f.filter = 'none';
  } else {
    // No canvas filters (older Safari): many faint strokes, widest first.
    for (let i = 0; i < 10; i++) {
      f.globalAlpha = 0.18;
      f.lineWidth = 2 * r * (1.9 - i * 0.1);
      f.stroke();
    }
    f.globalAlpha = 1;
    f.lineWidth = 2 * r * 0.8;
    f.stroke();
  }
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(fogCanvas, 0, 0, view.w, view.h);
}

let bgCanvas: HTMLCanvasElement | undefined;
let bgKey = '';

export function drawFrame(ctx: CanvasRenderingContext2D, view: View, st: FrameState, pal: Palette, nowS: number): Hit[] {
  const { w, h } = view;
  const net = view.net;
  const grow = Math.min(Math.sqrt(view.zoom), 4);
  const lane = 3.4 * grow; // width of one line
  const gap = lane * 1.05;
  const shown = (line: string) => st.focus === null || st.focus === line;

  const shapes = new Map<string, { s: SegmentShape; pts: Pt[] }>();
  for (const s of view.segments) shapes.set(s.key, { s, pts: view.segmentPoints(s) });
  // Lines: each segment carries its lines side by side.
  const laneOffset = (s: SegmentShape, line: string) => {
    const n = s.seg.lines.length;
    const i = s.seg.lines.indexOf(line);
    return (i - (n - 1) / 2) * gap * (s.flip ? -1 : 1);
  };

  // Everything under the trains changes only when the view does, so it is drawn once into a
  // canvas of its own and copied each frame. Redrawing it all (imagery, fog blur, coastline,
  // lines, labels) 60 times a second kept the browser busy the whole time.
  const key = [w, h, st.dpr, view.zoom, view.panX, view.panY, st.satellite?.version ?? -1, st.focus, pal.ink, Math.round(pal.night * 50)].join('|');
  if (key !== bgKey) {
    bgCanvas ??= document.createElement('canvas');
    const W = Math.round(w * st.dpr), H = Math.round(h * st.dpr);
    if (bgCanvas.width !== W || bgCanvas.height !== H) {
      bgCanvas.width = W;
      bgCanvas.height = H;
    }
    const b = bgCanvas.getContext('2d')!;
    b.setTransform(st.dpr, 0, 0, st.dpr, 0, 0);
    paintBackground(b);
    bgKey = key;
  }
  ctx.drawImage(bgCanvas!, 0, 0, w, h);

  function paintBackground(ctx: CanvasRenderingContext2D) {
    // Ground.
    const landPath = () => {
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
    };
    ctx.fillStyle = pal.water;
    ctx.fillRect(0, 0, w, h);
    if (st.satellite) {
      st.satellite.draw(ctx, view, st.dpr);
      // The imagery stops raggedly out at sea: paint the water over it while zoomed out, fading away
      // as you zoom in (where the photo's own shoreline is better than ours).
      const sea = Math.max(0, Math.min(1, (10 - view.zoom) / 6));
      if (sea > 0) {
        landPath();
        ctx.rect(0, 0, w, h);
        ctx.fillStyle = `rgba(22,52,82,${0.92 * sea})`;
        ctx.fill('evenodd');
      }
      if (pal.night > 0) {
        ctx.fillStyle = `rgba(8,14,32,${0.45 * pal.night})`;
        ctx.fillRect(0, 0, w, h);
      }
    } else {
      landPath();
      ctx.fillStyle = pal.land;
      ctx.fill('evenodd');
      ctx.strokeStyle = pal.coast;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    drawFog(ctx, view, [...shapes.values()], st.satellite ? `rgba(10,14,24,${0.55 + 0.2 * pal.night})` : pal.fog);

    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const { s, pts } of shapes.values()) {
      ctx.beginPath();
      pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.strokeStyle = pal.halo;
      ctx.lineWidth = s.seg.lines.length * gap + lane * 0.9;
      ctx.globalAlpha = st.focus && !s.seg.lines.includes(st.focus) ? 0.35 : 1;
      ctx.stroke();
    }
    // Faded lines first, so the chosen one is drawn over them.
    for (const pass of [false, true]) {
      for (const { s, pts } of shapes.values()) {
        for (const line of s.seg.lines) {
          if (shown(line) !== pass) continue;
          const off = offsetLine(pts, laneOffset(s, line));
          ctx.beginPath();
          off.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
          ctx.strokeStyle = net.lines[line]?.color ?? '#888';
          ctx.globalAlpha = pass ? 1 : 0.18;
          ctx.lineWidth = lane;
          ctx.stroke();
        }
      }
    }
    ctx.globalAlpha = 1;

    // Stations.
    const lanesAt: Record<string, number> = {};
    const linesAt: Record<string, Set<string>> = {};
    for (const s of view.segments) {
      for (const c of [s.seg.a, s.seg.b]) {
        lanesAt[c] = Math.max(lanesAt[c] ?? 0, s.seg.lines.length);
        for (const l of s.seg.lines) (linesAt[c] ??= new Set()).add(l);
      }
    }
    const onFocus = (code: string) => st.focus === null || (linesAt[code]?.has(st.focus) ?? false);
    for (const code of Object.keys(net.stations)) {
      const [x, y] = view.station(code);
      if (x < -50 || y < -50 || x > w + 50 || y > h + 50) continue;
      const big = Math.max(lane * 1.1, ((lanesAt[code] ?? 1) * gap) / 2 + lane * 0.35);
      const r = big * 0.62;
      ctx.globalAlpha = onFocus(code) ? 1 : 0.35;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = pal.stationFill;
      ctx.fill();
      ctx.lineWidth = Math.max(1.5, lane * 0.45);
      ctx.strokeStyle = pal.ink;
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    // Labels: the big stations always, the rest once zoomed in; one that would overlap another is left out.
    ctx.font = `600 ${Math.round(11 + 1.5 * Math.min(3, grow - 1))}px system-ui, -apple-system, "Segoe UI", sans-serif`;
    ctx.textBaseline = 'middle';
    const placed: [number, number, number, number][] = [];
    const order = Object.entries(net.stations).sort(([a], [b]) => Number(MAJOR.has(b)) - Number(MAJOR.has(a)));
    for (const [code, stn] of order) {
      if (!(MAJOR.has(code) || view.zoom > 2.2) || !onFocus(code)) continue;
      const [x, y] = view.station(code);
      if (x < -200 || y < -50 || x > w + 200 || y > h + 50) continue;
      const r = ((lanesAt[code] ?? 1) * gap) / 2 + 7;
      const side = stn.label;
      const dx = side.includes('r') ? 1 : side.includes('l') ? -1 : 0;
      const dy = side.includes('t') ? -1 : side.includes('b') ? 1 : 0;
      const k = dx && dy ? 0.75 : 1;
      ctx.textAlign = dx > 0 ? 'left' : dx < 0 ? 'right' : 'center';
      const lx = x + dx * r * k;
      const ly = y + dy * (r + 3) * k;
      const tw = ctx.measureText(stn.short).width;
      const left = dx > 0 ? lx : dx < 0 ? lx - tw : lx - tw / 2;
      const box: [number, number, number, number] = [left, ly - 7, left + tw, ly + 7];
      if (placed.some((q) => box[0] < q[2] && box[2] > q[0] && box[1] < q[3] && box[3] > q[1])) continue;
      placed.push(box);
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = pal.halo;
      ctx.strokeText(stn.short, lx, ly);
      ctx.fillStyle = pal.ink;
      ctx.fillText(stn.short, lx, ly);
    }

  }

  // Trains: at least a few line-widths long, and their real length (about 150 m) once zoomed in far.
  const hits: Hit[] = [];
  const carLen = Math.max(lane * 4.6, 150 * view.pxPerMeter);
  const carW = lane * 2.1;
  const order2 = [...st.trains].sort((a, b) => Number(a.data.id === st.selected) - Number(b.data.id === st.selected));
  for (const t of order2) {
    if (t.shown === null || t.alpha <= 0 || !shown(t.data.line)) continue;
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
    if (p[0] < -carLen || p[1] < -carLen || p[0] > w + carLen || p[1] > h + carLen) continue;
    drawTrain(ctx, p, dir, carLen, carW, net.lines[t.data.line]?.color ?? '#888', pal, t.alpha, t.data.id === st.selected, moving, nowS);
    hits.push({ train: t, p });
  }

  // You are here.
  if (st.you) {
    const c = view.cam(view.toBase([st.you.lon * (Math.PI / 180), -Math.log(Math.tan(Math.PI / 4 + (st.you.lat * Math.PI) / 360))]));
    const acc = st.you.accuracy * view.pxPerMeter;
    if (acc > 12) {
      ctx.beginPath();
      ctx.arc(c[0], c[1], acc, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(40,120,255,0.12)';
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(40,120,255,0.4)';
      ctx.stroke();
    }
    const pulse = 0.5 + 0.5 * Math.sin(nowS * 3);
    ctx.beginPath();
    ctx.arc(c[0], c[1], 9 + 5 * pulse, 0, Math.PI * 2);
    ctx.fillStyle = `rgba(40,120,255,${0.25 * (1 - pulse) + 0.1})`;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(c[0], c[1], 7, 0, Math.PI * 2);
    ctx.fillStyle = '#2878ff';
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = '#fff';
    ctx.stroke();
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
  const n = Math.max(3, Math.round(len / (wid * 1.4)));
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
