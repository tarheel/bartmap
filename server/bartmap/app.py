"""The proxy: one small WSGI app.

GET /api/trains   trains with their stops (see realtime.py), cached for POLL_SECONDS so that BART
                  is asked at most once per interval however many people are watching.
GET /api/history  the last ?minutes= (15, 60 or 1440) of trains, as recorded (see history.py).
GET /api/record   polls and records, answering only "ok": for the once-a-minute timer that keeps
                  the recording going when nobody is watching (infra/history.sh).
GET /healthz      "ok" once the timetable is loaded.

Settings (environment variables):
  ALLOWED_ORIGINS  comma-separated pages allowed to call the API (CORS)
  GTFS_PATH        read the timetable from this zip instead of downloading it (for local work)
  POLL_SECONDS     how long one answer is reused (default 15)
  HISTORY_BUCKET   Cloud Storage bucket for the recording; or
  HISTORY_DIR      a folder for it (for local work). With neither, it lasts as long as the process.
"""

from __future__ import annotations

import atexit
import gzip
import json
import logging
import os
import threading
import time
import urllib.parse
import urllib.request
from datetime import date, datetime
from pathlib import Path

from google.transit import gtfs_realtime_pb2

from .history import BucketStore, DirStore, History
from .realtime import Tracker
from .static_gtfs import PACIFIC, STATIC_URL, StaticGtfs, calendar_end

log = logging.getLogger("bartmap")

TRIP_UPDATES_URL = "https://api.bart.gov/gtfsrt/tripupdate.aspx"
POLL_SECONDS = float(os.environ.get("POLL_SECONDS", "15"))
STATIC_REFRESH_SECONDS = 24 * 3600
ALLOWED_ORIGINS = {
    o.strip()
    for o in os.environ.get("ALLOWED_ORIGINS", "https://tarheel.github.io,http://localhost:5173,http://127.0.0.1:5173").split(",")
    if o.strip()
}
HISTORY_MINUTES = {"15", "60", "1440"}
USER_AGENT = "bartmap/0.1 (estimated train positions)"


def fetch(url: str, timeout: float = 20) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def history_store():
    if bucket := os.environ.get("HISTORY_BUCKET"):
        return BucketStore(bucket)
    if path := os.environ.get("HISTORY_DIR"):
        return DirStore(path)
    return None


class Service:
    def __init__(self):
        self.history = History(history_store())
        self.windows: dict[str, tuple[float, bytes]] = {}  # minutes -> (cached_at it was made from, gzipped answer)
        self.lock = threading.Lock()
        self.tracker: Tracker | None = None
        self.static_loaded_at = 0.0
        self.cached: bytes | None = None
        self.cached_at = 0.0

    def load_static(self):
        path = os.environ.get("GTFS_PATH")
        datas = []
        try:
            datas.append(open(path, "rb").read() if path else fetch(STATIC_URL, timeout=60))
        except Exception:
            log.exception("timetable download failed; using the copies in the image")
        datas += saved_timetables()
        if not datas:
            raise RuntimeError("no timetable")
        static = StaticGtfs(datas)
        old = self.tracker
        self.tracker = Tracker(static)
        if old:
            self.tracker.seen = old.seen
        self.static_loaded_at = time.time()
        log.info("timetable loaded: %d trips, service to %s", len(static.trips), static.feed_end)

    def trains_json(self) -> bytes:
        with self.lock:
            now = time.time()
            if self.cached and now - self.cached_at < POLL_SECONDS:
                return self.cached
            if self.tracker is None or now - self.static_loaded_at > STATIC_REFRESH_SECONDS:
                try:
                    self.load_static()
                except Exception:
                    if self.tracker is None:
                        raise
                    log.exception("timetable refresh failed; keeping the old one")
                    self.static_loaded_at = now - STATIC_REFRESH_SECONDS + 3600  # try again in an hour
            feed = gtfs_realtime_pb2.FeedMessage()
            error = None
            try:
                feed.ParseFromString(fetch(TRIP_UPDATES_URL))
            except Exception as e:
                log.exception("trip updates fetch failed")
                error = type(e).__name__
                if self.cached and now - self.cached_at < 120:
                    return self.cached
            trains = self.tracker.trains(feed, now) + self.tracker.scheduled(now)
            body = {"now": now, "feedTime": feed.header.timestamp or None, "trains": trains}
            if error:
                body["error"] = error
            else:
                self.history.record(trains, now)
            self.cached = json.dumps(body, separators=(",", ":")).encode()
            self.cached_at = now
            return self.cached

    def history_json(self, minutes: str) -> bytes:
        """Gzipped. Made at most once per poll."""
        self.trains_json()
        with self.lock:
            made_from, body = self.windows.get(minutes, (0.0, b""))
            if made_from != self.cached_at:
                window = self.history.window(self.cached_at - int(minutes) * 60, self.cached_at)
                body = gzip.compress(json.dumps(window, separators=(",", ":")).encode())
                self.windows[minutes] = (self.cached_at, body)
            return body


