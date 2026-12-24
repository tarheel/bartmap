#!/usr/bin/env python3
"""Saves BART's current timetable into server/bartmap/timetables/ if it isn't there yet, and
deletes saved ones whose service has ended. Run weekly by .github/workflows/timetable.yml.

Why: a few weeks before a new season starts, BART's download switches to the new season only.
The proxy reads the saved copies alongside the download, so the season still running stays known.
Prints "changed" when it added or removed a file.
"""

import csv
import io
import sys
import urllib.request
import zipfile
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

URL = "https://www.bart.gov/dev/schedules/google_transit.zip"
DIR = Path(__file__).resolve().parent.parent / "server" / "bartmap" / "timetables"


def span(data: bytes) -> tuple[str, str]:
    with zipfile.ZipFile(io.BytesIO(data)).open("calendar.txt") as f:
        rows = list(csv.DictReader(io.TextIOWrapper(f, "utf-8-sig")))
    return min(r["start_date"] for r in rows), max(r["end_date"] for r in rows)


def main():
    src = sys.argv[1] if len(sys.argv) > 1 else None
    if src:
        data = Path(src).read_bytes()
    else:
        req = urllib.request.Request(URL, headers={"User-Agent": "bartmap-timetable"})
        with urllib.request.urlopen(req, timeout=120) as r:
            data = r.read()
    today = datetime.now(ZoneInfo("America/Los_Angeles")).strftime("%Y%m%d")
    DIR.mkdir(parents=True, exist_ok=True)
    changed = False
    start, end = span(data)
    name = DIR / f"bart-{start[:4]}-{start[4:6]}-{start[6:]}.zip"
    if end >= today and (not name.exists() or name.read_bytes() != data):
        name.write_bytes(data)
        print(f"saved {name.name} ({start} to {end})")
        changed = True
    for p in sorted(DIR.glob("*.zip")):
        if span(p.read_bytes())[1] < today:
            p.unlink()
            print(f"removed {p.name} (ended)")
            changed = True
    if changed:
        print("changed")


if __name__ == "__main__":
    main()
