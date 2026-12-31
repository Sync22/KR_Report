import json
import os
from pathlib import Path
import subprocess
import sys

HERE = Path(__file__).resolve().parent

def test_candidate_check_is_read_only(tmp_path):
    home = tmp_path / "proof"
    home.mkdir()
    (home / "shadow-watchlist.json").write_text('{"enabled":true,"session":"2000-01-01","symbols":["005930"]}')
    env = dict(os.environ, KR_PAPER_PROOF_DIR=str(home))
    before = sorted(home.iterdir())
    p = subprocess.run([sys.executable, "-B", str(HERE / "supervisor.py"), "--check"],
                       cwd=HERE, env=env, text=True, capture_output=True, timeout=5)
    # Actual unconfigured host must not arm even a read-only subprocess. Pure inspection is independently checked.
    assert p.returncode == 2, p.stderr
    from ming_admission import score
    report = score(home)
    assert report["host"] == "UNCONFIGURED_OPERATOR" and report["mode"] == "paper-only"
    assert report["admission"] == "WATCHLIST_REQUIRED"
    assert report["orders"] == "disabled"
    assert sorted(home.iterdir()) == before