TIMETABLES = Path(__file__).parent / "timetables"


def saved_timetables(today: date | None = None) -> list[bytes]:
    """Timetables saved in the image (see .github/workflows/timetable.yml) that still run today or later.

    BART's download switches to the next season a few weeks before that season starts; these copies
    keep the current season's trips known until then.
    """
    today = today or datetime.now(PACIFIC).date()
    out = []
    for p in sorted(TIMETABLES.glob("*.zip")):
        data = p.read_bytes()
        if calendar_end(data) >= today.strftime("%Y%m%d"):
            out.append(data)
    return out


service = Service()
atexit.register(service.history.flush)


def application(environ, start_response):
    path = environ.get("PATH_INFO", "")
    method = environ.get("REQUEST_METHOD", "GET")
    origin = environ.get("HTTP_ORIGIN")
    headers = [("Vary", "Origin")]
    if origin and origin in ALLOWED_ORIGINS:
        headers += [("Access-Control-Allow-Origin", origin), ("Access-Control-Allow-Methods", "GET"), ("Access-Control-Max-Age", "86400")]

    if method == "OPTIONS":
        start_response("204 No Content", headers)
        return [b""]
    if path == "/healthz":
        ok = service.tracker is not None
        start_response("200 OK" if ok else "503 Service Unavailable", headers + [("Content-Type", "text/plain")])
        return [b"ok" if ok else b"loading"]
    if path == "/api/trains" and method == "GET":
        try:
            body = service.trains_json()
        except Exception:
            log.exception("no trains")
            start_response("502 Bad Gateway", headers + [("Content-Type", "application/json")])
            return [b'{"error":"upstream"}']
        start_response(
            "200 OK", headers + [("Content-Type", "application/json"), ("Cache-Control", f"public, max-age={int(POLL_SECONDS) // 2}")]
        )
        return [body]
    if path == "/api/record" and method == "GET":
        try:
            service.trains_json()
        except Exception:
            log.exception("nothing recorded")
            start_response("502 Bad Gateway", headers + [("Content-Type", "text/plain")])
            return [b"upstream"]
        start_response("200 OK", headers + [("Content-Type", "text/plain"), ("Cache-Control", "no-store")])
        return [b"ok"]
    if path == "/api/history" and method == "GET":
        minutes = urllib.parse.parse_qs(environ.get("QUERY_STRING", "")).get("minutes", ["15"])[0]
        if minutes not in HISTORY_MINUTES:
            start_response("400 Bad Request", headers + [("Content-Type", "application/json")])
            return [b'{"error":"minutes must be 15, 60 or 1440"}']
        try:
            body = service.history_json(minutes)
        except Exception:
            log.exception("no history")
            start_response("502 Bad Gateway", headers + [("Content-Type", "application/json")])
            return [b'{"error":"upstream"}']
        headers = [("Vary", "Origin, Accept-Encoding")] + headers[1:]
        headers += [("Content-Type", "application/json"), ("Cache-Control", "public, max-age=30")]
        if "gzip" in environ.get("HTTP_ACCEPT_ENCODING", ""):
            headers.append(("Content-Encoding", "gzip"))
        else:
            body = gzip.decompress(body)
        start_response("200 OK", headers)
        return [body]
    start_response("404 Not Found", headers + [("Content-Type", "text/plain")])
    return [b"not found"]


def main():
    """Local server: python -m bartmap.app [port]"""
    import sys
    from wsgiref.simple_server import make_server

    logging.basicConfig(level=logging.INFO)
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8080
    print(f"http://localhost:{port}/api/trains")
    make_server("", port, application).serve_forever()


if __name__ == "__main__":
    main()
