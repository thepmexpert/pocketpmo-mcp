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

const tool = (name, description, inputType, outputType) => ({
  name,
  description,
  inputType,
  outputType,
  inputSchema: schemaFor(inputType),
  outputSchema: schemaFor(outputType),
});

export const TOOLS = deepFreeze([
  tool('get_capabilities',
    'Report whether this PocketPMO organization is licensed for schedule verification, its plan tier, remaining verifications, supported country calendars and contract version. Call before verify_project to choose between verifying and offering an upgrade.',
    'GetCapabilitiesInput', 'Capabilities'),
  tool('verify_project',
    'Verify a project artifact bundle: resolve the country and project working-day calendar, run a seeded PERT + RAID Monte Carlo simulation, and store the run. Returns P10/P50/P80/P90 go-live dates, target-date probability, risk drivers and a PocketPMO deep link. Idempotent per idempotency_key, including while the first call is still running.',
    'VerifyProjectInput', 'VerificationResult'),
  tool('reverify_with_mitigations',
    'Re-run a stored verification with mitigations applied (signed estimate shifts, risk probability and impact deltas) using the baseline seed, and return the new run with P50/P80/P90 deltas in working days. Idempotent per idempotency_key.',
    'ReverifyWithMitigationsInput', 'ReverifyResult'),
  tool('get_verification',
    'Fetch a stored verification run by id for Slack rendering or audit. Returns the full stored record: for a run created by reverify_with_mitigations that includes all five ReverifyResult fields (baseline_verification_id, p50_delta_days, p80_delta_days, p90_delta_days, mitigations_applied). Only runs that belong to the calling organization are visible.',
    'GetVerificationInput', 'StoredVerification'),
  tool('list_projects',
    'List projects stored for an organization, optionally prioritizing or filtering by a Slack channel, with each project\'s current committed baseline version, PocketPMO deep link and, when available, P50/P80/P90 dates. Free read-only lookup.',
    'ListProjectsInput', 'ListProjectsResult'),
  tool('get_project_latest',
    'Fetch a project\'s latest committed baseline by project_id or slack_channel_id, including its ProjectSummary, latest ProjectArtifactBundle, latest StoredVerification and, when available, original v1 summary for drift comparison. Free read-only lookup.',
    'GetProjectLatestInput', 'GetProjectLatestResult'),
]);
