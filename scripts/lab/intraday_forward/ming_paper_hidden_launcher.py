"""Hidden launcher for the MING paper-only supervisor; no auth or provider clients."""
import argparse
import os
from pathlib import Path
import socket
import subprocess

PY = Path(r"__UNCONFIGURED_PYTHON__")
DIR = Path(__file__).resolve().parent

def main():
    a = argparse.ArgumentParser()
    actions = a.add_mutually_exclusive_group(required=True)
    actions.add_argument("--check",action="store_true")
    actions.add_argument("--scheduled-paper",action="store_true")
    opts = a.parse_args()
    if socket.gethostname().upper()!="UNCONFIGURED_OPERATOR" or not PY.is_file():
        return 2
    argv=[str(PY),"-B",str(DIR/"supervisor.py"),
          "--check" if opts.check else "--ming-live-paper"]
    without_console=getattr(subprocess,"CREATE_NO_WINDOW",0)
    if opts.check:
        return subprocess.run(argv,cwd=DIR,stdin=subprocess.DEVNULL,
                              creationflags=without_console,check=False).returncode
    root=Path(os.environ["LOCALAPPDATA"])/"StockMonitor"/"KRReport-Intraday-Operator"
    root.mkdir(parents=True,exist_ok=True)
    with (root/"supervisor-schedule.log").open("ab") as result:
        return subprocess.run(argv,cwd=DIR,stdin=subprocess.DEVNULL,stdout=result,
                              stderr=result,creationflags=without_console,check=False).returncode

if __name__=="__main__":
    raise SystemExit(main())
