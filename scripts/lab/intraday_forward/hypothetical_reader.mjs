
import {createPrivateKey,createPublicKey,privateDecrypt,verify,createHash} from "node:crypto";
import {readFileSync,lstatSync,existsSync} from "node:fs";
import {open} from "node:fs/promises";
import {isAbsolute,join} from "node:path";
import {performance} from "node:perf_hooks";
import {setTimeout as delay} from "node:timers/promises";

const SYMBOL=/^[A-Z0-9]{6}$/;
const GENERATION=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const STAMP=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const KST=9*60*60_000;
function canonical(x){if(x===null||typeof x!=="object")return JSON.stringify(x);if(Array.isArray(x))return "["+x.map(canonical).join(",")+"]";return "{"+Object.keys(x).sort().map(k=>JSON.stringify(k)+":"+canonical(x[k])).join(",")+"}";}
function verifiedClock(){
 if(process.env.KR_PAPER_ROLLING_AUTHORITY!=="1")return ["09:01:00","15:20:00"];
 if(process.env.KR_PAPER_ROLLING_AUTHORITY==="1")throw Error("PUBLIC_UNARMED_AUTHORITY");
 const now=Date.now(),d=new Date(now+KST).toISOString().slice(0,10);
 const p=join("__UNCONFIGURED_CALENDAR_DIR__",d+".json");
 const st=lstatSync(p);if(!st.isFile()||st.isSymbolicLink()||st.size>262144||existsSync(p+".conflict"))throw Error("KR_CALENDAR_FILE");
 const raw=readFileSync(p);if(raw.length!==st.size)throw Error("KR_CALENDAR_RACE");
 const x=JSON.parse(raw.toString("utf8")),{proofSha256,...body}=x;
 if(x.schema!==1||x.source!=="KR_TRADING_CALENDAR_V2"||x.approvalRef!==""||x.seedSha256!=="0000000000000000000000000000000000000000000000000000000000000000"||x.state!=="VERIFIED_TRADING_DAY"||x.session!==d||proofSha256!==createHash("sha256").update(canonical(body)).digest("hex"))throw Error("KR_CALENDAR_PROOF");
 const times=[x.openAt,x.closeAt,x.wsStartAt,x.paperEndAt,x.checkedAt].map(v=>typeof v==="string"&&v.startsWith(d+"T")&&STAMP.test(v)?Date.parse(v):NaN);
 const [op,cl,start,end,checked]=times;
 if(times.some(v=>!Number.isFinite(v))||start!==op+60_000||end!==cl-600_000||!(start<end)||checked>now)throw Error("KR_CALENDAR_TIME");
 return [x.wsStartAt.slice(11,19),x.paperEndAt.slice(11,19)];
}
const [SESSION_OPEN,SESSION_CLOSE]=verifiedClock();
export function paperReaderPaths(host,localAppData) {
  if (host==="UNCONFIGURED_OPERATOR") {
    if (!localAppData || !isAbsolute(localAppData)) throw Error("MING local application directory required");
    const keys=join(localAppData,"StockMonitor","PaperRelay");
    return {base:join(keys,"operator-paper-wire","ws-collect"),
      signer:join(keys,"operator-public.pem"),recipient:join(keys,"operator-paper-private.pem")};
  }
  if (host!=="UNCONFIGURED_DEVELOPMENT") throw Error("unsupported paper host");
  const keys=process.env.STOCK_MONITOR_RELAY_KEY_DIR;
  const relayRoot=process.env.STOCK_MONITOR_RELAY_ROOT;
  if(!keys||!relayRoot||!isAbsolute(keys)||!isAbsolute(relayRoot))throw Error("UNCONFIGURED_RELAY");
  return {base:join(relayRoot,"ws-collect"),
    signer:join(keys,"operator-public.pem"),recipient:join(keys,"development-private.pem")};
}
const parseTime=value=>typeof value==="string" && STAMP.test(value) ? Date.parse(value) : NaN;
const sessionAt=now=>new Date(now+9*60*60*1000).toISOString().slice(0,10);
const sessionClock=now=>new Date(now+KST).toISOString().slice(11,19);
const summary=(symbols,freshSymbols=[],state="incomplete",reason)=>({
  state,expectedSymbols:symbols.length,observedSymbols:freshSymbols.length,
  missingSymbols:symbols.filter(symbol=>!freshSymbols.includes(symbol)),...(reason?{reason}:{})
});

