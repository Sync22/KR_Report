"use client";
import {useEffect,useState} from "react";
import {isStockSearchSnapshot,type StockSearchItem} from "@/domain/stocks";
import type {DiscoveryRank} from "@/server/v2-discovery";
import styles from "./v2-preview.module.css";

type Pick={code:string;name:string};
const storageKey="kr-report-v2-favorites-v1";
const validPick=(r:unknown):r is Pick=>!!r&&typeof r==="object"&&"code" in r&&typeof r.code==="string"&&/^\d{6}$/.test(r.code)&&"name" in r&&typeof r.name==="string"&&r.name.length>0;
export function StockLookup({date,choose}:{date:string;choose:(code:string)=>void}){
 const [query,setQuery]=useState("");
 const [result,setResult]=useState<{query:string;items:StockSearchItem[];failed:boolean}|null>(null);
 const term=query.trim();
 useEffect(()=>{
  if(!term)return;
  const controller=new AbortController();
  const timer=setTimeout(async()=>{
   try{
    const res=await fetch("/api/stocks/search?"+new URLSearchParams({date,q:term,limit:"8"}),{signal:controller.signal,cache:"no-store"});
    const data:unknown=await res.json();
    if(!res.ok||!isStockSearchSnapshot(data,date,term))throw Error("search unavailable");
    if(!controller.signal.aborted)setResult({query:term,items:data.items,failed:false});
   }catch{if(!controller.signal.aborted)setResult({query:term,items:[],failed:true});}
  },250);
  return()=>{clearTimeout(timer);controller.abort();};
 },[date,term]);
 const current=result?.query===term?result:null;
 function select(code:string){setQuery("");choose(code);}
 return <div className={styles.discoverySearch} data-v2-stock-search="true">
  <form onSubmit={e=>{e.preventDefault();if(current?.items.length)select(current.items[0].stock_code);}}>
   <label className={styles.searchIcon} htmlFor="v2-stock-search">⌕</label><input id="v2-stock-search" type="search" value={query} maxLength={40} onChange={e=>setQuery(e.target.value)} placeholder="종목명 또는 종목코드 검색" autoComplete="off" aria-label="종목명 또는 종목코드 검색" onKeyDown={e=>{if(e.key==="Escape")setQuery("");}}/>
   <span>저장 종목</span>
  </form>
  {term&&<div className={styles.searchResults} aria-label="종목 검색 결과">
   {!current?<p role="status">검색 중…</p>:current.failed?<p role="status">저장 종목 조회 실패</p>:current.items.length?current.items.map(item=><button type="button" key={item.stock_code} data-v2-search-code={item.stock_code} onClick={()=>select(item.stock_code)}><b>{item.stock_name}</b><small>{item.stock_code} · {item.market??"시장 미확인"}</small></button>):<p role="status">일치하는 저장 종목 없음</p>}
  </div>}
 </div>;
}
export function DiscoveryRail({rank,selected,choose}:{rank:DiscoveryRank|null;selected:Pick|undefined;choose:(code:string)=>void}){
 const [favorites,setFavorites]=useState<Pick[]>([]);
 const [tab,setTab]=useState<"rank"|"favorites">("rank");
 const [persistError,setPersistError]=useState(false);
 useEffect(()=>{try{const raw:unknown=JSON.parse(localStorage.getItem(storageKey)??"[]");if(Array.isArray(raw))setFavorites(raw.filter(validPick).slice(0,10));}catch{setPersistError(true);}},[]);
 const isFavorite=!!selected&&favorites.some(r=>r.code===selected.code);
 function toggle(){
  if(!selected)return;
  if(!isFavorite&&favorites.length>=10)return;
  const next=isFavorite?favorites.filter(r=>r.code!==selected.code):[...favorites,{code:selected.code,name:selected.name}];
  try{localStorage.setItem(storageKey,JSON.stringify(next));setFavorites(next);setPersistError(false);}catch{setPersistError(true);}
 }
 const rows=tab==="rank"?(rank?.rows??[]):favorites;
 return <section className={styles.discoveryPanel} data-v2-discovery="true" aria-label="종목 탐색">
  <div className={styles.sectionHead}><div><span className={styles.eyebrow}>MARKET / WATCHLIST</span><h2>종목 탐색</h2></div><button type="button" className={styles.favoriteButton} aria-pressed={isFavorite} disabled={!selected||(!isFavorite&&favorites.length>=10)} onClick={toggle}>{isFavorite?"★ 즐겨찾기":"☆ 즐겨찾기"}</button></div>
  <div className={styles.discoveryTabs}><button type="button" aria-pressed={tab==="rank"} onClick={()=>setTab("rank")}>코스피 거래대금 10</button><button type="button" aria-pressed={tab==="favorites"} onClick={()=>setTab("favorites")}>즐겨찾기 {favorites.length}/10</button></div>
  {tab==="rank"?<p className={styles.rankBasis} data-v2-rank-basis={rank?.basis} data-v2-rank-source={rank?.source??(rank?"KRX":undefined)}>{rank?(rank.source==="NAVER"?"네이버 종가 관측 · "+rank.basis+" · 상위 "+rank.observedRows+"행, ETF 제외":"KRX 과거 저장 · "+rank.basis+" · "+rank.count+"종목 기준"):"검증된 코스피 저장 순위 없음"}</p>:<p className={styles.rankBasis}>이 브라우저에만 저장 · 종목 선택 후 ☆</p>}
  <div className={styles.discoveryRows}>
   {rows.length?rows.map((r,i)=><button type="button" key={r.code} data-v2-rank-row={tab==="rank"?"true":undefined} data-v2-discovery-code={r.code} aria-pressed={selected?.code===r.code} onClick={()=>choose(r.code)}><span>{i+1}</span><b>{r.name}</b><small>{r.code}</small>{tab==="rank"&&"turnover" in r?<strong>{(Number(r.turnover)/1e8).toLocaleString("ko-KR",{maximumFractionDigits:0})}억</strong>:null}</button>):<p className={styles.muted}>{tab==="favorites"?"아직 즐겨찾기 없음":"저장 범위가 부족합니다."}</p>}
  </div>
  {persistError&&<p role="status" className={styles.muted}>브라우저 저장소 접근 실패</p>}
 </section>;
}
