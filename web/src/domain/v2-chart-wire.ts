import type {ChartLabIndicatorPoint} from "./chart-lab/indicators.ts";
import type {V2StoredReplay} from "./v2-chart-replay.ts";
import type {PublicMinuteReplay} from "../server/v2-public-observation.ts";
export type V2DisplayIndicator=Pick<ChartLabIndicatorPoint,"time"|"sma20"|"sma60"|"rsi14"|"atr14"|"donchianHigh20"|"donchianLow10"|"volumeRatio20">;
type Entry=V2StoredReplay["analysis"]["entry"];
type Low=V2StoredReplay["analysis"]["lowEntry"];
export type V2DisplayReplay=Omit<V2StoredReplay,"analysis">&{analysis:{version:V2StoredReplay["analysis"]["version"];basis:string;indicators:V2DisplayIndicator[];entry:{status:Entry["status"];rows:Pick<Entry["rows"][number],"id"|"name"|"signal">[]};lowEntry:{rows:(Pick<Low["rows"][number],"id"|"name"|"code">&{description:Pick<Low["rows"][number]["description"],"label">})[]};patterns:V2StoredReplay["analysis"]["patterns"]}};
export type V2DisplayMinute=Omit<PublicMinuteReplay,"indicators">&{indicators:V2DisplayIndicator[]};
function indicator(p:ChartLabIndicatorPoint):V2DisplayIndicator{
 return {time:p.time,sma20:p.sma20,sma60:p.sma60,rsi14:p.rsi14,atr14:p.atr14,donchianHigh20:p.donchianHigh20,donchianLow10:p.donchianLow10,volumeRatio20:p.volumeRatio20};
}
// Wire projection only: authoritative stored analysis and exact raw bars stay unchanged.
// Preserve every property consumed by the V2 UI, pattern geometry and chart cursor.
export function projectV2Daily(r:V2StoredReplay|null):V2DisplayReplay|null{
 if(!r)return null;
 const a=r.analysis;
 return {...r,analysis:{version:a.version,basis:a.basis,indicators:a.indicators.map(indicator),entry:{status:a.entry.status,rows:a.entry.rows.map(v=>({id:v.id,name:v.name,signal:v.signal}))},lowEntry:{rows:a.lowEntry.rows.map(v=>({id:v.id,name:v.name,code:v.code,description:{label:v.description.label}}))},patterns:a.patterns}};
}
export function projectV2Minute(r:PublicMinuteReplay|null):V2DisplayMinute|null{
 return r?{...r,indicators:r.indicators.map(indicator)}:null;
}