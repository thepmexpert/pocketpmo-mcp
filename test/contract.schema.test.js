import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CONTRACT_VERSION,
  SCHEMA,
  TYPE_NAMES,
  TOOLS,
  TOOL_NAMES,
  VERIFICATION_TOOLS,
  COMPUTE_TOOLS,
  PROJECT_WRITE_TOOLS,
  TOOL_GROUPS,
  scopeForTool,
  schemaFor,
  validate,
} from '../contract/index.js';

const CONTRACT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'contract');
const pkg = JSON.parse(fs.readFileSync(path.join(CONTRACT_DIR, 'package.json'), 'utf8'));

const walk = (node, visit, at = '#') => {
  if (Array.isArray(node)) node.forEach((n, i) => walk(n, visit, `${at}/${i}`));
  else if (node && typeof node === 'object') {
    visit(node, at);
    for (const [k, v] of Object.entries(node)) walk(v, visit, `${at}/${k}`);
  }
};

describe('contract version', () => {
  test('is 1.7.0 everywhere', () => {
    assert.equal(CONTRACT_VERSION, '1.7.0');
    assert.equal(pkg.version, CONTRACT_VERSION);
    assert.equal(pkg.name, '@pocketpmo/mcp-contract');
    assert.equal(SCHEMA['x-contract-version'], CONTRACT_VERSION);
  });

  test('the contract package adds no dependencies', () => {
    assert.equal(pkg.dependencies, undefined);
    assert.equal(pkg.devDependencies, undefined);
    assert.equal(pkg.peerDependencies, undefined);
  });
});

