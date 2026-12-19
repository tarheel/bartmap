#!/usr/bin/env python3
"""Builds public/data/network.json, everything the page draws that doesn't move:

- stations: name, latitude/longitude, and a hand-made place on the schematic diagram
- segments: track between two neighboring stations, cut out of BART's shapes.txt, with the lines
  that run on it
- lines: colors and names
- land: the Bay Area coastline (OpenStreetMap land polygons at 100 m, from the geo-maps package;
  data (c) OpenStreetMap contributors, ODbL), clipped and smoothed

Run from the repo root (needs the server's environment for its GTFS reader):

    cd server && uv run python ../tools/build_network.py [path/to/google_transit.zip]

Without a path, it downloads BART's current static GTFS.
"""

from __future__ import annotations

import io
import json
import math
import os
import sys
import urllib.request
from itertools import pairwise
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "server"))

from bartmap.static_gtfs import STATIC_URL, StaticGtfs  # noqa: E402

LAND_URL = "https://registry.npmjs.org/@geo-maps/earth-lands-100m/-/earth-lands-100m-0.6.0.tgz"
CACHE = ROOT / "tools" / ".cache"
BBOX = (-122.75, 37.25, -121.55, 38.15)  # west, south, east, north

LINE_ORDER = ["red", "orange", "yellow", "green", "blue", "grey"]
LINE_NAMES = {"red": "Red", "orange": "Orange", "yellow": "Yellow", "green": "Green", "blue": "Blue", "grey": "Airport"}

# The schematic diagram: (x, y, label side) per station, in grid units (y grows downward).
# Label sides: r, l, t, b (right, left, top, bottom), the diagonals tr, tl, br, bl, and d: text slanted
# up and to the right, for stations along a horizontal stretch.
SCHEMATIC = {
    # Peninsula and San Francisco
    "MLBR": (0, 21.6, "l"),
    "SFIA": (1.6, 20.4, "r"),
    "SBRN": (0, 19.2, "l"),
    "SSAN": (0, 18.0, "l"),
    "COLM": (0, 16.8, "l"),
    "DALY": (0, 15.6, "l"),
    "BALB": (1.0, 14.6, "l"),
    "GLEN": (2.0, 13.6, "l"),
    "24TH": (3.0, 12.6, "l"),
    "16TH": (4.0, 11.6, "l"),
    "CIVC": (5.0, 10.6, "l"),
    "POWL": (6.0, 9.6, "l"),
    "MONT": (7.0, 8.6, "l"),
    "EMBR": (8.0, 7.6, "tl"),
    # Oakland
    "WOAK": (11.0, 7.6, "b"),
    "12TH": (12.4, 6.2, "r"),
    "19TH": (12.4, 5.0, "r"),
    "MCAR": (12.4, 3.8, "r"),
    # Richmond branch
    "ASHB": (11.4, 2.8, "l"),
    "DBRK": (10.4, 1.8, "l"),
    "NBRK": (9.4, 0.8, "l"),
    "PLZA": (8.4, -0.2, "l"),
    "DELN": (7.4, -1.2, "l"),
    "RICH": (6.4, -2.2, "l"),
    # Antioch branch
    "ROCK": (13.4, 2.8, "r"),
    "ORIN": (14.4, 1.8, "r"),
    "LAFY": (15.4, 0.8, "r"),
    "WCRK": (16.4, -0.2, "r"),
    "PHIL": (17.4, -1.2, "r"),
    "CONC": (18.4, -2.2, "r"),
    "NCON": (19.4, -3.2, "r"),
    "PITT": (20.4, -4.2, "d"),
    "PCTR": (21.8, -4.2, "d"),
    "ANTC": (23.2, -4.2, "d"),
    # East Bay south
    "LAKE": (12.4, 9.0, "r"),
    "FTVL": (13.4, 10.0, "r"),
    "COLS": (14.4, 11.0, "r"),
    "OAKL": (13.0, 12.6, "l"),
    "SANL": (15.4, 12.0, "r"),
    "BAYF": (16.4, 13.0, "bl"),
    # Dublin branch
    "CAST": (17.9, 13.0, "d"),
    "WDUB": (19.4, 13.0, "d"),
    "DUBL": (20.9, 13.0, "d"),
    # Berryessa branch
    "HAYW": (17.4, 14.2, "l"),
    "SHAY": (18.4, 15.2, "l"),
    "UCTY": (19.4, 16.2, "l"),
    "FRMT": (20.4, 17.2, "l"),
    "WARM": (21.4, 18.2, "l"),
    "MLPT": (22.4, 19.2, "l"),
    "BERY": (23.4, 20.2, "l"),
}

