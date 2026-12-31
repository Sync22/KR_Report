import {getStoredMinute} from "../../../server/v2-stored-minute.ts";
import {isV2PublishedObservation} from "../../../server/v2-chart-replay.ts";
export const runtime="nodejs";
export const dynamic="force-dynamic";
const headers={"Cache-Control":"no-store","X-Content-Type-Options":"nosniff"};
export function GET(request:Request){
 if(!isV2PublishedObservation(request.headers.get("host"),request.headers.get("x-forwarded-host")))return new Response(null,{status:403,headers});
 const q=new URL(request.url).searchParams;
 if(q.size!==2||q.getAll("date").length!==1||q.getAll("symbol").length!==1)return new Response(null,{status:400,headers});
 const result=getStoredMinute(q.get("date")!,q.get("symbol")!,request.headers.get("host"),request.headers.get("x-forwarded-host"));
 return result?Response.json(result,{headers}):new Response(null,{status:404,headers});
}