describe('schema document', () => {
  test('is JSON Schema 2020-12 with an $id', () => {
    assert.equal(SCHEMA.$schema, 'https://json-schema.org/draft/2020-12/schema');
    assert.match(SCHEMA.$id, /^https:\/\//);
  });

  test('every $ref resolves to a local $def', () => {
    walk(SCHEMA, (node, at) => {
      if ('$ref' in node) {
        const m = /^#\/\$defs\/(\w+)$/.exec(node.$ref);
        assert.ok(m, `${at}: only local #/$defs refs are allowed`);
        assert.ok(SCHEMA.$defs[m[1]], `${at}: dangling ref ${node.$ref}`);
      }
    });
  });

  test('every def is reachable from a tool input/output or error data type', () => {
    const roots = [
      // ToolName is the catalog's name list (TOOLS is checked against it).
      'ToolName',
      ...TOOLS.flatMap((t) => [t.inputType, t.outputType]),
      ...Object.keys(SCHEMA.$defs).filter((n) => n.endsWith('ErrorData')),
    ];
    const seen = new Set();
    const visitDef = (name) => {
      if (seen.has(name)) return;
      seen.add(name);
      walk(SCHEMA.$defs[name], (node) => {
        if (node.$ref) visitDef(node.$ref.split('/').pop());
      });
    };
    roots.forEach(visitDef);
    for (const name of Object.keys(SCHEMA.$defs)) assert.ok(seen.has(name), `unreachable def ${name}`);
  });

  test('only keywords the zero-dep validator implements are used', () => {
    const SUPPORTED = new Set([
      '$schema', '$id', '$defs', '$ref', '$comment', 'title', 'description', 'examples', 'default',
      'x-contract-version', 'x-semantics', 'type', 'enum', 'const', 'properties', 'required',
      'additionalProperties', 'minProperties', 'items', 'minItems', 'maxItems', 'uniqueItems',
      'minimum', 'maximum', 'minLength', 'maxLength', 'pattern', 'format', 'propertyNames', 'if', 'then', 'else',
    ]);
    walk(SCHEMA, (node, at) => {
      if (at.endsWith('/properties') || at.endsWith('/$defs')) return;
      for (const k of Object.keys(node)) assert.ok(SUPPORTED.has(k), `${at}: unsupported keyword ${k}`);
    });
  });

  test('inputs are closed (additionalProperties: false); outputs are open', () => {
    const resolve = (name) => {
      let def = SCHEMA.$defs[name];
      while (def.$ref) def = SCHEMA.$defs[def.$ref.split('/').pop()];
      return def;
    };
    const closed = (name) => resolve(name).additionalProperties === false;
    for (const t of TOOLS) assert.ok(closed(t.inputType), `${t.inputType} must be closed`);
    for (const name of ['ProjectArtifactBundle', 'WorkPackage', 'ThreePointEstimate', 'Mitigation', 'RAIDItem', 'Assumption', 'RequestContext']) {
      assert.ok(closed(name), `${name} must be closed`);
    }
    for (const name of ['VerificationResult', 'ReverifyResult', 'StoredVerification', 'Capabilities', 'ResolvedCalendar', 'ProjectSummary', 'ListProjectsResult', 'ProjectBaselineSummary', 'GetProjectLatestResult']) {
      assert.notEqual(SCHEMA.$defs[name].additionalProperties, false, `${name} must stay open`);
    }
  });

  test('ReverifyResult carries every VerificationResult field', () => {
    const v = SCHEMA.$defs.VerificationResult;
    const r = SCHEMA.$defs.ReverifyResult;
    for (const k of Object.keys(v.properties)) assert.deepEqual(r.properties[k], v.properties[k], `ReverifyResult.${k}`);
    for (const k of v.required) assert.ok(r.required.includes(k), `ReverifyResult must require ${k}`);
  });

  test('every end-anchored pattern also rejects a trailing newline in Python re.search', () => {
    // Python's "$" matches before a final "\n"; "$(?!\n)" is end-of-input in both engines.
    walk(SCHEMA, (node, at) => {
      if (typeof node.pattern === 'string' && node.pattern.includes('$')) {
        assert.ok(node.pattern.endsWith('$(?!\\n)'), `${at}: pattern must end with $(?!\\n)`);
      }
    });
  });

  test('StoredVerification = VerificationResult + run_kind; run_kind decides the ReverifyResult fields', () => {
    const v = SCHEMA.$defs.VerificationResult;
    const r = SCHEMA.$defs.ReverifyResult;
    const st = SCHEMA.$defs.StoredVerification;
    assert.deepEqual(st.properties.run_kind, { type: 'string', enum: ['verify', 'reverify'], description: st.properties.run_kind.description });
    assert.deepEqual({ ...st.properties, run_kind: undefined }, { ...r.properties, run_kind: undefined });
    assert.deepEqual([...st.required].sort(), [...v.required, 'run_kind'].sort());
    const extra = Object.keys(r.properties).filter((k) => !(k in v.properties)).sort();
    const requiredExtra = r.required.filter((k) => !(k in v.properties)).sort();
    // The discriminator is required inside "if" so a missing run_kind fails once, not six times.
    assert.deepEqual(st.if, { properties: { run_kind: { const: 'reverify' } }, required: ['run_kind'] });
    assert.deepEqual([...st.then.required].sort(), requiredExtra);
    assert.deepEqual(Object.keys(st.else.properties).sort(), extra);
    for (const k of extra) assert.equal(st.else.properties[k], false, `else must forbid ${k}`);
  });

  test('TYPE_NAMES lists every def', () => {
    assert.deepEqual([...TYPE_NAMES].sort(), Object.keys(SCHEMA.$defs).sort());
  });
});

describe('MCP tool descriptors', () => {
  test('the thirty-eight contract tools, in order, matching the ToolName enum', () => {
    assert.deepEqual(TOOL_NAMES, SCHEMA.$defs.ToolName.enum);
    assert.deepEqual(TOOL_NAMES, [
      'get_capabilities',
      'verify_project',
      'reverify_with_mitigations',
      'get_verification',
      'list_projects',
      'get_project_latest',
      'compute_pert',
      'compute_critical_path',
      'compute_evm',
      'score_risks',
      'estimate_rom',
      'chance_of_date',
      'explain_forecast',
      'preview_whatif',
      'validate_plan',
      'scale_template_wbs',
      'simulate_schedule',
      'compute_calibration',
      'get_project_snapshot',
      'get_evm_status',
      'get_risk_register',
      'get_calibration',
      'get_health',
      'get_decisions_owed',
      'get_status_brief',
      'get_assurance_findings',
      'get_portfolio',
      'list_project_links',
      'request_project_link',
      'record_progress',
      'update_risk',
      'commit_whatif_to_wbs',
      'save_status_report',
      'log_decision',
      'get_change_status',
      'list_events',
      'subscribe_events',
      'unsubscribe_events',
    ]);
    assert.deepEqual(TOOLS.map((t) => t.name), TOOL_NAMES);
  });

  test('every tool is in exactly one group', () => {
    const grouped = Object.values(TOOL_GROUPS).flat();
    assert.deepEqual(grouped, TOOL_NAMES);
    assert.equal(new Set(grouped).size, TOOL_NAMES.length);
    assert.deepEqual(Object.keys(TOOL_GROUPS), ['verification', 'compute', 'project_read', 'project_write', 'events']);
    assert.deepEqual(TOOL_GROUPS.compute, COMPUTE_TOOLS);
    assert.deepEqual(TOOL_GROUPS.verification, VERIFICATION_TOOLS);
  });

  test('scopes: verify for billed runs, write for project writes, read for everything else', () => {
    for (const name of TOOL_NAMES) {
      const expected = ['verify_project', 'reverify_with_mitigations'].includes(name) ? 'verify'
        : PROJECT_WRITE_TOOLS.includes(name) && name !== 'get_change_status' ? 'write' : 'read';
      assert.equal(scopeForTool(name), expected, name);
    }
  });

  test('annotations: only billed runs, writes, link requests and subscriptions change state; only webhooks reach an open world', () => {
    const changes = new Set(['verify_project', 'reverify_with_mitigations', 'request_project_link', 'subscribe_events', 'unsubscribe_events',
      ...PROJECT_WRITE_TOOLS.filter((n) => n !== 'get_change_status')]);
    for (const t of TOOLS) {
      const writes = changes.has(t.name);
      assert.equal(t.annotations.readOnlyHint, !writes, `${t.name} readOnlyHint`);
      assert.equal(t.annotations.idempotentHint, true, `${t.name} idempotentHint`);
      // subscribe_events sends project events to an outside https endpoint.
      assert.equal(t.annotations.openWorldHint, t.name === 'subscribe_events', `${t.name} openWorldHint`);
    }
  });

  test('compute tool descriptions say paid plans only and not counted against quota', () => {
    for (const t of TOOLS.filter((x) => COMPUTE_TOOLS.includes(x.name))) {
      assert.match(t.description, /Paid plans only; not counted against the verification quota\.$/, t.name);
    }
  });

  test('tool input/output types match the spec', () => {
    const io = Object.fromEntries(TOOLS.map((t) => [t.name, [t.inputType, t.outputType]]));
    assert.deepEqual(io, {
      get_capabilities: ['GetCapabilitiesInput', 'Capabilities'],
      verify_project: ['VerifyProjectInput', 'VerificationResult'],
      reverify_with_mitigations: ['ReverifyWithMitigationsInput', 'ReverifyResult'],
      get_verification: ['GetVerificationInput', 'StoredVerification'],
      list_projects: ['ListProjectsInput', 'ListProjectsResult'],
      get_project_latest: ['GetProjectLatestInput', 'GetProjectLatestResult'],
      compute_pert: ['ComputePertInput', 'ComputePertResult'],
      compute_critical_path: ['ComputeCriticalPathInput', 'ComputeCriticalPathResult'],
      compute_evm: ['ComputeEvmInput', 'ComputeEvmResult'],
      score_risks: ['ScoreRisksInput', 'ScoreRisksResult'],
      estimate_rom: ['EstimateRomInput', 'EstimateRomResult'],
      chance_of_date: ['ChanceOfDateInput', 'ChanceOfDateResult'],
      explain_forecast: ['ExplainForecastInput', 'ExplainForecastResult'],
      preview_whatif: ['PreviewWhatIfInput', 'PreviewWhatIfResult'],
      validate_plan: ['ValidatePlanInput', 'ValidatePlanResult'],
      scale_template_wbs: ['ScaleTemplateWbsInput', 'ScaleTemplateWbsResult'],
      simulate_schedule: ['SimulateScheduleInput', 'SimulateScheduleResult'],
      compute_calibration: ['ComputeCalibrationInput', 'ComputeCalibrationResult'],
      get_project_snapshot: ['ProjectReadInput', 'GetProjectSnapshotResult'],
      get_evm_status: ['ProjectReadInput', 'GetEvmStatusResult'],
      get_risk_register: ['GetRiskRegisterInput', 'GetRiskRegisterResult'],
      get_calibration: ['ProjectReadInput', 'GetCalibrationResult'],
      get_health: ['ProjectReadInput', 'GetHealthResult'],
      get_decisions_owed: ['PagedProjectReadInput', 'GetDecisionsOwedResult'],
      get_status_brief: ['ProjectReadInput', 'GetStatusBriefResult'],
      get_assurance_findings: ['PagedProjectReadInput', 'GetAssuranceFindingsResult'],
      get_portfolio: ['GetPortfolioInput', 'GetPortfolioResult'],
      list_project_links: ['ListProjectLinksInput', 'ListProjectLinksResult'],
      request_project_link: ['RequestProjectLinkInput', 'RequestProjectLinkResult'],
      record_progress: ['RecordProgressInput', 'ChangeReceipt'],
      update_risk: ['UpdateRiskInput', 'ChangeReceipt'],
      commit_whatif_to_wbs: ['CommitWhatIfInput', 'ChangeReceipt'],
      save_status_report: ['SaveStatusReportInput', 'ChangeReceipt'],
      log_decision: ['LogDecisionInput', 'ChangeReceipt'],
      get_change_status: ['GetChangeStatusInput', 'ChangeReceipt'],
      list_events: ['ListEventsInput', 'ListEventsResult'],
      subscribe_events: ['SubscribeEventsInput', 'SubscribeEventsResult'],
      unsubscribe_events: ['UnsubscribeEventsInput', 'UnsubscribeEventsResult'],
    });
  });

  test('each descriptor has a self-contained object inputSchema and outputSchema', () => {
    for (const t of TOOLS) {
      assert.ok(t.description.length > 20);
      for (const s of [t.inputSchema, t.outputSchema]) {
        assert.equal(s.type, 'object');
        walk(s, (node) => {
          if (node.$ref) assert.ok(s.$defs[node.$ref.split('/').pop()], `${t.name}: ${node.$ref} not bundled`);
        });
      }
    }
  });

  test('descriptors are frozen so a host cannot mutate the shared contract', () => {
    assert.throws(() => { TOOLS[0].name = 'x'; }, TypeError);
    assert.throws(() => { TOOLS.push({}); }, TypeError);
  });

  test('schemaFor returns a self-contained schema that validates its fixture shape', () => {
    const s = schemaFor('Capabilities');
    assert.equal(s.$ref, '#/$defs/Capabilities');
    assert.ok(s.$defs.Capabilities);
    assert.throws(() => schemaFor('Nope'), /unknown contract type/);
    assert.equal(schemaFor('ContractVersion').type, 'string', 'root type follows the def');
    assert.equal(schemaFor('VerifyProjectInput').type, 'object', 'aliases resolve to their target type');
    assert.equal(validate('GetCapabilitiesInput', { organization_id: 'org_acme' }).valid, true);
  });
});
