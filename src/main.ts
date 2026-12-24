import './style.css';
import { darkness, drawFrame, palette, type Hit } from './draw';
import { ATTRIBUTION, TileLayer } from './tiles';
import { loadNetwork, type Network } from './network';
import { clockText, Replay, WINDOWS, type HistoryResponse } from './replay';
import { ShownTrain, splitProgress, type TrainsResponse } from './trains';
import { MAX_ZOOM, View, type Pt } from './view';

const API = import.meta.env.VITE_API_URL ?? `${import.meta.env.BASE_URL}api/trains`;
const HISTORY_API = API.replace(/trains$/, 'history');
const POLL_MS = 15_000;
/** ?dark=0 or ?dark=1 fixes day or night colors (for looking at both). */
const forcedDark = new URLSearchParams(location.search).get('dark');

const canvas = document.querySelector<HTMLCanvasElement>('#map')!;
const ctx = canvas.getContext('2d')!;
const countEl = document.querySelector<HTMLElement>('#count')!;
const legendEl = document.querySelector<HTMLElement>('#legend')!;
const cardEl = document.querySelector<HTMLElement>('#card')!;
const statusEl = document.querySelector<HTMLElement>('#status')!;
const toggleBtns = [...document.querySelectorAll<HTMLButtonElement>('#toggle button')];
const resetBtn = document.querySelector<HTMLButtonElement>('#reset')!;
const locateBtn = document.querySelector<HTMLButtonElement>('#locate')!;
const creditEl = document.querySelector<HTMLElement>('#credit')!;

let net: Network;
let view: View;
const trains = new Map<string, ShownTrain>();
/** Server clock minus this device's clock, seconds. */
let clockSkew = 0;
let lastData = 0;
let selected: string | null = null;
let following = false;
let hits: Hit[] = [];
let satellite: TileLayer | null = null;
const tiles = new TileLayer();
/** Only this line is shown; null shows all. */
let focus: string | null = null;
let you: { lon: number; lat: number; accuracy: number } | null = null;
let locateWatch: number | null = null;
let centerOnYou = false;
let dpr = 1;

const whenBtns = [...document.querySelectorAll<HTMLButtonElement>('#when button')];
const replayEl = document.querySelector<HTMLElement>('#replay')!;
const playBtn = replayEl.querySelector<HTMLButtonElement>('.play')!;
const scrubEl = replayEl.querySelector<HTMLInputElement>('input')!;
const windowBtns = [...replayEl.querySelectorAll<HTMLButtonElement>('.windows button')];
let replay: Replay | null = null;
let replayMinutes = '15';
/** Counts requests for a replay, so that only the latest one's answer is used. */
let replayAsk = 0;

const now = () => Date.now() / 1000 + clockSkew;

async function poll() {
  try {
    const r = await fetch(API, { cache: 'no-store' });
    if (!r.ok) throw new Error(String(r.status));
    const body: TrainsResponse = await r.json();
    clockSkew = body.now - Date.now() / 1000;
    const ids = new Set<string>();
    for (const d of body.trains) {
      ids.add(d.id);
      const t = trains.get(d.id);
      if (t) t.update(d);
      else trains.set(d.id, new ShownTrain(d));
    }
    for (const [id, t] of trains) if (!ids.has(id)) t.gone = true; else t.gone = false;
    lastData = Date.now();
    statusEl.textContent = '';
    statusEl.hidden = true;
  } catch {
    if (Date.now() - lastData > 60_000) {
      statusEl.textContent = 'Can’t reach the train feed right now. Trying again…';
      statusEl.hidden = false;
    }
  }
}

function resize() {
  dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(innerWidth * dpr);
  canvas.height = Math.round(innerHeight * dpr);
  canvas.style.width = `${innerWidth}px`;
  canvas.style.height = `${innerHeight}px`;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const top = document.querySelector('header')!.getBoundingClientRect().bottom + 8;
  let bottom = 64;
  if (!replayEl.hidden) {
    // The replay bar sits on top of the legend, and the map keeps clear of it.
    replayEl.style.bottom = `${innerHeight - legendEl.getBoundingClientRect().top + 8}px`;
    bottom = innerHeight - replayEl.getBoundingClientRect().top + 16;
  }
  document.body.style.setProperty('--card-bottom', replayEl.hidden ? '72px' : `${bottom - 8}px`);
  // Room at the sides for the end stations' names (Daly City, Antioch) when a narrow screen fits the map by width.
  view.resize(innerWidth, innerHeight, { t: top, r: 60, b: bottom, l: 64 });
}

