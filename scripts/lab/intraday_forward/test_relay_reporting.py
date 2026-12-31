from contextlib import closing
from datetime import timedelta
import json
import sqlite3

import pytest

from capture import iso
from engine import dt, intent
import hypothetical
import supervisor as sup
import test_hypothetical as fixtures

AT, DAY = fixtures.AT, fixtures.DAY


def test_quote_coverage_detects_midday_gap_despite_recovery_and_checks_edges(monkeypatch):
    assert hypothetical.SYMBOLS == ()
    monkeypatch.setattr(hypothetical,"SYMBOLS",("005930","000660"))
    measure = getattr(hypothetical, "quote_coverage", None)
    assert callable(measure), "verified timestamps must inform close coverage"
    opened = dt(f"{DAY}T09:00:00+09:00")
    end = opened + timedelta(seconds=90)
    with closing(sqlite3.connect(":memory:")) as db:
        db.executescript(hypothetical.EVIDENCE_SCHEMA)
        def add(second, symbol):
            when = iso(opened + timedelta(seconds=second))
            db.execute("INSERT INTO ticks VALUES (?,?,?,?,?,?,?,?,?,?)",
                       (fixtures.GENERATION, symbol, when, when, when, 10, 1, 11, 1, "unknown"))
        for sec in (0, 20, 70, 90):
            add(sec, "005930")
            add(sec, "000660")
        partial = measure(db, opened, end)
        assert {k:partial[k] for k in ("state","maxGapSeconds","thresholdSeconds","lastVerifiedBookAt")} == {"state": "incomplete", "maxGapSeconds": 50.0,
                           "thresholdSeconds": 30, "lastVerifiedBookAt": iso(opened+timedelta(seconds=70))}
        assert partial["observedSymbols"] == 0 and len(partial["bySymbol"]) == 2
        add(45, "005930")
        assert measure(db, opened, end)["state"] == "incomplete"
        add(45, "000660")
        assert measure(db, opened, end)["state"] == "observed"
        trailing = measure(db, opened, end + timedelta(seconds=31))
        assert trailing["state"] == "incomplete" and trailing["maxGapSeconds"] == 31.0
        assert measure(db, end + timedelta(seconds=1), end + timedelta(seconds=32))["state"] == "unverified"


def test_outage_expirations_not_counted_as_ordinary_unfilled():
    case = fixtures.HypotheticalBookTest()
    case.setUp()
    try:
        ledger = case.ledger
        rows = [("expired", "no_active_generation"), ("session_closed", "no_fresh_signed_book"),
                ("generation_invalidated", "generation_changed"), ("expired", "price_limit")]
        with ledger:
            for status, reason in rows:
                rowid = intent(ledger, DAY, "005930", "SELL", AT, None, "fixture", 10000, 1)
                ledger.execute("UPDATE intents SET status=?,book_reason=? WHERE id=?", (status, reason, rowid))
        stats = hypothetical.state_for(ledger, DAY, "smoke")["metrics"]
        assert stats["unfilled"] == 1
        assert stats["dataBlocked"] == 3
        assert stats["signals"] == 4 and stats["fills"] == 0
        assert ledger.execute("SELECT COUNT(*) FROM intents").fetchone()[0] == 4
    finally:
        case.doCleanups()


