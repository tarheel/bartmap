"""Keeps what the trains did, for the time-lapse replay.

BART's feed only looks ahead: a stop disappears once a train has left it. The last prediction seen
for a stop is therefore the best record of when the train was there, so each poll's stop lists are
folded into one list per trip. One day (3 AM to 3 AM Pacific, when no trains run) is one small
gzipped JSON file:

  {"recorded": [[from, to], ...],      stretches of time with polls no more than GAP_SECONDS apart
   "trips": {trip id: {"line", "dest", "seen": time of the last poll that listed it, "stops": [...]}}}

Files are saved every SAVE_SECONDS and when the process stops. Two instances may write the same day
(during a deploy, say): a save only replaces the version it was built on, otherwise it merges first.
"""

from __future__ import annotations

import gzip
import json
import logging
import threading
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta
from pathlib import Path

from .static_gtfs import PACIFIC

log = logging.getLogger("bartmap.history")

SAVE_SECONDS = 300
GAP_SECONDS = 180


class Conflict(Exception):
    """The stored file isn't the version this save was built on."""


class DirStore:
    """Files in a folder, for local work."""

    def __init__(self, path: str):
        self.path = Path(path)
        self.path.mkdir(parents=True, exist_ok=True)

    def load(self, name: str) -> tuple[bytes | None, int]:
        p = self.path / name
        return (p.read_bytes(), p.stat().st_mtime_ns) if p.exists() else (None, 0)

    def save(self, name: str, data: bytes, version: int) -> int:
        p = self.path / name
        if (p.stat().st_mtime_ns if p.exists() else 0) != version:
            raise Conflict
        p.write_bytes(data)
        return p.stat().st_mtime_ns


class BucketStore:
    """Objects in a Cloud Storage bucket, as the service account Cloud Run runs this under."""

    API = "https://storage.googleapis.com"
    TOKEN_URL = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token"

    def __init__(self, bucket: str):
        self.bucket = bucket

    def _open(self, url: str, data: bytes | None = None):
        with urllib.request.urlopen(urllib.request.Request(self.TOKEN_URL, headers={"Metadata-Flavor": "Google"}), timeout=5) as r:
            token = json.load(r)["access_token"]
        headers = {"Authorization": f"Bearer {token}"}
        if data is not None:
            headers["Content-Type"] = "application/gzip"
        return urllib.request.urlopen(urllib.request.Request(url, data=data, headers=headers), timeout=8)

    def load(self, name: str) -> tuple[bytes | None, int]:
        try:
            with self._open(f"{self.API}/storage/v1/b/{self.bucket}/o/{urllib.parse.quote(name, safe='')}?alt=media") as r:
                return r.read(), int(r.headers["x-goog-generation"])
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None, 0
            raise

    def save(self, name: str, data: bytes, version: int) -> int:
        query = urllib.parse.urlencode({"uploadType": "media", "name": name, "ifGenerationMatch": version})
        try:
            with self._open(f"{self.API}/upload/storage/v1/b/{self.bucket}/o?{query}", data) as r:
                return int(json.load(r)["generation"])
        except urllib.error.HTTPError as e:
            if e.code == 412:
                raise Conflict from e
            raise


def join_stops(old: list, new: list) -> list:
    """The newer stop list, after the stops it has already dropped."""
    if not new:
        return old
    listed = {s[0] for s in new}
    return [s for s in old if s[0] not in listed and s[1] < new[0][1]] + new


def join_spans(spans: list) -> list:
    out: list = []
    for a, b in sorted(spans):
        if out and a - out[-1][1] <= GAP_SECONDS:
            out[-1] = [out[-1][0], max(b, out[-1][1])]
        else:
            out.append([a, b])
    return out


