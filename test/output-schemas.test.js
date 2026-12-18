// Issue #17: every tool declares an outputSchema and returns its payload as
// structuredContent, and every issue carries a stable code and severity.
// Each tool is run, locally and through the bridge, on clean and on broken
// projects; every result must match the schema the tool lists.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ISSUE_CODES, ISSUE_SEVERITIES, issueCode } from '../lib/issueCodes.js';
import { LOCAL_OUTPUT_SCHEMAS, BRIDGE_OUTPUT_SCHEMAS } from '../lib/outputSchemas.js';
import { validateActivities, evmMetrics, buildDistributions } from '../lib/calculators.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = JSON.parse(fs.readFileSync(path.join(here, '..', 'data', 'sample-project.json'), 'utf8'));
const FIXTURES = path.join(here, '..', 'contract', 'fixtures', 'valid');

// A small JSON Schema checker: the keywords lib/outputSchemas.js uses.
function check(schema, value, root = schema, at = '$') {
  if (schema.$ref) return check(root.$defs[schema.$ref.split('/').pop()], value, root, at);
  const errors = [];
  if (schema.anyOf) {
    const branches = schema.anyOf.map((s) => check(s, value, root, at));
    if (!branches.some((b) => b.length === 0)) errors.push(`${at}: matches no anyOf branch (${branches.map((b) => b[0]).join(' | ')})`);
  }
  if ('const' in schema && value !== schema.const) errors.push(`${at}: must be ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${at}: ${JSON.stringify(value)} not in enum`);
  if (schema.type) {
    const types = [].concat(schema.type);
    const got = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
    const ok = types.some((t) => t === got || (t === 'integer' && Number.isInteger(value)) || (t === 'number' && got === 'number'));
    if (!ok) return [...errors, `${at}: expected ${types.join('|')}, got ${got}`];
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const k of schema.required ?? []) if (!(k in value)) errors.push(`${at}: missing ${k}`);
    for (const [k, s] of Object.entries(schema.properties ?? {})) {
      if (k in value) errors.push(...check(s, value[k], root, `${at}.${k}`));
    }
  }
  if (Array.isArray(value) && schema.items) value.forEach((v, i) => errors.push(...check(schema.items, v, root, `${at}[${i}]`)));
  return errors;
}

// Results travel as JSON: NaN becomes null on the wire, so check the wire form.
const wire = (v) => JSON.parse(JSON.stringify(v));

function withDir(projects, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmo-mcp-schemas-'));
  projects.forEach((p, i) => fs.writeFileSync(path.join(dir, `p${i}.json`), JSON.stringify(p)));
  const prev = process.env.PMO_PROJECTS_DIR;
  process.env.PMO_PROJECTS_DIR = dir;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (prev === undefined) delete process.env.PMO_PROJECTS_DIR;
      else process.env.PMO_PROJECTS_DIR = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

const resolvedEntry = (i, d, p) => ({
  id: `e${i}`, weekId: `2026-W0${i}`, capturedAt: `2026-01-0${i}T09:00:00.000Z`, chance: 0.5,
  defendableDate: '2026-03-01', promisedDate: '2026-03-15', p80Days: 80, computedAt: `2026-01-0${i}T09:00:00.000Z`,
  signature: `s${i}`, resolved: true, resolvedAt: `2026-01-0${i}T09:00:00.000Z`, actualFinishDate: '2026-04-01',
  errorDaysVsDefendable: d, errorDaysVsPromised: p
});

// Broken on purpose: a cycle, an unknown predecessor, a bad duration, a
// reversed triple, an SS dependency, bad milestones and a calibration trail.
const BROKEN = {
  id: 'broken-1',
  name: 'Broken Basin',
  startDate: '2026-01-01',
  endDate: '2026-06-30',
  budget: 'lots',
  activities: [
    { id: 'a', name: 'A', duration: 3, predecessors: [] },
    { id: 'b', name: 'B', duration: -2, predecessors: ['a', 'ghost'] },
    { id: 'c', name: 'C', duration: 4, predecessors: ['d'] },
    { id: 'd', name: 'D', duration: 2, predecessors: ['c'] },
    { id: 'e', name: 'E', duration: 5, predecessors: [{ id: 'a', type: 'SS', lag: 2 }], distribution: { optimistic: 9, mostLikely: 5, pessimistic: 2 } }
  ],
  risks: [{ id: 'r1', name: 'Risk', probability: 3, impact: 'high' }],
  evmData: {
    projectBudget: 'lots',
    inProgressValue: 140,
    milestones: [
      { percentage: 80, cost: 100, progress: 1 },
      { percentage: 70, cost: -5, progress: 'halfway' }
    ]
  },
  calibrationTrail: [resolvedEntry(1, 5, 8), resolvedEntry(2, 3, 2), resolvedEntry(3, 7, 10), resolvedEntry(4, 1, 4)]
};

// The bridge refuses a non-numeric target outright; locally it gets a neutral answer.
const CALLS = (project, bridge) => [
  ['list_projects', {}],
  ['get_project', { project }],
  ['pert_estimate', { project, targetDuration: 30 }],
  ['critical_path', { project }],
  ['monte_carlo', { project, iterations: 200, targets: bridge ? [30] : [30, 'x'] }],
  ['evm_metrics', { project, statusDate: '2026-03-01' }],
  ['portfolio_rollup', { statusDate: '2026-03-01' }],
  ['risk_register', { project }],
  ['calibration_history', {}],
  ['calibration_history', { projectId: project }]
];

const req = (name, args) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });

