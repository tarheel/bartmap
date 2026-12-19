import { describe, expect, it } from 'vitest';
import { progressAt, ShownTrain, travelled, type Stop, type TrainData } from '../src/trains';

const stops: Stop[] = [
  ['AAA', 100, 160],
  ['BBB', 220, 250],
  ['CCC', 400, 400],
];

describe('progressAt', () => {
  it('is null before the first stop and after the last', () => {
    expect(progressAt(stops, 50)).toBeNull();
    expect(progressAt(stops, 401)).toBeNull();
  });
  it('stands at a station between arrival and departure', () => {
    expect(progressAt(stops, 120)).toBe(0);
    expect(progressAt(stops, 230)).toBe(1);
    expect(progressAt(stops, 400)).toBe(2);
  });
  it('is halfway at the middle of a run', () => {
    expect(progressAt(stops, 190)).toBeCloseTo(0.5);
  });
  it('treats a late train (past its predicted arrival) as standing at the next station', () => {
    expect(progressAt([['AAA', 0, 10], ['BBB', 50, 80], ['CCC', 200, 200]], 60)).toBe(1);
  });
});

describe('travelled', () => {
  it('starts slow, ends slow, and is continuous', () => {
    expect(travelled(0)).toBe(0);
    expect(travelled(1)).toBeCloseTo(1);
    expect(travelled(0.5)).toBeCloseTo(0.5);
    expect(travelled(0.1)).toBeLessThan(0.1);
    expect(travelled(0.9)).toBeGreaterThan(0.9);
    for (const u of [0.2, 0.8]) expect(travelled(u - 1e-6)).toBeCloseTo(travelled(u + 1e-6), 4);
  });
});

describe('ShownTrain', () => {
  const data = (s: Stop[]): TrainData => ({ id: 'T', line: 'red', dest: 'CCC', stops: s, prev: 'feed' });

  it('jumps into place the first time, then chases without going backward', () => {
    const t = new ShownTrain(data(stops));
    t.step(190, 0.016);
    expect(t.shown).toBeCloseTo(0.5);
    // The prediction slips: the timetable now puts it further back; it waits instead of reversing.
    t.update(data([['AAA', 100, 180], ['BBB', 260, 280], ['CCC', 420, 420]]));
    t.step(190, 0.016);
    expect(t.shown).toBeCloseTo(0.5);
  });

  it('keeps its place when the feed drops the stop it left', () => {
    const t = new ShownTrain(data(stops));
    t.step(190, 0.016);
    t.update(data(stops.slice(1)));
    expect(t.shown).toBeNull(); // the station it left isn't in the new list: placed afresh
    const u = new ShownTrain(data(stops));
    u.step(230, 0.016);
    u.update(data(stops.slice(1)));
    expect(u.shown).toBe(0);
  });
});
