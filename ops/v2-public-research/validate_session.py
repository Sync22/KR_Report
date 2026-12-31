import argparse,datetime as dt
from calendar_guard import Calendar,date_exact,KST
p=argparse.ArgumentParser();p.add_argument("--date",required=True);p.add_argument("--calendar",required=True);p.add_argument("--calendar-sha256",required=True);a=p.parse_args()
c=Calendar(a.calendar,a.calendar_sha256);opens,_=c.load();day=date_exact(a.date)
now=dt.datetime.now(KST)
if day not in opens or now<max(opens[day][1],dt.datetime.combine(day,dt.time(20,5),KST)):raise SystemExit(2)