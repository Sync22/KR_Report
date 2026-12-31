const selectedPaperTransport = Symbol.for("kr-report.paper-shadow.transport");
const paperProcess = globalThis as typeof globalThis & { [selectedPaperTransport]?: boolean | string };
const startupStatesKey=Symbol.for("kr-report.runtime.initializer-state");
type StartupState="STARTING" | "RETRY_SCHEDULED" | "SETTLED" | "FAILED";
const startupProcess=globalThis as typeof globalThis & { [startupStatesKey]?:Map<string,StartupState> };

export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const journal = process.env.NEXT_RUNTIME === "nodejs"
    ? await import("./server/toss-runtime-evidence.ts").catch(() => null)
    : null;
  const jobs:Promise<void>[] = [];
  const states=startupProcess[startupStatesKey] ??= new Map<string,StartupState>();
  const retryable=(worker:string,result:string)=>result==="START_FAILED" ||
    (worker==="ws"&&["MAILBOX_PATH_UNAVAILABLE","SIGNER_CONTRACT_REJECTED","SIGNER_UNAVAILABLE"].includes(result));
  function start(worker:string, boot:()=>Promise<unknown>, retryableResults:readonly string[] = []) {
    if(states.has(worker))return;
    states.set(worker,"STARTING");
    const record=(phase:string)=>journal?.recordBoot(worker,phase);
    const scheduleRetry=(phase:string)=>{
      if(!retryable(worker,phase) && !retryableResults.includes(phase))return false;
      if(!journal?.claimBootRetry(worker)) {
        states.set(worker,"FAILED");
        record("RETRY_BUDGET_EXHAUSTED");
        return true;
      }
      states.set(worker,"RETRY_SCHEDULED");
      record("INTERNAL_RETRY_SCHEDULED");
      try{
        const timer=setTimeout(()=>{
          if(states.get(worker)!=="RETRY_SCHEDULED")return;
          states.set(worker,"STARTING");
          launch();
        },5_000);
        timer.unref();
      }catch{
        states.set(worker,"FAILED");
        record("RETRY_SCHEDULE_FAILED");
      }
      return true;
    };
    const launch=()=>{
      jobs.push((async()=>{
        record("STARTING");
        let phase:string;
        try {
          const result = await boot();
          // A returned state records initializer behavior, not collected data.
          phase=typeof result==="string" ? result : "INITIALIZER_RETURNED";
          record(phase);
        } catch {
          phase="START_FAILED";
          record(phase);
          console.warn("[stock-monitor] initializer failed",worker);
        }
        if(!scheduleRetry(phase))states.set(worker,"SETTLED");
      })());
    };
    launch();
  }
  if (process.env.STOCK_MONITOR_SECTOR_WORKER === "1")
    start("sector", async()=> (await import("./server/toss-sector-runtime.ts")).startSectorWorker());
  if (process.env.STOCK_MONITOR_SHARED_PRELIMINARY_CLOSE === "1")
    start("preliminary", async()=> (await import("./server/toss-close-runtime.ts")).startSharedPreliminaryClose());
  if (process.env.STOCK_MONITOR_SHARED_FINAL_CLOSE === "1")
    start("final", async()=> (await import("./server/toss-final-runtime.ts")).startSharedFinalClose());
  const mode = process.env.STOCK_MONITOR_PAPER_SHADOW_TRANSPORT ?? "rest";
  if (process.env.STOCK_MONITOR_PAPER_SHADOW_ENABLED === "1" && !paperProcess[selectedPaperTransport] &&
      (mode === "ws" || mode === "rest")) {
    if (mode === "ws") {
      if (process.env.STOCK_MONITOR_PAPER_MINUTE_OBSERVE_ENABLED === "1")
        start("minutes", async()=> (await import("./server/toss-paper-minute-capture.ts")).startPaperMinuteObservations());
      paperProcess[selectedPaperTransport]="STARTING";
      const boot=async()=>(await import("./server/toss-paper-ws-runtime.ts")).startPaperWebSocket();
      start("ws",boot,["MAILBOX_PATH_UNAVAILABLE","SIGNER_CONTRACT_REJECTED","SIGNER_UNAVAILABLE"]);
      paperProcess[selectedPaperTransport]=true;
    } else {
      paperProcess[selectedPaperTransport] = true;
      start("rest", async()=> (await import("./server/toss-paper-publisher.ts")).startPaperPublisher());
    }
  }
  await Promise.all(jobs);
}
