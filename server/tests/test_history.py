"""The recording: what is kept of each poll, how it is stored, and what a replay gets back."""

import pytest

from bartmap.history import SAVE_SECONDS, Conflict, DirStore, History, day_name

NOW = 1_798_000_000  # 2026-12-22, 8:26 PM Pacific


def train(*stops, id="T1"):
    return {"id": id, "line": "red", "dest": "DDD", "stops": [list(s) for s in stops], "prev": "feed"}


def stops_of(window):
    return [[s[0] for s in t["stops"]] for t in window["trains"]]


def test_dropped_stops_are_kept_with_their_last_prediction():
    h = History()
    h.record([train(("AAA", NOW, NOW + 10), ("BBB", NOW + 100, NOW + 110), ("CCC", NOW + 200, NOW + 210))], NOW)
    h.record([train(("BBB", NOW + 130, NOW + 140), ("CCC", NOW + 230, NOW + 240))], NOW + 60)
    h.record([train(("CCC", NOW + 250, NOW + 260))], NOW + 180)
    w = h.window(NOW, NOW + 180)
    assert w["recorded"] == [[NOW, NOW + 180]]
    assert w["trains"][0]["stops"] == [["AAA", NOW, NOW + 10], ["BBB", NOW + 130, NOW + 140], ["CCC", NOW + 250, NOW + 260]]


def test_predictions_past_the_last_sighting_are_not_replayed():
    h = History()
    h.record([train(("AAA", NOW, NOW + 10), ("BBB", NOW + 100, NOW + 110), ("CCC", NOW + 200, NOW + 210))], NOW + 20)
    h.record([], NOW + 80)  # canceled
    h.record([], NOW + 240)
    assert stops_of(h.window(NOW, NOW + 240)) == [["AAA", "BBB"]]


def test_window_leaves_out_what_is_outside_it():
    h = History()
    whole = train(("AAA", NOW, NOW + 10), ("BBB", NOW + 100, NOW + 110), ("CCC", NOW + 200, NOW + 210), ("DDD", NOW + 300, NOW + 310))
    h.record([whole, train(("AAA", NOW - 500, NOW - 490), id="old"), train(("AAA", NOW + 900, NOW + 910), id="later")], NOW + 250)
    assert stops_of(h.window(NOW + 150, NOW + 250)) == [["BBB", "CCC", "DDD"]]


def test_a_pause_in_recording_shows_as_a_gap():
    h = History()
    for t in (0, 60, 120, 1000, 1060):
        h.record([], NOW + t)
    assert h.window(NOW, NOW + 1060)["recorded"] == [[NOW, NOW + 120], [NOW + 1000, NOW + 1060]]


def test_survives_a_restart(tmp_path):
    h = History(DirStore(tmp_path))
    h.record([train(("AAA", NOW, NOW + 10), ("BBB", NOW + 100, NOW + 110))], NOW)
    h.flush()
    h = History(DirStore(tmp_path))
    h.record([train(("BBB", NOW + 120, NOW + 125))], NOW + 60)
    assert stops_of(h.window(NOW, NOW + 60)) == [["AAA", "BBB"]]


def test_saves_every_few_minutes(tmp_path):
    h = History(DirStore(tmp_path))
    h.record([], NOW)
    assert not list(tmp_path.iterdir())
    h.record([], NOW + SAVE_SECONDS)
    assert [p.name for p in tmp_path.iterdir()] == [day_name(NOW)]


def test_two_writers_merge(tmp_path):
    a, b = History(DirStore(tmp_path)), History(DirStore(tmp_path))
    a.record([train(("AAA", NOW, NOW + 10), id="A")], NOW)
    b.record([train(("AAA", NOW, NOW + 10), id="B")], NOW)
    a.flush()
    b.flush()
    c = History(DirStore(tmp_path))
    assert {t["id"][0] for t in c.window(NOW, NOW + 60)["trains"]} == {"A", "B"}


def test_yesterday_is_included_and_older_days_leave_memory(tmp_path):
    h = History(DirStore(tmp_path))
    day = 86400
    for d in range(3):
        h.record([train(("AAA", NOW + d * day, NOW + d * day + 10))], NOW + d * day)
    assert len(h.days) == 2
    assert len(list(tmp_path.iterdir())) == 3  # the day that left memory was saved too
    assert len(h.window(NOW + day, NOW + 2 * day)["trains"]) == 2


def test_storage_trouble_does_not_stop_recording():
    class Broken:
        def load(self, name):
            raise OSError

        def save(self, name, data, version):
            raise OSError

    h = History(Broken())
    h.record([train(("AAA", NOW, NOW + 10))], NOW)
    h.record([train(("AAA", NOW, NOW + 10))], NOW + SAVE_SECONDS)
    assert len(h.window(NOW, NOW + 60)["trains"]) == 1


def test_store_refuses_to_replace_a_version_it_did_not_see(tmp_path):
    s = DirStore(tmp_path)
    s.save("x", b"1", 0)
    with pytest.raises(Conflict):
        s.save("x", b"2", 0)
