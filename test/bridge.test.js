// Bridge mode (1.0): the stdio server forwards calculations to PocketPMO's
// hosted MCP server. A loopback HTTP server stands in for the hosted one.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { buildToolSurface, handleRequest, LEGACY_NOTICE, BRIDGED_PROJECT_TOOLS } from '../server.js';
import { bridgeConfig, describeHostedError, HostedError } from '../lib/hosted.js';
import { createIdMap, localizeIds, risksInput, evmInput, MappingError } from '../lib/exportMapping.js';
import { hostedToolDescriptors, BRIDGED_COMPUTE_TOOLS } from '../scripts/gen-hosted-tools.mjs';
import { CONTRACT_VERSION, validate } from '../contract/index.js';

const req = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
const KEY = 'ppmo_test_org-7__s3cret';

let server;
let endpoint;
const calls = [];
let onTool = () => ({ structuredContent: { contract_version: CONTRACT_VERSION } });

before(async () => {
  server = http.createServer((incoming, res) => {
    let body = '';
    incoming.on('data', (c) => { body += c; });
    incoming.on('end', () => {
      const msg = JSON.parse(body);
      calls.push({ headers: incoming.headers, msg });
      if (!('id' in msg)) { res.writeHead(202).end(); return; }
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '0' } } }));
        return;
      }
      const out = onTool(msg.params.name, msg.params.arguments);
      if (out.http) { res.writeHead(out.http).end(); return; }
      res.writeHead(200, { 'content-type': out.sse ? 'text/event-stream' : 'application/json' });
      const frame = out.error
        ? { jsonrpc: '2.0', id: msg.id, error: out.error }
        : { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(out.structuredContent) }], structuredContent: out.structuredContent, isError: false } };
      res.end(out.sse ? `event: message\ndata: ${JSON.stringify(frame)}\n\n` : JSON.stringify(frame));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  endpoint = `http://127.0.0.1:${server.address().port}/mcp`;
});
after(() => server.close());

const bridge = () => buildToolSurface({ env: { PPMO_API_KEY: KEY, PPMO_ENDPOINT: endpoint }, sleep: async () => {}, log: () => {} });
const toolCalls = () => calls.filter((c) => c.msg.method === 'tools/call');
const run = async (surface, name, args, id = 1) => {
  const r = await handleRequest(req(id, 'tools/call', { name, arguments: args }), surface.handlers, null, surface.tools);
  return { isError: r.result.isError, text: r.result.content[0].text };
};

describe('bridge configuration', () => {
  test('no key: legacy mode', () => {
    assert.equal(bridgeConfig({}), null);
    assert.equal(buildToolSurface({ env: {}, log: () => {} }).mode, 'legacy');
  });
  test('organization from an org-prefixed key, or PPMO_ORGANIZATION_ID', () => {
    assert.equal(bridgeConfig({ PPMO_API_KEY: KEY }).organizationId, 'org-7');
    assert.equal(bridgeConfig({ PPMO_API_KEY: 'plain', PPMO_ORGANIZATION_ID: 'acme' }).organizationId, 'acme');
    assert.equal(bridgeConfig({ PPMO_API_KEY: KEY }).endpoint, 'https://mcp.pocketpmo.com/mcp');
  });
  test('unusable settings are reported, never a silent fallback', () => {
    assert.throws(() => bridgeConfig({ PPMO_API_KEY: 'plain' }), /PPMO_ORGANIZATION_ID/);
    assert.throws(() => bridgeConfig({ PPMO_API_KEY: KEY, PPMO_ENDPOINT: 'http://example.com/mcp' }), /https/);
    const logged = [];
    const s = buildToolSurface({ env: { PPMO_API_KEY: 'plain' }, log: (m) => logged.push(m) });
    assert.equal(s.mode, 'legacy');
    assert.match(logged[0], /bridge not started/);
    const r = s.handlers.critical_path({ project: 'Northgate Platform Migration' });
    assert.match(r.notice, /not configured correctly/);
    assert.ok(!logged[0].includes('plain'), 'the key never reaches the log');
  });
});

describe('legacy mode', () => {
  test('calculation tools carry the deprecation notice; others do not', () => {
    const s = buildToolSurface({ env: {}, log: () => {} });
    for (const name of BRIDGED_PROJECT_TOOLS) {
      assert.equal(s.handlers[name]({ project: 'Northgate Platform Migration' }).notice, LEGACY_NOTICE, name);
    }
    assert.equal(s.handlers.get_project({ project: 'Northgate Platform Migration' }).notice, undefined);
    assert.equal(s.tools.length, 9);
  });
});