async function signed(path,signer,recipient,now) {
  let file;
  let reason="FILE_UNREADABLE";
  try {
    file=await open(path,"r");
    const buffer=Buffer.alloc(769);
    const {bytesRead}=await file.read(buffer,0,buffer.length,0);
    const at=now();
    if(bytesRead===buffer.length) return {error:"FILE_OVERSIZE"};
    reason="ENVELOPE_INVALID";
    const frame=JSON.parse(buffer.toString("utf8",0,bytesRead));
    if(frame?.v!==1 || typeof frame.enc!=="string" || frame.enc.length!==512 ||
       typeof frame.sig!=="string" || frame.sig.length!==88) return {error:reason};
    const enc=Buffer.from(frame.enc,"base64"),sig=Buffer.from(frame.sig,"base64");
    reason="SIGNATURE_UNVERIFIED";
    if(enc.length!==384 || sig.length!==64 || !verify(null,enc,signer,sig)) return {error:reason};
    reason="PAYLOAD_UNREADABLE";
    return {value:JSON.parse(privateDecrypt({key:recipient,oaepHash:"sha256"},enc).toString("utf8")),at};
  }catch(error){return {error:error?.code==="ENOENT"?"FILE_MISSING":reason};}
  finally{if(file) await file.close().catch(()=>{});}
}

function generation(record) {
  const value=record?.value;
  if(value?.kind!=="ws-generation" || value.open!==true || !GENERATION.test(value.id ?? "") ||
     value.session!==sessionAt(record.at) || !Number.isFinite(parseTime(value.openedAt)) ||
     parseTime(value.openedAt)>record.at) return null;
  return value;
}