async function runAll(surface, handleRequest, project) {
  const results = [];
  for (const [name, args] of CALLS(project, surface.mode === 'bridge')) {
    const res = await handleRequest(req(name, args), surface.handlers, null, surface.tools);
    assert.equal(res.result.isError, false, `${name}: ${res.result.content[0].text}`);
    results.push({ name, args, res });
  }
  return results;
}

function assertConforms(surface, results) {
  for (const { name, args, res } of results) {
    const tool = surface.tools.find((t) => t.name === name);
    assert.ok(tool.outputSchema, `${name} lists an outputSchema`);
    assert.equal(tool.outputSchema.type, 'object', `${name}: MCP requires an object outputSchema root`);
    assert.ok(res.result.structuredContent, `${name} returns structuredContent`);
    assert.deepEqual(JSON.parse(res.result.content[0].text), wire(res.result.structuredContent), `${name}: text and structuredContent agree`);
    assert.deepEqual(check(tool.outputSchema, wire(res.result.structuredContent)), [], `${name} ${JSON.stringify(args)}`);
  }
}

/** Every issue code found anywhere in the results. */
function codesIn(results) {
  const codes = new Set();
  const walk = (v) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') {
      if (Array.isArray(v.issues)) for (const i of v.issues) if (i && i.code) codes.add(i.code);
      Object.values(v).forEach(walk);
    }
  };
  results.forEach(({ res }) => walk(res.result.structuredContent));
  return codes;
}

const { buildToolSurface, handleRequest } = await import('../server.js');

test('#17: every local tool lists an outputSchema and matches it on clean and broken projects', async () => {
  for (const [project, label] of [[SAMPLE, SAMPLE.name], [BROKEN, BROKEN.name]]) {
    await withDir([project], async () => {
      const surface = buildToolSurface({ env: {}, log: () => {} });
      assert.deepEqual(surface.tools.map((t) => t.name).sort(), Object.keys(LOCAL_OUTPUT_SCHEMAS).sort());
      assertConforms(surface, await runAll(surface, handleRequest, label));
    });
  }
});

test('#17: the broken project reports coded issues of every severity it should', async () => {
  await withDir([BROKEN], async () => {
    const surface = buildToolSurface({ env: {}, log: () => {} });
    const codes = codesIn(await runAll(surface, handleRequest, BROKEN.name));
    for (const c of ['DEPENDENCY_CYCLE', 'PREDECESSOR_UNKNOWN', 'DURATION_INVALID', 'DEPENDENCY_TYPE_UNSUPPORTED', 'ESTIMATES_INVALID', 'BUDGET_INVALID', 'IN_PROGRESS_VALUE_INVALID', 'MILESTONE_INVALID', 'MILESTONE_PROGRESS_UNKNOWN', 'MILESTONE_PERCENT_OVER_100']) {
      assert.ok(codes.has(c), `expected ${c} among ${[...codes].join(', ')}`);
    }
  });
});

function fakeHosted() {
  const fixture = (name) => JSON.parse(fs.readFileSync(path.join(FIXTURES, `${name}.output.json`), 'utf8')).value;
  const outputs = {
    compute_pert: fixture('compute_pert'),
    compute_critical_path: fixture('compute_critical_path'),
    compute_evm: fixture('compute_evm'),
    score_risks: fixture('score_risks'),
    simulate_schedule: fixture('simulate_schedule'),
    compute_calibration: fixture('compute_calibration')
  };
  return async (_url, init) => {
    const msg = JSON.parse(init.body);
    const json = (body, headers = {}) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...headers } });
    if (!('id' in msg)) return new Response(null, { status: 202 });
    if (msg.method === 'initialize') {
      return json({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '0' } } });
    }
    const out = outputs[msg.params.name] ?? fixture(msg.params.name);
    return json({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out, isError: false } });
  };
}

