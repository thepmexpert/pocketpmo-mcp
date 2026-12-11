// @pocketpmo/mcp-contract 1.3.0 — TypeScript view of schemas/mcp-contract.schema.json.
// Hand-written; test/contract.types.test.js fails if a field name or its
// optionality drifts from the JSON Schema. Keep string-literal unions on one line.

export declare const CONTRACT_VERSION: "1.3.0";

/** Calendar date, YYYY-MM-DD, must exist. */
export type IsoDate = string;
/** RFC 3339 timestamp with Z or a numeric offset. */
export type IsoDateTime = string;

export type EstimationMode = "guided" | "assist" | "delegate";
export type ConfidenceLevel = "high" | "medium" | "low";
export type DistributionType = "pert" | "triangular" | "beta";
export type ToolName = "get_capabilities" | "verify_project" | "reverify_with_mitigations" | "get_verification" | "list_projects" | "get_project_latest";
export type ChannelProvider = "slack" | "teams" | "web";
export type ChangeScenarioKind = "add_work_package" | "defer_work_package" | "slip_dependency" | "shift_estimate" | "mitigate_risk";
export type Attribution = "internal" | "client" | "vendor";
export type TradeOffStrategy = "paid_scope_add" | "scope_swap" | "excused_delay" | "custom";

/** Routing context for every call: 1 PocketPMO org serves N Slack channels. */
export interface RequestContext {
  organization_id: string;
  project_id: string;
  slack_channel_id: string;
  slack_thread_ts: string;
  channel_provider?: ChannelProvider;
  channel_id?: string;
  thread_id?: string;
}

export interface Assumption {
  id: string;
  work_package_id?: string;
  field: "optimistic" | "most_likely" | "pessimistic" | "dependency" | "risk" | "calendar";
  value: string;
  rationale: string;
  confidence?: ConfidenceLevel;
  source: "team" | "llm" | "document" | "template";
  timestamp: IsoDateTime;
}

export interface EstimateElicitation {
  mode: EstimationMode;
  assumptions_ledger: Assumption[];
  /** Work package id -> summary of team input. Keys must be work package ids in the bundle. */
  team_rationale?: Record<string, string>;
  template_id?: string;
}

/** Working days. Must satisfy 0 <= optimistic <= most_likely <= pessimistic. */
export interface ThreePointEstimate {
  optimistic: number;
  most_likely: number;
  pessimistic: number;
  /** Default "pert". */
  distribution?: DistributionType;
}

/** Signed deltas in working days (not absolute values). At least one field. The result must stay within 0..100000 and keep O <= ML <= P. */
export interface EstimateShift {
  optimistic?: number;
  most_likely?: number;
  pessimistic?: number;
}

export interface WorkPackage {
  id: string;
  name: string;
  description?: string;
  estimate: ThreePointEstimate;
  /** Predecessor work package ids (finish-to-start). Must exist in the bundle. */
  dependencies: string[];
  risk_categories: string[];
  resources?: string[];
}

export interface RAIDItem {
  id: string;
  type: "risk" | "assumption" | "issue" | "dependency";
  title: string;
  description: string;
  /** 0..1 for discrete risks. */
  probability?: number;
  /** Working days added if the risk fires. */
  impact_days?: number;
  owner?: string;
  status: "open" | "mitigating" | "closed";
  related_wp_ids: string[];
}

export interface ScheduleCalendarConfig {
  /** ISO 3166-1 alpha-2, national holidays. */
  country_code: string;
  /** PocketPMO project calendar overlay, stored server-side. */
  calendar_id?: string;
  start_date: IsoDate;
  target_go_live_date?: IsoDate;
  /** Client-supplied extra non-working dates. */
  custom_non_working_days?: IsoDate[];
}

export interface SimulationOptions {
  /** 1000..100000, default 10000. */
  iterations?: number;
  /** Unsigned 32-bit. */
  seed?: number;
}

/** verify_project input. */
export interface ProjectArtifactBundle {
  organization_id: string;
  project_id: string;
  project_name: string;
  slack_channel_id: string;
  slack_thread_ts: string;
  /** Same key returns the stored result without a second charge. */
  idempotency_key: string;
  /** Markdown PID. */
  pid: string;
  calendar: ScheduleCalendarConfig;
  work_packages: WorkPackage[];
  raid_log: RAIDItem[];
  gantt_mermaid?: string;
  estimate_elicitation: EstimateElicitation;
  simulation?: SimulationOptions;
  created_at: IsoDateTime;
  /** Slack user id. */
  created_by: string;
}
export type VerifyProjectInput = ProjectArtifactBundle;

