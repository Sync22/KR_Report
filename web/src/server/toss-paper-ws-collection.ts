
import "server-only";
import type { KeyObject } from "node:crypto";
import { performance } from "node:perf_hooks";
import { lstat, mkdir, readdir, realpath, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { PaperOrderbookQuote } from "./toss-openapi.ts";
import type { WsGeneration } from "./toss-paper-ws.ts";
import { encodePaperPacket, replaceJson } from "./toss-paper-publisher.ts";

const cacheName = /^[A-Z0-9]{6}\.json$/;
const symbolName = /^[A-Z0-9]{6}$/;
export const WS_COLLECTION_DIR = "ws-collect";

export function createWsCollectionLane(mailbox:string,recipient:KeyObject,signer:KeyObject,
  timing?:(event:Record<string,unknown>)=>void) {
  let next:Promise<unknown> = Promise.resolve();
  let active:WsGeneration | null = null;
  let requested:WsGeneration | null = null;
  const root = join(mailbox,WS_COLLECTION_DIR);

  async function directory() {
    const parent = await realpath(mailbox);
    await mkdir(root,{recursive:true});
    const info = await lstat(root);
    if (!info.isDirectory() || info.isSymbolicLink() ||
        (await realpath(root)).toLowerCase() !== join(parent,WS_COLLECTION_DIR).toLowerCase()) {
      throw new Error("WS collection directory is outside the configured mailbox");
    }
    return root;
  }
  function serial<T>(operation:() => Promise<T>):Promise<T> {
    const result=next.then(operation);
    next=result.catch(()=>{});
    return result;
  }
  async function marker(path:string,generation:WsGeneration,open:boolean) {
    await replaceJson(path,"generation",encodePaperPacket({kind:"ws-generation",...generation,open},recipient,signer));
  }
  async function clearCache(path:string) {
    const entries=await readdir(path,{withFileTypes:true});
    for (const entry of entries) {
      if (entry.isFile() && cacheName.test(entry.name)) await unlink(join(path,entry.name));
    }
  }
  function begin(generation:WsGeneration) {
    requested=generation;
    active=null;
    return serial(async()=>{
      const path=await directory();
      await marker(path,generation,false);
      await clearCache(path);
      if (requested?.id !== generation.id) return;
      await marker(path,generation,true);
      if (requested?.id === generation.id) active=generation;
    });
  }
  function end(generation:WsGeneration) {
    if (requested?.id !== generation.id) return Promise.resolve();
    requested=null;
    active=null;
    return serial(async()=>{
      const path=await directory();
      await marker(path,generation,false);
      await clearCache(path);
    });
  }
  function publish(quote:PaperOrderbookQuote,generation:WsGeneration,receivedAt?:number) {
    return serial(async()=>{
      if (active?.id !== generation.id || !symbolName.test(quote.symbol) ||
          Date.parse(quote.timestamp) <= Date.parse(generation.openedAt)) return false;
      const signStartedAt=performance.now();
      const packet=encodePaperPacket({
        ...quote,kind:"ws-collect",generation:generation.id,phase:"unknown",
      },recipient,signer);
      const signedAt=Date.now(),signMs=Math.max(0,Math.round(performance.now()-signStartedAt));
      const storeStartedAt=performance.now();
      await replaceJson(await directory(),quote.symbol,packet);
      const storedAt=Date.now(),storeMs=Math.max(0,Math.round(performance.now()-storeStartedAt));
      if(typeof receivedAt==="number"&&Number.isFinite(receivedAt)){
        try { timing?.({stage:"mailbox_timing",session:generation.session,generation:generation.id,
          symbol:quote.symbol,sourceAt:quote.timestamp,receivedAt,signedAt,storedAt,signMs,storeMs}); }
        catch { console.warn("Paper WS timing sample failed."); }
      }
      return active?.id === generation.id;
    });
  }
  return {begin,end,publish};
}