// The bridge refuses invalid estimates outright, so its rough project is one
// it accepts with mapping issues: an unknown predecessor, an SS dependency,
// a duplicate risk and an unusable calibration field.
const ROUGH = {
  ...SAMPLE,
  id: 'rough-1',
  name: 'Rough Ridge',
  activities: SAMPLE.activities.map((a, i) => (i === 1 ? { ...a, predecessors: [...[].concat(a.predecessors ?? []), 'ghost', { id: SAMPLE.activities[0].id, type: 'SS' }] } : a)),
  risks: [...SAMPLE.risks, { ...SAMPLE.risks[0] }],
  calibrationTrail: [resolvedEntry(1, 5, 8), { ...resolvedEntry(2, 3, 2), chance: 4 }, resolvedEntry(3, 7, 10), resolvedEntry(4, 1, 4)]
};

test('#17: in bridge mode every tool lists an outputSchema and matches it', async () => {
  for (const [project, label] of [[SAMPLE, SAMPLE.name], [ROUGH, ROUGH.name]]) {
    await withDir([project], async () => {
      const surface = buildToolSurface({ env: { PPMO_API_KEY: 'ppmo_test_org-7__s3cret' }, fetchImpl: fakeHosted(), log: () => {} });
      assert.equal(surface.mode, 'bridge');
      for (const t of surface.tools) assert.ok(t.outputSchema, `${t.name} lists an outputSchema`);
      for (const name of Object.keys(BRIDGE_OUTPUT_SCHEMAS)) {
        assert.equal(surface.tools.find((t) => t.name === name).outputSchema, BRIDGE_OUTPUT_SCHEMAS[name]);
      }
      const results = await runAll(surface, handleRequest, label);
      assertConforms(surface, results);
      if (project === ROUGH) {
        const codes = codesIn(results);
        for (const c of ['PREDECESSOR_UNKNOWN', 'DEPENDENCY_TYPE_UNSUPPORTED', 'RISK_DUPLICATE_ID', 'CALIBRATION_FIELD_INVALID']) {
          assert.ok(codes.has(c), `expected ${c} among ${[...codes].join(', ')}`);
        }
      }
    });
  }
});

test('#17: issue codes are stable identifiers with a known severity', () => {
  for (const [name, entry] of Object.entries(ISSUE_CODES)) {
    assert.match(name, /^[A-Z][A-Z0-9_]+$/);
    assert.ok(ISSUE_SEVERITIES.includes(entry.severity), name);
    assert.ok(entry.summary.length > 0, name);
  }
  assert.deepEqual(issueCode('DEPENDENCY_CYCLE'), { code: 'DEPENDENCY_CYCLE', severity: 'error' });
  assert.throws(() => issueCode('NOT_A_CODE'), /not in lib\/issueCodes\.js/);
});

test('#17: every issue producer in lib/ and server.js stamps a code', () => {
  for (const file of ['lib/calculators.js', 'lib/exportMapping.js', 'server.js']) {
    const src = fs.readFileSync(path.join(here, '..', file), 'utf8');
    const pushes = src.match(/[iI]ssues\.push\(\{[^]*?\}\)/g) ?? [];
    assert.ok(pushes.length > 0, file);
    for (const p of pushes) assert.match(p, /\.\.\.issueCode\('[A-Z_0-9]+'\)/, `${file}: ${p.slice(0, 120)}`);
    for (const [, name] of src.matchAll(/issueCode\('([A-Z_0-9]+)'\)/g)) assert.ok(ISSUE_CODES[name], `${file}: ${name}`);
  }
});

test('#17: calculator issues carry code and severity when called as a library', () => {
  const issues = [
    ...validateActivities([{ id: 'a', duration: 1, predecessors: ['b'] }, { id: 'b', duration: 1, predecessors: ['a'] }]),
    ...evmMetrics({ budget: 'x', milestones: [], startDate: '2026-01-01', endDate: '2025-01-01', statusDate: '2026-01-02' }).issues,
    ...buildDistributions([{ id: 'a', duration: 2, distribution: 'triangular' }]).issues
  ];
  assert.ok(issues.length >= 3);
  for (const i of issues) {
    assert.ok(ISSUE_CODES[i.code], JSON.stringify(i));
    assert.equal(i.severity, ISSUE_CODES[i.code].severity);
  }
});

test('#17: the README lists every issue code with its severity', () => {
  const readme = fs.readFileSync(path.join(here, '..', 'README.md'), 'utf8');
  for (const [name, entry] of Object.entries(ISSUE_CODES)) {
    assert.ok(readme.includes(`| \`${name}\` | ${entry.severity} | ${entry.summary} |`), `README is missing ${name}`);
  }
});

