"""Reusable one-code offline GS Quant refresh from a pinned preview observation bundle."""
import pathlib,json,hashlib,re,datetime,math,argparse,time
from gsquant_observation import compute_rows,gs_version,network_attempts,import_ms,ADJUSTMENT,SOURCE_NAME
ROOT=pathlib.Path(__file__).resolve().parent
sha=lambda b:hashlib.sha256(b).hexdigest()
def require(ok,message):
 if not ok:raise ValueError(message)
def parse_day(s):
 d=datetime.date.fromisoformat(s);require(d.isoformat()==s,'Invalid date');return d
def instant(s):
 d=datetime.datetime.fromisoformat(s);require(d.utcoffset()==datetime.timedelta(hours=9),'Non-KST timestamp');return d

def load_pinned_manifest(manifest_path,manifest_sha256):
 p=pathlib.Path(manifest_path).resolve();require(p.name=='manifest.json' and re.fullmatch(r'[0-9a-f]{64}',manifest_sha256),'Exact lowercase manifest SHA256 required')
 raw_manifest=p.read_bytes();require(sha(raw_manifest)==manifest_sha256,'Manifest SHA mismatch');m=json.loads(raw_manifest);code=m.get('symbol');date=m.get('data_date');count=m.get('rows')
 require(m.get('schema')==2 and m.get('state')=='VERIFIED_PREVIEW_OBSERVATION' and m.get('formal') is False and m.get('fill_eligible') is False,'Invalid authority/state')
 require(isinstance(code,str) and re.fullmatch(r'[0-9]{6}',code) and parse_day(date).weekday()<5 and p.parent.name==code and p.parent.parent.name==date,'Manifest scope/path mismatch')
 require(type(count) is int and 1<=count<=300,'Invalid bounded row count')
 def sibling(file_key,hash_key,prefix,suffix):
  digest=m.get(hash_key);require(isinstance(digest,str) and re.fullmatch(r'[a-f0-9]{64}',digest),'Bad sibling hash');name=f'{prefix}.{digest}.{suffix}';require(m.get(file_key)==name,'Unpinned sibling filename')
  path=(p.parent/name).resolve();require(path.parent==p.parent,'Sibling escaped directory');b=path.read_bytes();require(sha(b)==digest,'Sibling hash mismatch: '+prefix);return b
 claim=json.loads(sibling('claim_file','source_claim_sha256','claim','json'));receipt=json.loads(sibling('receipt_file','source_receipt_sha256','receipt','json'));sample=json.loads(sibling('sample_file','sample_sha256','sample','json'));raw=sibling('raw_file','raw_sha256','raw','xml')
 require(all(x.get('symbol')==code and x.get('formal') is False and x.get('fill_eligible') is False for x in (claim,receipt,sample)),'Sibling authority/symbol mismatch')
 require(claim.get('state')=='CLAIMED' and claim.get('attempt')==1 and receipt.get('state')=='VERIFIED_OBSERVATION' and receipt.get('status')==200 and receipt.get('provider_calls')==1,'Source receipt state mismatch')
 requested=receipt.get('count');require(type(requested) is int and count<=requested<=300 and claim.get('count')==requested,'Source request scope mismatch')
 url=f'https://fchart.stock.naver.com/sise.nhn?symbol={code}&timeframe=day&count={requested}&requestType=0';require(all(x==url for x in (m.get('source_url'),claim.get('url'),receipt.get('url'),sample.get('source_url'))),'Source url mismatch')
 require(claim.get('expected_date')==receipt.get('expected_date')==sample.get('data_date')==date and receipt.get('rows')==sample.get('row_count')==count and receipt.get('bytes')==len(raw),'Source receipt date/count/length mismatch')
 require(receipt.get('raw_sha256')==sample.get('source_raw_sha256')==m['raw_sha256'] and receipt.get('cache_sha256')==m.get('source_cache_sha256') and re.fullmatch(r'[a-f0-9]{64}',m['source_cache_sha256']),'Lineage mismatch')
 require(sample.get('schema')==1 and sample.get('source')==SOURCE_NAME and sample.get('currency')=='KRW' and sample.get('adjustment')==ADJUSTMENT and sample.get('timezone')=='Asia/Seoul' and sample.get('timestamp_semantics')=='KST_TRADING_DATE_ONLY','Sample basis mismatch')
 captured=instant(sample['fetched_at']);require(captured==instant(receipt['fetched_at']) and instant(claim['at'])<=instant(receipt['started_at'])<=captured and captured.date()>=parse_day(date),'Capture clock mismatch')
 bars=sample.get('bars');require(isinstance(bars,list) and len(bars)==count,'Sample bar count mismatch');dates=[]
 for b in bars:
  d=parse_day(b['time']);require(d.weekday()<5,'Invalid trading date');dates.append(b['time']);require(all(type(b[k]) is int and b[k]>0 for k in ('open','high','low','close')) and type(b['volume']) is int and b['volume']>=0,'Invalid OHLCV');require(b['low']<=min(b['open'],b['close'])<=max(b['open'],b['close'])<=b['high'],'OHLC order mismatch')
 require(dates==sorted(set(dates)) and dates[0]==sample.get('first_date') and dates[-1]==date,'Source date sequence mismatch')
 header=re.findall(rb'<chartdata\b[^>]*>',raw);require(len(header)==1 and f'symbol="{code}"'.encode() in header[0] and b'timeframe="day"' in header[0],'Raw chart source mismatch');hc=re.search(rb'\bcount="([0-9]+)"',header[0]);require(hc and count<=int(hc.group(1))<=requested,'Raw header row bound mismatch')
 items=re.findall(rb'<item\s+data="([0-9]{8}\|[0-9]+\|[0-9]+\|[0-9]+\|[0-9]+\|[0-9]+)"\s*/>',raw);require(len(items)==count,'Raw item count mismatch')
 for item,b in zip(items,bars,strict=True):
  v=item.decode('ascii').split('|');require(v[0]==b['time'].replace('-','') and [int(x) for x in v[1:]]==[b[k] for k in ('open','high','low','close','volume')],'Raw candle mismatch')
 evidence={'manifest_sha256':manifest_sha256,'sample_sha256':m['sample_sha256'],'raw_sha256':m['raw_sha256'],'source_claim_sha256':m['source_claim_sha256'],'source_receipt_sha256':m['source_receipt_sha256'],'source_cache_sha256':m['source_cache_sha256'],'source_cache_content_check':'RECEIPT_LINK_ONLY; cache body absent from provided bundle','sibling_hashes_verified':4,'raw_rows_verified':count,'prior_source_provider_calls':receipt['provider_calls'],'source_date':date,'fetched_at':sample['fetched_at'],'source':'NAVER_FCHART_PUBLIC_DAILY','formal':False,'fill_eligible':False}
 return sample,evidence