/**
 * Needs work_package_id or raid_item_id, and at least one effect.
 * estimate_shift needs work_package_id; risk deltas need raid_item_id.
 */
export interface Mitigation {
  id: string;
  work_package_id?: string;
  raid_item_id?: string;
  description: string;
  estimate_shift?: EstimateShift;
  /** Signed; result clamped to [0, 1]. */
  risk_probability_delta?: number;
  /** Signed; result clamped to >= 0. */
  impact_days_delta?: number;
  rationale: string;
  kind?: ChangeScenarioKind;
  added_work_package?: WorkPackage;
  cost_delta?: number;
  currency?: string;
  attribution?: Attribution;
}

export interface TradeOffOption {
  option_id: string;
  label: string;
  strategy: TradeOffStrategy;
  p50: IsoDate;
  p80: IsoDate;
  p90: IsoDate;
  p80_delta_days: number;
  target_date_probability?: number;
  cost_delta?: number;
  currency?: string;
  summary: string;
  scenarios?: Mitigation[];
}

export interface RiskDriver {
  id: string;
  label: string;
  work_package_ids: string[];
  /** 0..100; all drivers sum to <= 100. */
  variance_contribution_pct: number;
  notes?: string;
}

export interface ConfidenceInterval {
  /** 1..99 */
  percentile: number;
  date: IsoDate;
}

export interface ResolvedCalendar {
  country_code: string;
  calendar_id?: string;
  /** "project" when a PocketPMO project calendar overlay was applied. */
  source: "country" | "project";
  /** ISO weekdays, 1 = Monday … 7 = Sunday. */
  weekend_days: number[];
  holiday_count: number;
  /** True when holiday data covers every calendar year of the simulated window. */
  holidays_available?: boolean;
  custom_non_working_day_count: number;
}

/** p10 <= p50 <= p80 <= p90; confidence_intervals include 10/50/80/90 matching them. */
export interface VerificationResult {
  contract_version: string;
  verification_id: string;
  organization_id: string;
  project_id: string;
  slack_channel_id: string;
  slack_thread_ts: string;
  p10: IsoDate;
  p50: IsoDate;
  p80: IsoDate;
  p90: IsoDate;
  target_go_live_date?: IsoDate;
  /** 0..1; only when target_go_live_date is present. */
  target_date_probability?: number;
  confidence_intervals: ConfidenceInterval[];
  risk_drivers: RiskDriver[];
  critical_path: string[];
  /** 0..100 */
  schedule_health_score: number;
  iterations: number;
  seed: number;
  duration_ms: number;
  verified_at: IsoDateTime;
  resolved_calendar: ResolvedCalendar;
  estimate_elicitation: EstimateElicitation;
  /** https deep link to the run in PocketPMO. */
  web_app_url: string;
  version_number?: number;
  is_committed_baseline?: boolean;
  baseline_v1_p80?: IsoDate;
}

export interface ReverifyResult extends VerificationResult {
  baseline_verification_id: string;
  /** Working days; negative = improvement. */
  p50_delta_days: number;
  p80_delta_days: number;
  p90_delta_days: number;
  mitigations_applied: Mitigation[];
  tradeoff_options?: TradeOffOption[];
  target_date_probability_delta?: number;
  decision_signoff_url?: string;
}

/**
 * get_verification output: the full stored run. A reverify_with_mitigations
 * run carries every ReverifyResult field; a verify_project run carries none.
 */
export type StoredRunKind = "verify" | "reverify";

/**
 * get_verification output. run_kind "reverify" carries every ReverifyResult
 * field; run_kind "verify" carries none of them (enforced by the schema).
 */
export interface StoredVerification extends VerificationResult {
  run_kind: StoredRunKind;
  baseline_verification_id?: string;
  p50_delta_days?: number;
  p80_delta_days?: number;
  p90_delta_days?: number;
  mitigations_applied?: Mitigation[];
  tradeoff_options?: TradeOffOption[];
  target_date_probability_delta?: number;
  decision_signoff_url?: string;
}

