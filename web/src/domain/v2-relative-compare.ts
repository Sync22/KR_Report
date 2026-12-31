export type CloseObservation={date:string;close:number};
export type CompareSeries={name:string;code:string;bars:CloseObservation[]};
export type RelativeCompare={basis:string;first:string;dates:string[];series:{name:string;code:string;values:number[];currentClose:number;returnPct:number;matched:number;unmatched:number}[]};
export function alignRelativeSeries(input:CompareSeries[],period:number,basis:string):RelativeCompare|null{
 if(input.length<2||![5,22,63,126,252].includes(period)||!/^(\d{4})-(\d{2})-(\d{2})$/.test(basis)||new Set(input.map(s=>s.code)).size!==input.length)return null;
 if(input.some(s=>!s.bars.length||s.bars.at(-1)?.date!==basis||s.bars.some((b,i)=>!Number.isFinite(b.close)||b.close<=0||b.date>basis||(i>0&&b.date<=s.bars[i-1].date))))return null;
 const maps=input.map(s=>new Map(s.bars.map(b=>[b.date,b.close])));
 const dates=input[0].bars.map(b=>b.date).filter(d=>maps.every(m=>m.has(d))).slice(-(period+1));
 if(dates.length<2||dates.at(-1)!==basis)return null;
 return {basis,first:dates[0],dates,series:input.map((s,i)=>{const m=maps[i],base=m.get(dates[0])!,last=m.get(basis)!;return {name:s.name,code:s.code,values:dates.map(d=>m.get(d)!/base*100),currentClose:last,returnPct:(last/base-1)*100,matched:dates.length,unmatched:s.bars.filter(b=>b.date>=dates[0]&&b.date<=basis).length-dates.length};})};
}