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

const tool = (name, description, inputType, outputType, annotations = READ) => ({
  name,
  description,
  inputType,
  outputType,
  inputSchema: schemaFor(inputType),
  outputSchema: schemaFor(outputType),
  annotations,
});

/** Tool groups (1.4.0). Capabilities.tools lists only VERIFICATION_TOOLS. */
export const VERIFICATION_TOOLS = Object.freeze([
  'get_capabilities', 'verify_project', 'reverify_with_mitigations', 'get_verification', 'list_projects', 'get_project_latest',
]);
export const COMPUTE_TOOLS = Object.freeze([
  'compute_pert', 'compute_critical_path', 'compute_evm', 'score_risks', 'estimate_rom',
  'chance_of_date', 'explain_forecast', 'preview_whatif',
]);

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
]);
