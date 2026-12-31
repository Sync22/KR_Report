"""One explicit local operator invocation; no HTTP server or automatic fetch."""
import argparse,json,datetime as dt,pathlib
from calendar_guard import Calendar,KST,date_exact,safe_path
from public_collect_sidecar import App,code_ok,MAX_CALLS
from authority import runtime_root,HERE
def main():
    p=argparse.ArgumentParser()
    p.add_argument("--date",required=True);p.add_argument("--symbol",required=True)
    p.add_argument("--calendar",type=pathlib.Path,default=HERE/"rolling-calendar-seed.json")
    p.add_argument("--calendar-sha256",required=True)
    p.add_argument("--execute-approved",action="store_true");a=p.parse_args()
    root,m=runtime_root();date_exact(a.date)
    minimum=date_exact(m["first_collection_session"])
    if date_exact(a.date)<minimum or not code_ok(a.symbol):raise ValueError("out of release scope")
    c=Calendar(a.calendar,a.calendar_sha256);b=c.basis(dt.datetime.now(KST))
    if b["date"]!=a.date:raise ValueError("not latest verified completed session")
    app=App(root/"data"/"v2-public-claims",root/"data"/"v2-public-observations"/"incremental",c,enable_public_fetch=a.execute_approved)
    if not a.execute_approved:
        print(json.dumps({"state":"DRY_RUN_NO_PROVIDER","date":a.date,"symbol":a.symbol,"basis":b["date"],"new_fetch_allowed":b["new_fetch_allowed"],"max_day_calls":MAX_CALLS,"existing_claims":app.claims(a.date),"provider_calls":0}));return
    status,receipt=app.process({"symbol":a.symbol,"date":a.date,"user_click":True})
    print(json.dumps(receipt,ensure_ascii=False))
    if status!=200:raise SystemExit(2)
if __name__=="__main__":
    try:main()
    except (ValueError,OSError,KeyError) as e:print(json.dumps({"state":"REJECTED","reason":str(e),"provider_calls":0},ensure_ascii=False));raise SystemExit(2)