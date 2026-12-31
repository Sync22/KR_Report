"""Use fixed legacy hours only for legacy explicitly date-bound tasks/tests.
Recurring production workers read immutable same-day proof before import."""
import os,datetime as dt
from session_authority import current_plan,at,KST
ROLLING=os.getenv("KR_PAPER_ROLLING_AUTHORITY")=="1"
PLAN=current_plan(dt.datetime.now(KST)) if ROLLING else None
if ROLLING and PLAN is None:raise ValueError("NO_VERIFIED_TRADING_DAY")
def clock(field,default):
    return at(PLAN[field]).strftime("%H%M%S") if PLAN else default
REGULAR_OPEN=clock("openAt","090000")
REGULAR_CLOSE=clock("closeAt","153000")
MARKET_START=clock("wsStartAt","090100")
MARKET_END=clock("paperEndAt","152000")
