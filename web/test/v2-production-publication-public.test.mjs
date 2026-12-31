import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {isV2PublishedObservation} from '../src/server/v2-chart-replay.ts';
import {readStoredMinute} from '../src/server/v2-stored-minute.ts';
test('default off; synthetic local marker and exact forwarded host contract',()=>{
 const base=process.cwd(),tmp=mkdtempSync(join(tmpdir(),'synthetic-v2-'));mkdirSync(join(tmp,'web'));process.chdir(join(tmp,'web'));
 try{const env={COMPUTERNAME:'synthetic-host'};assert.equal(isV2PublishedObservation('example.test',null,env),false);const p=join(tmp,'data','v2-public-observations');mkdirSync(p,{recursive:true});const body=JSON.stringify({schema:1,scope:'KR_REPORT_V2_PUBLISHED_OBSERVATIONS_ONLY',machine:'synthetic-host',site_host:'example.test',loopback_port:8780,formal:false,fill_eligible:false,provider_calls:0});writeFileSync(join(p,'publication-authority.json'),body);writeFileSync(join(p,'publication-authority.sha256'),createHash('sha256').update(body).digest('hex'));assert.equal(isV2PublishedObservation('example.test',null,env),true);assert.equal(isV2PublishedObservation('example.test','foreign.invalid',env),false);assert.equal(isV2PublishedObservation('example.test',null,{COMPUTERNAME:'not-authorized'}),false);}finally{process.chdir(base);}
});
test('synthetic minute observation has gap and no fill eligibility',()=>{
 const root=mkdtempSync(join(tmpdir(),'synthetic-minute-')),date='2001-01-04',code='000001';mkdirSync(join(root,date));const f=join(root,date,code+'.json'),bar=time=>({time,open:100,high:101,low:99,close:100,volume:1});
 const raw={kind:'paper-minute-observation',session:date,symbol:code,observedAt:date+'T00:04:00.000Z',source:'TOSS_OPENAPI_1M',usableForFill:false,manifestSession:date,bars:[bar(date+'T00:00:00.000Z'),bar(date+'T00:03:00.000Z')]};writeFileSync(f,JSON.stringify(raw));
 const v=readStoredMinute(root,date,code);assert.equal(v.gaps,2);assert.equal(v.bars.length,2);assert.equal(v.usableForFill,false);raw.usableForFill=true;writeFileSync(f,JSON.stringify(raw));assert.equal(readStoredMinute(root,date,code),null);
});

