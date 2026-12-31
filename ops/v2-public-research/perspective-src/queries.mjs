const metrics=['return_5d_pct','return_22d_pct','return_63d_pct','volatility_22d_ann_pct','volatility_63d_ann_pct','max_drawdown_22obs_pct','max_drawdown_63obs_pct','max_drawdown_252obs_pct'];
export const riskSchema={code:'string',name:'string',membership:'string',data_date:'string',first_date:'string',fetched_at:'string',close_krw:'float',observed_prices:'integer',formal:'boolean',fill_eligible:'boolean',source_raw_sha256:'string',source_sample_sha256:'string',source_native_result_sha256:'string',...Object.fromEntries(metrics.map(k=>[k,'float']))};
export const flowSchema={id:'string',code:'string',date:'string',investor:'string',net_shares:'float'};
export const flowLong=rows=>rows.flatMap(x=>['foreign','institution','individual'].map(g=>({id:x.id+'|'+g,code:x.code,date:x.date,investor:g,net_shares:x[g+'_net_shares']})));
export function riskConfig(scope='ALL'){if(!['ALL','FORMAL_SUMMARY_MEMBER','OTHER_OBSERVED'].includes(scope))throw Error('Invalid scope');return {columns:['code','name','membership','close_krw',...metrics],filter:scope==='ALL'?[]:[['membership','==',scope]],sort:[['code','asc']],group_by:[],split_by:[],aggregates:{}};}
export function coverageConfig(){return {group_by:['membership'],split_by:[],columns:['code'],aggregates:{code:'count'},filter:[],sort:[]};}
export function flowConfig(code){if(!/^\d{6}$/.test(code))throw Error('One exact code required: cross-symbol share totals prohibited');return {group_by:['date'],split_by:['investor'],columns:['net_shares'],aggregates:{net_shares:'sum'},filter:[['code','==',code]],sort:[['date','desc']]};}
export const labels={code:'종목코드',name:'종목명',membership:'목록구분',close_krw:'종가(원)',return_5d_pct:'수익5일%',return_22d_pct:'수익22일%',return_63d_pct:'수익63일%',volatility_22d_ann_pct:'변동22일%',volatility_63d_ann_pct:'변동63일%',max_drawdown_22obs_pct:'MDD22일%',max_drawdown_63obs_pct:'MDD63일%',max_drawdown_252obs_pct:'MDD252일%',id:'행ID',date:'거래일',investor:'투자자',net_shares:'순매수(주)'};
const label=k=>labels[k]??k;
const labelScope=s=>({FORMAL_SUMMARY_MEMBER:'요약목록 포함',OTHER_OBSERVED:'기타 관측',UNVERIFIED_MEMBERSHIP:'목록 미확인'})[s]??s;
export const displayRiskSchema=Object.fromEntries(Object.entries(riskSchema).map(([k,t])=>[label(k),k==='close_krw'?'integer':t]));
export const displayFlowSchema=Object.fromEntries(Object.entries(flowSchema).map(([k,t])=>[label(k),k==='net_shares'?'integer':t]));
export const displayRiskRows=rows=>rows.map(x=>Object.fromEntries(Object.entries(x).map(([k,v])=>[label(k),k==='membership'?labelScope(v):v])));
export const investorLabels={foreign:'외국인',institution:'기관',individual:'개인'};
export function displayFlowRows(rows){const long=flowLong(rows);const totals=new Map();for(const x of long){if(!Number.isSafeInteger(x.net_shares)||Math.abs(x.net_shares)>2147483647)throw Error('share integer bound');const k=x.code+'|'+x.investor;totals.set(k,(totals.get(k)??0)+x.net_shares);}if([...totals.values()].some(x=>Math.abs(x)>2147483647))throw Error('share aggregate integer bound');return long.map(x=>Object.fromEntries(Object.entries(x).map(([k,v])=>[label(k),k==='investor'?investorLabels[v]:v])));}
function translate(config){return {...config,columns:config.columns.map(label),group_by:config.group_by.map(label),split_by:config.split_by.map(label),sort:config.sort.map(([k,d])=>[label(k),d]),filter:config.filter.map(([k,o,v])=>[label(k),o,k==='membership'?labelScope(v):v]),aggregates:Object.fromEntries(Object.entries(config.aggregates).map(([k,v])=>[label(k),v]))};}
export const displayRiskConfig=scope=>translate(riskConfig(scope));
export const displayCoverageConfig=()=>translate(coverageConfig());
export const displayFlowConfig=code=>translate(flowConfig(code));
