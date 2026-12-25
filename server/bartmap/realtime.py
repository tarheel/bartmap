"""Turns BART's GTFS-RT trip updates into trains the browser can place.

Each train comes out as a short list of stops (station, arrival, departure, in Unix seconds) whose
first entry is the stop it most recently left. The feed drops a stop once a train leaves it, so
that previous stop is recovered: first from what this process saw on an earlier poll, otherwise
from the timetable (keeping the scheduled running time to the next stop), otherwise, for trips the
timetable doesn't know (the Antioch / Pittsburg Center shuttles), from the station graph.
"""

from __future__ import annotations

import time

from google.transit import gtfs_realtime_pb2

from .static_gtfs import StaticGtfs, merge_repeats

MEMORY_SECONDS = 3 * 3600


class Tracker:
    def __init__(self, static: StaticGtfs):
        self.static = static
        self.seen: dict[str, tuple[float, dict[str, tuple[int, int]]]] = {}  # trip -> (last seen, station -> (arr, dep))
        self._graph = None

    def graph(self) -> dict[str, set[str]]:
        if self._graph is None:
            g: dict[str, set[str]] = {}
            for a, b in self.static.hop_times():
                g.setdefault(a, set()).add(b)
                g.setdefault(b, set()).add(a)
            self._graph = g
        return self._graph

    def guess_line(self, stations: list[str]) -> str | None:
        """For a trip the timetable doesn't know: the line whose trips most often visit all its stations."""
        want = set(stations)
        counts: dict[str, int] = {}
        for t in self.static.trips.values():
            if want <= {s[0] for s in t.stops}:
                line = self.static.routes[t.route_id].line
                counts[line] = counts.get(line, 0) + 1
        return max(counts, key=counts.get) if counts else None

    def trains(self, feed: gtfs_realtime_pb2.FeedMessage, now: float | None = None) -> list[dict]:
        now = time.time() if now is None else now
        out = []
        for ent in feed.entity:
            if not ent.HasField("trip_update"):
                continue
            tu = ent.trip_update
            trip_id = tu.trip.trip_id
            stops = []
            for s in tu.stop_time_update:
                code = self.static.stop_station.get(s.stop_id)
                if code is None:
                    continue
                arr = s.arrival.time if s.HasField("arrival") and s.arrival.time else None
                dep = s.departure.time if s.HasField("departure") and s.departure.time else None
                arr = arr or dep
                dep = dep or arr
                if arr is None:
                    continue
                stops.append((code, int(arr), int(max(arr, dep))))
            stops = merge_repeats(stops)
            if not stops or stops[-1][2] < now - 60:
                continue
            train = self._train(trip_id, stops, now)
            if train:
                out.append(train)
        self._forget(now)
        return out

    def _train(self, trip_id: str, stops: list[tuple[str, int, int]], now: float) -> dict | None:
        trip = self.static.trips.get(trip_id)
        memory = self.seen.get(trip_id, (now, {}))[1]
        for code, arr, dep in stops:
            memory[code] = (arr, dep)
        self.seen[trip_id] = (now, memory)

        first = stops[0][0]
        prev = None
        source = "feed"
        if trip:
            codes = [s[0] for s in trip.stops]
            line = self.static.routes[trip.route_id].line
            if first in codes and codes.index(first) > 0:
                i = codes.index(first)
                p_code = codes[i - 1]
                if p_code in memory:
                    prev = (p_code, *memory[p_code])
                    source = "seen"
                else:
                    run = trip.stops[i][1] - trip.stops[i - 1][2]
                    dwell = trip.stops[i - 1][2] - trip.stops[i - 1][1]
                    dep = stops[0][1] - run
                    prev = (p_code, dep - dwell, dep)
                    source = "timetable"
            dest = trip.stops[-1][0]
        else:
            # Every station it has listed, not just those still ahead: several lines share the last ones.
            line = self.guess_line(list(memory)) or self.guess_line([s[0] for s in stops])
            dest = stops[-1][0]
            after = stops[1][0] if len(stops) > 1 else None
            options = self.graph().get(first, set()) - {s[0] for s in stops} - {after}
            remembered = [c for c in options if c in memory]
            if remembered:
                prev = (remembered[0], *memory[remembered[0]])
                source = "seen"
            elif len(options) == 1:
                p_code = options.pop()
                run = self.static.hop_times().get((p_code, first), 120)
                prev = (p_code, stops[0][1] - run, stops[0][1] - run)
                source = "graph"
        if line is None:
            return None
        all_stops = ([prev] if prev else []) + stops
        return {
            "id": trip_id,
            "line": line,
            "dest": dest,
            "stops": [[c, a, d] for c, a, d in all_stops],
            "prev": source if prev else None,
        }

    def scheduled(self, now: float) -> list[dict]:
        """Trains on lines the feed doesn't cover (the Oakland Airport connector), from the timetable."""
        route_ids = {r.route_id for r in self.static.routes.values() if not r.realtime}
        out = []
        for trip, stops in self.static.scheduled_trips(now, route_ids):
            out.append(
                {
                    "id": "sched-" + trip.trip_id,
                    "line": self.static.routes[trip.route_id].line,
                    "dest": stops[-1][0],
                    "stops": [[c, int(a), int(d)] for c, a, d in stops],
                    "prev": "timetable",
                }
            )
        return out

    def _forget(self, now: float):
        for k in [k for k, (t, _) in self.seen.items() if now - t > MEMORY_SECONDS]:
            del self.seen[k]
