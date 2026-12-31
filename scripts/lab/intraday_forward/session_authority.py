"""Daily verified KRX proof; exclusively local, no provider or credential access."""
import datetime as dt,hashlib,json,os,pathlib,sys,tempfile,stat
from calendar_core import KST,canonical,day,at,session_plan,extend_calendar,read_receipts,read_final_receipts,merge_receipts,unique,CalendarUnverified,load_calendar_receipts
HOME=pathlib.Path(r'__UNCONFIGURED_DATA_ROOT__')
DIR=pathlib.Path(__file__).resolve().parent
PROOF_DIR=HOME/'toss-calendar'/'verified-KRX'
APPROVAL=''
SEED_PIN='0000000000000000000000000000000000000000000000000000000000000000'
def sha(value):return hashlib.sha256(canonical(value)).hexdigest()
def verified(p,expected):
    if not APPROVAL or not SEED_PIN or set(SEED_PIN)=={"0"}: raise CalendarUnverified("PUBLIC_UNARMED_AUTHORITY")
    if not p.is_file() or p.is_symlink() or p.resolve()!=p or getattr(p.lstat(),'st_file_attributes',0)&0x400 or p.stat().st_size>256*1024:raise CalendarUnverified('PROOF_PATH')
    obj=json.loads(p.read_text(encoding='utf-8-sig'),object_pairs_hook=unique)
    payload={k:v for k,v in obj.items() if k!='proofSha256'}
    if set(payload)!={'schema','source','session','state','openAt','closeAt','wsStartAt','paperEndAt','checkedAt','seedSha256','evidence','approvalRef','previousTradingDay'} or obj.get('proofSha256')!=sha(payload) or obj.get('schema')!=1 or obj.get('source')!='KR_TRADING_CALENDAR_V2' or obj.get('session')!=expected or obj.get('approvalRef')!=APPROVAL:
        raise CalendarUnverified('PROOF_INVALID')
    if day(obj['previousTradingDay'])>=day(expected):raise CalendarUnverified('PROOF_PREDECESSOR')
    ev=obj.get('evidence')
    if not isinstance(ev,list) or len(ev)>16 or any(not isinstance(x,dict) or set(x)!={'date','sha256'} or day(x['date'])>day(expected) or not isinstance(x['sha256'],str) or len(x['sha256'])!=64 or any(c not in '0123456789abcdef' for c in x['sha256'].lower()) for x in ev):raise CalendarUnverified('PROOF_EVIDENCE')
    if obj['seedSha256']!=SEED_PIN or at(obj['checkedAt']).date()!=day(expected):raise CalendarUnverified('PROOF_DATE')
    if not ev:
        # An empty receipt set proves a schedule only within the exact installed seed.
        seed_file=pathlib.Path(os.environ['LOCALAPPDATA'])/'StockMonitor/RecurringKRTradingDay-v1/rolling-calendar-seed.json'
        if not seed_file.is_file() or seed_file.resolve()!=seed_file or seed_file.stat().st_size>262144:
            raise CalendarUnverified('SEED_PATH')
        raw=seed_file.read_bytes()
        if hashlib.sha256(raw).hexdigest()!=SEED_PIN:raise CalendarUnverified('SEED_PIN')
        schedule=calculate(json.loads(raw,object_pairs_hook=unique),[],at(obj['checkedAt']),SEED_PIN)
        if schedule!=payload:raise CalendarUnverified('SEED_SCOPE')
    if obj['state']=='VERIFIED_TRADING_DAY':
        op,cl,ws,end=(at(obj[k]) for k in ('openAt','closeAt','wsStartAt','paperEndAt'))
        if "2026-12-31"<=expected<="2027-01-03":raise CalendarUnverified("SPECIAL_SESSION_CONFLICT")
        if expected=="2027-01-04" and (obj["previousTradingDay"]!="2026-12-30" or op.time()!=dt.time(10) or cl.time()!=dt.time(15,30)):
            raise CalendarUnverified("SPECIAL_SESSION_CONFLICT")
        if any(x.date()!=day(expected) for x in (op,cl,ws,end)) or ws!=op+dt.timedelta(minutes=1) or end!=cl-dt.timedelta(minutes=10) or not ws<end:raise CalendarUnverified('PROOF_TIME')
    elif obj['state']=='VERIFIED_CLOSED_DAY':
        if any(obj[k] is not None for k in ('openAt','closeAt','wsStartAt','paperEndAt')):raise CalendarUnverified('PROOF_CLOSED_INVALID')
    else:raise CalendarUnverified('PROOF_STATE')
    return obj
