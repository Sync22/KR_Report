import perspective from './node_modules/@perspective-dev/client/dist/cdn/perspective.js';
import './node_modules/@perspective-dev/viewer/dist/cdn/perspective-viewer.js';
import './node_modules/@perspective-dev/viewer-datagrid/dist/cdn/perspective-viewer-datagrid.js';
import {displayRiskSchema,displayFlowSchema,displayFlowRows,displayRiskRows,displayRiskConfig,displayCoverageConfig,displayFlowConfig} from './queries.mjs';
const el=id=>document.getElementById(id),viewer=el('view');let worker,flowTable,flowSource,activeFlowCode,queue=Promise.resolve();
async function render(){const mode=el('mode').value,scope=el('scope').value,symbol=el('symbol').value;el('scope-field').hidden=mode!=='risk';el('symbol-field').hidden=mode!=='flow';let config,table,description;
 if(mode==='risk'){table='risk';config=displayRiskConfig(scope);description='종목 행의 8개 지표를 비교하거나 요약목록 기준으로 필터링합니다. 열 제목으로 정렬할 수 있습니다. 값은 수익률·연율화 변동성·최대 낙폭이며 추천 점수가 아닙니다.';}
 else if(mode==='coverage'){table='risk';config=displayCoverageConfig();description='당일 공식 요약목록 포함·기타·미확인 관측을 집계합니다. 공식 데이터 인증이 아닌 목록 소속 수입니다.';}
 else{table='flow';if(symbol!==activeFlowCode){await flowTable.replace(displayFlowRows(flowSource.filter(x=>x.code===symbol)));activeFlowCode=symbol;if(await flowTable.size()!==flowSource.filter(x=>x.code===symbol).length*3)throw Error('Selected flow table extent mismatch');}config=displayFlowConfig(symbol);description='선택 종목의 10개 관측일별 외인/기관/개인 순매수량(주). 맨 위 전체 값은 이 종목의 10일 합계이며 다른 종목과 합산할 수 없습니다.';}
 const columns_config=mode==='risk'?Object.fromEntries(config.columns.map(k=>[k,{column_size_override:k==='종목명'?115:k==='목록구분'?105:k==='종목코드'?83:82}])):mode==='flow'?{'순매수(주)':{column_size_override:84}}:{}; await viewer.restore({table,plugin:'Datagrid',columns_config,plugin_config:{edit_mode:'READ_ONLY',row_height:26,zebra_rows:1,zebra_color:'#f5f8fb'},...config});await viewer.flush();
 el('explanation').textContent=description;el('status').textContent='Perspective WASM 실제 조회 · 읽기 전용';
 Object.assign(document.body.dataset,{ready:'true',mode,scope,symbol});
}
function requestRender(){queue=queue.then(render).catch(e=>{document.body.dataset.ready='false';el('status').textContent=String(e);throw e;});return queue;}
async function init(){const date=new URL(location.href).searchParams.get('date');if(!/^\d{4}-\d{2}-\d{2}$/.test(date??''))throw Error('Exact date required');const response=await fetch('./research-dto.json?'+new URLSearchParams({date}),{cache:'no-store'});if(!response.ok)throw Error('Missing DTO');const dto=await response.json();
 if(dto.meta.formal!==false||dto.meta.fill_eligible!==false||dto.meta.provider_calls!==0||dto.meta.db_writes!==0||dto.meta.data_date!==date||!Array.isArray(dto.risk)||dto.risk.length<1||dto.risk.length>40||!Array.isArray(dto.flow)||dto.flow.length>dto.risk.length*10||dto.meta.risk_count!==dto.risk.length||dto.meta.flow_row_count!==dto.flow.length)throw Error('Unexpected proof scope');
 el('basis').textContent='기준일 '+date+' · 실제 공개 관측 자료 · 읽기 전용';el('back').href='/v2?'+new URLSearchParams({date,view:'observations'});el('riskcount').textContent=String(dto.risk.length);el('membercount').textContent=dto.meta.formal_summary_member_count+' / '+dto.meta.other_count+(dto.meta.unknown_count?' / 미확인 '+dto.meta.unknown_count:'');el('flowcount').textContent=String(dto.flow.length);
 const flowCodes=new Set(dto.flow.map(x=>x.code));for(const x of dto.risk.filter(x=>flowCodes.has(x.code))){const o=document.createElement('option');o.value=x.code;o.textContent=x.code+' '+x.name;el('symbol').append(o);}if(flowCodes.size)el('symbol').value=el('symbol').options[0].value;if(!flowCodes.size){el('mode').querySelector('option[value="flow"]').disabled=true;el('flowcount').textContent='미확인';}
 worker=await perspective.worker();const risk=await worker.table(displayRiskSchema,{name:'risk',index:'종목코드'}),flow=await worker.table(displayFlowSchema,{name:'flow',index:'행ID'});await risk.update(displayRiskRows(dto.risk));flowTable=flow;flowSource=dto.flow;activeFlowCode=el('symbol').value;await flowTable.update(displayFlowRows(flowSource.filter(x=>x.code===activeFlowCode)));if(await flowTable.size()!==flowSource.filter(x=>x.code===activeFlowCode).length*3)throw Error('Selected flow table extent mismatch');await viewer.load(worker);
 for(const k of ['mode','scope','symbol'])el(k).addEventListener('change',requestRender);
 // Diagnostics always call actual loaded viewer view.
 window.krRisk=Object.freeze({currentRows:async()=>{const v=await viewer.getView();return v.to_json();},counts:async()=>({risk:await risk.size(),activeFlowCells:await flow.size(),sourceFlowRows:flowSource.length})});
 await requestRender();}
init().catch(e=>{document.body.dataset.ready='false';el('status').textContent='초기화 실패: '+String(e);console.error(e);throw e;});