# Short names for the diagram, where BART's full names are long.
SHORT = {
    "12TH": "12th St",
    "19TH": "19th St",
    "16TH": "16th St",
    "24TH": "24th St",
    "CIVC": "Civic Center",
    "PHIL": "Pleasant Hill",
    "NCON": "North Concord",
    "PITT": "Pittsburg/Bay Pt",
    "WDUB": "West Dublin",
    "DUBL": "Dublin",
    "WARM": "Warm Springs",
    "BERY": "Berryessa",
    "SFIA": "SFO Airport",
    "OAKL": "OAK Airport",
    "PLZA": "El Cerrito Plaza",
    "DELN": "El Cerrito del Norte",
    "MONT": "Montgomery",
    "POWL": "Powell",
}


def fetch(url: str, cache_name: str | None = None) -> bytes:
    if cache_name:
        p = CACHE / cache_name
        if p.exists():
            return p.read_bytes()
    req = urllib.request.Request(url, headers={"User-Agent": "bartmap-build"})
    with urllib.request.urlopen(req, timeout=120) as r:
        data = r.read()
    if cache_name:
        CACHE.mkdir(exist_ok=True)
        (CACHE / cache_name).write_bytes(data)
    return data


# --- small geometry in a local flat projection (meters) ---
LAT0 = 37.8
KX = 111_320 * math.cos(math.radians(LAT0))
KY = 110_540


def to_xy(lat, lon):
    return (lon * KX, lat * KY)


def project(pt, line, start):
    """Nearest point on the polyline at or after vertex `start`: (segment index, t, distance)."""
    px, py = pt
    best = (start, 0.0, float("inf"))
    for i in range(start, len(line) - 1):
        (ax, ay), (bx, by) = line[i], line[i + 1]
        dx, dy = bx - ax, by - ay
        L2 = dx * dx + dy * dy
        t = 0.0 if L2 == 0 else max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / L2))
        d = math.hypot(ax + t * dx - px, ay + t * dy - py)
        if d < best[2]:
            best = (i, t, d)
    return best


def simplify(pts, tol):
    """Douglas-Peucker on (x, y) points."""
    if len(pts) < 3:
        return pts
    (ax, ay), (bx, by) = pts[0], pts[-1]
    dx, dy = bx - ax, by - ay
    L = math.hypot(dx, dy) or 1e-9
    idx, dmax = 0, 0.0
    for i in range(1, len(pts) - 1):
        d = abs((pts[i][0] - ax) * dy - (pts[i][1] - ay) * dx) / L
        if d > dmax:
            idx, dmax = i, d
    if dmax <= tol:
        return [pts[0], pts[-1]]
    return simplify(pts[: idx + 1], tol)[:-1] + simplify(pts[idx:], tol)


def build_segments(g: StaticGtfs):
    patterns: dict[tuple, int] = {}
    for t in g.trips.values():
        key = (g.routes[t.route_id].line, t.shape_id, tuple(s[0] for s in t.stops))
        patterns[key] = patterns.get(key, 0) + 1

    geoms: dict[tuple[str, str], list] = {}
    lines: dict[tuple[str, str], set] = {}
    shapes_xy = {sid: [to_xy(lat, lon) for lat, lon in pts] for sid, pts in g.shapes.items()}

    # Most-used patterns first, so the usual track wins.
    for (line, shape_id, codes), n in sorted(patterns.items(), key=lambda kv: -kv[1]):
        for a, b in pairwise(codes):
            key = tuple(sorted((a, b)))
            if n >= 5:
                lines.setdefault(key, set()).add(line)
        if shape_id not in shapes_xy:
            continue
        shp = shapes_xy[shape_id]
        cuts, i = [], 0
        for c in codes:
            st = g.stations[c]
            seg, t, d = project(to_xy(st.lat, st.lon), shp, i)
            cuts.append((seg, t, d))
            i = seg
        for (a, b), (ca, cb) in zip(pairwise(codes), pairwise(cuts), strict=True):
            key = tuple(sorted((a, b)))
            if key in geoms or ca[2] > 150 or cb[2] > 150:
                continue

            def at(c, shp=shp):
                (ax, ay), (bx, by) = shp[c[0]], shp[c[0] + 1]
                return (ax + c[1] * (bx - ax), ay + c[1] * (by - ay))

            sa, sb = g.stations[a], g.stations[b]
            pts = [to_xy(sa.lat, sa.lon), at(ca)] + shp[ca[0] + 1 : cb[0] + 1] + [at(cb), to_xy(sb.lat, sb.lon)]
            pts = simplify(pts, 4.0)
            if (a, b) != key:
                pts.reverse()
            geoms[key] = pts

    segments = {}
    for key, ls in sorted(lines.items()):
        a, b = key
        if key in geoms:
            pts = geoms[key]
        else:  # no shape covers it: a straight line
            sa, sb = g.stations[a], g.stations[b]
            pts = [to_xy(sa.lat, sa.lon), to_xy(sb.lat, sb.lon)]
        length = sum(math.hypot(x2 - x1, y2 - y1) for (x1, y1), (x2, y2) in pairwise(pts))
        segments[f"{a}~{b}"] = {
            "a": a,
            "b": b,
            "lines": [ln for ln in LINE_ORDER if ln in ls],
            "length": round(length),
            "geo": [[round(x / KX, 5), round(y / KY, 5)] for x, y in pts],
        }
    return segments


