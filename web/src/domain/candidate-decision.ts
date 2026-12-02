export const CANDIDATE_SELECTION_POLICY_VERSION = "stored-candidate-evidence-v1";

export type CandidateEvidenceReceipt = {
  kind: "REPORT" | "SUMMARY" | "NEWS" | "PRICE" | "FLOW" | "COHORT";
  reference: string;
  received_at: string | null;
  published_at?: string;
  publication_time_precision?: "DATE_ONLY" | "SOURCE_TIMESTAMP";
};

export type CandidateAdverseNewsEvidence = {
  reference: string;
  source: string;
  stock_code: string;
  business_date: string;
  relevance: "direct";
  lineage_type: "independent";
  published_at: string;
  publication_time_precision: "DATE_ONLY" | "SOURCE_TIMESTAMP";
  received_at: string;
};

export type LegacyCandidateAdverseNewsReference = {
  reference: string;
  received_at: string | null;
  source?: never;
  stock_code?: never;
  business_date?: never;
  relevance?: never;
  lineage_type?: never;
  published_at?: never;
  publication_time_precision?: never;
};

export type CandidateDecisionRow = {
  stock_code: string;
  stock_name: string;
  fallback_rank: number | null;
  sort_tuple?: {
    eligible: boolean;
    value_signal: number;
    signal: number;
    density: number;
    report_count: number;
    broker_count: number;
    turnover: number;
    stock_code: string;
  };
  why_notable: string[];
  missing_information: string[];
  report_count: number;
  broker_count: number;
  broker_targets: {
    broker: string;
    target: number;
    reference: string;
    received_at: string | null;
    business_date?: string;
    published_at?: string;
    publication_time_precision?: "DATE_ONLY" | "SOURCE_TIMESTAMP";
  }[];
  adverse_news: (CandidateAdverseNewsEvidence | LegacyCandidateAdverseNewsReference)[];
  news_complete: boolean;
  news_collection_status?: "COMPLETE" | "INCOMPLETE" | "FAILED" | "NOT_RECORDED";
  receipts: CandidateEvidenceReceipt[];
};

export type CandidateDecisionSource = {
  selection_basis: "regular_session_news_cohort" | "stored_candidate_evidence";
  selection_event_at: string | null;
  top2: string[];
  close_top2: string[] | null;
  population: CandidateDecisionRow[];
  excluded_missing_code_count: number;
};

export type CandidateDataCompletenessStatus = "COMPLETE" | "PARTIAL" | "NOT_RECORDED";

export type CandidateDataCompleteness = {
  reports: CandidateDataCompletenessStatus;
  news: CandidateDataCompletenessStatus;
  toss_price: CandidateDataCompletenessStatus;
  toss_flow: CandidateDataCompletenessStatus;
  close_snapshot: CandidateDataCompletenessStatus;
};

export type CandidateCaptureEventReference = {
  event_id: number;
  component: string;
  event_type: string;
  status: string;
  event_time: string;
};

export type CandidateInitialComparison = {
  initial_decision_id: string | null;
  status: "COMPARED" | "INITIAL_MISSING";
  initial_top2: string[] | null;
  close_top2: string[];
  added: string[];
  removed: string[];
  order_changed: boolean;
};

export type CandidateObservationReference = { stock_code: string; observation_id: string };

export type CandidateDecisionInput = CandidateDecisionSource & {
  business_date: string;
  phase: "INITIAL" | "CLOSE";
  origin: "CAPTURED" | "RECONSTRUCTED";
  captured_at: string;
  decision_as_of: string | null;
  policy_version: string;
  selector_revision: string | null;
  closed_observations: { stock_code: string; reason: string; received_at: string }[];
  capture_outcome?: "COMPLETE" | "PARTIAL";
  data_completeness?: CandidateDataCompleteness;
  capture_event_reference?: CandidateCaptureEventReference;
  capture_trigger_event_reference?: CandidateCaptureEventReference;
  initial_input_sha256?: string;
  close_input_sha256?: string;
  initial_comparison?: CandidateInitialComparison;
};

export type CandidateDecision = CandidateDecisionInput & {
  schema_version: 1 | 2;
  observations: CandidateObservationReference[];
  input_hash: string;
  result_hash: string;
  decision_id: string;
};
