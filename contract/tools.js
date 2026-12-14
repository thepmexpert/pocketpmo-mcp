// MCP tool descriptors for the contract tools (tools/list entries), with
// self-contained input and output schemas (MCP 2025-06-18 outputSchema).

import { SCHEMA, deepFreeze } from './validate.js';

export const TOOL_NAMES = Object.freeze([...SCHEMA.$defs.ToolName.enum]);

/** A standalone JSON Schema for one contract type, bundling only the $defs it reaches. */
export function schemaFor(typeName) {
  if (typeof typeName !== 'string' || !Object.hasOwn(SCHEMA.$defs, typeName)) {
    throw new Error(`unknown contract type: ${String(typeName)}`);
  }
  const needed = new Set();
  const collect = (node) => {
    if (Array.isArray(node)) node.forEach(collect);
    else if (node && typeof node === 'object') {
      if (typeof node.$ref === 'string') {
        const name = node.$ref.slice('#/$defs/'.length);
        if (!needed.has(name)) {
          needed.add(name);
          collect(SCHEMA.$defs[name]);
        }
      }
      for (const [k, v] of Object.entries(node)) if (k !== '$ref') collect(v);
    }
  };
  collect({ $ref: `#/$defs/${typeName}` });
  const $defs = {};
  for (const name of Object.keys(SCHEMA.$defs)) if (needed.has(name)) $defs[name] = structuredClone(SCHEMA.$defs[name]);
  let root = SCHEMA.$defs[typeName];
  while (root.$ref) root = SCHEMA.$defs[root.$ref.slice('#/$defs/'.length)];
  return {
    $schema: SCHEMA.$schema,
    ...(root.type !== undefined ? { type: structuredClone(root.type) } : {}),
    $ref: `#/$defs/${typeName}`,
    $defs,
  };
}

// MCP tool annotations (hints for hosts; never a security boundary).
const READ = { readOnlyHint: true, idempotentHint: true, openWorldHint: false };
const BILLED_RUN = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
// Approval-gated project writes (1.6.0): they change project data, once per idempotency_key.
const WRITE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };
// Records a request or subscription; changes no project data.
const RECORD = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const tool = (name, description, inputType, outputType, annotations = READ) => ({
  name,
  description,
  inputType,
  outputType,
  inputSchema: schemaFor(inputType),
  outputSchema: schemaFor(outputType),
  annotations,
});

/**
 * Tool groups. Capabilities.tools lists only VERIFICATION_TOOLS (the closed
 * 1.3.0 ToolName set); every other group is listed in Capabilities.tool_groups.
 */
export const VERIFICATION_TOOLS = Object.freeze([
  'get_capabilities', 'verify_project', 'reverify_with_mitigations', 'get_verification', 'list_projects', 'get_project_latest',
]);
export const COMPUTE_TOOLS = Object.freeze([
  'compute_pert', 'compute_critical_path', 'compute_evm', 'score_risks', 'estimate_rom',
  'chance_of_date', 'explain_forecast', 'preview_whatif', 'validate_plan', 'scale_template_wbs',
  'simulate_schedule', 'compute_calibration',
]);
/** 1.5.0: reads of projects an app owner shared with a channel. */
export const PROJECT_READ_TOOLS = Object.freeze([
  'get_project_snapshot', 'get_evm_status', 'get_risk_register', 'get_calibration', 'get_health',
  'get_decisions_owed', 'get_status_brief', 'get_assurance_findings', 'get_portfolio',
  'list_project_links', 'request_project_link',
]);
/** 1.6.0: approval-gated writes, queued for the project's app to apply. */
export const PROJECT_WRITE_TOOLS = Object.freeze([
  'record_progress', 'update_risk', 'commit_whatif_to_wbs', 'save_status_report', 'log_decision', 'get_change_status',
]);
/** 1.7.0: project events (pull with a cursor, or push to a webhook). */
export const EVENT_TOOLS = Object.freeze(['list_events', 'subscribe_events', 'unsubscribe_events']);

export const TOOL_GROUPS = Object.freeze({
  verification: VERIFICATION_TOOLS,
  compute: COMPUTE_TOOLS,
  project_read: PROJECT_READ_TOOLS,
  project_write: PROJECT_WRITE_TOOLS,
  events: EVENT_TOOLS,
});