@pytest.mark.parametrize("coverage, expected", [
    ({"state": "incomplete"}, "CLOSED_RELAY_UNVERIFIED"),
    (None, "CLOSED_RELAY_UNVERIFIED"),
    ({"state": "observed"}, "CLOSED"),
])
def test_supervisor_close_requires_observed_relay_coverage(tmp_path, monkeypatch, coverage, expected):
    started = AT.replace(year=2026, month=12, day=18, hour=15, minute=19)
    cutoff = started.replace(minute=20, second=0, microsecond=0)
    session = {"open_at": started.replace(hour=9, minute=0, second=0, microsecond=0).isoformat(),
               "close_at": cutoff.replace(minute=30).isoformat()}
    day = started.date().isoformat()
    lane = tmp_path / ("supervised-" + day)
    directory = lane / "research"
    directory.mkdir(parents=True)
    (lane / "forward.sqlite3").touch()
    snapshot = {"session": day, "state": "closed", "pid": 99, "generated": iso(cutoff),
                "relay": {"state": "session_closed", "coverage": coverage}}
    if coverage and coverage["state"] == "observed":
        import assessment as a
        monkeypatch.setattr(a,"MING_SYMBOLS",("005930",))
        start=a.market_clock(day,a.OVERLAP_START); end=a.market_clock(day,a.MARKET_END)
        expected_bars=int((end-start-timedelta(seconds=a.FRESH_SECONDS)).total_seconds()//60)
        decision_limit=int((a.market_clock(day,a.CUTOFF)-start).total_seconds())
        evaluations=min(expected_bars,(decision_limit-a.FRESH_SECONDS)//60)
        quote={"state":"observed","observedSymbols":1,"thresholdSeconds":a.GAP_SECONDS,"from":iso(start),"through":iso(end),
               "bySymbol":{"005930":{"state":"observed","count":int((end-start).total_seconds()//a.GAP_SECONDS)+1,"gapCount":0,"maxGapSeconds":a.GAP_SECONDS,"firstVerifiedBookAt":iso(start),"lastVerifiedBookAt":iso(end-timedelta(seconds=1))}}}
        minute={"state":"observed","session":day,"observedSymbols":1,"expectedBarsPerSymbol":expected_bars,"openedAt":iso(start),"closedAt":iso(end),"checkedAt":iso(end),"bySymbol":{"005930":{"state":"observed","count":expected_bars,"missingBars":0,"invalidBars":0}}}
        stats={"state":"NO_SIGNAL","accountStatus":"ended","openPositions":0,"adapterErrors":0,"invalidFills":0,"missingEvaluations":0,"signals":0,"fills":0,"pending":0,"dataBlocked":0,"unfilled":0,"evaluatedBars":evaluations,"expectedEvaluations":evaluations,"bySymbol":{"005930":{"expected":evaluations,"evaluated":evaluations,"missing":0,"warmup":0,"filtered":0,"adapterErrors":0}}}
        receipt={"schemaVersion":2,"mode":a.MODE,"session":day,"pid":99,"state":"closed","generated":iso(end),"formalPaperFillsFromThisLane":0,"approvedSymbols":["005930"],"quoteCoverage":quote,"minuteCoverage":minute,"strategies":{name:stats for name in a.STRATEGIES},"accountRecovery":{name:{"state":"OPEN","failures":0,"due":True,"updatedAt":iso(end),"nextRetryAt":None} for name in a.RESEARCH_ARMS},"result":"CLOSED"}
        assert a.checked_result(receipt,day,99,end,closed=True) == "CLOSED"
        snapshot["assessment"]=receipt
        (directory/"assessment.json").write_text(json.dumps(receipt),encoding="utf-8")
    for name in ("live-status.json", "close.json"):
        (directory / name).write_text(json.dumps(snapshot), encoding="utf-8")
    class Child:
        pid = 99
        returncode = None
        def poll(self):
            return None
    times = iter((started, cutoff - timedelta(seconds=1), cutoff - timedelta(seconds=1), cutoff, cutoff, cutoff))
    monkeypatch.setattr(sup, "now", lambda: next(times, cutoff))
    monkeypatch.setattr(sup, "ROOT", tmp_path)
    monkeypatch.setattr(sup, "listening", lambda _: False)
    monkeypatch.setattr(sup, "launch", lambda *args, **kwargs: Child())
    monkeypatch.setattr(sup, "owned_worker_pids", lambda _: {99})
    monkeypatch.setattr(sup, "capture_state", lambda *_: (None, None, False))
    monkeypatch.setattr(sup, "stop_many", lambda _: None)
    assert sup.run(session) == expected
    assert json.loads((lane / "supervisor.json").read_text())["state"] == expected


def test_public_unarmed_empty_quote_scope_is_unverified_not_exception():
    assert hypothetical.SYMBOLS == ()
    start=dt(f"{DAY}T09:00:00+09:00")
    with closing(sqlite3.connect(":memory:")) as db:
        db.executescript(hypothetical.EVIDENCE_SCHEMA)
        result=hypothetical.quote_coverage(db,start,start+timedelta(minutes=1))
    assert result["state"] == "unverified"
    assert result["maxGapSeconds"]==0 and result["observedSymbols"]==0
    assert result["bySymbol"] == {} and result["lastVerifiedBookAt"] is None