test('#17: in bridge mode every hosted compute tool returns structuredContent that matches its outputSchema', async () => {
  const surface = buildToolSurface({ env: { PPMO_API_KEY: 'ppmo_test_org-7__s3cret' }, fetchImpl: fakeHosted(), log: () => {} });
  const localNames = new Set(Object.keys(LOCAL_OUTPUT_SCHEMAS));
  const hosted = surface.tools.filter((t) => !localNames.has(t.name));
  assert.ok(hosted.length >= 11, `expected the hosted compute tools, got ${hosted.length}`);
  for (const tool of hosted) {
    const inputFile = fs.readdirSync(FIXTURES).find((f) => f.startsWith(`${tool.name}.input`) && f.endsWith('.json'));
    assert.ok(inputFile, `${tool.name}: no input fixture`);
    const args = JSON.parse(fs.readFileSync(path.join(FIXTURES, inputFile), 'utf8')).value;
    const res = await handleRequest(req(tool.name, args), surface.handlers, null, surface.tools);
    assert.equal(res.result.isError, false, `${tool.name}: ${res.result.content[0].text}`);
    assert.equal(tool.outputSchema.type, 'object', tool.name);
    assert.ok(res.result.structuredContent, `${tool.name} returns structuredContent`);
    assert.deepEqual(JSON.parse(res.result.content[0].text), wire(res.result.structuredContent), `${tool.name}: text and structuredContent agree`);
    assert.deepEqual(check(tool.outputSchema, wire(res.result.structuredContent)), [], tool.name);
  }
});

test('#17: an export with only an id, or only a name, still matches the schemas', async () => {
  const { name: _n, ...idOnly } = SAMPLE;
  const { id: _i, ...nameOnly } = SAMPLE;
  for (const [project, label] of [[idOnly, String(SAMPLE.id)], [nameOnly, SAMPLE.name]]) {
    await withDir([project], async () => {
      const surface = buildToolSurface({ env: {}, log: () => {} });
      assertConforms(surface, await runAll(surface, handleRequest, label));
    });
  }
});

test('#17: issueCode refuses inherited property names', () => {
  for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.throws(() => issueCode(name), /not in lib\/issueCodes\.js/, name);
  }
});

test('#17: bridged portfolio rows carry the cost-ledger issues', async () => {
  const project = { ...SAMPLE, costData: { expenses: [...SAMPLE.costData.expenses, { id: 'bad', amount: 'n/a', date: '2026-09-01' }] } };
  await withDir([project], async () => {
    const surface = buildToolSurface({ env: { PPMO_API_KEY: 'ppmo_test_org-7__s3cret' }, fetchImpl: fakeHosted(), log: () => {} });
    const res = await handleRequest(req('portfolio_rollup', { statusDate: '2026-09-30' }), surface.handlers, null, surface.tools);
    const row = res.result.structuredContent.projects[0];
    assert.ok(row.issues.some((i) => i.code === 'EXPENSE_INVALID' && i.expenseId === 'bad'), JSON.stringify(row));
  });
});

test('#17: a schedule-only portfolio (no EVM data) matches the portfolio schema', async () => {
  const { evmData: _e, costData: _c, budget: _b, ...scheduleOnly } = SAMPLE;
  await withDir([scheduleOnly], async () => {
    const surface = buildToolSurface({ env: {}, log: () => {} });
    const res = await handleRequest(req('portfolio_rollup', {}), surface.handlers, null, surface.tools);
    assert.equal(res.result.isError, false, res.result.content[0].text);
    const tool = surface.tools.find((t) => t.name === 'portfolio_rollup');
    assert.deepEqual(check(tool.outputSchema, wire(res.result.structuredContent)), []);
  });
});

test('#17: activities without an id still match the PERT and CPM schemas', async () => {
  const project = { ...SAMPLE, activities: SAMPLE.activities.map((a, i) => (i === 0 ? (({ id: _x, ...rest }) => rest)(a) : a)) };
  await withDir([project], async () => {
    const surface = buildToolSurface({ env: {}, log: () => {} });
    for (const name of ['pert_estimate', 'critical_path']) {
      const res = await handleRequest(req(name, { project: SAMPLE.name }), surface.handlers, null, surface.tools);
      assert.equal(res.result.isError, false, res.result.content[0].text);
      const tool = surface.tools.find((t) => t.name === name);
      assert.deepEqual(check(tool.outputSchema, wire(res.result.structuredContent)), [], name);
    }
  });
});
