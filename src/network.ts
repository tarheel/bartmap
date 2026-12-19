/** The still parts of the map, from public/data/network.json (built by tools/build_network.py). */

export type LineId = string;

export interface Station {
  name: string;
  short: string;
  lat: number;
  lon: number;
  /** Place on the schematic diagram, in grid units. */
  sx: number;
  sy: number;
  label: 'r' | 'l' | 't' | 'b' | 'tr' | 'tl' | 'br' | 'bl' | 'd';
}

export interface Segment {
  a: string;
  b: string;
  lines: LineId[];
  /** Track length in meters. */
  length: number;
  /** [lon, lat] points from a to b. */
  geo: [number, number][];
}

export interface Network {
  stations: Record<string, Station>;
  segments: Record<string, Segment>;
  lines: Record<LineId, { name: string; color: string }>;
  /** Polygons (outer ring, then holes) of [lon, lat]. */
  land: [number, number][][][];
  bbox: [number, number, number, number];
}

/** The segment between two stations, and whether it runs b to a when going from `from` to `to`. */
export function findSegment(net: Network, from: string, to: string): { key: string; seg: Segment; reversed: boolean } | null {
  const k1 = `${from}~${to}`;
  if (net.segments[k1]) return { key: k1, seg: net.segments[k1], reversed: false };
  const k2 = `${to}~${from}`;
  if (net.segments[k2]) return { key: k2, seg: net.segments[k2], reversed: true };
  return null;
}

export async function loadNetwork(url: string): Promise<Network> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`network ${r.status}`);
  return r.json();
}
