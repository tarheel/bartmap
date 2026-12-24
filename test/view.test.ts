import { describe, expect, it } from 'vitest';
import { along, View } from '../src/view';
import type { Network } from '../src/network';

const net: Network = {
  stations: {
    AAA: { name: 'A', short: 'A', lat: 37.7, lon: -122.4, label: 'r' },
    BBB: { name: 'B', short: 'B', lat: 37.9, lon: -122.2, label: 'r' },
  },
  segments: { 'AAA~BBB': { a: 'AAA', b: 'BBB', lines: ['red'], length: 1, geo: [[-122.4, 37.7], [-122.2, 37.9]] } },
  lines: { red: { name: 'Red', color: '#f00' } },
  land: [],
  bbox: [-123, 37, -121, 38],
};

describe('along', () => {
  it('goes by length, not by point count', () => {
    const pts: [number, number][] = [[0, 0], [1, 0], [2, 0], [10, 0]];
    expect(along(pts, 0.5).p[0]).toBeCloseTo(5);
    expect(along(pts, 0).p[0]).toBe(0);
    expect(along(pts, 1).p[0]).toBeCloseTo(10);
  });
});

describe('View zoom', () => {
  it('glides to the target and keeps the anchor point still', () => {
    const v = new View(net);
    v.resize(800, 600);
    const anchor: [number, number] = [300, 200];
    const before = v.toMercator(anchor);
    v.zoomToward(anchor, 8);
    for (let i = 0; i < 120; i++) v.step(1 / 60);
    expect(v.zoom).toBeCloseTo(8, 3);
    const after = v.toMercator(anchor);
    expect(after[0]).toBeCloseTo(before[0], 6);
    expect(after[1]).toBeCloseTo(before[1], 6);
  });
  it('stays within its limits', () => {
    const v = new View(net);
    v.resize(800, 600);
    v.zoomToward([400, 300], 1e6);
    expect(v.targetZoom).toBe(90);
    v.zoomToward([400, 300], 1e-9);
    expect(v.targetZoom).toBe(1);
  });
});

describe('View key', () => {
  it('changes when only the padding does (the replay bar opening), so the still map is redrawn', () => {
    const v = new View(net);
    v.resize(800, 600, { t: 70, r: 60, b: 24, l: 64 });
    const before = v.key;
    v.resize(800, 600, { t: 70, r: 60, b: 180, l: 64 });
    expect(v.key).not.toBe(before);
    v.resize(800, 600, { t: 70, r: 60, b: 24, l: 64 });
    expect(v.key).toBe(before);
  });
});
