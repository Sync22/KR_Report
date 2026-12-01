export const CANDIDATE_SELECTION_POLICY_VERSION = "stored-candidate-evidence-v1";

export type CandidateEvidenceReceipt = {
  kind: "REPORT" | "SUMMARY" | "NEWS" | "PRICE" | "FLOW" | "COHORT";
  reference: string;
  received_at: string | null;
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
  broker_targets: { broker: string; target: number; reference: string; received_at: string | null; business_date?: string }[];
  adverse_news: { reference: string; received_at: string | null }[];
  news_complete: boolean;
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

export type CandidateDecisionInput = CandidateDecisionSource & {
  business_date: string;
  phase: "INITIAL" | "CLOSE";
  origin: "CAPTURED" | "RECONSTRUCTED";
  captured_at: string;
  decision_as_of: string | null;
  policy_version: string;
  selector_revision: string | null;
  closed_observations: { stock_code: string; reason: string; received_at: string }[];
};

export type CandidateDecision = CandidateDecisionInput & {
  schema_version: 1;
  input_hash: string;
  result_hash: string;
  decision_id: string;
};
