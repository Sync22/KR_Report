import type { ChartExplorerBar } from "./chart-explorer.ts";
import type { ChartLabAnalysis } from "./chart-lab/analysis.ts";

export type V2StoredReplay = {
  requestedDate:string;
  source:"KRX stored OHLCV"|"NAVER public daily OHLCV";
  basis:string;
  first:string;
  count:number;
  calendarMatch:boolean;
  dateEvidence?:string;
  bars:ChartExplorerBar[];
  analysis:Pick<ChartLabAnalysis,"version"|"basis"|"indicators"|"entry"|"lowEntry"|"patterns">;
};
