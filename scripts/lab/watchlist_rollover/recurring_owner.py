"""Prepare only approved date-bound owner policy and launch existing supervisor.
No auth, network calls, HOLD clearing or subprocess beyond scheduled paper."""
import datetime as dt,hashlib,json,os,pathlib,subprocess,sys,uuid
from session_authority import current_plan,at,KST,PROOF_DIR,verified
from rollover import protected_path,load,replace_win,SYMBOLS
D=pathlib.Path(__file__).resolve().parent
TEMPLATE=D/'owner-policy-template.json'
PIN=''  # Public package has no authorized policy template.
OLD_DATE='2026-12-30'
def raw_template(day):
    t=TEMPLATE.read_bytes()
    if hashlib.sha256(t).hexdigest().upper()!=PIN or t.count(OLD_DATE.encode())!=1:raise ValueError('OWNER_TEMPLATE_PIN')
    return t.replace(OLD_DATE.encode(),day.encode())
def prepare(root,proof,now,replace=replace_win):
    day=proof['session'];opened=at(proof['openAt'])
    if not opened-dt.timedelta(minutes=2)<=now<at(proof['paperEndAt']):return 'OUTSIDE_OWNER_WINDOW'
    protected_path(root)
    _,watch=load(root/'shadow-watchlist.json')
    if watch!={'enabled':True,'session':day,'symbols':SYMBOLS}:return 'WATCHLIST_REQUIRED'
    if os.path.lexists(root/'shadow-ws-unverified-close.hold'):return 'UNVERIFIED_CLOSE_HOLD'
    slot=root/'shadow-ws-slot.json'
    if slot.exists():
        _,v=load(slot)
        if v.get('session')==day and type(v.get('existingConnections')) is int and v['existingConnections']>=2:return 'SLOT_CONFLICT'
    dst=root/'shadow-ws-owner-policy.json';fresh=raw_template(day);old=None
    if dst.exists():
        old,obj=load(dst);d=obj.get('session')
        if old==fresh:return 'OWNER_POLICY_VERIFIED'
        known=d==proof['previousTradingDay'] or d in ('2026-12-23','2026-12-24','2026-12-28','2026-12-29','2026-12-30')
        if isinstance(d,str) and d<day and not known:
            try:known=verified(PROOF_DIR/(d+'.json'),d)['state']=='VERIFIED_TRADING_DAY'
            except (OSError,ValueError):known=False
        if not known or d>=day or old!=raw_template(d):return 'PREVIOUS_OWNER_UNVERIFIED'
    tmp=root/('.policy-'+uuid.uuid4().hex+'.tmp')
    try:
        with tmp.open('xb') as f:f.write(fresh);f.flush();os.fsync(f.fileno())
        if os.path.lexists(root/'shadow-ws-unverified-close.hold'):return 'UNVERIFIED_CLOSE_HOLD'
        if old is None:
            if dst.exists():return 'OWNER_CAS_CONFLICT'
            tmp.rename(dst)
        else:
            if load(dst)[0]!=old:return 'OWNER_CAS_CONFLICT'
            backup=root/('shadow-ws-owner-before-'+day+'-'+uuid.uuid4().hex+'.json')
            replace(dst,tmp,backup)
            if load(backup)[0]!=old:raise RuntimeError('OWNER_BACKUP_MISMATCH')
        if load(dst)[0]!=fresh:raise RuntimeError('OWNER_CAS_VERIFY')
        return 'OWNER_POLICY_VERIFIED'
    finally:
        tmp.unlink(missing_ok=True)
def main():
    if os.environ.get('COMPUTERNAME','').upper()!='UNCONFIGURED_OPERATOR' or sys.argv[1:] not in (['PreparePolicy'],['ScheduledPaper']):return 2
    now=dt.datetime.now(KST);p=current_plan(now)
    if p is None:return 0
    root=pathlib.Path(os.environ['LOCALAPPDATA'])/'StockMonitor'/'PaperRelay'
    first=at(p['wsStartAt'])+dt.timedelta(seconds=10)
    if sys.argv[1]=='ScheduledPaper' and not first<=now<at(p['paperEndAt']):return 0
    if sys.argv[1]=='PreparePolicy' and not at(p['openAt'])-dt.timedelta(minutes=2)<=now<at(p['openAt']):return 0
    lock=root/'recurring-owner-policy.lock'
    try:
        fd=os.open(lock,os.O_CREAT|os.O_EXCL|os.O_RDWR|os.O_TEMPORARY)
    except FileExistsError:return 2
    try:
        try:state=prepare(root,p,now)
        except (OSError,ValueError,RuntimeError,KeyError):state='OWNER_POLICY_PREFLIGHT_FAILED'
    finally:os.close(fd)
    print(state)
    if sys.argv[1]=='PreparePolicy':return 0 if state=='OWNER_POLICY_VERIFIED' else 3
    # Scheduled capture is independent and read-only; supervisor MUST check
    # live signed six-symbol admission before it could launch paper.
    code=pathlib.Path(os.environ['LOCALAPPDATA'])/'StockMonitor'/'OperatorPaper-PolicyCandidate'/'python'/'ming_paper_hidden_launcher.py'
    env=os.environ.copy();env['KR_PAPER_ROLLING_AUTHORITY']='1'
    # The live process lock spans the child. The on-disk slot survives an owner restart.
    try:
        active=os.open(root/'paper-supervisor.running',os.O_CREAT|os.O_EXCL|os.O_RDWR|os.O_TEMPORARY)
    except FileExistsError:
        print('SUPERVISOR_ALREADY_RUNNING')
        return 0
    try:
        interval=dt.timedelta(minutes=5)
        slot=first+((now-first)//interval)*interval
        dispatch=dt.datetime.now(KST)
        if not now<=dispatch<min(slot+interval,at(p['paperEndAt'])) or current_plan(dispatch)!=p:
            return 3
        claim=root/('paper-dispatch-'+slot.strftime('%Y%m%d-%H%M%S')+'.claim')
        try:
            with claim.open('x',encoding='utf8') as out:
                json.dump(dict(session=p['session'],slot=slot.isoformat(),reservedAt=dispatch.isoformat(),
                               proofSha256=p['proofSha256'],state='RESERVED_BEFORE_LAUNCH'),out)
                out.flush();os.fsync(out.fileno())
        except FileExistsError:
            print('PAPER_SLOT_ALREADY_CLAIMED')
            return 0
        return subprocess.run([sys.executable,'-B',str(code),'--scheduled-paper'],stdin=subprocess.DEVNULL,env=env,creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0)).returncode
    finally:
        os.close(active)
if __name__=='__main__':
    try:sys.exit(main())
    except (OSError,ValueError,RuntimeError,KeyError):print('OWNER_POLICY_PREFLIGHT_FAILED');sys.exit(2)
