"""GS Quant 3.0.7 local observed close analytics. No GS session or provider calls."""
import sys,os,time,pathlib,json,hashlib,re,datetime,statistics,math,importlib.metadata
for k in ('OPENBLAS_NUM_THREADS','OMP_NUM_THREADS','MKL_NUM_THREADS','NUMEXPR_NUM_THREADS'):
    os.environ[k]='1'
for k,v in {'OTEL_SDK_DISABLED':'true','OTEL_TRACES_EXPORTER':'none','OTEL_METRICS_EXPORTER':'none','OTEL_LOGS_EXPORTER':'none'}.items():os.environ[k]=v
network_attempts=[]
_DENY={'socket.connect','socket.sendto','socket.sendmsg','socket.getaddrinfo','socket.gethostbyname','socket.gethostbyname_ex','socket.gethostbyaddr','socket.getnameinfo','http.client.connect','urllib.Request','subprocess.Popen','os.system'}
def _offline_audit(event,args):
    if event in _DENY:
        network_attempts.append(event)
        raise RuntimeError('Offline analytics blocked '+event)
sys.addaudithook(_offline_audit)
_t0=time.perf_counter()
import pandas as pd
from gs_quant.timeseries import returns as gs_returns, volatility as gs_volatility, max_drawdown as gs_max_drawdown, Window
import_ms=round((time.perf_counter()-_t0)*1000,3)
gs_version=importlib.metadata.version('gs-quant')
if gs_version!='3.0.7':raise RuntimeError('Incorrect GS Quant version')
SOURCE_NAME="NAVER_FCHART_PUBLIC_DAILY"; ADJUSTMENT="PROVIDER_UNDISCLOSED_UNTRANSFORMED_OHLC"
RETURN_WINDOWS=(1,5,22,63,252); VOL_WINDOWS=(22,63,252); MDD_WINDOWS=(22,63,252)

def _require(condition,message):
    if not condition:raise ValueError(message)

def _mdd(prices):
    peak=prices[0];worst=0.0
    for p in prices:
        peak=max(peak,p);worst=min(worst,p/peak-1)
    return 100*worst

def compute_rows(bars,return_windows=RETURN_WINDOWS,vol_windows=VOL_WINDOWS,mdd_windows=MDD_WINDOWS):
    prices=[float(b['close']) for b in bars];dates=[b['time'] for b in bars];n=len(prices)
    _require(n>=2 and len(set(dates))==n and dates==sorted(dates) and all(math.isfinite(p) and p>0 for p in prices),'Invalid close series')
    _require(all(type(w) is int and 1<=w<n for w in return_windows) and all(2<=w<n for w in (*vol_windows,*mdd_windows)),'Window outside observed sample')
    x=pd.Series(prices,index=pd.DatetimeIndex(dates),dtype='float64');rows=[{'time':d,'close':int(p) if p.is_integer() else p} for d,p in zip(dates,prices,strict=True)]
    finite=0;masked=0;max_error=0.;native_series=0
    daily=[None]+[prices[i]/prices[i-1]-1 for i in range(1,n)]
    def use_series(key,native,expected,scale=1.0):
        nonlocal finite,masked,max_error,native_series
        _require(native.index.equals(x.index) and len(native)==n,'Native GS Quant output index mismatch')
        native_series+=1
        for i,oracle in enumerate(expected):
            if oracle is None:rows[i][key]=None;masked+=1;continue
            result=float(native.iloc[i])*scale
            _require(math.isfinite(result) and math.isclose(result,oracle,abs_tol=1e-7,rel_tol=1e-9),f'Native {key} differs from oracle at {dates[i]}: {result} vs {oracle}')
            max_error=max(max_error,abs(result-oracle));rows[i][key]=result;finite+=1
    for w in return_windows:
        exp=[None if i<w else 100*(prices[i]/prices[i-w]-1) for i in range(n)];use_series(f'return_{w}d_pct',gs_returns(x,obs=w),exp,100)
    for w in vol_windows:
        exp=[None if i<w else statistics.stdev(daily[i-w+1:i+1])*math.sqrt(252)*100 for i in range(n)];use_series(f'volatility_{w}d_ann_pct',gs_volatility(x,Window(w,0),annualization_factor=252),exp)
    for w in mdd_windows:
        exp=[None if i<w-1 else _mdd(prices[i-w+1:i+1]) for i in range(n)];use_series(f'max_drawdown_{w}obs_pct',gs_max_drawdown(x,Window(w,0)),exp,100)
    exp=[_mdd(prices[:i+1]) for i in range(n)];use_series('max_drawdown_since_first_pct',gs_max_drawdown(x,Window(None,0)),exp,100)
    sample=float(gs_returns(x,obs=n-1).iloc[-1])*100;oracle=(prices[-1]/prices[0]-1)*100
    _require(math.isclose(sample,oracle,abs_tol=1e-7,rel_tol=1e-9),'Full sample return mismatch');finite+=1;max_error=max(max_error,abs(sample-oracle))
    return rows,{'sample_return_pct':sample,'sample_max_drawdown_pct':rows[-1]['max_drawdown_since_first_pct'],'native_series':native_series+1,'native_oracle_checks':finite+masked,'finite_oracle_checks':finite,'masked_checks':masked,'max_abs_error_percentage_points':max_error}
