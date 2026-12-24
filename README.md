# Bay Trains

BART trains moving around the Bay in (nearly) real time, on a drawn map or satellite photos. Zoom in close to watch a train creep along its track; tap a train to see where it's going, and Follow to ride along with it; tap a line's color to show just that line; tap the target button to see where you are. Colors follow the time of day, with headlights at night.

It's a fun thing to watch, not a trip planner. BART publishes no train positions, so every position is an estimate from its real-time arrival predictions.

## Run it locally

Needs Node 22+, Python 3.13 and [uv](https://docs.astral.sh/uv/).

```sh
npm install
(cd server && uv sync && uv run python -m bartmap.app)   # the proxy, at http://localhost:8080/api/trains
npm run dev                                                # the page, at http://localhost:5173 (sends /api to the proxy)
npm test                                                   # page logic
(cd server && uv run pytest)                               # proxy logic
npm run build                                              # typecheck and build into dist/
```

`?dark=0` or `?dark=1` on the page fixes day or night colors.

## How it works

| Part | What it does |
|---|---|
| `server/` | A small Python proxy (no framework). Every 15 s at most it fetches BART's GTFS-RT trip updates, joins them to the timetable (downloaded at start and once a day) and answers `GET /api/trains` with each train's stops and times. BART's feed has no CORS headers, so the browser can't read it directly. |
| `tools/build_network.py` | Builds `public/data/network.json`: stations, the track between each pair of neighboring stations (cut from BART's `shapes.txt`), and the coastline. Run it again when BART's timetable changes shape (new stations or lines). |
| `tools/save_timetable.py` | Run weekly by a workflow: saves each season's timetable into `server/bartmap/timetables/`, so the proxy still knows the current season after BART's download has moved on to the next one (it does that a few weeks early). |
| `src/` | The page: plain TypeScript and a 2D canvas, no framework. |

How a train is placed:

1. The feed lists, for each trip, the stops still ahead with predicted arrival and departure times. It drops a stop once the train leaves it, so the proxy adds that stop back: from what it saw on an earlier poll, else from the timetable (keeping the scheduled running time to the next stop), else, for the Antioch shuttles the timetable doesn't know, from the station graph.
2. The page finds the two stops the train is between at this moment and moves it along the track between them, speeding up out of a station and slowing into the next one.
3. When a new prediction moves a train back, it waits rather than reverse; when it moves it ahead, it hurries.

The Oakland Airport connector isn't in BART's real-time feed, so those cars run from the timetable.

## Replay

The Replay button plays back the last 15 minutes, hour or 24 hours. BART publishes no history, so the proxy keeps its own (`server/bartmap/history.py`): each poll's predictions are folded into one stop list per trip, where the last prediction before a stop drops out of the feed stands as the time the train was there. A day is one gzipped file of roughly 100 KB. `GET /api/history?minutes=15|60|1440` serves it.

The recording needs a Cloud Storage bucket and a Cloud Scheduler job that polls every minute, set up by `server/infra/history.sh`. Without them the proxy remembers only what it saw since it started, while someone was watching. For local work, set `HISTORY_DIR` to a folder.

## Known limits

- Positions are estimates. A train held between stations creeps on, then waits near the next station until the predictions catch up.
- The proxy downloads BART's timetable each day and also reads the seasons saved in `server/bartmap/timetables/`, so nothing needs doing at a timetable change unless BART changes its lines.
- Up to the first poll after the proxy starts, trains already between stations are placed from the timetable alone.

## Hosting

The same setup as marblemoose: the page on GitHub Pages, the proxy on Cloud Run in the same Google Cloud project, deployed by GitHub Actions without key files.

1. In Cloud Shell: `bash server/infra/bootstrap.sh tarheel-apps <owner>/<repo>`.
2. In the repo's Settings, Pages: source "GitHub Actions".
3. In Settings, Secrets and variables, Actions, Variables: `DEPLOY_PROXY` = `1`.
4. For the replay, in Cloud Shell: `bash server/infra/history.sh tarheel-apps`.

The page finds the proxy at the address in `.env.production` (a repository variable `API_URL` overrides it).

The proxy runs one instance at a time and scales to zero when nobody is watching; the first visit after a quiet spell waits a few seconds while it downloads the timetable. With the recording on, the timer keeps it awake.

## Data and credits

- Train data: BART's GTFS and GTFS-RT feeds, under BART's developer license. This site is not affiliated with or endorsed by BART and uses no BART logos.
- Coastline: © OpenStreetMap contributors (ODbL), via the [geo-maps](https://github.com/simonepri/geo-maps) land polygons.
- Satellite view: USGS The National Map orthoimagery (public domain).
- Your location is read in your browser only when you tap the target button, and never sent anywhere.