function setMode(mode: 'map' | 'satellite') {
  satellite = mode === 'satellite' ? tiles : null;
  for (const b of toggleBtns) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
  creditEl.textContent = satellite ? ` · ${ATTRIBUTION}` : '';
  localStorage.setItem('mode', mode);
}

function setFocus(line: string | null) {
  focus = line;
  if (selected && focus && current().get(selected)?.data.line !== focus) {
    selected = null;
    following = false;
  }
  updateCounts();
  updateCard();
}

function locate() {
  if (locateWatch !== null) {
    // Second tap: stop showing it.
    navigator.geolocation.clearWatch(locateWatch);
    locateWatch = null;
    you = null;
    locateBtn.setAttribute('aria-pressed', 'false');
    return;
  }
  if (!('geolocation' in navigator)) {
    showStatus('This browser can’t share its location.');
    return;
  }
  locateBtn.setAttribute('aria-pressed', 'true');
  centerOnYou = true;
  locateWatch = navigator.geolocation.watchPosition(
    (pos) => {
      you = { lon: pos.coords.longitude, lat: pos.coords.latitude, accuracy: pos.coords.accuracy };
      if (centerOnYou) {
        centerOnYou = false;
        const b = view.toBase([you.lon * (Math.PI / 180), -Math.log(Math.tan(Math.PI / 4 + (you.lat * Math.PI) / 360))]);
        following = false;
        view.zoom = view.targetZoom = Math.max(view.zoom, 6);
        view.panX = 0;
        view.panY = 0;
        const c = view.cam(b);
        view.panX = view.w / 2 - c[0];
        view.panY = view.h / 2 - c[1];
        view.clampPan();
      }
    },
    (err) => {
      if (locateWatch !== null) navigator.geolocation.clearWatch(locateWatch);
      locateWatch = null;
      you = null;
      locateBtn.setAttribute('aria-pressed', 'false');
      showStatus(err.code === err.PERMISSION_DENIED ? 'Location is turned off for this site.' : 'Couldn’t find where you are.');
    },
    { enableHighAccuracy: true, maximumAge: 10_000 },
  );
}

let statusTimer = 0;
function showStatus(text: string) {
  statusEl.textContent = text;
  statusEl.hidden = false;
  clearTimeout(statusTimer);
  statusTimer = window.setTimeout(() => (statusEl.hidden = true), 4000);
}

function formatIn(seconds: number): string {
  const min = Math.round(seconds / 60);
  if (min <= 0) return 'now';
  return min === 1 ? 'in 1 minute' : `in ${min} minutes`;
}

function updateCard() {
  const t = selected ? current().get(selected) : undefined;
  if (!t || t.shown === null) {
    cardEl.hidden = true;
    if (t === undefined) selected = null;
    return;
  }
  const line = net.lines[t.data.line];
  const stops = t.data.stops;
  const { i, frac } = splitProgress(t.shown, stops.length);
  const name = (c: string) => net.stations[c]?.short ?? c;
  let where: string;
  if (frac === 0) {
    where = i === stops.length - 1 ? `Arrived at ${name(stops[i][0])}` : `Waiting at ${name(stops[i][0])}`;
  } else {
    const next = stops[i + 1];
    where = `Next stop ${name(next[0])}, ${formatIn(next[1] - clock())}`;
  }
  cardEl.hidden = false;
  cardEl.style.setProperty('--line', line?.color ?? '#888');
  cardEl.querySelector('.title')!.textContent = `${line?.name ?? ''} line to ${name(t.data.dest)}`;
  cardEl.querySelector('.where')!.textContent = where;
  cardEl.querySelector('.follow')!.textContent = following ? 'Following' : 'Follow';
}

function updateCounts() {
  const counts: Record<string, number> = {};
  let total = 0;
  for (const t of current().values()) {
    if (t.shown === null) continue;
    counts[t.data.line] = (counts[t.data.line] ?? 0) + 1;
    total++;
  }
  if (replay && !replay.recorded) countEl.textContent = 'Nothing recorded at this time';
  else countEl.textContent = total === 0 ? replay ? 'No trains running' : 'No trains running right now' : total === 1 ? '1 train running' : `${total} trains running`;
  if (!legendEl.childElementCount) {
    for (const [id, l] of Object.entries(net.lines)) {
      const el = document.createElement('button');
      el.className = 'chip';
      el.dataset.line = id;
      el.style.setProperty('--line', l.color);
      el.addEventListener('click', () => setFocus(focus === id ? null : id));
      legendEl.append(el);
    }
  }
  for (const el of legendEl.querySelectorAll<HTMLButtonElement>('.chip')) {
    const id = el.dataset.line!;
    el.textContent = `${net.lines[id].name} ${counts[id] ?? 0}`;
    el.setAttribute('aria-pressed', String(focus === id));
    el.classList.toggle('dim', focus !== null && focus !== id);
  }
}

