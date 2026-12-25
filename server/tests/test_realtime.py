"""The proxy's tracker on a tiny made-up timetable and feed."""

import io
import zipfile

from google.transit import gtfs_realtime_pb2

from bartmap.realtime import Tracker
from bartmap.static_gtfs import StaticGtfs, merge_repeats

STOPS = """stop_id,stop_name,stop_lat,stop_lon,location_type,parent_station
AAA,Alpha,37.0,-122.0,1,
BBB,Beta,37.1,-122.0,1,
CCC,Gamma,37.2,-122.0,1,
DDD,Delta,37.3,-122.0,1,
A-1,Alpha,37.0,-122.0,0,AAA
B-1,Beta,37.1,-122.0,0,BBB
C-1,Gamma,37.2,-122.0,0,CCC
C-2,Gamma,37.2,-122.0,0,CCC
D-1,Delta,37.3,-122.0,0,DDD
"""
ROUTES = """route_id,route_short_name,route_long_name,route_type,route_color
1,Yellow-S,Alpha to Delta,1,FFFF33
9,BridgeA,Bus,3,000000
"""
TRIPS = """route_id,service_id,trip_id,trip_headsign,shape_id
1,WK,T1,Delta,S1
"""
STOP_TIMES = """trip_id,arrival_time,departure_time,stop_id,stop_sequence
T1,08:00:00,08:01:00,A-1,0
T1,08:05:00,08:05:30,B-1,1
T1,08:10:00,08:10:00,C-1,2
T1,08:11:00,08:12:00,C-2,3
T1,08:20:00,08:20:00,D-1,4
"""


def make_zip(trips: str = TRIPS, stop_times: str = STOP_TIMES) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("stops.txt", STOPS)
        z.writestr("routes.txt", ROUTES)
        z.writestr("trips.txt", trips)
        z.writestr("stop_times.txt", stop_times)
        z.writestr("shapes.txt", "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\nS1,37.0,-122.0,1\nS1,37.3,-122.0,2\n")
    return buf.getvalue()


def feed(trip_id, stops):
    f = gtfs_realtime_pb2.FeedMessage()
    f.header.gtfs_realtime_version = "2.0"
    e = f.entity.add()
    e.id = trip_id
    e.trip_update.trip.trip_id = trip_id
    for stop_id, arr, dep in stops:
        s = e.trip_update.stop_time_update.add()
        s.stop_id = stop_id
        s.arrival.time = arr
        s.departure.time = dep
    return f


def test_static_reads_stations_and_merges_repeats():
    g = StaticGtfs(make_zip())
    assert set(g.stations) == {"AAA", "BBB", "CCC", "DDD"}
    t = g.trips["T1"]
    # Gamma is listed twice in a row (like SFO): one stop, first arrival, last departure.
    assert [s[0] for s in t.stops] == ["AAA", "BBB", "CCC", "DDD"]
    assert t.stops[2] == ("CCC", 8 * 3600 + 600, 8 * 3600 + 720)
    assert g.routes["1"].line == "yellow"
    assert "9" not in g.routes  # bus bridges left out


def test_merge_repeats():
    assert merge_repeats([("A", 1, 2), ("A", 3, 4), ("B", 5, 6)]) == [("A", 1, 4), ("B", 5, 6)]


def test_previous_stop_from_timetable_keeps_running_time():
    tr = Tracker(StaticGtfs(make_zip()))
    now = 1_000_000
    # Beta already dropped from the feed; next is Gamma, two minutes late.
    trains = tr.trains(feed("T1", [("C-1", now + 60, now + 60), ("C-2", now + 120, now + 180), ("D-1", now + 600, now + 600)]), now)
    assert len(trains) == 1
    t = trains[0]
    assert t["line"] == "yellow" and t["dest"] == "DDD" and t["prev"] == "timetable"
    codes = [s[0] for s in t["stops"]]
    assert codes == ["BBB", "CCC", "DDD"]
    # Scheduled Beta departure to Gamma arrival is 4.5 minutes, so it left 270 s before Gamma's predicted arrival.
    assert t["stops"][0][2] == now + 60 - 270
    assert t["stops"][1] == ["CCC", now + 60, now + 180]


def test_previous_stop_remembered_from_earlier_poll():
    tr = Tracker(StaticGtfs(make_zip()))
    now = 1_000_000
    tr.trains(feed("T1", [("B-1", now - 30, now + 10), ("C-1", now + 200, now + 260), ("D-1", now + 700, now + 700)]), now - 40)
    trains = tr.trains(feed("T1", [("C-1", now + 200, now + 260), ("D-1", now + 700, now + 700)]), now + 20)
    assert trains[0]["prev"] == "seen"
    assert trains[0]["stops"][0] == ["BBB", now - 30, now + 10]


def test_unknown_trip_uses_station_graph():
    tr = Tracker(StaticGtfs(make_zip()))
    now = 1_000_000
    # A shuttle the timetable doesn't know, Gamma then Delta: it came from Beta (Gamma's only other neighbor).
    trains = tr.trains(feed("X9", [("C-1", now + 60, now + 90), ("D-1", now + 500, now + 500)]), now)
    t = trains[0]
    assert t["prev"] == "graph" and t["stops"][0][0] == "BBB" and t["line"] == "yellow"


def test_finished_trips_are_dropped():
    tr = Tracker(StaticGtfs(make_zip()))
    now = 1_000_000
    assert tr.trains(feed("T1", [("D-1", now - 600, now - 600)]), now) == []


def test_two_timetables_add_up():
    other = make_zip(TRIPS.replace("WK,T1", "WK2,T2"), STOP_TIMES.replace("T1,", "T2,"))
    g = StaticGtfs([make_zip(), other])
    assert set(g.trips) == {"T1", "T2"}
    assert [s[0] for s in g.trips["T2"].stops] == ["AAA", "BBB", "CCC", "DDD"]


def test_unknown_trip_never_takes_a_later_stop_as_previous():
    tr = Tracker(StaticGtfs(make_zip()))
    now = 1_000_000
    # Gamma then Beta: Gamma's other neighbor is Delta, not Beta (which is still ahead).
    trains = tr.trains(feed("X8", [("C-1", now + 60, now + 90), ("B-1", now + 500, now + 500)]), now)
    assert trains[0]["stops"][0][0] == "DDD"


def test_unknown_trip_keeps_its_line_when_only_shared_stations_are_left():
    # Three yellow trips Gamma to Delta and one blue Alpha to Delta: Gamma and Delta alone look yellow.
    src = zipfile.ZipFile(io.BytesIO(make_zip()))
    files = {n: src.read(n).decode() for n in src.namelist()}
    files["routes.txt"] = ROUTES + "2,Blue-S,Alpha to Delta,1,0099CC\n"
    files["trips.txt"] = TRIPS.replace("1,WK,T1", "2,WK,T1") + "".join(f"1,WK,Y{i},Delta,S1\n" for i in range(3))
    files["stop_times.txt"] = STOP_TIMES + "".join(f"Y{i},09:00:00,09:00:00,C-1,0\nY{i},09:10:00,09:10:00,D-1,1\n" for i in range(3))
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for name, text in files.items():
            z.writestr(name, text)
    tr = Tracker(StaticGtfs(buf.getvalue()))
    now = 1_000_000
    ahead = [("B-1", now + 60, now + 90), ("C-1", now + 300, now + 330), ("D-1", now + 900, now + 900)]
    assert tr.trains(feed("X9", ahead), now)[0]["line"] == "blue"
    assert tr.trains(feed("X9", ahead[1:]), now + 120)[0]["line"] == "blue"
