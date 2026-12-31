from datetime import datetime, timedelta, timezone
from supervisor import restart_reason

def test_running_is_not_progress_and_feed_block_never_restarts():
    at = datetime(2026, 12, 18, 10, tzinfo=timezone(timedelta(hours=9)))
    fresh = at - timedelta(seconds=2)
    stale = at - timedelta(seconds=181)
    assert restart_reason(at, stale, fresh, "running", False, False) == "CAPTURE_STALLED"
    assert restart_reason(at, fresh, stale, "running", False, False) == "RUNNER_STALLED"
    assert restart_reason(at, fresh, fresh, "paused", False, False) == "RUNNER_PAUSED"
    assert restart_reason(at, fresh, fresh, "running", True, False) == "SOURCE_HOLD"
    assert restart_reason(at, fresh, fresh, "running", False, False) is None
    assert restart_reason(at, stale, stale, "paused", False, True) is None


def test_supervisor_restarts_only_failed_capture_and_caps_restarts(tmp_path, monkeypatch):
    import json
    import supervisor as sup
    at = datetime(2026, 12, 18, 10, tzinfo=timezone(timedelta(hours=9)))
    session = {"open_at": at.replace(hour=9).isoformat(), "close_at": at.replace(hour=15, minute=30).isoformat()}
    launches, stopped = [], []
    class Child:
        pid = 1
        returncode = 1
        def poll(self):
            return 1
    def launch(name, *args, **kw):
        launches.append(name)
        return Child()
    monkeypatch.setattr(sup, "now", lambda: at)
    monkeypatch.setattr(sup, "ROOT", tmp_path)
    monkeypatch.setattr(sup, "listening", lambda _: False)
    monkeypatch.setattr(sup, "launch", launch)
    monkeypatch.setattr(sup, "stop_many", lambda processes: stopped.append(len(processes)))
    monkeypatch.setattr(sup.time, "sleep", lambda _: None)
    assert sup.run(session) == "RESTART_LIMIT"
    assert launches == ["capture.py"] * 3 and stopped == []
    status = json.loads((tmp_path / "supervised-2026-12-18" / "supervisor.json").read_text())
    assert (status["restarts"], status["reason"]) == (2, "CAPTURE_ROLE_ATTEMPTS_EXHAUSTED")
    assert status["roleAttempts"] == {"CAPTURE":3,"PAPER":0}
    assert sup.run(session) == "RESTART_LIMIT" and len(launches) == 3

def test_windows_venv_redirector_worker_pid_is_in_owned_tree():
    import os
    import subprocess
    import sys
    import supervisor as sup
    if os.name != "nt":
        return
    with subprocess.Popen([sys.executable, "-c", "import os,time;print(os.getpid(),flush=True);time.sleep(4)"],
                          stdout=subprocess.PIPE, text=True) as child:
        pid = int(child.stdout.readline())
        assert child.pid in sup.owned_worker_pids(child.pid)
        assert pid in sup.owned_worker_pids(child.pid)
        assert os.getpid() not in sup.owned_worker_pids(child.pid)

def test_capture_heartbeat_accepts_owned_child_not_other(tmp_path):
    import sqlite3
    import supervisor as sup
    db_file = tmp_path / 'feed.db'
    with sqlite3.connect(db_file) as db:
        db.executescript("CREATE TABLE monitoring(session TEXT,pid INTEGER,heartbeat TEXT);CREATE TABLE confirmed_bars(session TEXT,received TEXT);CREATE TABLE requests(session TEXT,status TEXT);")
        db.execute("INSERT INTO monitoring VALUES(?,?,?)", ("2026-12-18", 42, "2026-12-18T09:10:00+09:00"))
    assert sup.capture_state(db_file,"2026-12-18", {41,42})[0] is not None
    assert sup.capture_state(db_file,"2026-12-18", {41,43})[0] is None



def test_owner_repair_is_one_time_and_never_opens_source_hold(tmp_path):
    import supervisor as sup
    base={"session":"2026-12-18","state":"RESTART_LIMIT","reason":"CAPTURE_STALLED","restarts":2}
    assert sup.record_owner_repair(tmp_path, dict(base,state="SOURCE_HOLD"), "2026-12-18") is False
    assert sup.record_owner_repair(tmp_path, dict(base,reason="CHILD_EXITED"), "2026-12-18") is False
    assert sup.record_owner_repair(tmp_path, base, "2026-12-18") is True
    assert sup.record_owner_repair(tmp_path, base, "2026-12-18") is False