describe('bridge mode', () => {
  test('tools/list adds the hosted compute tools (not preview_whatif)', () => {
    const s = bridge();
    const r = handleRequest(req(1, 'tools/list'), s.handlers, null, s.tools);
    const names = r.result.tools.map((t) => t.name);
    assert.equal(names.length, 9 + BRIDGED_COMPUTE_TOOLS.length);
    for (const n of BRIDGED_COMPUTE_TOOLS) assert.ok(names.includes(n), n);
    assert.ok(!names.includes('preview_whatif'));
  });

  test('critical_path sends the export network with auth and org; result is enveloped', async () => {
    calls.length = 0;
    onTool = (name, args) => {
      assert.equal(name, 'compute_critical_path');
      assert.equal(args.organization_id, 'org-7');
      assert.equal(validate('ComputeCriticalPathInput', args).valid, true);
      return { structuredContent: { contract_version: CONTRACT_VERSION, tasks: [], critical_path: args.tasks.map((t) => t.id), project_duration_days: 1 } };
    };
    const out = await run(bridge(), 'critical_path', { project: 'Northgate Platform Migration' });
    assert.equal(out.isError, false);
    const payload = JSON.parse(out.text);
    assert.equal(payload.source, 'pocketpmo');
    assert.equal(payload.read_only, true);
    assert.ok(payload.result.critical_path.includes('a1'));
    assert.equal(calls[0].msg.method, 'initialize');
    assert.equal(calls[0].headers.authorization, `Bearer ${KEY}`);
    assert.equal(toolCalls().length, 1);
  });

  test('pert_estimate passes the target; evm_metrics sends a milestone basis', async () => {
    const seen = {};
    onTool = (name, args) => {
      seen[name] = args;
      assert.equal(validate(name === 'compute_pert' ? 'ComputePertInput' : 'ComputeEvmInput', args).valid, true);
      return { structuredContent: { contract_version: CONTRACT_VERSION } };
    };
    const s = bridge();
    assert.equal((await run(s, 'pert_estimate', { project: 'Northgate Platform Migration', targetDuration: 80 })).isError, false);
    assert.equal(seen.compute_pert.target_duration_days, 80);
    assert.equal((await run(s, 'evm_metrics', { project: 'Northgate Platform Migration', statusDate: '2026-10-01' })).isError, false);
    assert.equal(seen.compute_evm.status_date, '2026-10-01');
    assert.equal(seen.compute_evm.milestone_basis.bac, 480000);
    const bad = await run(s, 'pert_estimate', { project: 'Northgate Platform Migration', targetDuration: -1 });
    assert.equal(bad.isError, true);
  });

  test('retries a transient hosted failure, then succeeds', async () => {
    let n = 0;
    onTool = () => (++n === 1
      ? { error: { code: -32500, message: 'busy', data: { error: 'INTERNAL', retry_after_ms: 1 } } }
      : { sse: true, structuredContent: { contract_version: CONTRACT_VERSION, risks: [], counts: { critical: 0, high: 0, medium: 0, low: 0 } } });
    const out = await run(bridge(), 'risk_register', { project: 'Northgate Platform Migration' });
    assert.equal(out.isError, false, out.text);
    assert.equal(n, 2);
  });

  test('NOT_ENTITLED is reported in-band with the upgrade link', async () => {
    onTool = () => ({ error: { code: -32003, message: 'compute tools need a paid plan', data: { error: 'NOT_ENTITLED', upgrade_url: 'https://app.pocketpmo.com/billing' } } });
    const out = await run(bridge(), 'compute_pert', { tasks: [{ id: 'a', estimate: { optimistic: 1, most_likely: 2, pessimistic: 3 }, dependencies: [] }] });
    assert.equal(out.isError, true);
    assert.match(out.text, /NOT_ENTITLED/);
    assert.match(out.text, /upgrade: https:\/\/app\.pocketpmo\.com\/billing/);
  });

  test('pass-through compute tools inject the configured organization', async () => {
    let got;
    onTool = (_name, args) => { got = args; return { structuredContent: { contract_version: CONTRACT_VERSION } }; };
    await run(bridge(), 'estimate_rom', { effort_days: 10, team_size: 2 });
    assert.equal(got.organization_id, 'org-7');
  });

  test('HTTP 401 maps to UNAUTHORIZED without retrying', async () => {
    calls.length = 0;
    onTool = () => ({ http: 401 });
    const out = await run(bridge(), 'compute_critical_path', { tasks: [{ id: 'a', duration_days: 1, dependencies: [] }] });
    assert.equal(out.isError, true);
    assert.match(out.text, /UNAUTHORIZED/);
    assert.equal(toolCalls().length, 1);
    assert.ok(!out.text.includes(KEY));
  });
});

describe('export mapping', () => {
  test('ids that do not fit the contract are aliased and translated back', () => {
    const ids = createIdMap(['ok-1', 'has space', 'id-1']);
    assert.equal(ids.wire('ok-1'), 'ok-1');
    assert.equal(ids.wire('has space'), 'id-2');
    assert.deepEqual(localizeIds({ critical_path: ['id-2', 'ok-1'], tasks: [{ id: 'id-2' }] }, ids), { critical_path: ['has space', 'ok-1'], tasks: [{ id: 'has space' }] });
  });
  test('risks off the 1-5 scale are reported, not guessed', () => {
    const { input, issues } = risksInput({ risks: [{ id: 'r1', probability: 3, impact: 4 }, { id: 'r2', probability: 0.4, impact: 4 }] });
    assert.equal(input.risks.length, 1);
    assert.equal(issues[0].riskId, 'r2');
  });
  test('EVM needs milestones with the app progress sentinels', () => {
    assert.throws(() => evmInput({ budget: 1, startDate: '2026-01-01', endDate: '2026-02-01', evmData: { milestones: [{ percentage: 50, cost: 1, progress: 0.5 }] } }, '2026-01-15'), MappingError);
  });
  test('describeHostedError never leaks submitted values', () => {
    const msg = describeHostedError(new HostedError('bad', { code: -32602, name: 'INVALID_PARAMS', data: { issues: [{ path: '/tasks/0', rule: 'required' }] } }));
    assert.equal(msg, 'PocketPMO INVALID_PARAMS (-32602): bad — issues: /tasks/0 required');
  });
});

test('lib/hosted-tools.json matches the contract (rerun scripts/gen-hosted-tools.mjs)', () => {
  const file = JSON.parse(fs.readFileSync(new URL('../lib/hosted-tools.json', import.meta.url), 'utf8'));
  assert.equal(file.contract_version, CONTRACT_VERSION);
  assert.deepEqual(file.tools, hostedToolDescriptors());
});
