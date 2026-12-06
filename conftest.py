"""Keep project pytest runs and their subprocesses away from operator state."""
from __future__ import annotations

import os
from pathlib import Path

import pytest


def pytest_sessionstart(session: pytest.Session) -> None:
    # pytest's tmpdir plugin has already allocated the factory for this session.
    workspace = session.config._tmp_path_factory.getbasetemp()
    environment = pytest.MonkeyPatch()
    session.config.add_cleanup(environment.undo)
    for key in tuple(os.environ):
        if key == "STOCK_MONITOR_TEST_DIAGNOSTICS":
            continue
        if key.startswith("STOCK_MONITOR_") or key in {"KRX_ID", "KRX_PW"}:
            environment.delenv(key, raising=False)
    environment.setenv("STOCK_MONITOR_TEST_WORKSPACE", str(workspace.resolve()))
    # Child CLI invocations must import this checkout, including with a venv
    # that still has a different checkout installed in editable mode.
    environment.setenv("PYTHONPATH", str(Path(__file__).resolve().parent / "src"), prepend=os.pathsep)


@pytest.fixture(autouse=True)
def replay_confirmed_source_fixtures_in_test_workspace(request, monkeypatch) -> None:
    if request.node.get_closest_marker("confirmed_source_fixture") is not None:
        # The forensic cases intentionally reproduce the original fixture rows.
        # The database path guard still applies, including for marked tests.
        monkeypatch.setattr("stock_monitor.db.repository.is_confirmed_fixture_report", lambda report: False)
        monkeypatch.setattr("stock_monitor.db.repository.is_confirmed_fixture_market_snapshot", lambda snapshot: False)
