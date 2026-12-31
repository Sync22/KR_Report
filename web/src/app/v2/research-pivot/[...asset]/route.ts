import {readFileSync,realpathSync} from "node:fs";
import {resolve} from "node:path";
import {createHash} from "node:crypto";
import {readObservedRisk,getPublicInvestorFlow,riskMetricKeys} from "../../../../server/v2-public-observation.ts";
import {getDailySnapshot} from "../../../../server/daily-snapshot.ts";
import {isBusinessDate,isDailySnapshot} from "../../../../domain/daily.ts";
import {isV2PublishedObservation} from "../../../../server/v2-chart-replay.ts";
export const runtime="nodejs";
export const dynamic="force-dynamic";
const allowed = new Set(["app.mjs","index.html","node_modules/@perspective-dev/client/dist/cdn/perspective-server.worker.js","node_modules/@perspective-dev/client/dist/cdn/perspective.js","node_modules/@perspective-dev/client/dist/wasm/perspective-js.wasm","node_modules/@perspective-dev/client/dist/wasm/perspective-migrate.wasm","node_modules/@perspective-dev/server/dist/wasm/perspective-server.memory64.wasm","node_modules/@perspective-dev/server/dist/wasm/perspective-server.wasm","node_modules/@perspective-dev/viewer-datagrid/dist/cdn/perspective-viewer-datagrid.js","node_modules/@perspective-dev/viewer/dist/cdn/perspective-viewer.js","node_modules/@perspective-dev/viewer/dist/css/pro-light.css","node_modules/@perspective-dev/viewer/dist/wasm/perspective-viewer.wasm","queries.mjs","research-dto.json","style.css"]);
const base=()=>resolve(process.cwd(),"../data/v2-perspective-pivot");
const headers={"Content-Security-Policy":"default-src 'none'; script-src 'self' blob: 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self'; worker-src 'self' blob:; img-src 'self' data: blob:; font-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'","X-Content-Type-Options":"nosniff","Cache-Control":"private, no-store","Referrer-Policy":"no-referrer"};
const types:Record<string,string>={html:"text/html; charset=utf-8",css:"text/css; charset=utf-8",mjs:"text/javascript; charset=utf-8",js:"text/javascript; charset=utf-8",json:"application/json; charset=utf-8",wasm:"application/wasm"};
type Ctx={params:Promise<{asset:string[]}>};
// A future date is rendered from current exact published native risk and
// same-date source receipts, never the historical 31-row static DTO.
function dynamicDto(date:string,host:string|null,forwarded:string|null){
 const risk=readObservedRisk(date);if(!risk||risk.rows.length>40)return null;
 let daily:ReturnType<typeof getDailySnapshot>|null=null;try{daily=getDailySnapshot(date);}catch{}
 const verified=isDailySnapshot(daily,date)?daily:null,valid=verified!==null,formalCodes=new Set(verified?.stocks.map(r=>r.stock_code)??[]);
 const rows=risk.rows.map(r=>({code:r.code,name:r.name,membership:valid?(formalCodes.has(r.code)?"FORMAL_SUMMARY_MEMBER":"OTHER_OBSERVED"):"UNVERIFIED_MEMBERSHIP",data_date:date,close_krw:r.close,observed_prices:300,formal:false,fill_eligible:false,...Object.fromEntries(riskMetricKeys.map(k=>[k,r.metrics[k].value]))}));
 const flows=rows.flatMap(r=>{const f=getPublicInvestorFlow(date,r.code,host,forwarded);
  return f?.basis===date?f.rows.map(x=>({id:r.code+"|"+x.date,code:r.code,date:x.date,foreign_net_shares:x.foreign,institution_net_shares:x.institution,individual_net_shares:x.individual})):[];});
 const member=rows.filter(r=>r.membership==="FORMAL_SUMMARY_MEMBER").length,other=rows.filter(r=>r.membership==="OTHER_OBSERVED").length;
 return {meta:{schema:1,data_date:date,formal:false,fill_eligible:false,provider_calls:0,db_writes:0,risk_count:rows.length,flow_row_count:flows.length,formal_summary_member_count:member,other_count:other,unknown_count:rows.length-member-other},risk:rows,flow:flows};
}
async function serve(req:Request,ctx:Ctx,head:boolean){
 if(!isV2PublishedObservation(req.headers.get("host"),req.headers.get("x-forwarded-host")))return new Response(null,{status:403,headers});
 const {asset}=await ctx.params,key=asset.join("/");
 if(!allowed.has(key)||asset.some(v=>v==="."||v===".."||v.includes("\\")))return new Response(null,{status:404,headers});
 try{
  const root=base(),file=resolve(root,key),manifest=resolve(root,"asset-manifest.json"),stamp=resolve(root,"asset-manifest.sha256");
  if(realpathSync(manifest)!==manifest||realpathSync(stamp)!==stamp)throw Error("redirected asset manifest");
  const metadata=readFileSync(manifest),pin=readFileSync(stamp,"utf8").trim();
  if(metadata.length>16_384||!/^[a-f0-9]{64}$/.test(pin)||createHash("sha256").update(metadata).digest("hex")!==pin)throw Error("asset manifest hash");
  const m=JSON.parse(metadata.toString("utf8")),pins=m.files;
  if(m.schema!==1||m.scope!=="VERIFIED_PUBLISHED_OBSERVATION_ASSETS"||!pins||Object.keys(pins).length!==allowed.size||!Object.keys(pins).every(k=>allowed.has(k)&&typeof pins[k]==="string"&&/^[a-f0-9]{64}$/.test(pins[k])))throw Error("asset manifest scope");
  if(realpathSync(root)!==root||realpathSync(file)!==file)throw Error("redirected asset");
  let bytes=readFileSync(file);
  if(bytes.length>30_000_000||createHash("sha256").update(bytes).digest("hex")!==pins[key])throw Error("asset hash");
  if(key==="research-dto.json"){
   const q=new URL(req.url).searchParams,date=q.get("date");
   if(q.size!==1||q.getAll("date").length!==1||!date||!isBusinessDate(date))return new Response(null,{status:400,headers});
   const historic=JSON.parse(bytes.toString("utf8"));
   if(historic.meta?.data_date!==date){
    const dto=dynamicDto(date,req.headers.get("host"),req.headers.get("x-forwarded-host"));
    if(!dto)return new Response(null,{status:404,headers});
    bytes=Buffer.from(JSON.stringify(dto),"utf8");
   }
  }
  const type=types[key.split(".").at(-1)??""];
  return new Response(head?null:new Uint8Array(bytes),{headers:{...headers,"Content-Type":type,"Content-Length":String(bytes.length)}});
 }catch{return new Response(null,{status:404,headers});}
}
export function GET(req:Request,ctx:Ctx){return serve(req,ctx,false);}
export function HEAD(req:Request,ctx:Ctx){return serve(req,ctx,true);}