import {alignRelativeSeries} from '../src/domain/v2-relative-compare.ts';
import {readPublicDailySource,readPublicInvestorFlow} from '../src/server/v2-public-observation.ts';
const hash=b=>createHash('sha256').update(b).digest('hex');
function publication(root,files){const pins={};for(const [name,value] of Object.entries(files)){const body=typeof value==='string'?value:JSON.stringify(value);writeFileSync(join(root,name),body);pins[name]=hash(body);}writeFileSync(join(root,'manifest.json'),JSON.stringify({schema:1,files:pins}));}
test('synthetic arbitrary-code daily observation validates every date and raw value, no preferred symbol',()=>{
 const root=mkdtempSync(join(tmpdir(),'synthetic-daily-public-'));try{
 const dates=[];for(let n=0;dates.length<300;n++){const d=new Date(Date.UTC(2000,0,3+n));if(d.getUTCDay()>0&&d.getUTCDay()<6)dates.push(d.toISOString().slice(0,10));}
 const date=dates.at(-1),symbols={},files={};
 for(const [i,code] of ['900001','900002'].entries()){const bars=dates.map((time,j)=>({time,open:100+i+j,high:102+i+j,low:99+i+j,close:101+i+j,volume:1000+j}));const raw='<chartdata symbol="'+code+'" count="300" timeframe="day">'+bars.map(x=>'<item data="'+x.time.replaceAll('-','')+'|'+x.open+'|'+x.high+'|'+x.low+'|'+x.close+'|'+x.volume+'"/>').join('')+'</chartdata>';const name='naver-fchart-'+code+'.raw.xml';files[name]=raw;symbols[code]={symbol:code,data_date:date,first_date:dates[0],source:'NAVER_FCHART_PUBLIC_DAILY',formal:false,fill_eligible:false,row_count:300,timeframe:'1d',currency:'KRW',timezone:'Asia/Seoul',adjustment:'PROVIDER_UNDISCLOSED_UNTRANSFORMED_OHLC',raw_file:name,source_raw_sha256:hash(raw),source_url:'https://fchart.stock.naver.com/sise.nhn?symbol='+code+'&timeframe=day&count=300&requestType=0',fetched_at:'2002-01-01T00:00:00+09:00',bars};}
 files['daily-bars-top10.json']={schema:1,source:'NAVER_FCHART_PUBLIC_DAILY',formal:false,fill_eligible:false,exact_same_date_sequence:true,shared_observed_dates:300,symbols};
 publication(root,files);assert.equal(readPublicDailySource(date,'900001',root)?.count,300);assert.equal(readPublicDailySource(date,'900002',root)?.bars.at(-1).close,401);
 symbols['900002'].bars[0].time='1999-01-01';publication(root,files);assert.equal(readPublicDailySource(date,'900001',root),null);
 }finally{rmSync(root,{recursive:true,force:true})}
});
test('synthetic investor-flow reader rejects forged normalized value and retains shares only',()=>{
 const root=mkdtempSync(join(tmpdir(),'synthetic-flow-public-'));try{
 const code='900011',date='2001-01-12',items=[],rows=[];
 for(let i=0;items.length<10;i++){const stamp=new Date(Date.UTC(2001,0,12-i));if(stamp.getUTCDay()===0||stamp.getUTCDay()===6)continue;const d=stamp.toISOString().slice(0,10),k={foreignBuyVolume:'10',foreignSellVolume:'3',foreignNetVolume:'7',organizationBuyVolume:'5',organizationSellVolume:'7',organizationNetVolume:'-2',individualBuyVolume:'1',individualSellVolume:'9',individualNetVolume:'-8',closingPrice:'100',regularMarketClosingPrice:'101',tradingVolume:'200'};items.push({localTradedAt:d,foreignHoldingStockQuantity:'30',foreignHoldingRatio:'1.2',krx:k,nxt:null});rows.push({date:d,foreign_buy_shares:10,foreign_sell_shares:3,foreign_net_shares:7,institution_buy_shares:5,institution_sell_shares:7,institution_net_shares:-2,individual_buy_shares:1,individual_sell_shares:9,individual_net_shares:-8,provider_closing_price:100,regular_market_closing_price:101,provider_trading_volume:200,foreign_holding_shares:30,foreign_holding_ratio_percent:1.2,nxt_data_present:false});}
 const raw=JSON.stringify({isSuccess:true,result:{items}}),name='naver-trend-'+code+'.raw.json',s={symbol:code,data_date:date,formal:false,fill_eligible:false,unit:'shares',amount_available:false,scope:'NAVER_KRX_SELECTED_INVESTOR_VOLUME',row_count:10,rows,source_url:'https://m.stock.naver.com/front-api/stock/domestic/trend?code='+code+'&exchangeType=KRX&size=10',raw_file:name,source_raw_sha256:hash(raw),fetched_at:'2001-01-12T16:00:00+09:00'};
 const files={[name]:raw,'investor-flow.json':{schema:1,source:'NAVER_PUBLIC_KRX_TREND',formal:false,fill_eligible:false,symbols:{[code]:s}}};publication(root,files);
 const got=readPublicInvestorFlow(date,code,root);assert.equal(got?.rows.length,10);assert.deepEqual(got?.rows[0],{date,foreign:7,institution:-2,individual:-8});
 rows[0].foreign_net_shares=999;publication(root,files);assert.equal(readPublicInvestorFlow(date,code,root),null);
 }finally{rmSync(root,{recursive:true,force:true})}
});
test('relative comparison uses intersected exact dates, rejects duplicate/future source rows',()=>{
 const basis='2001-01-05',a={name:'A',code:'900001',bars:[{date:'2001-01-02',close:100},{date:'2001-01-03',close:110},{date:basis,close:120}]},b={name:'B',code:'900002',bars:[{date:'2001-01-02',close:50},{date:'2001-01-04',close:51},{date:basis,close:60}]};
 const v=alignRelativeSeries([a,b],5,basis);assert.deepEqual(v?.dates,['2001-01-02',basis]);assert.equal(v?.series[0].matched,2);assert.equal(v?.series[0].unmatched,1);assert.equal(v?.series[1].values[1],120);
 assert.equal(alignRelativeSeries([a,a],5,basis),null);assert.equal(alignRelativeSeries([a,{...b,bars:[...b.bars,{date:'2001-01-06',close:61}]}],5,basis),null);
});
