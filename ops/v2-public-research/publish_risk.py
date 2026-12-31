"""Local, content-addressed offline GS Quant publication; no provider/cache/DB writes."""
import argparse, contextlib, datetime, decimal, hashlib, itertools, json, math, msvcrt, os, pathlib, re, sys, tempfile, time
ROOT=pathlib.Path(__file__).resolve().parent
BASE=ROOT/'native'
from authority import runtime_root
from calendar_guard import safe_path
PINS={'gsquant_observation.py': 'b986efe6382d22b633833052f0a8b376f9243f1761e61831acae34b67042125a', 'incremental_risk.py': '71eebe1c91f6c916d55b2428d660b3fd2f7ff23000ad62fd80a0474bf2a954ca'}
SPECS={**{f'return_{w}d_pct':(w,w+1,'observed_session_returns') for w in (5,22,63)},**{f'volatility_{w}d_ann_pct':(w,w+1,'daily_simple_returns') for w in (22,63)},**{f'max_drawdown_{w}obs_pct':(w,w,'observed_daily_closes') for w in (22,63,252)}}
def require(ok,msg):
 if not ok:raise ValueError(msg)
def sha(body):return hashlib.sha256(body).hexdigest()
def canonical(value):return json.dumps(value,sort_keys=True,ensure_ascii=False,separators=(',',':'),allow_nan=False).encode('utf-8')
def digest(p):return sha(p.read_bytes())
def check_metrics(bars,metrics):
 require(set(metrics)==set(SPECS),'Metrics schema mismatch');closes=[b['close'] for b in bars];n=len(bars);max_error=0.
 for field,(w,needed,unit) in SPECS.items():
  count=min(n,needed);xs=closes[-count:];full=n>=needed;value=None
  if full:
   if unit=='observed_session_returns':value=float((decimal.Decimal(xs[-1])/decimal.Decimal(xs[0])-1)*100)
   elif unit=='daily_simple_returns':
    ys=[b/a-1 for a,b in zip(xs,xs[1:])];mean=math.fsum(ys)/w;value=math.sqrt(math.fsum((y-mean)**2 for y in ys)/(w-1)*252)*100
   else:value=100*min(v/p-1 for v,p in zip(xs,itertools.accumulate(xs,max)))
  m=metrics[field];expected={'observation_unit':unit,'observation_count':count if unit=='observed_daily_closes' else count-1,'required_observations':w,'price_observation_count':count,'basis_start_date':bars[-count]['time'],'basis_end_date':bars[-1]['time'],'full_window':full}
  require({k:v for k,v in m.items() if k!='value'}==expected,'Metric basis mismatch: '+field)
  observed=m.get('value')
  if value is None: require(observed is None,'Incomplete metric not null')
  else:
   require(type(observed) in (float,int) and math.isfinite(observed) and math.isclose(observed,value,rel_tol=1e-9,abs_tol=1e-7),'Independent metric mismatch: '+field)
   max_error=max(max_error,abs(observed-value))
 return max_error
@contextlib.contextmanager
def acquire(path,seconds=15):
 path.parent.mkdir(parents=True,exist_ok=True)
 with path.open('a+b') as f:
  f.seek(0,2)
  if f.tell()==0:f.write(b'0');f.flush()
  end=time.monotonic()+seconds
  while True:
   f.seek(0)
   try:msvcrt.locking(f.fileno(),msvcrt.LK_NBLCK,1);break
   except OSError:
    if time.monotonic()>=end:raise TimeoutError('Publication lock timeout')
    time.sleep(.1)
  try:yield
  finally:f.seek(0);msvcrt.locking(f.fileno(),msvcrt.LK_UNLCK,1)
def adapter():
 for name,pin in PINS.items():require(digest(BASE/name)==pin,'Native adapter pin mismatch: '+name)
 sys.dont_write_bytecode=True;sys.path.insert(0,str(BASE));import incremental_risk as a
 require(a.gs_version=='3.0.7','Unexpected engine version');return a
def make_result(sample,evidence,metrics,version):
 code=sample['symbol']
 return {'schema':1,'state':'LOCAL_OFFLINE_RISK_OBSERVATION','engine':'GS_QUANT_NATIVE_TIMESERIES','engine_version':version,'source_proof':evidence,'data_date':sample['data_date'],'source_sha256':evidence['sample_sha256'],'source_manifest_sha256':evidence['manifest_sha256'],'adjustment':sample['adjustment'],'currency':'KRW','formal':False,'fill_eligible':False,'provider_calls':0,'db_writes':0,'symbols':{code:{'symbol':code,'display_name':sample['display_name'],'data_date':sample['data_date'],'first_date':sample['first_date'],'latest_close_krw':sample['bars'][-1]['close'],'observed_price_count':len(sample['bars']),'fetched_at':sample['fetched_at'],'source_raw_sha256':evidence['raw_sha256'],'formal':False,'fill_eligible':False,'metrics':metrics}}}