/** The trains and the moment on screen: live, or the replay's. */
const current = () => replay?.trains ?? trains;
const clock = () => replay?.t ?? now();

function pick(id: string | null) {
  selected = id;
  following = false;
  updateCard();
}

async function openReplay(minutes: string) {
  const ask = ++replayAsk;
  replay = null;
  replayMinutes = minutes;
  pick(null);
  replayEl.hidden = false;
  document.body.classList.add('replaying');
  setWhen('replay');
  resize();
  for (const b of windowBtns) b.setAttribute('aria-pressed', String(b.dataset.minutes === minutes));
  replayNote('Loading…');
  try {
    const r = await fetch(`${HISTORY_API}?minutes=${minutes}`);
    if (!r.ok) throw new Error(String(r.status));
    const body: HistoryResponse = await r.json();
    if (ask !== replayAsk) return;
    if (body.recorded.length === 0 || body.to - body.recorded[0][0] < 60) {
      replayNote('Recording has only just begun. Try again in a few minutes.');
      return;
    }
    replay = new Replay(body, WINDOWS[minutes].plays, net);
    scrubEl.min = String(replay.from);
    scrubEl.max = String(replay.to);
    pick(null);
    replayNote(replay.from - body.from > 120 ? `Recording began ${clockText(replay.from, minutes === '1440')}` : '');
    updateReplay();
  } catch {
    if (ask === replayAsk) replayNote('Couldn’t load the replay.');
  }
}

function closeReplay() {
  replayAsk++;
  replay = null;
  pick(null);
  replayEl.hidden = true;
  document.body.classList.remove('replaying');
  setWhen('live');
  resize();
}

function setWhen(when: 'live' | 'replay') {
  for (const b of whenBtns) b.setAttribute('aria-pressed', String(b.dataset.when === when));
}

function replayNote(text: string) {
  replayEl.querySelector('.note')!.textContent = text;
  playBtn.disabled = scrubEl.disabled = !replay;
  if (!replay) replayEl.querySelector('.clock')!.textContent = '';
}

function updateReplay() {
  if (!replay) return;
  scrubEl.value = String(replay.t);
  replayEl.querySelector('.clock')!.textContent = clockText(replay.t, replayMinutes === '1440');
  playBtn.textContent = replay.playing ? '❚❚' : '▶';
  playBtn.setAttribute('aria-label', replay.playing ? 'Pause' : 'Play');
}

let last = performance.now();
let countTick = 0;
/**
 * Frames a second while nothing is being touched. Trains move slowly on screen, so a calm map
 * needs few frames; dragging, pinching, zooming and following a train run at the screen's own rate.
 */
const CALM_FPS = 15;
const REPLAY_FPS = 30; // a replay plays time fast, so its trains move further each frame

function frame(ms: number) {
  const busy = pointers.size > 0 || view.targetZoom !== view.zoom || following;
  const fps = busy ? Infinity : replay?.playing ? REPLAY_FPS : CALM_FPS;
  // Skip this screen refresh if the last drawing is recent enough (with a little slack for timing jitter).
  if (ms - last < 1000 / fps - 4) {
    requestAnimationFrame(frame);
    return;
  }
  const dt = Math.min(0.25, (ms - last) / 1000);
  last = ms;
  replay?.tick(dt);
  updateReplay();
  view.step(dt);
  for (const [id, tr] of trains) {
    tr.step(now(), dt);
    if (tr.gone && tr.shown === null) trains.delete(id);
  }
  if (following && selected) {
    const h = hits.find((x) => x.train.data.id === selected);
    if (h) {
      const k = 1 - Math.exp(-dt / 0.4);
      view.panX += (view.w / 2 - h.p[0]) * k;
      view.panY += (view.h / 2 - h.p[1]) * k;
    }
  }
  // The drawn map stays light at all hours; the satellite photos darken at night.
  const pal = palette(forcedDark !== null ? Number(forcedDark) : satellite ? darkness(clock()) : 0);
  document.documentElement.style.setProperty('--ink', pal.ink);
  document.body.classList.toggle('night', pal.night > 0.5);
  hits = drawFrame(ctx, view, { trains: [...current().values()], selected, focus, satellite, dpr, you }, pal, ms / 1000);
  resetBtn.hidden = view.targetZoom <= 1.01 && Math.abs(view.panX) < 1 && Math.abs(view.panY) < 1;
  if ((countTick += dt) > 0.5) {
    countTick = 0;
    updateCounts();
    updateCard();
  }
  requestAnimationFrame(frame);
}

