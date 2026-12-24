"""BART's static GTFS, read into the few things the map needs.

Stations are the parent stations (four-letter codes like EMBR). Every stop list is reduced to
stations, and a station listed twice in a row (SFO, where Red and Yellow trains arrive, reverse
and leave) becomes one stop that arrives at the first time and leaves at the second.
"""

from __future__ import annotations

import csv
import io
import zipfile
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from itertools import pairwise
from zoneinfo import ZoneInfo

PACIFIC = ZoneInfo("America/Los_Angeles")
STATIC_URL = "https://www.bart.gov/dev/schedules/google_transit.zip"


@dataclass
class Station:
    code: str
    name: str
    lat: float
    lon: float


@dataclass
class Route:
    route_id: str
    line: str  # "yellow", "red", ...
    color: str  # "#FFFF33"
    realtime: bool


@dataclass
class Trip:
    trip_id: str
    route_id: str
    service_id: str
    shape_id: str
    headsign: str
    # (station code, arrival, departure) in seconds from the service day's start (can pass 24:00)
    stops: list[tuple[str, int, int]] = field(default_factory=list)


def parse_time(s: str) -> int:
    h, m, sec = (int(x) for x in s.split(":"))
    return h * 3600 + m * 60 + sec


def merge_repeats(stops):
    """Join a station listed twice in a row into one stop: first arrival, last departure."""
    out = []
    for code, arr, dep in stops:
        if out and out[-1][0] == code:
            out[-1] = (code, out[-1][1], dep)
        else:
            out.append((code, arr, dep))
    return out


def service_day_start(d: date) -> float:
    """GTFS times count from noon minus 12 hours, local time (right across daylight saving changes)."""
    noon = datetime(d.year, d.month, d.day, 12, tzinfo=PACIFIC)
    return noon.timestamp() - 12 * 3600


class StaticGtfs:
    """One or more timetables read together.

    BART publishes the next season's timetable a few weeks before it starts, and from then on its
    download holds only the new season. Reading the current season's copy alongside keeps today's
    trips known. Trip and service ids differ between seasons, so the two simply add up; stations
    and routes come from the last one read.
    """

    def __init__(self, data: bytes | list[bytes]):
        self.stations: dict[str, Station] = {}
        self.stop_station: dict[str, str] = {}
        self.routes: dict[str, Route] = {}
        self.trips: dict[str, Trip] = {}
        self.calendar: dict[str, dict] = {}
        self.calendar_dates: dict[tuple[str, str], str] = {}
        self.shapes: dict[str, list[tuple[float, float]]] = {}
        for d in data if isinstance(data, list) else [data]:
            self._add(d)
        self.feed_end = max((r["end_date"] for r in self.calendar.values()), default="")
        self._hop_times = None

    def _add(self, data: bytes):
        z = zipfile.ZipFile(io.BytesIO(data))

        def rows(name):
            if name not in z.namelist():
                return []
            with z.open(name) as f:
                return list(csv.DictReader(io.TextIOWrapper(f, "utf-8-sig")))

        stops = rows("stops.txt")
        for r in stops:
            if r.get("location_type") == "1":
                self.stations[r["stop_id"]] = Station(r["stop_id"], r["stop_name"], float(r["stop_lat"]), float(r["stop_lon"]))
        for r in stops:
            if r.get("location_type", "0") in ("", "0") and r.get("parent_station") in self.stations:
                self.stop_station[r["stop_id"]] = r["parent_station"]

        realtime = {r["route_id"]: r["realtime_enabled"] == "1" for r in rows("realtime_routes.txt")}
        for r in rows("routes.txt"):
            if r["route_type"] != "1":  # bus bridges are route_type 3
                continue
            line = r["route_short_name"].split("-")[0].lower()
            self.routes[r["route_id"]] = Route(r["route_id"], line, "#" + r["route_color"].upper(), realtime.get(r["route_id"], True))

        trips: dict[str, Trip] = {}
        for r in rows("trips.txt"):
            if r["route_id"] in self.routes:
                trips[r["trip_id"]] = Trip(r["trip_id"], r["route_id"], r["service_id"], r["shape_id"], r["trip_headsign"])
        raw: dict[str, list] = {}
        for r in rows("stop_times.txt"):
            if r["trip_id"] in trips and r["stop_id"] in self.stop_station:
                raw.setdefault(r["trip_id"], []).append(
                    (
                        int(r["stop_sequence"]),
                        self.stop_station[r["stop_id"]],
                        parse_time(r["arrival_time"]),
                        parse_time(r["departure_time"]),
                    )
                )
        for trip_id, lst in raw.items():
            lst.sort()
            trips[trip_id].stops = merge_repeats([(c, a, d) for _, c, a, d in lst])
        self.trips.update({k: t for k, t in trips.items() if len(t.stops) >= 2})

        self.calendar.update({r["service_id"]: r for r in rows("calendar.txt")})
        self.calendar_dates.update({(r["service_id"], r["date"]): r["exception_type"] for r in rows("calendar_dates.txt")})

        pts: dict[str, list] = {}
        for r in rows("shapes.txt"):
            pts.setdefault(r["shape_id"], []).append((int(r["shape_pt_sequence"]), float(r["shape_pt_lat"]), float(r["shape_pt_lon"])))
        for sid, lst in pts.items():
            lst.sort()
            self.shapes[sid] = [(lat, lon) for _, lat, lon in lst]

    def runs_on(self, service_id: str, d: date) -> bool:
        key = d.strftime("%Y%m%d")
        exc = self.calendar_dates.get((service_id, key))
        if exc == "1":
            return True
        if exc == "2":
            return False
        c = self.calendar.get(service_id)
        if not c or not (c["start_date"] <= key <= c["end_date"]):
            return False
        return c[("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")[d.weekday()]] == "1"

    def scheduled_trips(self, now: float, route_ids: set[str]):
        """Trips of the given routes running at `now`, with absolute times, from the timetable alone."""
        today = datetime.fromtimestamp(now, PACIFIC).date()
        out = []
        for d in (today - timedelta(days=1), today):
            base = service_day_start(d)
            for t in self.trips.values():
                if t.route_id not in route_ids:
                    continue
                first, last = base + t.stops[0][1], base + t.stops[-1][2]
                if first - 600 <= now <= last and self.runs_on(t.service_id, d):
                    out.append((t, [(c, base + a, base + dep) for c, a, dep in t.stops]))
        return out

    def hop_times(self) -> dict[tuple[str, str], int]:
        """Typical scheduled running time from one station to the next (median over all trips)."""
        if self._hop_times is None:
            samples: dict[tuple[str, str], list[int]] = {}
            for t in self.trips.values():
                for (a, _, dep), (b, arr, _) in pairwise(t.stops):
                    samples.setdefault((a, b), []).append(arr - dep)
            self._hop_times = {k: sorted(v)[len(v) // 2] for k, v in samples.items()}
        return self._hop_times


def calendar_end(data: bytes) -> str:
    """The last service date (YYYYMMDD) in a timetable zip."""
    z = zipfile.ZipFile(io.BytesIO(data))
    with z.open("calendar.txt") as f:
        return max((r["end_date"] for r in csv.DictReader(io.TextIOWrapper(f, "utf-8-sig"))), default="")