export interface Capabilities {
  contract_version: string;
  organization_id: string;
  verification_entitled: boolean;
  plan_tier: string;
  /** null = unlimited. */
  verifications_remaining: number | null;
  supported_country_codes: string[];
  tools: ToolName[];
  /** Required when not entitled or verifications_remaining is 0. */
  upgrade_url?: string;
  web_app_base_url: string;
  active_governed_projects?: number;
  governed_projects_limit?: number | null;
}

export interface ReverifyWithMitigationsInput {
  context: RequestContext;
  baseline_verification_id: string;
  idempotency_key: string;
  mitigations: Mitigation[];
  commit_baseline?: boolean;
}

export interface GetVerificationInput {
  context: RequestContext;
  verification_id: string;
}

export interface GetCapabilitiesInput {
  organization_id: string;
}

export interface ListProjectsInput {
  organization_id: string;
  slack_channel_id?: string;
}

export interface ProjectSummary {
  project_id: string;
  project_name: string;
  current_version: number;
  current_verification_id: string;
  slack_channel_id?: string;
  p50?: IsoDate;
  p80?: IsoDate;
  p90?: IsoDate;
  target_go_live_date?: IsoDate;
  target_date_probability?: number;
  updated_at: IsoDateTime;
  web_app_url: string;
}

export interface ListProjectsResult {
  contract_version: string;
  organization_id: string;
  projects: ProjectSummary[];
}

export interface GetProjectLatestInput {
  organization_id: string;
  project_id?: string;
  slack_channel_id?: string;
}

export interface ProjectBaselineSummary {
  verification_id: string;
  p50: IsoDate;
  p80: IsoDate;
  p90: IsoDate;
  verified_at: IsoDateTime;
}

