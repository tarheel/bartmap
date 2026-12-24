import { describe, expect, it } from 'vitest';
import type { Network } from '../src/network';
import { clockText, Replay, type HistoryResponse } from '../src/replay';

const net = { segments: { 'AAA~BBB': {}, 'BBB~CCC': {} } } as unknown as Network;
const history = (over: Partial<HistoryResponse> = {}): HistoryResponse => ({
  from: 0,
  to: 900,
  recorded: [[0, 900]],
  trains: [{ id: 'T', line: 'red', dest: 'CCC', prev: null, stops: [['AAA', 100, 160], ['BBB', 220, 250], ['CCC', 400, 400]] }],
  ...over,
});

describe('Replay', () => {
  it('plays the whole window in the given time, then stops; toggling starts over', () => {
    const r = new Replay(history(), 30, net);
    r.tick(10);
    expect(r.t).toBeCloseTo(300);
    r.tick(25);
    expect(r.t).toBe(900);
    expect(r.playing).toBe(false);
    r.toggle();
    expect([r.t, r.playing]).toEqual([0, true]);
  });
  it('shows only trains running at that moment, also when going backward', () => {
    const r = new Replay(history(), 30, net);
    expect(r.trains.size).toBe(0);
    r.seek(230);
    expect(r.trains.get('T')!.shown).toBe(1);
    r.seek(130);
    expect(r.trains.get('T')!.shown).toBe(0);
    r.seek(500);
    expect(r.trains.size).toBe(0);
  });
  it('starts where recording began and shows nothing in a gap', () => {
    const r = new Replay(history({ recorded: [[120, 200], [600, 900]] }), 30, net);
    expect(r.t).toBe(120);
    expect(r.trains.size).toBe(1);
    r.seek(230);
    expect(r.recorded).toBe(false);
    expect(r.trains.size).toBe(0);
  });
  it('hides a train between stations that are not neighbors', () => {
    const trains = history().trains.map((t) => ({ ...t, stops: [t.stops[0], t.stops[2]] }));
    const r = new Replay(history({ trains }), 30, net);
    r.seek(130);
    expect(r.trains.size).toBe(1);
    r.seek(300);
    expect(r.trains.size).toBe(0);
  });
});

it('tells the time in the Bay Area', () => {
  expect(clockText(1_798_000_000)).toBe('8:26 PM');
  expect(clockText(1_798_000_000, true)).toMatch(/^Tue,? 8:26 PM$/);
});
