/** The time-lapse: plays back the last 15 minutes, hour or day from what the proxy recorded. */

import { findSegment, type Network } from './network';
import { progressAt, ShownTrain, splitProgress, type TrainData } from './trains';

export interface HistoryResponse {
  from: number;
  to: number;
  /** Stretches of time that were recorded, oldest first. */
  recorded: [number, number][];
  trains: TrainData[];
}

/** Window in minutes, and how many seconds playing it takes. */
export const WINDOWS: Record<string, { plays: number }> = {
  15: { plays: 30 },
  60: { plays: 60 },
  1440: { plays: 180 },
};

export class Replay {
  readonly from: number;
  readonly to: number;
  t: number;
  playing = true;
  /** Trains out on the line at time t. */
  readonly trains = new Map<string, ShownTrain>();
  private readonly all: ShownTrain[];
  private readonly rate: number;

  constructor(private readonly history: HistoryResponse, plays: number, private readonly net: Network) {
    // Before recording began there is nothing to play.
    this.from = Math.max(history.from, history.recorded[0]?.[0] ?? history.to);
    this.to = history.to;
    this.t = this.from;
    this.rate = (history.to - history.from) / plays;
    this.all = history.trains.map((d) => new ShownTrain(d));
    this.place();
  }

  /** Was anything being recorded at time t? */
  get recorded(): boolean {
    return this.history.recorded.some(([a, b]) => this.t >= a && this.t <= b);
  }

  tick(dt: number) {
    if (!this.playing) return;
    this.seek(this.t + dt * this.rate);
    if (this.t >= this.to) this.playing = false;
  }

  seek(t: number) {
    this.t = Math.min(this.to, Math.max(this.from, t));
    this.place();
  }

  /** Pause, carry on, or start over from the end. */
  toggle() {
    if (!this.playing && this.t >= this.to) this.seek(this.from);
    this.playing = !this.playing;
  }

  private place() {
    this.trains.clear();
    if (!this.recorded) return;
    for (const tr of this.all) {
      const { stops, id } = tr.data;
      tr.shown = progressAt(stops, this.t);
      if (tr.shown === null) continue;
      const { i, frac } = splitProgress(tr.shown, stops.length);
      // Stops missed while nothing was recorded leave a hole; don't fly the train across it.
      if (frac > 0 && !findSegment(this.net, stops[i][0], stops[i + 1][0])) continue;
      tr.alpha = 1;
      this.trains.set(id, tr);
    }
  }
}

const TIME = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit' });
const DAY_TIME = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', weekday: 'short', hour: 'numeric', minute: '2-digit' });
export const clockText = (t: number, withDay = false) => (withDay ? DAY_TIME : TIME).format(t * 1000);