def verify(target,sample,evidence,version):
 m=json.loads((target/'manifest.json').read_bytes());code=sample['symbol'];date=sample['data_date']
 require(m.get('schema')==1 and m.get('state')=='VERIFIED_LOCAL_RISK_PUBLICATION' and m.get('symbol')==code and m.get('data_date')==date and m.get('source_manifest_sha256')==evidence['manifest_sha256'] and m.get('formal') is False and m.get('fill_eligible') is False,'Publication scope mismatch')
 contents={}
 for prefix in ('risk','receipt'):
  digest_value=m.get(prefix+'_sha256');require(isinstance(digest_value,str) and re.fullmatch('[a-f0-9]{64}',digest_value),'Bad publication hash')
  name=f'{prefix}.{digest_value}.json';require(m.get(prefix+'_file')==name,'Unexpected publication filename')
  path=(target/name).resolve();require(path.parent==target.resolve(),'Publication path escaped')
  body=path.read_bytes();require(sha(body)==digest_value,'Publication SHA mismatch: '+prefix);contents[prefix]=json.loads(body)
 require({p.name for p in target.iterdir()}=={'manifest.json',m['risk_file'],m['receipt_file']},'Unexpected publication contents')
 r=contents['risk'];receipt=contents['receipt'];metrics=r['symbols'][code]['metrics'];require(r==make_result(sample,evidence,metrics,version),'Result source/authority mismatch')
 err=check_metrics(sample['bars'],metrics)
 require(receipt.get('status')=='PASS' and receipt.get('risk_sha256')==m['risk_sha256'] and receipt.get('source_manifest_sha256')==evidence['manifest_sha256'] and receipt.get('engine_version')==version and receipt.get('native_compute_count')==1 and receipt.get('native_adapter_pins')==PINS and receipt.get('independent_metric_checks')==8 and receipt.get('independent_basis_checks')==8 and receipt.get('provider_calls')==receipt.get('db_writes')==0 and receipt.get('network_attempts')==[],'Receipt mismatch')
 return {'manifest_sha256':digest(target/'manifest.json'),'risk_sha256':m['risk_sha256'],'receipt_sha256':m['receipt_sha256'],'independent_metric_checks':8,'independent_basis_checks':8,'max_error_pp':err}
def write_synced(path,body):
 with path.open('xb') as f:f.write(body);f.flush();os.fsync(f.fileno())
def main():
 p=argparse.ArgumentParser();p.add_argument('--manifest',required=True);p.add_argument('--manifest-sha256',required=True);p.add_argument('--verify-only',action='store_true');args=p.parse_args()
 root,authority=runtime_root(); source=safe_path(pathlib.Path(args.manifest)); expected=safe_path(root/'data'/'v2-public-observations'/'incremental');require(source.is_relative_to(expected) and source.name=='manifest.json','Manifest outside approved local observations')
 out=safe_path(root/'data'/'v2-risk-published')
 a=adapter();sample,evidence=a.load_pinned_manifest(args.manifest,args.manifest_sha256);code=sample['symbol'];date=sample['data_date'];target=out/date/code/args.manifest_sha256;require(out in target.resolve().parents,'Publication path escaped output')
 result={'symbol':code,'data_date':date,'target':str(target),'provider_calls':0,'db_writes':0,'native_compute_count':0}
 if args.verify_only:
  require(target.is_dir(),'MISSING_PUBLICATION');result.update(verify(target,sample,evidence,a.gs_version),status='VERIFIED_READ_ONLY')
 else:
  with acquire(target.with_suffix('.lock')):
   if target.exists():result.update(verify(target,sample,evidence,a.gs_version),status='REUSED_VERIFIED')
   else:
    # Lock winner only; native calculation exactly once.
    t=time.perf_counter();metrics,stats=a.compute_latest_metrics(sample['bars']);elapsed=time.perf_counter()-t;err=check_metrics(sample['bars'],metrics)
    sample2,evidence2=a.load_pinned_manifest(args.manifest,args.manifest_sha256);require(sample2==sample and evidence2==evidence and not a.network_attempts,'Source changed or network attempt')
    risk=canonical(make_result(sample,evidence,metrics,a.gs_version));rh=sha(risk)
    receipt=canonical({'status':'PASS','risk_sha256':rh,'source_manifest_sha256':args.manifest_sha256,'engine_version':a.gs_version,'native_adapter_pins':PINS,'native_compute_count':1,'native_stats':stats,'native_compute_seconds':elapsed,'independent_metric_checks':8,'independent_basis_checks':8,'max_error_pp':err,'network_attempts':a.network_attempts,'provider_calls':0,'db_writes':0})
    ph=sha(receipt);m=canonical({'schema':1,'state':'VERIFIED_LOCAL_RISK_PUBLICATION','symbol':code,'data_date':date,'source_manifest_sha256':args.manifest_sha256,'risk_file':f'risk.{rh}.json','risk_sha256':rh,'receipt_file':f'receipt.{ph}.json','receipt_sha256':ph,'formal':False,'fill_eligible':False})
    temp=pathlib.Path(tempfile.mkdtemp(prefix='.staging-',dir=target.parent));write_synced(temp/f'risk.{rh}.json',risk);write_synced(temp/f'receipt.{ph}.json',receipt);write_synced(temp/'manifest.json',m)
    verify(temp,sample,evidence,a.gs_version);os.rename(temp,target);result.update(verify(target,sample,evidence,a.gs_version),status='PUBLISHED',native_compute_count=1)
 require(not a.network_attempts,'Offline guard intercepted network attempts');print(json.dumps(result,ensure_ascii=False))
if __name__=='__main__':
 try:main()
 except (ValueError,OSError,KeyError,TypeError,TimeoutError) as e:print(json.dumps({'status':'REJECTED','error':str(e),'provider_calls':0,'db_writes':0},ensure_ascii=False));sys.exit(1)
