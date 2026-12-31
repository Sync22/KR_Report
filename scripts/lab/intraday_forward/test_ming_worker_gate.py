def test_ming_worker_paths_are_confined(tmp_path):
    import ming_admission as m
    root = tmp_path / "app"
    lane = root / "StockMonitor" / "KRReport-Intraday-Operator" / "supervised-2026-12-22"
    assert not m.worker_allowed("UNCONFIGURED_DEVELOPMENT", root, "2026-12-22", lane/"forward.sqlite3")
    assert not m.worker_allowed("UNCONFIGURED_OPERATOR", root, "2026-12-22", lane/"forward.sqlite3")
    assert m.worker_allowed("UNCONFIGURED_OPERATOR", root, "2026-12-22", lane/"forward.sqlite3", enabled=True)
    assert m.worker_allowed("UNCONFIGURED_OPERATOR", root, "2026-12-22", lane/"research", enabled=True, research=True)
    assert not m.worker_allowed("UNCONFIGURED_OPERATOR", root, "2026-12-22", tmp_path/"forward.sqlite3", enabled=True)
    assert not m.worker_allowed("UNCONFIGURED_OPERATOR", root, "2026-12-22", lane/"forward.sqlite3", enabled=True, research=True)

def test_ming_live_start_requires_signed_fresh_packet(monkeypatch):
    import ming_admission as m
    assert m.MING_SYMBOLS == ()
    monkeypatch.setattr(m,"MING_SYMBOLS",("005930",))
    assert not m.can_start({"admission":"WATCHLIST_REQUIRED"}, {"state":"active","freshSymbols":["005930"]})
    gen="11111111-2222-3333-4444-555555555555"
    receipt={"admission":"LOCAL_SIGNED_QUOTE_VERIFICATION_REQUIRED","generation":gen,"ackAt":"2026-12-22T13:00:01+09:00","approvedSymbols":["005930"],"session":"2026-12-22"}
    assert not m.can_start(receipt, {"state":"active","freshSymbols":[]})
    assert not m.can_start(receipt, {"state":"generation_changed","freshSymbols":["005930"]})
    assert m.can_start(receipt, {"session":"2026-12-22","coverage":{"state":"complete","expectedSymbols":1,"observedSymbols":1,"missingSymbols":[]},"state":"active","generation":gen,"openedAt":"2026-12-22T13:00:00+09:00","freshSymbols":["005930"]})