def test_ming_abort_if_signed_generation_switches_during_capture_wait(tmp_path, monkeypatch):
    import supervisor as sup
    at = datetime(2026, 12, 22, 10, tzinfo=timezone(timedelta(hours=9)))
    session = {"open_at": at.replace(hour=9).isoformat(), "close_at": at.replace(hour=15, minute=30).isoformat()}
    calls, stopped = [], []
    class Child:
        pid = 1
        returncode = 1
        def poll(self):
            return 1
    monkeypatch.setattr(sup, "ROOT", tmp_path)
    monkeypatch.setattr(sup, "now", lambda: at)
    monkeypatch.setattr(sup, "listening", lambda _: False)
    monkeypatch.setattr(sup, "launch", lambda name, *a, **k: (calls.append(name), Child())[1])
    monkeypatch.setattr(sup, "stop_many", lambda p: stopped.append(len(p)))
    evidence = iter(["pre-capture", "different-after-capture"])
    assert sup.run(session, proof_gate=lambda _: next(evidence)) == "SIGNED_QUOTE_HOLD"
    assert calls == ["capture.py"] and stopped == []  # child already exited; no paper attempt


def test_ming_restart_must_recheck_even_if_previous_generation_was_valid(tmp_path, monkeypatch):
    import supervisor as sup
    at = datetime(2026, 12, 22, 10, tzinfo=timezone(timedelta(hours=9)))
    session = {"open_at": at.replace(hour=9).isoformat(), "close_at": at.replace(hour=15, minute=30).isoformat()}
    calls, stopped = [], []
    class Child:
        def __init__(self, name):
            self.pid = 41 if name == "capture.py" else 42
            self.returncode = None if name == "capture.py" else 1
        def poll(self):
            return self.returncode
    def launch(name,*args,**kwargs):
        calls.append(name)
        if name == "capture.py":
            (tmp_path / "supervised-2026-12-22" / "forward.sqlite3").touch()
        return Child(name)
    monkeypatch.setattr(sup, "ROOT", tmp_path)
    monkeypatch.setattr(sup, "now", lambda: at)
    monkeypatch.setattr(sup, "listening", lambda _: False)
    monkeypatch.setattr(sup, "launch", launch)
    monkeypatch.setattr(sup,"owned_worker_pids",lambda pid:{pid})
    monkeypatch.setattr(sup,"capture_state",lambda *a,**k:(at,at,False))
    monkeypatch.setattr(sup, "stop_many", lambda p: stopped.append(len(p)))
    monkeypatch.setattr(sup.time, "sleep", lambda _: None)
    evidence = iter(["first", "first", None])
    assert sup.run(session, proof_gate=lambda _: next(evidence)) == "SIGNED_QUOTE_HOLD"
    assert calls == ["capture.py", "hypothetical.py"]
    assert 1 in stopped  # stop owned paper/collector separately; never launch without new proof


def test_ming_gate_requires_book_source_strictly_after_latest_ack(tmp_path, monkeypatch):
    import supervisor as sup
    at = datetime(2026, 12, 22, 10, tzinfo=timezone(timedelta(hours=9)))
    gen = "01234567-89ab-cdef-0123-456789abcdef"
    ack = at - timedelta(seconds=1)
    assert sup.MING_SYMBOLS == ()
    monkeypatch.setattr(sup,"MING_SYMBOLS",("005930",))
    proof = dict(admission="LOCAL_SIGNED_QUOTE_VERIFICATION_REQUIRED", generation=gen,
                 approvedSymbols=["005930"], ackAt=ack.isoformat(), session=at.date().isoformat())
    def reader(source):
        return lambda _: dict(state="active", session=at.date().isoformat(), generation=gen, openedAt=(at-timedelta(seconds=5)).isoformat(),
                              books=[dict(symbol="005930", state="fresh_collect_only", sourceAt=source.isoformat())])
    monkeypatch.setattr(sup, "score", lambda _: proof)
    monkeypatch.setattr(sup, "now", lambda: at)
    monkeypatch.setattr(sup.time, "sleep", lambda _: None)
    cutoff = at + timedelta(hours=1)
    assert sup.fresh_ming_generation(tmp_path, cutoff, reader(at-timedelta(seconds=3))) is None
    assert sup.fresh_ming_generation(tmp_path, cutoff, reader(ack)) is None
    assert sup.fresh_ming_generation(tmp_path, cutoff, reader(ack+timedelta(milliseconds=1))) == gen