def build_land():
    """Land from OpenStreetMap (via the geo-maps package, 100 m resolution), clipped to the Bay Area."""
    import tarfile

    import shapely
    from shapely.geometry import Polygon
    from shapely.ops import unary_union
    from shapely.validation import make_valid

    tgz = fetch(LAND_URL, "earth-lands-100m.tgz")
    with tarfile.open(fileobj=io.BytesIO(tgz)) as tar:
        data = json.load(tar.extractfile("package/map.geo.json"))
    # Well past the stations, so no edge of the land shows when the window is wider than the network.
    x0, y0, x1, y1 = BBOX[0] - 1.0, BBOX[1] - 0.6, BBOX[2] + 1.0, BBOX[3] + 0.6
    parts = []
    for geom in data["geometries"]:
        for rings in geom["coordinates"] if geom["type"] == "MultiPolygon" else [geom["coordinates"]]:
            xs = [c[0] for c in rings[0]]
            ys = [c[1] for c in rings[0]]
            if max(xs) < x0 or min(xs) > x1 or max(ys) < y0 or min(ys) > y1:
                continue
            # Clip first: making the whole continent valid takes minutes.
            c = shapely.clip_by_rect(Polygon(rings[0], rings[1:]), x0, y0, x1, y1)
            if not c.is_empty:
                parts.append(make_valid(c))
    land = unary_union(parts).simplify(0.0003)
    polys = [g for g in getattr(land, "geoms", [land]) if g.geom_type == "Polygon"]

    def chaikin(ring, n=1):
        pts = list(ring)[:-1]
        for _ in range(n):
            out = []
            for i in range(len(pts)):
                (xa, ya), (xb, yb) = pts[i], pts[(i + 1) % len(pts)]
                out += [(0.75 * xa + 0.25 * xb, 0.75 * ya + 0.25 * yb), (0.25 * xa + 0.75 * xb, 0.25 * ya + 0.75 * yb)]
            pts = out
        return [[round(x, 4), round(y, 4)] for x, y in pts]

    out = []
    for p in polys:
        if p.area < 1e-5:
            continue
        out.append([chaikin(p.exterior.coords)] + [chaikin(h.coords) for h in p.interiors if Polygon(h).area > 4e-5])
    return out


def main():
    src = sys.argv[1] if len(sys.argv) > 1 else None
    g = StaticGtfs(open(src, "rb").read() if src else fetch(STATIC_URL))
    segments = build_segments(g)
    used = {s for seg in segments.values() for s in (seg["a"], seg["b"])}
    missing = used - SCHEMATIC.keys()
    if missing:
        sys.exit(f"stations missing from SCHEMATIC: {sorted(missing)}")
    stations = {}
    for code in sorted(used):
        st = g.stations[code]
        x, y, side = SCHEMATIC[code]
        stations[code] = {
            "name": st.name,
            "short": SHORT.get(code, st.name),
            "lat": round(st.lat, 5),
            "lon": round(st.lon, 5),
            "sx": x,
            "sy": y,
            "label": side,
        }
    colors = {}
    for r in g.routes.values():
        colors.setdefault(r.line, r.color)
    lines = {ln: {"name": LINE_NAMES.get(ln, ln.title()), "color": colors[ln]} for ln in LINE_ORDER if ln in colors}
    out = {"stations": stations, "segments": segments, "lines": lines, "land": build_land(), "bbox": BBOX}
    dest = ROOT / "public" / "data" / "network.json"
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(json.dumps(out, separators=(",", ":")))
    print(f"{dest.relative_to(ROOT)}: {len(stations)} stations, {len(segments)} segments, {os.path.getsize(dest) // 1024} KB")


if __name__ == "__main__":
    main()