/** Credential scope each group needs (1.5.0 scoped keys). */
export const GROUP_SCOPES = Object.freeze({
  verification: 'verify',
  compute: 'read',
  project_read: 'read',
  project_write: 'write',
  events: 'read',
});

/** The scope a tool needs. get_capabilities and the free verification reads need read only. */
export function scopeForTool(name) {
  if (name === 'verify_project' || name === 'reverify_with_mitigations') return 'verify';
  if (name === 'get_change_status') return 'read';
  if (TOOL_GROUPS.verification.includes(name)) return 'read';
  for (const [group, tools] of Object.entries(TOOL_GROUPS)) {
    if (tools.includes(name)) return GROUP_SCOPES[group];
  }
  // Never default an unknown tool to a scope: a new write must be listed first.
  throw new Error(`unknown tool ${String(name)}: add it to TOOL_GROUPS`);
}

export const TOOLS = deepFreeze([
  tool('get_capabilities',
    'Report whether this PocketPMO organization is licensed for schedule verification, its plan tier, remaining verifications, supported country calendars and contract version. Call before verify_project to choose between verifying and offering an upgrade.',
    'GetCapabilitiesInput', 'Capabilities'),
  tool('verify_project',
    'Verify a project artifact bundle: resolve the country and project working-day calendar, run a seeded PERT + RAID Monte Carlo simulation, and store the run. Returns P10/P50/P80/P90 go-live dates, target-date probability, risk drivers and a PocketPMO deep link. Idempotent per idempotency_key, including while the first call is still running.',
    'VerifyProjectInput', 'VerificationResult', BILLED_RUN),
  tool('reverify_with_mitigations',
    'Re-run a stored verification with mitigations applied (signed estimate shifts, risk probability and impact deltas) using the baseline seed, and return the new run with P50/P80/P90 deltas in working days. Idempotent per idempotency_key.',
    'ReverifyWithMitigationsInput', 'ReverifyResult', BILLED_RUN),
  tool('get_verification',
    'Fetch a stored verification run by id for Slack rendering or audit. Returns the full stored record: for a run created by reverify_with_mitigations that includes all five ReverifyResult fields (baseline_verification_id, p50_delta_days, p80_delta_days, p90_delta_days, mitigations_applied). Only runs that belong to the calling organization are visible.',
    'GetVerificationInput', 'StoredVerification'),
  tool('list_projects',
    'List projects stored for an organization, optionally prioritizing or filtering by a Slack channel, with each project\'s current committed baseline version, PocketPMO deep link and, when available, P50/P80/P90 dates. Free read-only lookup.',
    'ListProjectsInput', 'ListProjectsResult'),
  tool('get_project_latest',
    'Fetch a project\'s latest committed baseline by project_id or slack_channel_id, including its ProjectSummary, latest ProjectArtifactBundle, latest StoredVerification and, when available, original v1 summary for drift comparison. Free read-only lookup.',
    'GetProjectLatestInput', 'GetProjectLatestResult'),

  // ---- compute group (1.4.0): paid plans only, never counted against the verification quota
  tool('compute_pert',
    'PERT statistics for a task network: per-task expected duration, variance and standard deviation, the critical path on expected durations, its length and standard deviation, and (with target_duration_days) the normal-approximation probability of finishing within the target. Assumes independent task durations, so treat the spread as optimistic. Paid plans only; not counted against the verification quota.',
    'ComputePertInput', 'ComputePertResult'),
  tool('compute_critical_path',
    'Critical Path Method on single-duration tasks (finish-to-start): early and late start and finish, total float per task, the critical path and the project duration in working days. Paid plans only; not counted against the verification quota.',
    'ComputeCriticalPathInput', 'ComputeCriticalPathResult'),
  tool('compute_evm',
    'Earned value metrics from known figures (PV, EV, AC, optional BAC) or from PocketPMO milestone weighting: CV, SV, CPI, SPI, EAC (cpi, cpi_spi or atypical), ETC, VAC, TCPI, PocketPMO RAG status and, for milestone input, earned schedule. Metrics that cannot be computed are listed in unavailable with the reason, never returned as 0 or infinity. Paid plans only; not counted against the verification quota.',
    'ComputeEvmInput', 'ComputeEvmResult'),
  tool('score_risks',
    'Score risks on PocketPMO\'s 5x5 matrix (probability x impact, each 1-5): score, level (critical >= 16, high >= 10, medium >= 6, low) and counts per level, highest score first. Paid plans only; not counted against the verification quota.',
    'ScoreRisksInput', 'ScoreRisksResult'),
  tool('estimate_rom',
    'Rough-order-of-magnitude sizing with PocketPMO\'s ROM estimator: give two of developers, months and effort_days and solve for the third, optionally with contingency, complexity, efficiency and methodology adjustments. Paid plans only; not counted against the verification quota.',
    'EstimateRomInput', 'EstimateRomResult'),
  tool('chance_of_date',
    'Chance of finishing a task network by a given date: a seeded Monte Carlo run on the country and project working-day calendar, returning the probability, a plain-language verdict, P50/P80/P90 dates and the tasks that decide the date. Nothing is stored. Paid plans only; not counted against the verification quota.',
    'ChanceOfDateInput', 'ChanceOfDateResult'),
  tool('explain_forecast',
    'Explain what drives a task network\'s forecast: a seeded Monte Carlo run on the working-day calendar, returning P50/P80/P90 dates, the riskiest tasks (widest range), the schedule drivers (spread weighted by criticality), critical-path tasks, deciding tasks and the dependency assumption. Nothing is stored. Paid plans only; not counted against the verification quota.',
    'ExplainForecastInput', 'ExplainForecastResult'),
  tool('preview_whatif',
    'Quick, deterministic preview of mitigations against a stored verification before paying for reverify_with_mitigations: applies the mitigations to the baseline bundle and compares the critical path on PERT expected durations and the expected risk delay (probability x impact over open risks), before and after. Not a Monte Carlo run and stores nothing. Paid plans only; not counted against the verification quota.',
    'PreviewWhatIfInput', 'PreviewWhatIfResult'),
  tool('validate_plan',
    'Pre-flight check of a drafted task plan before building or verifying it: missing or out-of-order three-point estimates, non-finite or negative values, duplicate ids, unknown or self dependencies and dependency loops, each reported with the task id. Never refuses a bad plan: it says what is wrong. Paid plans only; not counted against the verification quota.',
    'ValidatePlanInput', 'ValidatePlanResult'),
  tool('scale_template_wbs',
    'Scale a PocketPMO plan template (software, construction or marketing) or a given WBS so its critical path fits a project duration: every duration and three-point estimate is scaled by the same factor. Returns the scaled WBS and the factor. Paid plans only; not counted against the verification quota.',
    'ScaleTemplateWbsInput', 'ScaleTemplateWbsResult'),
  tool('simulate_schedule',
    'Seeded Monte Carlo of a task network in working days with PocketPMO\'s forecast engine: P10/P50/P80/P90 durations, mean and standard deviation, the chance of finishing within each target duration, and each task\'s criticality (share of runs on the critical path). Takes tasks or a stored verification. Nothing is stored. Paid plans only; not counted against the verification quota.',
    'SimulateScheduleInput', 'SimulateScheduleResult'),
  tool('compute_calibration',
    'Score a project\'s forecast-vs-actual record (its weekly calibration trail): bias, mean signed and absolute error in days and the precision trend for defendable and promised dates. Fewer than 3 resolved entries with a real actual finish date is insufficient_data with no numbers. Paid plans only; not counted against the verification quota.',
    'ComputeCalibrationInput', 'ComputeCalibrationResult'),

  // ---- project_read group (1.5.0): only projects an app owner shared with the channel
  tool('get_project_snapshot',
    'A project as its owner shared it with this channel: schedule, budget and spend, status, counts of activities, risks, milestones, expenses, stakeholders and resources, plus the first 100 EVM milestones, stakeholders and resources. Says when the app last pushed the data and whether it is stale. Fails with PROJECT_NOT_LINKED unless the project is shared with the channel.',
    'ProjectReadInput', 'GetProjectSnapshotResult'),
  tool('get_evm_status',
    'Earned value for a shared project at a status date, from its EVM milestones (PocketPMO milestone weighting), with burn rate and budget alert severity from its cost ledger.',
    'ProjectReadInput', 'GetEvmStatusResult'),
  tool('get_risk_register',
    'A shared project\'s risk register scored on PocketPMO\'s 5x5 matrix, highest score first, with owner, status, mitigation and next review date. Paginated (cursor, at most 100); closed risks only with include_closed.',
    'GetRiskRegisterInput', 'GetRiskRegisterResult'),
  tool('get_calibration',
    'A shared project\'s own forecast-vs-actual record (calibration trail): whether finish forecasts landed late or early and by how much, and any coaching nudge PocketPMO would show the PM. Fewer than 3 usable resolved entries is insufficient_data with no numbers.',
    'ProjectReadInput', 'GetCalibrationResult'),
  tool('get_health',
    'A shared project\'s health: PocketPMO RAG status from CPI and SPI, whether it warrants a notification, the weekly vitals scorecard with off-track streaks, and how far the P80 forecast moved since the last saved status report.',
    'ProjectReadInput', 'GetHealthResult'),
  tool('get_decisions_owed',
    'Decisions a shared project is waiting on, most-waiting first, with owner, decision maker and days waiting (rotting after 3 days). Paginated.',
    'PagedProjectReadInput', 'GetDecisionsOwedResult'),
  tool('get_status_brief',
    'A plain-language progress narrative for a shared project (earned value vs schedule elapsed, work packages complete, budget spent) and what changed since the previous weekly status report: RAG, milestones, risks, P50/P90 finish and CPI/SPI.',
    'ProjectReadInput', 'GetStatusBriefResult'),
  tool('get_assurance_findings',
    'Assurance (Truth Engine) findings for a shared project from its connected trackers, highest severity first, with schedule impact where a work package link is confirmed. Paginated.',
    'PagedProjectReadInput', 'GetAssuranceFindingsResult'),
  tool('get_portfolio',
    'Every project shared with this channel: RAG, CPI, SPI, budget, spend and P80, with portfolio counts and strategy alignment. Paginated.',
    'GetPortfolioInput', 'GetPortfolioResult'),
  tool('list_project_links',
    'Projects shared with this channel, and link requests made from it with their status.',
    'ListProjectLinksInput', 'ListProjectLinksResult'),
  tool('request_project_link',
    'Ask the owner of a PocketPMO project to share it with this channel. Records a request the owner sees in the app; nothing is shared until they approve. Idempotent per idempotency_key.',
    'RequestProjectLinkInput', 'RequestProjectLinkResult', RECORD),

  // ---- project_write group (1.6.0): every call needs a human approval; the app applies it
  tool('record_progress',
    'Record EVM milestone progress (0, 0.1 in progress, 1 complete, with an actual finish date) and actual or committed cost entries on a shared project. Queued for the project\'s app to apply; returns a change receipt. Needs approved_by: send only after a person approved this exact change. Idempotent per idempotency_key.',
    'RecordProgressInput', 'ChangeReceipt', WRITE),
  tool('update_risk',
    'Change a shared project\'s risk: status (open, mitigated, closed; PocketPMO\'s rules lower probability and impact on mitigate or close), probability or impact. Queued for the app; needs approved_by. Idempotent per idempotency_key.',
    'UpdateRiskInput', 'ChangeReceipt', WRITE),
  tool('commit_whatif_to_wbs',
    'Write a what-if\'s three-point estimates to a shared project\'s WBS leaves. expected carries the estimates the what-if started from; if the WBS changed since, the call fails with WBS_CONFLICT and nothing is queued. Needs approved_by. Idempotent per idempotency_key.',
    'CommitWhatIfInput', 'ChangeReceipt', WRITE),
  tool('save_status_report',
    'Save a weekly status report snapshot (RAG, milestones, risks, P50/P90 finish, CPI/SPI) for a shared project and ISO week; a later save for the same week replaces it. Queued for the app; needs approved_by. Idempotent per idempotency_key.',
    'SaveStatusReportInput', 'ChangeReceipt', WRITE),
  tool('log_decision',
    'Resolve a decision a shared project is waiting on (an id from get_decisions_owed) with the resolution and who decided. Queued for the app; needs approved_by. Idempotent per idempotency_key.',
    'LogDecisionInput', 'ChangeReceipt', WRITE),
  tool('get_change_status',
    'Whether a queued write was applied by the project\'s app or rejected, and why.',
    'GetChangeStatusInput', 'ChangeReceipt'),

  // ---- events group (1.7.0)
  tool('list_events',
    'Project events for projects shared with this channel, oldest first after a cursor: snapshot pushed, RAG changed, calibration nudge, forecast drift past 5 working days, new assurance finding, change applied or rejected, link changed.',
    'ListEventsInput', 'ListEventsResult'),
  tool('subscribe_events',
    'Have PocketPMO POST this channel\'s project events to an https webhook, signed with HMAC-SHA256 (X-PocketPMO-Signature). The signing secret is returned once. Idempotent per idempotency_key.',
    'SubscribeEventsInput', 'SubscribeEventsResult', { ...RECORD, openWorldHint: true }),
  tool('unsubscribe_events',
    'Stop a webhook subscription.',
    'UnsubscribeEventsInput', 'UnsubscribeEventsResult', { ...RECORD, destructiveHint: true }),
]);

