/** Where a train is at a given moment, from its stop times. */

/** [station code, arrival, departure], Unix seconds. */
export type Stop = [string, number, number];

export interface TrainData {
  id: string;
  line: string;
  dest: string;
  /** The first stop is the one it most recently left (or is standing at). */
  stops: Stop[];
  /** How the first stop was found: "feed", "seen", "timetable", "graph", or null if it wasn't. */
  prev: string | null;
}

export interface TrainsResponse {
  now: number;
  feedTime: number | null;
  trains: TrainData[];
  error?: string;
}

/**
 * Where along its stop list a train is at time t, as "hop units": 2 means standing at stops[2],
 * 2.25 means a quarter of the way (by distance) from stops[2] to stops[3]. Null when the train
 * hasn't reached its first stop yet or has left its last.
 */
export function progressAt(stops: Stop[], t: number): number | null {
  if (stops.length === 0 || t < stops[0][1]) return null;
  for (let i = 0; i < stops.length; i++) {
    const [, , dep] = stops[i];
    if (t <= dep) return i;
    const next = stops[i + 1];
    if (!next) return null;
    if (t < next[1]) return i + travelled((t - dep) / Math.max(1, next[1] - dep));
  }
  return null;
}

/**
 * Share of the distance covered after a share u of the running time: speeds up over the first
 * fifth, cruises, slows down over the last fifth (a trapezoid of speed).
 */
export function travelled(u: number, ramp = 0.2): number {
  u = Math.min(1, Math.max(0, u));
  const vmax = 1 / (1 - ramp);
  if (u < ramp) return (vmax * u * u) / (2 * ramp);
  if (u > 1 - ramp) return 1 - (vmax * (1 - u) * (1 - u)) / (2 * ramp);
  return vmax * (u - ramp / 2);
}

/** Hop units into (from stop index, share of the way to the next). */
export function splitProgress(s: number, stopCount: number): { i: number; frac: number } {
  const i = Math.min(Math.floor(s), stopCount - 1);
  return { i, frac: i === stopCount - 1 ? 0 : s - i };
}

/**
 * A train as drawn. Its shown progress chases the timetable's, so a changed prediction makes it
 * hurry or wait rather than jump; it never runs backward unless the prediction moved it back by
 * more than a whole hop (then it jumps).
 */
export class ShownTrain {
  data: TrainData;
  shown: number | null = null;
  /** 0..1, for fading in and out. */
  alpha = 0;
  gone = false;

  constructor(data: TrainData) {
    this.data = data;
  }

  /** New stop list for the same trip: keep the shown position, re-expressed in the new list. */
  update(data: TrainData) {
    if (this.shown !== null) {
      const { i, frac } = splitProgress(this.shown, this.data.stops.length);
      const code = this.data.stops[i][0];
      const j = data.stops.findIndex((s) => s[0] === code);
      this.shown = j >= 0 ? j + frac : null;
    }
    this.data = data;
  }

  step(t: number, dt: number) {
    const target = progressAt(this.data.stops, t);
    if (target === null) {
      this.alpha = Math.max(0, this.alpha - dt / 0.8);
      if (this.alpha === 0) this.shown = null;
      return;
    }
    this.alpha = Math.min(1, this.alpha + dt / 0.8);
    if (this.shown === null || target - this.shown > 1.5 || this.shown - target > 1) {
      this.shown = target;
    } else if (target > this.shown) {
      this.shown += (target - this.shown) * (1 - Math.exp(-dt / 0.6));
    }
  }
}