SPECS={**{f'return_{w}d_pct':(w,w+1,'observed_session_returns') for w in (5,22,63)},**{f'volatility_{w}d_ann_pct':(w,w+1,'daily_simple_returns') for w in (22,63)},**{f'max_drawdown_{w}obs_pct':(w,w,'observed_daily_closes') for w in (22,63,252)}}
def compute_latest_metrics(bars):
 n=len(bars);require(1<=n<=300,'Unsupported input size')
 if n>1:
  rows,stats=compute_rows(bars,return_windows=tuple(w for w in (5,22,63) if w<n),vol_windows=tuple(w for w in (22,63) if w<n),mdd_windows=tuple(w for w in (22,63,252) if w<n));last=rows[-1]
 else:last={};stats={'native_series':0,'native_oracle_checks':0,'finite_oracle_checks':0,'masked_checks':0,'max_abs_error_percentage_points':0}
 metrics={}
 for field,(w,price_required,unit) in SPECS.items():
  count=min(n,price_required);subset=bars[-count:];observations=count if unit=='observed_daily_closes' else max(0,count-1);full=n>=price_required
  if not full:value=None
  elif unit=='observed_daily_closes' and n==w:value=last['max_drawdown_since_first_pct'] # exact full supplied window, native expanding equivalent
  else:value=last[field]
  require(not full or isinstance(value,(int,float)) and math.isfinite(value),'Native full-window output absent')
  metrics[field]={'value':value,'observation_unit':unit,'observation_count':observations,'required_observations':w,'price_observation_count':count,'basis_start_date':subset[0]['time'],'basis_end_date':subset[-1]['time'],'full_window':full}
 return metrics,stats