def publish(folder,payload):
    folder.mkdir(parents=True,exist_ok=True)
    if folder.resolve()!=folder or folder.is_symlink() or getattr(folder.lstat(),'st_file_attributes',0)&0x400:raise CalendarUnverified('PROOF_DIRECTORY')
    p=folder/(payload['session']+'.json')
    conflict=p.with_name(p.name+'.conflict')
    if conflict.exists():raise CalendarUnverified('PROOF_CONFLICT')
    if not p.exists():
        raw=canonical(payload|{'proofSha256':sha(payload)})
        fd,tmp=tempfile.mkstemp(dir=folder,prefix='.proof-',suffix='.incomplete')
        try:
            with os.fdopen(fd,'wb') as f:f.write(raw);f.flush();os.fsync(f.fileno())
            try:os.rename(tmp,p)
            except FileExistsError:pass
        finally:
            if os.path.exists(tmp):os.unlink(tmp)
    old=verified(p,payload['session'])
    common=('schema','source','session','state','openAt','closeAt','wsStartAt','paperEndAt','seedSha256','approvalRef','previousTradingDay')
    if any(old[k]!=payload[k] for k in common):
        try:
            with conflict.open('xb') as f:f.write(canonical({'old':old['proofSha256'],'new':sha(payload)}));f.flush();os.fsync(f.fileno())
        except FileExistsError:pass
        raise CalendarUnverified('PROOF_CONFLICT')
    return old
def calculate(seed,receipts,now,seed_pin):
    cal=extend_calendar(seed,receipts,now)
    d=now.astimezone(KST).date().isoformat()
    plan=session_plan(cal,d)
    return {'schema':1,'source':'KR_TRADING_CALENDAR_V2','approvalRef':APPROVAL,'session':d,
      'state':'VERIFIED_TRADING_DAY' if plan else 'VERIFIED_CLOSED_DAY',
      'previousTradingDay':max(row['date'] for row in cal['sessions'] if row['date']<d),
      'openAt':plan['open'] if plan else None,'closeAt':plan['close'] if plan else None,
      'wsStartAt':plan['wsStart'] if plan else None,'paperEndAt':plan['paperEnd'] if plan else None,
      'checkedAt':now.astimezone(KST).isoformat(),'seedSha256':seed_pin,
      'evidence':[{'date':r['requestedDate'],'sha256':r['resultSha256']} for r in receipts[-16:]]}
def current_plan(now,folder=PROOF_DIR):
    d=now.astimezone(KST).date().isoformat()
    p=folder/(d+'.json')
    if p.with_name(p.name+'.conflict').exists():raise CalendarUnverified('PROOF_CONFLICT')
    proof=verified(p,d)
    if at(proof['checkedAt'])>now.astimezone(KST):raise CalendarUnverified('PROOF_FUTURE')
    if proof['state']=='VERIFIED_CLOSED_DAY':return None
    return proof
def main():
    if not APPROVAL or not SEED_PIN or set(SEED_PIN)=={'0'}: raise CalendarUnverified('PUBLIC_UNARMED_AUTHORITY')
    if os.environ.get('COMPUTERNAME','').upper()!='UNCONFIGURED_OPERATOR' or len(sys.argv)!=1:raise ValueError('OWNER')
    now=dt.datetime.now(KST); raw=(DIR/'rolling-calendar-seed.json').read_bytes()
    if hashlib.sha256(raw).hexdigest()!=SEED_PIN:raise ValueError('SEED_PIN')
    seed=json.loads(raw,object_pairs_hook=unique)
    try:
        receipts=load_calendar_receipts(HOME/'toss-calendar'/'KR',HOME/'toss-final-close',now,from_date='2026-12-28')
        out=calculate(seed,receipts,now,SEED_PIN)
    except CalendarUnverified as e:
        # A conflicting verified source invalidates this day's existing proof
        # without overwriting it; a missing input is separately retryable.
        if str(e) in ('CALENDAR_CONFLICT','CALENDAR_SOURCE_CONFLICT','CALENDAR_RECEIPT_CONFLICT','SPECIAL_SESSION_CONFLICT'):
            existing=PROOF_DIR/(now.date().isoformat()+'.json')
            if existing.is_file() and existing.resolve()==existing and not existing.is_symlink():
                marker=existing.with_name(existing.name+'.conflict')
                try:
                    with marker.open('xb') as f:f.write(canonical({'reason':str(e),'at':now.isoformat()}));f.flush();os.fsync(f.fileno())
                except FileExistsError:pass
        raise
    p=publish(PROOF_DIR,out)
    print(json.dumps({'state':p['state'],'session':p['session'],'proofSha256':p['proofSha256'],'providerCalls':0},separators=(',',':')));return 0
if __name__=='__main__':
    try:sys.exit(main())
    except (OSError,ValueError,KeyError,TypeError):print('CALENDAR_PROOF_UNVERIFIED');sys.exit(2)