/**
 * MCP resources (1.7.0). Both read a project shared with the channel in the
 * URI; resources/subscribe records interest and is delivered as a
 * resource_updated event (list_events or a webhook), because the hosted
 * server answers one request per POST.
 */
export const RESOURCE_TEMPLATES = deepFreeze([
  {
    uriTemplate: 'pocketpmo://org/{organization_id}/channel/{slack_channel_id}/project/{project_id}/snapshot',
    name: 'project-snapshot',
    title: 'Project snapshot',
    description: 'The get_project_snapshot result for a project shared with the channel.',
    mimeType: 'application/json',
  },
  {
    uriTemplate: 'pocketpmo://org/{organization_id}/channel/{slack_channel_id}/project/{project_id}/forecast',
    name: 'project-forecast',
    title: 'Project forecast and health',
    description: 'The get_health result (RAG, vitals, P80 drift) for a project shared with the channel.',
    mimeType: 'application/json',
  },
]);

/** MCP prompts (1.7.0): common asks, usable by any MCP host. */
export const PROMPTS = deepFreeze([
  {
    name: 'weekly_status',
    title: 'Weekly status update',
    description: 'Draft this week\'s status update for a shared project.',
    arguments: [
      { name: 'project_id', description: 'PocketPMO project id', required: true },
      { name: 'slack_channel_id', description: 'Channel the project is shared with', required: true },
    ],
    template: 'Draft the weekly status update for PocketPMO project {project_id} (shared with channel {slack_channel_id}). Call get_status_brief for the narrative and what changed since last week, get_health for RAG and vitals, get_decisions_owed for open decisions and get_risk_register for the top risks. Lead with RAG and the one-line narrative, then changes, decisions owed and top risks. Quote PocketPMO\'s numbers; do not compute your own. Say how old the snapshot is when it is stale.',
  },
  {
    name: 'can_we_hit_date',
    title: 'Can we hit this date?',
    description: 'Chance of finishing a shared project by a date, and what decides it.',
    arguments: [
      { name: 'project_id', description: 'PocketPMO project id', required: true },
      { name: 'slack_channel_id', description: 'Channel the project is shared with', required: true },
      { name: 'date', description: 'Target date, YYYY-MM-DD', required: true },
    ],
    template: 'Can PocketPMO project {project_id} (shared with channel {slack_channel_id}) finish by {date}? Use get_project_latest for the stored verification, then chance_of_date with its verification_id and date {date}. Answer with the chance as a percentage, the verdict, P50/P80/P90 and the tasks that decide the date. If there is no stored verification, say so and suggest verifying the plan.',
  },
  {
    name: 'project_health',
    title: 'Project health review',
    description: 'A short health review of a shared project.',
    arguments: [
      { name: 'project_id', description: 'PocketPMO project id', required: true },
      { name: 'slack_channel_id', description: 'Channel the project is shared with', required: true },
    ],
    template: 'Review the health of PocketPMO project {project_id} (shared with channel {slack_channel_id}). Call get_health, get_evm_status, get_assurance_findings and get_calibration. Report RAG with CPI and SPI, burn rate against budget, off-track vitals, high-severity assurance findings and any calibration nudge. Recommend at most three actions.',
  },
]);

/** Fill a prompt template; unknown or missing arguments are an error, never left as text. */
export function renderPrompt(name, args = {}) {
  const prompt = PROMPTS.find((p) => p.name === name);
  if (!prompt) throw new Error(`unknown prompt: ${String(name)}`);
  for (const a of prompt.arguments) {
    if (a.required && (typeof args[a.name] !== 'string' || !args[a.name].trim())) throw new Error(`missing prompt argument: ${a.name}`);
  }
  return prompt.template.replace(/\{([a-z_]+)\}/g, (_, key) => String(args[key] ?? '').slice(0, 200));
}