export interface GetProjectLatestResult {
  contract_version: string;
  found: boolean;
  project?: ProjectSummary;
  latest_bundle?: ProjectArtifactBundle;
  latest_result?: StoredVerification;
  v1_summary?: ProjectBaselineSummary;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type ErrorName = "ENTITLEMENT_EXCEEDED" | "CALENDAR_NOT_FOUND" | "INVALID_NETWORK_DAG" | "ENGINE_TIMEOUT" | "NOT_ENTITLED" | "UNAUTHORIZED" | "VERIFICATION_NOT_FOUND" | "SERVICE_UNAVAILABLE" | "INVALID_PARAMS";
export type ValidationRule = "type" | "const" | "enum" | "minLength" | "maxLength" | "pattern" | "format" | "minimum" | "maximum" | "minItems" | "maxItems" | "uniqueItems" | "required" | "minProperties" | "propertyNames" | "additionalProperties" | "estimate_order" | "date_order" | "unique_id" | "unknown_reference" | "mitigation_effect" | "mitigation_target" | "percentile_order" | "unique_percentile" | "percentile_mismatch" | "percentile_missing" | "variance_total" | "requires_target" | "requires_upgrade_url" | "reason_mismatch" | "cycle_closed" | "not_allowed";
export type UserAction = "upgrade" | "fix_calendar" | "fix_dependencies" | "fix_input" | "reconnect" | "verify_once_connected" | "none";

/** Never echoes submitted values. */
export interface ValidationIssue {
  /** JSON Pointer into the submitted params: indices and contract property names only. */
  path: string;
  rule: ValidationRule;
  message: string;
}

export interface ContractErrorDataBase {
  retryable: boolean;
  contract_version: string;
}

export interface EntitlementErrorData extends ContractErrorDataBase {
  error: "ENTITLEMENT_EXCEEDED" | "NOT_ENTITLED";
  reason: "quota_exhausted" | "not_entitled";
  plan_tier?: string;
  verifications_remaining?: number;
  upgrade_url?: string;
}

export interface CalendarNotFoundErrorData extends ContractErrorDataBase {
  error: "CALENDAR_NOT_FOUND";
  country_code?: string;
  calendar_id?: string;
  supported_country_codes: string[];
}

export interface InvalidNetworkDagErrorData extends ContractErrorDataBase {
  error: "INVALID_NETWORK_DAG";
  /** Closed path of work package ids, first == last. */
  cycle: string[];
}

export interface EngineTimeoutErrorData extends ContractErrorDataBase {
  error: "ENGINE_TIMEOUT";
  timeout_ms: number;
}

export interface ServiceUnavailableErrorData extends ContractErrorDataBase {
  error: "SERVICE_UNAVAILABLE";
  retry_after_ms?: number;
}

export interface UnauthorizedErrorData extends ContractErrorDataBase {
  error: "UNAUTHORIZED";
}

/** Also returned for another organization's verification, so existence never leaks. */
export interface VerificationNotFoundErrorData extends ContractErrorDataBase {
  error: "VERIFICATION_NOT_FOUND";
  verification_id: string;
}

export interface InvalidParamsErrorData extends ContractErrorDataBase {
  error: "INVALID_PARAMS";
  issues: ValidationIssue[];
  truncated?: boolean;
}

export type ContractErrorData = EntitlementErrorData | CalendarNotFoundErrorData | InvalidNetworkDagErrorData | EngineTimeoutErrorData | ServiceUnavailableErrorData | UnauthorizedErrorData | VerificationNotFoundErrorData | InvalidParamsErrorData;

/** The JSON-RPC `error` member for a contract error. */
export interface ContractRpcError {
  code: number;
  message: string;
  data: ContractErrorData;
}

export interface ErrorCatalogEntry {
  code: number;
  name: ErrorName;
  message: string;
  retryable: boolean;
  user_action: UserAction;
}

export declare const ERROR_CATALOG: readonly ErrorCatalogEntry[];
export declare const ERROR_CODES: Readonly<Record<ErrorName, number>>;
export declare const ERROR_DATA_TYPES: Readonly<Record<ErrorName, string>>;
export declare function errorInfo(code: unknown): ErrorCatalogEntry | null;
export declare function makeContractError(name: ErrorName, data?: Record<string, unknown>): ContractRpcError;
export declare function invalidParamsError(result: ValidationResult): ContractRpcError;

// ---------------------------------------------------------------------------
// Retry policy
// ---------------------------------------------------------------------------

export interface RetryPolicy {
  max_retries: number;
  backoff_ms: readonly number[];
  attempt_timeout_ms: number;
  retryable_codes: readonly number[];
  retryable_transport_failures: readonly ("timeout" | "disconnected")[];
  on_exhausted: "verify_once_connected";
}

export type CallFailure = { kind: "rpc_error"; code: number } | { kind: "transport"; reason: "timeout" | "disconnected" };
export type RetryDecision = { action: "retry"; delay_ms: number } | { action: "give_up"; user_action: UserAction };

export declare const RETRY_POLICY: DeepReadonly<RetryPolicy>;
export declare function retryDecision(failure: CallFailure, retriesSoFar: number): RetryDecision;

// ---------------------------------------------------------------------------
// Validation, helpers and tool descriptors
// ---------------------------------------------------------------------------

export type ContractTypeName = string;

export interface ValidationResult {
  valid: boolean;
  issues: ValidationIssue[];
  truncated?: true;
}

export interface ToolDescriptor {
  name: ToolName;
  description: string;
  inputType: ContractTypeName;
  outputType: ContractTypeName;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
}

export declare const SCHEMA: Readonly<Record<string, unknown>>;
export declare const TYPE_NAMES: readonly ContractTypeName[];
export declare const MAX_ISSUES: number;
export declare const VALIDATION_RULES: readonly ValidationRule[];
/** Runtime values are deep-frozen; this type says so. */
export type DeepReadonly<T> = T extends (infer U)[] ? readonly DeepReadonly<U>[] : T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T;

export declare const TOOLS: readonly DeepReadonly<ToolDescriptor>[];
export declare const TOOL_NAMES: readonly ToolName[];

export declare function validate(typeName: ContractTypeName, value: unknown): ValidationResult;
export declare function schemaFor(typeName: ContractTypeName): Record<string, unknown>;
export declare function isRealDate(value: unknown): boolean;
export declare function analyzeDependencies(workPackages: readonly Pick<WorkPackage, "id" | "dependencies">[]): {
  cycle: string[] | null;
  unknown: { work_package_id: string; dependency: string }[];
};
export declare function applyEstimateShift(estimate: ThreePointEstimate, shift: EstimateShift): { ok: true; estimate: ThreePointEstimate } | { ok: false; rule: "minimum" | "maximum" | "estimate_order" };
export declare function applyRiskMitigation(item: Pick<RAIDItem, "probability" | "impact_days">, mitigation: Pick<Mitigation, "risk_probability_delta" | "impact_days_delta">): { probability: number; impact_days: number };
