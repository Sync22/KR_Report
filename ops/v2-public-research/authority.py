"""Explicit operator publication authority; no provider or writes on import."""
import hashlib,json,os,pathlib,re
from calendar_guard import safe_path
HERE=pathlib.Path(__file__).resolve().parent
def runtime_root():
    # Install only at <project>/ops/v2-public-research.
    if HERE.name!="v2-public-research" or HERE.parent.name!="ops":raise ValueError("not an installed release")
    root=safe_path(HERE.parent.parent);d=root/"data"/"v2-public-observations"
    marker=safe_path(d/"publication-authority.json");pin=safe_path(d/"publication-authority.sha256").read_text("ascii").strip()
    raw=marker.read_bytes()
    if len(raw)>1024 or not re.fullmatch("[a-f0-9]{64}",pin) or hashlib.sha256(raw).hexdigest()!=pin:raise ValueError("publication marker mismatch")
    m=json.loads(raw)
    if m.get("schema")!=1 or m.get("scope")!="KR_REPORT_V2_PUBLISHED_OBSERVATIONS_ONLY" or not m.get("machine") or m["machine"]!=os.environ.get("COMPUTERNAME") or m.get("formal") is not False or m.get("fill_eligible") is not False or m.get("provider_calls")!=0:raise ValueError("publication not armed")
    return root,m