// --- touch and mouse: drag to pan, pinch or wheel to zoom, tap a train to pick it ---
const pointers = new Map<number, Pt>();
let pinchDist = 0;
let moved = 0;
canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, [e.clientX, e.clientY]);
  moved = 0;
  view.settle();
  if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    pinchDist = Math.hypot(a[0] - b[0], a[1] - b[1]);
  }
});
canvas.addEventListener('pointermove', (e) => {
  const prev = pointers.get(e.pointerId);
  if (!prev) return;
  const cur: Pt = [e.clientX, e.clientY];
  pointers.set(e.pointerId, cur);
  if (pointers.size === 1) {
    view.panX += cur[0] - prev[0];
    view.panY += cur[1] - prev[1];
    moved += Math.hypot(cur[0] - prev[0], cur[1] - prev[1]);
    if (moved > 6) following = false;
    view.clampPan();
  } else if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
    if (pinchDist > 0) {
      view.zoomAt([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], d / pinchDist);
      // The zoom glide would pull back to its old target otherwise.
      view.settle();
    }
    pinchDist = d;
    moved = 100;
  }
});
const up = (e: PointerEvent) => {
  const wasTap = pointers.size === 1 && moved < 6;
  pointers.delete(e.pointerId);
  pinchDist = 0;
  if (!wasTap) return;
  let best: Hit | null = null;
  let bestD = 26;
  for (const h of hits) {
    const d = Math.hypot(h.p[0] - e.clientX, h.p[1] - e.clientY);
    if (d < bestD) {
      bestD = d;
      best = h;
    }
  }
  pick(best ? best.train.data.id : null);
};
canvas.addEventListener('pointerup', up);
canvas.addEventListener('pointercancel', up);
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  // Mouse wheels send big steps (or lines); trackpad pinches send small ones with ctrlKey set.
  const dy = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1);
  const rate = e.ctrlKey ? 0.012 : 0.004;
  view.zoomToward([e.clientX, e.clientY], Math.exp(-Math.max(-300, Math.min(300, dy)) * rate));
}, { passive: false });
canvas.addEventListener('dblclick', (e) => view.zoomToward([e.clientX, e.clientY], e.shiftKey ? 0.4 : 2.5));

for (const b of toggleBtns) b.addEventListener('click', () => setMode(b.dataset.mode as 'map' | 'satellite'));
resetBtn.addEventListener('click', () => {
  view.zoom = view.targetZoom = 1;
  view.panX = view.panY = 0;
  following = false;
});
locateBtn.addEventListener('click', locate);
cardEl.querySelector('.follow')!.addEventListener('click', () => {
  following = !following;
  if (following && view.targetZoom < 12) view.zoomToward([view.w / 2, view.h / 2], Math.min(MAX_ZOOM, 12) / view.targetZoom);
  updateCard();
});
cardEl.querySelector('.close')!.addEventListener('click', () => pick(null));
for (const b of whenBtns) {
  b.addEventListener('click', () => {
    if (b.dataset.when === 'replay') {
      if (replayEl.hidden) openReplay(replayMinutes);
    } else if (!replayEl.hidden) closeReplay();
  });
}
for (const b of windowBtns) b.addEventListener('click', () => openReplay(b.dataset.minutes!));
playBtn.addEventListener('click', () => replay?.toggle());
scrubEl.addEventListener('input', () => {
  if (!replay) return;
  replay.playing = false;
  replay.seek(Number(scrubEl.value));
});

async function start() {
  net = await loadNetwork(`${import.meta.env.BASE_URL}data/network.json`);
  view = new View(net);
  setMode(localStorage.getItem('mode') === 'satellite' ? 'satellite' : 'map');
  resize();
  addEventListener('resize', resize);
  await poll();
  setInterval(() => {
    if (!document.hidden) poll();
  }, POLL_MS);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) poll();
  });
  requestAnimationFrame(frame);
}

start().catch((e) => {
  statusEl.hidden = false;
  statusEl.textContent = `Couldn’t start: ${e}`;
});