export async function inspectWsCollection(directory,symbols,signer,recipient,now=Date.now,
    {uncertaintyMs=0,sleep=delay}={}) {
  if(!Number.isFinite(uncertaintyMs)||uncertaintyMs<0||uncertaintyMs>60_000)
    throw RangeError("invalid clock uncertainty");
  if(!Array.isArray(symbols) || symbols.length<1 || symbols.length>10 || !symbols.every(symbol=>SYMBOL.test(symbol)) ||
     new Set(symbols).size!==symbols.length) throw RangeError("1 to 10 unique symbols required");
  const marker=join(directory,"generation.json");
  const firstFile=await signed(marker,signer,recipient,now);
  const first=generation(firstFile);
  if(!first) return {state:"no_active_generation",reason:firstFile.error??"MARKER_NOT_ACTIVE",collectOnly:true,
    session:null,checkedAt:new Date(now()).toISOString(),freshSymbols:[],coverage:summary(symbols,[],"unavailable",firstFile.error??"MARKER_NOT_ACTIVE"),
    books:[],providerCalls:0,fillEligible:false};
  const inputs=await Promise.all(symbols.map(symbol=>signed(join(directory,symbol+".json"),signer,recipient,now)));
  const firstReads=new Map();
  // A lower clock bound preceding source time is uncertainty, not proof
  // the source is in the future. Do not accept it; re-read once later.
  const retry=inputs.flatMap((item,index)=>{
    const raw=item.value,source=parseTime(raw?.timestamp),age=item.at-source;
    if(item.error||raw?.kind!=="ws-collect"||raw.generation!==first.id||raw.symbol!==symbols[index]||
       !Number.isFinite(age)||age>=0||age+uncertaintyMs<0||-age+2>500||uncertaintyMs>1000)return [];
    firstReads.set(index,{sourceAt:raw.timestamp,receivedLower:new Date(item.at).toISOString(),
      ageLowerMilliseconds:age,ageUpperMilliseconds:age+uncertaintyMs,reason:"SOURCE_TIME_UNCERTAIN"});
    return [{index,wait:-age+2}];
  });
  if(retry.length){
    await sleep(Math.max(...retry.map(row=>row.wait)));
    await Promise.all(retry.map(async ({index})=>{
      inputs[index]=await signed(join(directory,symbols[index]+".json"),signer,recipient,now);
    }));
  }
  const lastFile=await signed(marker,signer,recipient,now);
  const last=generation(lastFile);
  if(!last || first.id!==last.id || first.openedAt!==last.openedAt || first.session!==last.session) {
    const reason=lastFile.error??"GENERATION_CHANGED_DURING_READ";
    return {state:"generation_changed",reason,collectOnly:true,session:first.session,checkedAt:new Date(now()).toISOString(),
      freshSymbols:[],coverage:summary(symbols,[],"unavailable",reason),books:[],providerCalls:0,fillEligible:false};
  }
  const checked=now();
  const books=inputs.map((item,index)=>{
    const symbol=symbols[index], raw=item?.value;
    if(item.error) return {symbol,state:"awaiting_current_generation",reason:item.error};
    if(raw?.kind!=="ws-collect" || raw.generation!==last.id || raw.symbol!==symbol){
      return {symbol,state:"wrong_generation",reason:raw?.generation===last.id?"SYMBOL_MISMATCH":"GENERATION_MISMATCH"};
    }
    const source=parseTime(raw.timestamp), age=item.at-source;
    const validBook=[raw.bid,raw.ask,raw.bidSize,raw.askSize].every(x=>Number.isSafeInteger(x) && x>0 && x<=10**10);
    const verifiedAge=checked-source;
    const clock=Number.isFinite(source)?sessionClock(source):"";
    const reason=!Number.isFinite(source) || source<=parseTime(last.openedAt) || sessionAt(source)!==last.session
      ? "SOURCE_SESSION_INVALID" : clock<SESSION_OPEN || clock>=SESSION_CLOSE ? "SOURCE_OUTSIDE_APPROVED_SESSION"
      : age<0 || verifiedAge<0 ? (age+uncertaintyMs<0 || verifiedAge+uncertaintyMs<0
          ? "SOURCE_FUTURE" : "SOURCE_TIME_UNCERTAIN")
      : age+uncertaintyMs>4000 || verifiedAge+uncertaintyMs>4000 ? "SOURCE_TTL_EXPIRED"
      : raw.market!=="TOSS_KR_INTEGRATED" || raw.phase!=="unknown" ? "MARKET_OR_PHASE_MISMATCH"
      : !validBook || raw.bid>=raw.ask ? "BOOK_INVALID" : null;
    return {symbol,state:reason?"ineligible":"fresh_collect_only",reason,sourceAt:raw.timestamp,
      receivedAt:new Date(item.at).toISOString(),generation:last.id,phase:"unknown",
      ageAtReadMilliseconds:age,ageAtCheckMilliseconds:verifiedAge,
      ageAtReadUpperMilliseconds:age+uncertaintyMs,ageAtCheckUpperMilliseconds:verifiedAge+uncertaintyMs,
      ...(firstReads.has(index)?{firstRead:firstReads.get(index)}:{}),
      bid:raw.bid,bidSize:raw.bidSize,ask:raw.ask,askSize:raw.askSize};
  });
  const freshSymbols=books.filter(book=>book.state==="fresh_collect_only").map(book=>book.symbol);
  const coverageState=freshSymbols.length===symbols.length?"complete":freshSymbols.length?"incomplete":"unavailable";
  return {state:"active",collectOnly:true,generation:last.id,session:last.session,openedAt:last.openedAt,
    checkedAt:new Date(checked).toISOString(),freshSymbols,coverage:summary(symbols,freshSymbols,coverageState,
      freshSymbols.length?undefined:"NO_FRESH_BOOKS"),books,providerCalls:0,fillEligible:false};
}

if (import.meta.main) {
  const [offsetText,...args]=process.argv.slice(2);
  const uncertaintyMs=args[0]==="--uncertainty-ms"?Number(args.splice(0,2)[1]):0;
  const symbols=args;
  const offset=Number(offsetText);
  if (!Number.isFinite(offset) || Math.abs(offset)>30_000) throw Error("calibrated offset required");
  const wall=Date.now(), monotonic=performance.now();
  const clock=()=>Math.floor(wall+performance.now()-monotonic+offset);
  const paths=paperReaderPaths((process.env.COMPUTERNAME ?? "").toUpperCase(),process.env.LOCALAPPDATA);
  const signer=createPublicKey(readFileSync(paths.signer));
  const recipient=createPrivateKey(readFileSync(paths.recipient));
  const snapshot=await inspectWsCollection(paths.base,symbols,signer,recipient,clock,{uncertaintyMs});
  if (Math.abs(Date.now()-(clock()-offset))>100) throw Error("clock stepped while reading");
  console.log(JSON.stringify(snapshot));
}
