import { PUBLIC_OPERATOR_ARMED } from "./toss-recurring-kr-proof.ts";
import "server-only";
import { appendFileSync, closeSync, fsyncSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const retryableWorkers=new Set(["sector","preliminary","final","minutes","ws","rest"]);

function localBootDirectory() {
  if (!PUBLIC_OPERATOR_ARMED) return null;
  if(process.env.NODE_ENV!=="production" || process.env.COMPUTERNAME?.toUpperCase()!=="UNCONFIGURED_OPERATOR")return null;
  const base=process.env.LOCALAPPDATA, directory=process.env.STOCK_MONITOR_PAPER_PILOT_KEY_DIR;
  if(!base || !directory || !/^[A-Za-z]:[\\/]/.test(base) || directory!==join(base,"StockMonitor","PaperRelay"))return null;
  return directory;
}

// Startup only. No provider data, raw exceptions, environment or tokens.
export function recordBoot(worker:string,phase:string) {
  const directory=localBootDirectory();
  if(!directory)return;
  const now=Date.now();
  const session=new Date(now+32_400_000).toISOString().slice(0,10);
  try {
    appendFileSync(join(directory,"shadow-runtime-events-"+session+".jsonl"),
      JSON.stringify({schema:1,session,checkedAt:new Date(now).toISOString(),pid:process.pid,worker,phase})+"\n",
      {mode:0o600,flush:true});
  } catch {
    console.warn("[stock-monitor] startup journal unavailable",worker,phase);
  }
}

// One durable retry budget per local role and KST date. Only startup code
// claims this; a successful normal process restart does not consume the budget.
export function claimBootRetry(worker:string,now=Date.now()):boolean {
  const directory=localBootDirectory();
  if(!directory || !retryableWorkers.has(worker) || !Number.isFinite(now))return false;
  const session=new Date(now+32_400_000).toISOString().slice(0,10);
  const path=join(directory,"shadow-runtime-retry-"+session+"-"+worker+".used");
  let fd:number;
  try{fd=openSync(path,"wx",0o600);}catch(error){
    if((error as NodeJS.ErrnoException).code!=="EEXIST")console.warn("[stock-monitor] startup retry budget unavailable",worker);
    return false;
  }
  try{
    writeFileSync(fd,JSON.stringify({schema:1,session,worker,pid:process.pid,claimedAt:new Date(now).toISOString(),attempt:1}));
    fsyncSync(fd);
    return true;
  }catch{
    console.warn("[stock-monitor] startup retry budget write failed",worker);
    return false;
  }finally{try{closeSync(fd);}catch{}}
}
