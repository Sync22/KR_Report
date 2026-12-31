export type AdmissionRequest = {
  requestedSession:string;
  approvedSymbols:readonly string[];
  accountWideConfirmed:boolean;
  existingConnections:0|1;
  checkedAt:string;
};
const OFFSET=9*60*60_000;
const CODE=/^[A-Z0-9]{6}$/;
const STAMP=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
function local(time:number) {
  const d=new Date(time+OFFSET);
  const stamp=d.toISOString();
  return {day:stamp.slice(0,10),time:stamp.slice(11,19),weekday:d.getUTCDay()>=1 && d.getUTCDay()<=5};
}
/**
 * Materializes validated manifest objects only. This does not attest account
 * inventory or write files. The caller must independently verify the source
 * of the symbols and proof, the consumer process and any existing hard block.
 */
export function prepareVerifiedPaperAdmission(input:AdmissionRequest,now:number) {
  if(!Number.isFinite(now)) throw new TypeError("INVALID_CLOCK");
  const current=local(now);
  if(input.requestedSession!==current.day || !current.weekday || current.time<"08:58:00" || current.time>="15:20:00")
    throw new Error("WRONG_SESSION_OR_WINDOW");
  if(input.accountWideConfirmed!==true || (input.existingConnections!==0 && input.existingConnections!==1) ||
     typeof input.checkedAt!=="string" || !STAMP.test(input.checkedAt))
    throw new Error("ACCOUNT_WIDE_PROOF_REQUIRED");
  const checked=Date.parse(input.checkedAt);
  if(!Number.isFinite(checked) || checked>now || now-checked>300_000 || local(checked).day!==current.day ||
     local(checked).time<"08:58:00")
    throw new Error("STALE_ACCOUNT_WIDE_PROOF");
  if(!Array.isArray(input.approvedSymbols) || !input.approvedSymbols.length || input.approvedSymbols.length>10 ||
     input.approvedSymbols.some(s=>typeof s!=="string" || !CODE.test(s)) ||
     new Set(input.approvedSymbols).size!==input.approvedSymbols.length)
    throw new Error("CURRENT_APPROVED_SYMBOLS_REQUIRED");
  return {
    watchlist:{enabled:true,session:current.day,symbols:[...input.approvedSymbols]},
    slot:{enabled:true,session:current.day,reservedFor:"private-kr-orderbook",accountWideConfirmed:true,
      existingConnections:input.existingConnections,checkedAt:input.checkedAt}
  };
}