class Day:
    def __init__(self):
        self.recorded: list[list[int]] = []
        self.trips: dict[str, dict] = {}
        self.version = 0  # of the stored file this includes
        self.loaded = False
        self.dirty = False

    def add(self, trip_id: str, trip: dict):
        old = self.trips.get(trip_id)
        if old:
            first, last = sorted((old, trip), key=lambda t: t["seen"])
            trip = {**last, "stops": join_stops(first["stops"], last["stops"])}
        self.trips[trip_id] = trip

    def merge(self, data: bytes):
        body = json.loads(gzip.decompress(data))
        self.recorded = join_spans(self.recorded + body["recorded"])
        for trip_id, trip in body["trips"].items():
            self.add(trip_id, trip)

    def dump(self) -> bytes:
        return gzip.compress(json.dumps({"recorded": self.recorded, "trips": self.trips}, separators=(",", ":")).encode())


def day_name(now: float, back: int = 0) -> str:
    return f"{(datetime.fromtimestamp(now, PACIFIC) - timedelta(hours=3)).date() - timedelta(days=back)}.json.gz"


class History:
    def __init__(self, store: DirStore | BucketStore | None = None):
        self.store = store
        self.lock = threading.Lock()
        self.days: dict[str, Day] = {}
        self.saved_at: float | None = None

    def _pull(self, name: str, day: Day):
        data, version = self.store.load(name)
        if data:
            day.merge(data)
        day.version = version
        day.loaded = True

    def _prepare(self, now: float):
        """Have today and yesterday in memory, and nothing older."""
        names = [day_name(now), day_name(now, 1)]
        for name in names:
            day = self.days.setdefault(name, Day())
            if self.store and not day.loaded:
                try:
                    self._pull(name, day)
                except Exception:
                    log.exception("could not read %s; will try again", name)
        for name in [n for n in self.days if n not in names]:
            self._save(name)
            del self.days[name]

    def _save(self, name: str):
        day = self.days[name]
        if not self.store or not day.dirty:
            return
        try:
            try:
                day.version = self.store.save(name, day.dump(), day.version)
            except Conflict:
                self._pull(name, day)
                day.version = self.store.save(name, day.dump(), day.version)
            day.dirty = False
        except Exception:
            log.exception("could not save %s; will try again", name)

    def record(self, trains: list[dict], now: float):
        with self.lock:
            self._prepare(now)
            day = self.days[day_name(now)]
            day.recorded = join_spans(day.recorded + [[int(now), int(now)]])
            for t in trains:
                day.add(t["id"], {"line": t["line"], "dest": t["dest"], "seen": int(now), "stops": t["stops"]})
            day.dirty = True
            if self.saved_at is None:
                self.saved_at = now
            elif now - self.saved_at >= SAVE_SECONDS:
                self.saved_at = now
                for name in self.days:
                    self._save(name)

    def flush(self):
        with self.lock:
            for name in self.days:
                self._save(name)

    def window(self, start: float, end: float) -> dict:
        """What ran between two times: the recorded stretches, and trains in the shape /api/trains uses."""
        with self.lock:
            self._prepare(end)
            days = [self.days[n] for n in sorted(self.days)]
            spans = join_spans([s for d in days for s in d.recorded])
            trains = []
            for d in days:
                for trip_id, t in d.trips.items():
                    stops = clip(t["stops"], t["seen"], start, end)
                    if stops:
                        trains.append(
                            {"id": f"{trip_id}@{stops[0][1]}", "line": t["line"], "dest": t["dest"], "stops": stops, "prev": None}
                        )
        recorded = [[max(a, int(start)), min(b, int(end))] for a, b in spans if b >= start and a <= end]
        return {"from": int(start), "to": int(end), "recorded": recorded, "trains": trains}


def clip(stops: list, seen: int, start: float, end: float) -> list:
    """The stops a train made in a window, plus the one either side.

    Predictions for after the train was last listed never came true (or were never confirmed),
    so only the first of those is kept, for the hop the train was on.
    """
    end = min(end, seen)
    out: list = []
    for code, arr, dep in stops:
        if out:  # late corrections can overlap the stop before
            arr = max(arr, out[-1][2])
            dep = max(arr, dep)
        out.append([code, arr, dep])
        if arr > end:
            break
    while len(out) > 1 and out[1][1] <= start:
        out.pop(0)
    if not out or out[0][1] > end or out[-1][2] < start:
        return []
    return out
