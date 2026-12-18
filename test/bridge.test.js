// Bridge mode (1.0): the stdio server forwards calculations to PocketPMO's
// hosted MCP server. A loopback HTTP server stands in for the hosted one.
// The fake only records what it receives; every assertion runs in the test
// body, after the call returns.
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bridgeConfig, describeHostedError, HostedError, MAX_RETRY_HINT_MS, retryAfterMs, splitSseEvents } from '../lib/hosted.js';
import { calibrationInput, createIdMap, criticalPathInput, evmInput, localizeIds, MappingError, risksInput, simulateInput } from '../lib/exportMapping.js';
import { hostedToolDescriptors, BRIDGED_COMPUTE_TOOLS } from '../scripts/gen-hosted-tools.mjs';
import { CONTRACT_VERSION, validate } from '../contract/index.js';

// The suite reads the repository's sample export, whatever the caller's environment says.
const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
const previousDir = process.env.PMO_PROJECTS_DIR;
process.env.PMO_PROJECTS_DIR = DATA_DIR;
const { buildToolSurface, handleRequest, serve, LEGACY_NOTICE, BRIDGED_PROJECT_TOOLS } = await import('../server.js');

const req = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
const KEY = 'ppmo_test_org-7__s3cret';
const PROJECT = 'Northgate Platform Migration';

let server;
let endpoint;
let calls = [];
// Each test sets how the fake answers: (name, args) => { structuredContent } | { error } | { http, headers } | { sse, before }.
let answer = () => ({ structuredContent: { contract_version: CONTRACT_VERSION } });
let sessionHeader = null;
let notificationStatus = 202;
let protocolVersion = '2025-06-18';
const openStreams = [];

before(async () => {
  server = http.createServer((incoming, res) => {
    let body = '';
    incoming.on('data', (c) => { body += c; });
    incoming.on('end', () => {
      const msg = JSON.parse(body);
      calls.push({ headers: incoming.headers, msg });
      if (!('id' in msg)) { res.writeHead(notificationStatus).end(); return; }
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', ...(sessionHeader ? { 'mcp-session-id': sessionHeader } : {}) });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '0' } } }));
        return;
      }
      const out = answer(msg.params.name, msg.params.arguments);
      if (out.http) { res.writeHead(out.http, out.headers ?? {}).end('{"busy":true}'); return; }
      const frame = out.error
        ? { jsonrpc: '2.0', id: msg.id, error: out.error }
        : { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(out.structuredContent) }], structuredContent: out.structuredContent, isError: false } };
      if (out.sse) {
        res.writeHead(200, { 'content-type': out.contentType ?? 'text/event-stream' });
        // A server notification may come first on the same stream.
        const eol = out.cr ? '\r' : '\n';
        const pre = out.before ? `event: message${eol}data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } })}${eol}${eol}` : '';
        const text = `${pre}event: message${eol}data: ${JSON.stringify(frame)}${eol}${eol}`;
        // keepOpen: answer, then leave the stream open (the reply must not wait for EOF).
        if (out.keepOpen) { res.write(text); openStreams.push(res); return; }
        res.end(text);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(frame));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  endpoint = `http://127.0.0.1:${server.address().port}/mcp`;
});
after(() => {
  openStreams.forEach((r) => r.end());
  server.closeAllConnections?.();
  server.close();
  if (previousDir === undefined) delete process.env.PMO_PROJECTS_DIR; else process.env.PMO_PROJECTS_DIR = previousDir;
});
beforeEach(() => {
  calls = [];
  sessionHeader = null;
  notificationStatus = 202;
  protocolVersion = '2025-06-18';
  answer = () => ({ structuredContent: { contract_version: CONTRACT_VERSION } });
});

const sleeps = [];
const bridge = () => buildToolSurface({ env: { PPMO_API_KEY: KEY, PPMO_ENDPOINT: endpoint }, sleep: async (ms) => { sleeps.push(ms); }, log: () => {} });
const toolCalls = () => calls.filter((c) => c.msg.method === 'tools/call');
const run = async (surface, name, args, id = 1) => {
  const r = await handleRequest(req(id, 'tools/call', { name, arguments: args }), surface.handlers, null, surface.tools);
  return { isError: r.result.isError, text: r.result.content[0].text, structured: r.result.structuredContent };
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
    const r = s.handlers.critical_path({ project: PROJECT });
    assert.match(r.notice, /not configured correctly/);
    assert.ok(!logged[0].includes('plain'), 'the key never reaches the log');
  });
});

describe('legacy mode', () => {
  test('calculation tools carry the deprecation notice; others do not', () => {
    const s = buildToolSurface({ env: {}, log: () => {} });
    for (const name of BRIDGED_PROJECT_TOOLS) {
      assert.equal(s.handlers[name]({ project: PROJECT }).notice, LEGACY_NOTICE, name);
    }
    assert.equal(s.handlers.get_project({ project: PROJECT }).notice, undefined);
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
    answer = (name, args) => ({ structuredContent: { contract_version: CONTRACT_VERSION, tasks: [], critical_path: args.tasks.map((t) => t.id), project_duration_days: 1 } });
    const out = await run(bridge(), 'critical_path', { project: PROJECT });
    assert.equal(out.isError, false, out.text);
    const payload = JSON.parse(out.text);
    assert.equal(payload.source, 'pocketpmo');
    assert.ok(payload.result.critical_path.includes('a1'));
    const [sent] = toolCalls();
    assert.equal(sent.msg.params.name, 'compute_critical_path');
    assert.equal(sent.msg.params.arguments.organization_id, 'org-7');
    assert.equal(validate('ComputeCriticalPathInput', sent.msg.params.arguments).valid, true);
    assert.equal(calls[0].msg.method, 'initialize');
    assert.equal(calls[0].headers.authorization, `Bearer ${KEY}`);
  });

  test('pert_estimate passes a numeric target and refuses anything else; evm_metrics sends a milestone basis', async () => {
    const s = bridge();
    assert.equal((await run(s, 'pert_estimate', { project: PROJECT, targetDuration: 80 })).isError, false);
    const pert = toolCalls().at(-1).msg.params.arguments;
    assert.equal(pert.target_duration_days, 80);
    assert.equal(validate('ComputePertInput', pert).valid, true);
    for (const bad of [-1, null, '', '80']) {
      assert.equal((await run(s, 'pert_estimate', { project: PROJECT, targetDuration: bad })).isError, true, String(bad));
    }
    assert.equal((await run(s, 'evm_metrics', { project: PROJECT, statusDate: '2026-10-01' })).isError, false);
    const evm = toolCalls().at(-1).msg.params.arguments;
    assert.equal(validate('ComputeEvmInput', evm).valid, true);
    assert.equal(evm.status_date, '2026-10-01');
    assert.equal(evm.milestone_basis.bac, 480000);
  });

  test('monte_carlo and calibration_history run on PocketPMO too', async () => {
    const s = bridge();
    answer = (name) => (name === 'simulate_schedule'
      ? { structuredContent: { contract_version: CONTRACT_VERSION, iterations: 2000, seed: 7, percentiles_days: { p10: 1, p50: 2, p80: 3, p90: 4 }, mean_days: 2, std_dev_days: 1, target_probabilities: [], criticality: [{ id: 'a1', criticality: 1 }] } }
      : { structuredContent: { contract_version: CONTRACT_VERSION, status: 'no_trail', usable_count: 0, resolved_count: 0, open_count: 0, excluded_count: 0, needed_min: 3 } });
    const mc = await run(s, 'monte_carlo', { project: PROJECT, iterations: 2000, seed: 7, targets: [90] });
    assert.equal(mc.isError, false, mc.text);
    const sent = toolCalls().at(-1).msg.params.arguments;
    assert.equal(toolCalls().at(-1).msg.params.name, 'simulate_schedule');
    assert.equal(validate('SimulateScheduleInput', sent).valid, true);
    assert.deepEqual(sent.targets_days, [90]);
    const cal = await run(s, 'calibration_history', { projectId: PROJECT });
    assert.equal(cal.isError, false, cal.text);
    assert.equal(toolCalls().at(-1).msg.params.name, 'compute_calibration');
    assert.equal(validate('ComputeCalibrationInput', toolCalls().at(-1).msg.params.arguments).valid, true);
  });

  test('monte_carlo keeps the descriptor\'s limits and default; a moved value is reported', async () => {
    const s = buildToolSurface({ env: { PPMO_API_KEY: KEY, PPMO_ENDPOINT: endpoint }, sleep: async () => {}, log: () => {} });
    answer = () => ({ structuredContent: { contract_version: CONTRACT_VERSION, iterations: 2000, seed: 1, percentiles_days: { p10: 1, p50: 2, p80: 3, p90: 4 }, mean_days: 2, std_dev_days: 1, target_probabilities: [], criticality: [] } });
    const prevIter = process.env.PMO_MAX_ITERATIONS;
    const prevTargets = process.env.PMO_MAX_TARGETS;
    process.env.PMO_MAX_ITERATIONS = '1000';
    process.env.PMO_MAX_TARGETS = '1';
    try {
      const moved = await run(s, 'monte_carlo', { project: PROJECT, iterations: 2000, targets: [10, 20] });
      const reported = JSON.parse(moved.text).issues;
      assert.ok(reported.some((i) => i.path === '/iterations'), moved.text);
      assert.ok(reported.some((i) => i.path === '/targets'), moved.text);
      const sent = toolCalls().at(-1).msg.params.arguments;
      assert.equal(sent.iterations, 1000);
      assert.deepEqual(sent.targets_days, [10]);
      await run(s, 'monte_carlo', { project: PROJECT, iterations: null });
      assert.equal(toolCalls().at(-1).msg.params.arguments.iterations, 1000);
    } finally {
      if (prevIter === undefined) delete process.env.PMO_MAX_ITERATIONS; else process.env.PMO_MAX_ITERATIONS = prevIter;
      if (prevTargets === undefined) delete process.env.PMO_MAX_TARGETS; else process.env.PMO_MAX_TARGETS = prevTargets;
    }
    await run(s, 'monte_carlo', { project: PROJECT });
    assert.equal(toolCalls().at(-1).msg.params.arguments.iterations, 2000, 'the advertised default, not the hosted one');
  });

  test('monte_carlo sends seed 42 when none is given, as the local tool', async () => {
    answer = () => ({ structuredContent: { contract_version: CONTRACT_VERSION, iterations: 2000, seed: 42, percentiles_days: { p10: 1, p50: 2, p80: 3, p90: 4 }, mean_days: 2, std_dev_days: 1, target_probabilities: [], criticality: [] } });
    const s = bridge();
    await run(s, 'monte_carlo', { project: PROJECT });
    assert.equal(toolCalls().at(-1).msg.params.arguments.seed, 42);
    await run(s, 'monte_carlo', { project: PROJECT, seed: 7 });
    assert.equal(toolCalls().at(-1).msg.params.arguments.seed, 7);
  });

  test('a cycle error names the export\'s own ids, not the wire aliases (handler and roll-up)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmo-cycle-'));
    fs.writeFileSync(path.join(dir, 'p.json'), JSON.stringify({
      id: 'cyc', name: 'Cycle Project', status: 'active',
      activities: [
        { id: 'Task 1', name: 'One', duration: 2, optimistic: 1, mostLikely: 2, pessimistic: 3, predecessors: ['Task 2'] },
        { id: 'Task 2', name: 'Two', duration: 2, optimistic: 1, mostLikely: 2, pessimistic: 3, predecessors: ['Task 1'] },
      ],
    }));
    answer = (name, args) => ({ error: { code: -32003, message: 'cycle', data: { error: 'INVALID_NETWORK_DAG', retryable: false, cycle: [args.tasks[0].id, args.tasks[1].id, args.tasks[0].id] } } });
    const prev = process.env.PMO_PROJECTS_DIR;
    process.env.PMO_PROJECTS_DIR = dir;
    try {
      const out = await run(bridge(), 'critical_path', { project: 'Cycle Project' });
      assert.equal(out.isError, true);
      assert.match(out.text, /Task 1 -> Task 2 -> Task 1/, out.text);
      const roll = await run(bridge(), 'portfolio_rollup', {});
      assert.match(roll.text, /Task 1 -> Task 2 -> Task 1/, roll.text);
      // Declared SS/lag semantics are counted on the row, as locally.
      fs.writeFileSync(path.join(dir, 'p.json'), JSON.stringify({
        id: 'ss', name: 'SS Project', status: 'active',
        activities: [
          { id: 'a', name: 'A', duration: 2, optimistic: 1, mostLikely: 2, pessimistic: 3 },
          { id: 'b', name: 'B', duration: 2, optimistic: 1, mostLikely: 2, pessimistic: 3, predecessors: [{ id: 'a', type: 'SS', lag: 1 }] },
        ],
      }));
      answer = () => ({ structuredContent: { contract_version: CONTRACT_VERSION, tasks: [{ id: 'a', expected_days: 2, variance: 1, std_dev_days: 1, on_critical_path: true }], critical_path: ['a'], expected_duration_days: 2, std_dev_days: 1, assumes_independent_durations: true } });
      const ss = JSON.parse((await run(bridge(), 'portfolio_rollup', {})).text);
      assert.equal(ss.projects[0].dependencyWarnings, 1, JSON.stringify(ss.projects[0]));
    } finally {
      process.env.PMO_PROJECTS_DIR = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a failed handshake does not carry its session id into the next initialize', async () => {
    sessionHeader = 'sess-old';
    notificationStatus = 400;
    const s = bridge();
    assert.equal((await run(s, 'compute_critical_path', { tasks: [{ id: 'a', duration_days: 1, dependencies: [] }] })).isError, true);
    notificationStatus = 202;
    calls = [];
    const ok = await run(s, 'compute_critical_path', { tasks: [{ id: 'a', duration_days: 1, dependencies: [] }] });
    assert.equal(ok.isError, false, ok.text);
    const init = calls.find((c) => c.msg.method === 'initialize');
    assert.equal(init.headers['mcp-session-id'], undefined);
  });

  test('portfolio_rollup fails as a whole on a service failure, at the first call', async () => {
    let n = 0;
    answer = () => { n += 1; return { error: { code: -32005, message: 'no', data: { error: 'NOT_ENTITLED', retryable: false, reason: 'not_entitled', upgrade_url: 'https://pocketpmo.example/up' } } }; };
    const out = await run(bridge(), 'portfolio_rollup', {});
    assert.equal(out.isError, true);
    assert.match(out.text, /NOT_ENTITLED/);
    assert.equal(n, 1);
  });

  test('portfolio_rollup records a failed hosted call on its row and keeps the rest', async () => {
    answer = (name) => (name === 'compute_pert'
      ? { error: { code: -32602, message: 'bad', data: { error: 'INVALID_PARAMS', issues: [] } } }
      : { structuredContent: { contract_version: CONTRACT_VERSION, eac_method: 'cpi', metrics: { pv: 100, ev: 50, ac: 40, cv: 10, sv: -50, bac: 480000 }, unavailable: {}, rag_status: 'red' } });
    const out = await run(bridge(), 'portfolio_rollup', {});
    assert.equal(out.isError, false, out.text);
    const body = JSON.parse(out.text);
    assert.equal(body.pert, null);
    assert.equal(body.evm.projectCount, 1);
    assert.match(body.projects[0].pertError, /INVALID_PARAMS/);
  });

  test('portfolio_rollup sums PocketPMO\'s per-project numbers', async () => {
    answer = (name) => (name === 'compute_pert'
      ? { structuredContent: { contract_version: CONTRACT_VERSION, tasks: [{ id: 'a', expected_days: 2, variance: 1, std_dev_days: 1, on_critical_path: true }], critical_path: ['a'], expected_duration_days: 2, std_dev_days: 1, assumes_independent_durations: true } }
      : { structuredContent: { contract_version: CONTRACT_VERSION, eac_method: 'cpi', metrics: { pv: 100, ev: 50, ac: 40, cv: 10, sv: -50, bac: 480000 }, unavailable: {}, rag_status: 'red' } });
    const out = await run(bridge(), 'portfolio_rollup', {});
    assert.equal(out.isError, false, out.text);
    const r = JSON.parse(out.text);
    assert.equal(r.source, 'pocketpmo');
    assert.equal(r.evm.cpi, 1.25);
    assert.equal(r.pert.totalExpected, 2 * r.pert.projectCount);
  });

  test('a transient failure is retried; a notification before the reply on SSE is skipped', async () => {
    let n = 0;
    answer = () => (++n === 1
      ? { error: { code: -32500, message: 'busy', data: { error: 'SERVICE_UNAVAILABLE', retry_after_ms: 1 } } }
      : { sse: true, before: true, structuredContent: { contract_version: CONTRACT_VERSION, risks: [], counts: { critical: 0, high: 0, medium: 0, low: 0 } } });
    const out = await run(bridge(), 'risk_register', { project: PROJECT });
    assert.equal(out.isError, false, out.text);
    assert.equal(n, 2);
  });

  test('a retry hint longer than the policy allows ends the retries at once', async () => {
    let n = 0;
    answer = () => { n += 1; return { error: { code: -32500, message: 'busy', data: { error: 'SERVICE_UNAVAILABLE', retry_after_ms: MAX_RETRY_HINT_MS + 1 } } }; };
    const out = await run(bridge(), 'compute_critical_path', { tasks: [{ id: 'a', duration_days: 1, dependencies: [] }] });
    assert.equal(out.isError, true);
    assert.equal(n, 1);
  });

  test('HTTP 429 is retried within the policy, honouring Retry-After', async () => {
    sleeps.length = 0;
    let n = 0;
    answer = () => (++n === 1 ? { http: 429, headers: { 'retry-after': '2' } } : { structuredContent: { contract_version: CONTRACT_VERSION } });
    assert.equal((await run(bridge(), 'compute_critical_path', { tasks: [{ id: 'a', duration_days: 1, dependencies: [] }] })).isError, false);
    assert.deepEqual(sleeps, [2000]);
  });

  test('an SSE reply is returned when it arrives, even if the stream stays open; bare CR line ends parse', async () => {
    const ok = { contract_version: CONTRACT_VERSION, risks: [], counts: { critical: 0, high: 0, medium: 0, low: 0 } };
    answer = () => ({ sse: true, before: true, keepOpen: true, structuredContent: ok });
    const started = Date.now();
    const out = await run(bridge(), 'risk_register', { project: PROJECT });
    assert.equal(out.isError, false, out.text);
    assert.ok(Date.now() - started < 5000, 'did not wait for the stream to close');
    answer = () => ({ sse: true, before: true, cr: true, keepOpen: true, contentType: 'Text/Event-Stream; charset=utf-8', structuredContent: ok });
    const startedCr = Date.now();
    const outCr = await run(bridge(), 'risk_register', { project: PROJECT });
    assert.equal(outCr.isError, false, outCr.text);
    assert.ok(Date.now() - startedCr < 5000, 'bare-CR open stream returned immediately');
  });

  test('SSE events split across chunks and line-end styles', () => {
    const a = splitSseEvents('data: {"a":\r');
    assert.deepEqual(a.events, []);
    const b = splitSseEvents(`${a.rest}\ndata: 1}\r\n\r\ndata: x\r\rdata: y`);
    assert.deepEqual(b.events, ['{"a":\n1}', 'x']);
    assert.deepEqual(splitSseEvents(b.rest, { final: true }).events, ['y']);
  });

  test('Retry-After takes delta-seconds or an HTTP-date', () => {
    const now = Date.parse('2026-12-14T10:00:00Z');
    assert.equal(retryAfterMs('2', now), 2000);
    assert.equal(retryAfterMs('Mon, 14 Dec 2026 10:00:04 GMT', now), 4000);
    assert.equal(retryAfterMs('soon', now), null);
  });

  test('an HTTP-date Retry-After past the policy ends the retries', async () => {
    let n = 0;
    answer = () => { n += 1; return { http: 429, headers: { 'retry-after': new Date(Date.now() + 60_000).toUTCString() } }; };
    assert.equal((await run(bridge(), 'compute_critical_path', { tasks: [{ id: 'a', duration_days: 1, dependencies: [] }] })).isError, true);
    assert.equal(n, 1);
  });

  test('a server that picks another protocol version is refused before any tool call', async () => {
    protocolVersion = '2099-01-01';
    const out = await run(bridge(), 'compute_critical_path', { tasks: [{ id: 'a', duration_days: 1, dependencies: [] }] });
    assert.equal(out.isError, true);
    assert.match(out.text, /protocol/);
    assert.equal(toolCalls().length, 0);
    assert.equal(calls.filter((c) => !('id' in c.msg)).length, 0, 'no initialized notification');
  });

  test('a long valid session id is kept and sent back', async () => {
    sessionHeader = `s${'x'.repeat(400)}`;
    const out = await run(bridge(), 'compute_critical_path', { tasks: [{ id: 'a', duration_days: 1, dependencies: [] }] });
    assert.equal(out.isError, false, out.text);
    for (const c of calls.slice(1)) assert.equal(c.headers['mcp-session-id'], sessionHeader);
  });

  test('an assigned MCP session id is sent on every later request', async () => {
    sessionHeader = 'sess-123';
    const s = bridge();
    const out = await run(s, 'compute_critical_path', { tasks: [{ id: 'a', duration_days: 1, dependencies: [] }] });
    assert.equal(out.isError, false, out.text);
    const after = calls.slice(1);
    assert.ok(after.length >= 2);
    for (const c of after) assert.equal(c.headers['mcp-session-id'], 'sess-123');
  });

  test('a refused initialized notification is not cached as a finished handshake', async () => {
    notificationStatus = 400;
    const s = bridge();
    const first = await run(s, 'compute_critical_path', { tasks: [{ id: 'a', duration_days: 1, dependencies: [] }] });
    assert.equal(first.isError, true);
    assert.equal(toolCalls().length, 0);
    notificationStatus = 202;
    const second = await run(s, 'compute_critical_path', { tasks: [{ id: 'a', duration_days: 1, dependencies: [] }] });
    assert.equal(second.isError, false);
    assert.equal(calls.filter((c) => c.msg.method === 'initialize').length, 2);
  });

  test('NOT_ENTITLED is reported in-band with the upgrade link', async () => {
    answer = () => ({ error: { code: -32005, message: 'compute tools need a paid plan', data: { error: 'NOT_ENTITLED', upgrade_url: 'https://app.pocketpmo.com/billing' } } });
    const out = await run(bridge(), 'compute_pert', { tasks: [{ id: 'a', estimate: { optimistic: 1, most_likely: 2, pessimistic: 3 }, dependencies: [] }] });
    assert.equal(out.isError, true);
    assert.match(out.text, /NOT_ENTITLED/);
    assert.match(out.text, /upgrade: https:\/\/app\.pocketpmo\.com\/billing/);
  });

  test('pass-through compute tools inject the configured organization and return structuredContent', async () => {
    answer = () => ({ structuredContent: { contract_version: CONTRACT_VERSION, solve_for: 'effort', developers: 2, months: 3, effort_days: 120 } });
    const out = await run(bridge(), 'estimate_rom', { solve_for: 'effort', developers: 2, months: 3 });
    assert.equal(out.isError, false, out.text);
    const sent = toolCalls().at(-1).msg.params.arguments;
    assert.equal(sent.organization_id, 'org-7');
    assert.equal(validate('EstimateRomInput', sent).valid, true);
    assert.equal(out.structured.effort_days, 120);
  });

  test('missing required arguments are refused locally, before any hosted call', async () => {
    const out = await run(bridge(), 'estimate_rom', {});
    assert.equal(out.isError, true);
    assert.match(out.text, /missing required parameter\(s\): solve_for/);
    assert.equal(calls.length, 0);
  });

  test('HTTP 401 maps to UNAUTHORIZED without retrying', async () => {
    answer = () => ({ http: 401 });
    const out = await run(bridge(), 'compute_critical_path', { tasks: [{ id: 'a', duration_days: 1, dependencies: [] }] });
    assert.equal(out.isError, true);
    assert.match(out.text, /UNAUTHORIZED/);
    assert.equal(toolCalls().length, 1);
    assert.ok(!out.text.includes(KEY));
  });

  test('array structuredContent is rejected as BAD_RESPONSE', async () => {
    answer = () => ({ structuredContent: [1, 2, 3] });
    const out = await run(bridge(), 'compute_critical_path', { tasks: [{ id: 'a', duration_days: 1, dependencies: [] }] });
    assert.equal(out.isError, true);
    assert.match(out.text, /BAD_RESPONSE/);
  });

  test('non-object params.arguments is rejected locally with -32602', async () => {
    const s = bridge();
    for (const bad of ['oops', [1, 2], 42]) {
      const r = await handleRequest(req(1, 'tools/call', { name: 'compute_critical_path', arguments: bad }), s.handlers, null, s.tools);
      assert.equal(r.error?.code, -32602);
    }
    assert.equal(calls.length, 0);
  });

  test('portfolio_rollup tolerates non-stringable project.id without dropping the project', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmo-hostile-id-'));
    const prev = process.env.PMO_PROJECTS_DIR;
    try {
      process.env.PMO_PROJECTS_DIR = dir;
      fs.writeFileSync(path.join(dir, 'hostile.json'), JSON.stringify({
        id: { toString: null }, name: 'Hostile',
        activities: [{ id: 'a', duration: 2, optimistic: 1, mostLikely: 2, pessimistic: 3 }],
      }));
      answer = () => ({ structuredContent: { contract_version: CONTRACT_VERSION, tasks: [{ id: 'a', expected_days: 2, variance: 1, std_dev_days: 1, on_critical_path: true }], critical_path: ['a'], expected_duration_days: 2, std_dev_days: 1, assumes_independent_durations: true } });
      const out = await run(bridge(), 'portfolio_rollup', {});
      assert.equal(out.isError, false, out.text);
      const body = JSON.parse(out.text);
      assert.equal(body.projectCount, 1);
      assert.equal(body.pert.projectCount, 1);
    } finally {
      process.env.PMO_PROJECTS_DIR = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('serve() enforces MAX_PENDING before dispatching bridged async calls', async () => {
    let dispatched = 0;
    const fetchStub = async () => {
      dispatched += 1;
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18' } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    };
    const surface = buildToolSurface({ env: { PPMO_API_KEY: KEY, PPMO_ENDPOINT: endpoint }, fetchImpl: fetchStub, sleep: async () => {}, log: () => {} });
    const input = new PassThrough();
    const written = [];
    const callbacks = [];
    const output = {
      write(chunk, cb) { written.push(chunk); if (cb) callbacks.push(cb); return false; },
    };
    const rl = serve({ stdin: input, stdout: output, surface });
    const drained = new Promise((r) => rl.once('drained', r));
    const lines = [];
    for (let i = 1; i <= 1020; i += 1) {
      lines.push(JSON.stringify(req(i, 'tools/call', { name: 'compute_critical_path', arguments: { tasks: [{ id: 'a', duration_days: 1, dependencies: [] }] } })));
    }
    input.write(`${lines.join('\n')}\n`);
    input.end();
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(dispatched <= 1002, `expected dispatched <= 1002 (init + notif + cap), got ${dispatched}`);
    // Unblock stdout so serve() finishes draining cleanly.
    output.write = (chunk, cb) => { written.push(chunk); cb?.(); return true; };
    while (callbacks.length) callbacks.shift()();
    await drained;
  });

  test('cancelling a bridged monte_carlo call suppresses the reply and frees the slot', async () => {
    let callCount = 0;
    const fetchStub = async (_url, init) => {
      const msg = JSON.parse(init.body);
      if (!('id' in msg)) return new Response(null, { status: 202 });
      if (msg.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '0' } } }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      callCount += 1;
      if (callCount === 1) {
        // Trigger a retryable 503 so cancellation happens during retry backoff.
        return new Response('busy', { status: 503 });
      }
      return new Response(JSON.stringify({
        jsonrpc: '2.0', id: msg.id,
        result: {
          structuredContent: {
            contract_version: CONTRACT_VERSION, iterations: 100, seed: 42,
            percentiles_days: { p10: 1, p50: 2, p80: 3, p90: 4 }, mean_days: 2, std_dev_days: 1,
            target_probabilities: [], criticality: [],
          },
          isError: false,
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const prevMax = process.env.PMO_MAX_CONCURRENT;
    process.env.PMO_MAX_CONCURRENT = '1';
    try {
      const surface = buildToolSurface({ env: { PPMO_API_KEY: KEY, PPMO_ENDPOINT: endpoint }, fetchImpl: fetchStub, log: () => {} });
      const input = new PassThrough();
      const lines = [];
      const output = {
        write(chunk, cb) { lines.push(...String(chunk).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))); cb?.(); return true; },
      };
      const rl = serve({ stdin: input, stdout: output, surface });
      const drained = new Promise((r) => rl.once('drained', r));
      const started = Date.now();
      input.write(`${JSON.stringify(req(10, 'tools/call', { name: 'monte_carlo', arguments: { project: PROJECT, iterations: 100 } }))}\n`);
      await new Promise((r) => setTimeout(r, 40));
      input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 10 } })}\n`);
      await new Promise((r) => setTimeout(r, 40));
      // Slot must be released immediately so id 11 succeeds.
      input.write(`${JSON.stringify(req(11, 'tools/call', { name: 'monte_carlo', arguments: { project: PROJECT, iterations: 100 } }))}\n`);
      input.end();
      await drained;
      assert.ok(Date.now() - started < 450, 'cancellation woke retry sleep immediately');
      assert.equal(lines.find((m) => m.id === 10), undefined, 'no reply for cancelled request');
      const second = lines.find((m) => m.id === 11);
      assert.ok(second && second.result?.isError === false, JSON.stringify(second));
    } finally {
      if (prevMax === undefined) delete process.env.PMO_MAX_CONCURRENT; else process.env.PMO_MAX_CONCURRENT = prevMax;
    }
  });
});

describe('export mapping', () => {
  test('ids that do not fit the contract are aliased and translated back', () => {
    const ids = createIdMap(['ok-1', 'has space', 'id-1']);
    assert.equal(ids.wire('ok-1'), 'ok-1');
    assert.equal(ids.wire('has space'), 'id-2');
    assert.deepEqual(localizeIds({ critical_path: ['id-2', 'ok-1'], tasks: [{ id: 'id-2' }] }, ids), { critical_path: ['has space', 'ok-1'], tasks: [{ id: 'has space' }] });
  });
  test('risks off the 1-5 scale and duplicate ids are reported, not guessed', () => {
    const { input, issues } = risksInput({ risks: [{ id: 'r1', probability: 3, impact: 4 }, { id: 'r2', probability: 0.4, impact: 4 }, { id: 'r1', probability: 2, impact: 2 }] });
    assert.deepEqual(input.risks.map((r) => r.id), ['r1']);
    assert.deepEqual(issues.map((i) => i.riskId), ['r2', 'r1']);
    assert.equal(validate('ScoreRisksInput', { organization_id: 'o', ...input }).valid, true);
  });
  test('EVM refuses missing budgets and costs, and bounds percentages and in-progress value', () => {
    const base = { startDate: '2026-01-01', endDate: '2026-02-01' };
    const ms = [{ percentage: 50, cost: 1, progress: 0.1 }];
    assert.throws(() => evmInput({ ...base, budget: null, evmData: { milestones: ms } }, '2026-01-15'), MappingError);
    assert.throws(() => evmInput({ ...base, budget: '   ', evmData: { milestones: ms } }, '2026-01-15'), MappingError);
    assert.throws(() => evmInput({ ...base, budget: false, evmData: { milestones: ms } }, '2026-01-15'), MappingError);
    assert.equal(evmInput({ ...base, budget: 0, evmData: { milestones: ms } }, '2026-01-15').input.milestone_basis.bac, 0);
    assert.throws(() => evmInput({ ...base, budget: 1, evmData: { milestones: [{ percentage: 50, progress: 0.1 }] } }, '2026-01-15'), MappingError);
    assert.throws(() => evmInput({ ...base, budget: 1, evmData: { milestones: [{ percentage: 150, cost: 1, progress: 0 }] } }, '2026-01-15'), MappingError);
    assert.throws(() => evmInput({ ...base, budget: 1, evmData: { milestones: [{ percentage: 50, cost: 1, progress: 0.5 }] } }, '2026-01-15'), MappingError);
    assert.equal(evmInput({ ...base, budget: 1, evmData: { inProgressValue: '25', milestones: ms } }, '2026-01-15').input.milestone_basis.in_progress_value_pct, 25);
    assert.equal(evmInput({ ...base, budget: 1, evmData: { inProgressValue: '   ', milestones: ms } }, '2026-01-15').input.milestone_basis.in_progress_value_pct, undefined);
    assert.throws(() => evmInput({ ...base, budget: 1, evmData: { inProgressValue: false, milestones: ms } }, '2026-01-15'), MappingError);
    assert.throws(() => evmInput({ ...base, budget: 1, evmData: { inProgressValue: 120, milestones: ms } }, '2026-01-15'), MappingError);
  });
  test('SS/FF/lag predecessors and numeric ids are kept and reported', async () => {
    const { pertInput } = await import('../lib/exportMapping.js');
    const out = pertInput({ activities: [{ id: 1, duration: 2 }, { id: 2, duration: 3, predecessors: [1, { id: '1', type: 'SS', lag: 2 }] }] });
    assert.deepEqual(out.input.tasks[1].dependencies, ['1']);
    assert.match(out.issues[0].message, /finish-to-start/);
  });
  test('a duplicate empty id is reported by its file, not as an empty label', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmo-label-'));
    const acts = [{ id: 't1', duration: 2, optimistic: 1, mostLikely: 2, pessimistic: 3 }];
    fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify({ id: '', name: 'One', status: 'active', activities: acts }));
    fs.writeFileSync(path.join(dir, 'b.json'), JSON.stringify({ id: '', name: 'Two', status: 'active', activities: acts }));
    answer = () => ({ structuredContent: { contract_version: CONTRACT_VERSION, tasks: [{ id: 't1', expected_days: 2, variance: 1, std_dev_days: 1, on_critical_path: true }], critical_path: ['t1'], expected_duration_days: 2, std_dev_days: 1, assumes_independent_durations: true } });
    const prev = process.env.PMO_PROJECTS_DIR;
    process.env.PMO_PROJECTS_DIR = dir;
    try {
      const body = JSON.parse((await run(bridge(), 'portfolio_rollup', {})).text);
      assert.deepEqual(body.loadSkipped.map((x) => x.project), ['b.json'], JSON.stringify(body.loadSkipped));
    } finally {
      process.env.PMO_PROJECTS_DIR = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('EVM mapping takes only numbers or decimal numeric strings for the budget and in-progress value', () => {
    const base = { startDate: '2026-01-01', endDate: '2026-12-31', evmData: { milestones: [{ percentage: 100, cost: 10, progress: 1 }] } };
    assert.throws(() => evmInput({ ...base, budget: [] }, '2026-06-01'), MappingError);
    assert.throws(() => evmInput({ ...base, budget: [50] }, '2026-06-01'), MappingError);
    assert.throws(() => evmInput({ ...base, budget: false }, '2026-06-01'), MappingError);
    assert.equal(evmInput({ ...base, budget: '120' }, '2026-06-01').input.milestone_basis.bac, 120);
    assert.equal(evmInput({ ...base, budget: ' 1.5e3 ' }, '2026-06-01').input.milestone_basis.bac, 1500);
    assert.throws(() => evmInput({ ...base, budget: 100, evmData: { ...base.evmData, inProgressValue: [80] } }, '2026-06-01'), MappingError);
    assert.equal(evmInput({ ...base, budget: 100, evmData: { ...base.evmData, inProgressValue: ' 25.5 ' } }, '2026-06-01').input.milestone_basis.in_progress_value_pct, 25.5);
    for (const hexLike of ['0x1F', '0X1f', '0b101', '0o17', '-0x10']) {
      assert.throws(() => evmInput({ ...base, budget: hexLike }, '2026-06-01'), MappingError, `budget ${hexLike}`);
      assert.throws(() => evmInput({ ...base, budget: 100, evmData: { ...base.evmData, inProgressValue: hexLike } }, '2026-06-01'), MappingError, `inProgressValue ${hexLike}`);
    }
  });

  test('every changed calibration field is reported', () => {
    const { issues } = calibrationInput({ calibrationTrail: [{
      capturedAt: `2026-01-01T00:00:00Z${'x'.repeat(40)}`, resolved: 'yes', weekId: 'week 1', defendableDate: 20260101,
    }, { capturedAt: '2026-01-02T00:00:00Z', resolved: null }] });
    const fields = issues.map((x) => x.field).sort();
    assert.deepEqual(fields, ['capturedAt', 'defendableDate', 'resolved', 'resolved', 'weekId']);
    // An invalid weekId drops only that field, not the entry.
    assert.equal(issues.find((x) => x.field === 'weekId').code, 'CALIBRATION_FIELD_INVALID');
  });

  test('calibration changes are reported at the export\'s own index; numeric predecessor ids keep their type warning', () => {
    const trail = Array.from({ length: 501 }, (_, i) => ({ capturedAt: '2026-01-01T00:00:00Z', resolved: false, errorDaysVsDefendable: i === 2 ? 2e6 : 1, chance: i === 3 ? 7 : 0.5 }));
    trail[1] = { resolved: false };
    const { issues } = calibrationInput({ calibrationTrail: trail });
    assert.ok(issues.some((x) => x.index === 1 && /capturedAt/.test(x.message)));
    assert.ok(issues.some((x) => x.index === 2 && x.field === 'errorDaysVsDefendable' && /clamped/.test(x.message)));
    assert.ok(issues.some((x) => x.index === 3 && x.field === 'chance'));
    const net = criticalPathInput({ activities: [{ id: 1, duration: 2 }, { id: 2, duration: 1, predecessors: [{ id: 1, type: 'SS', lag: 2 }] }] });
    assert.ok(net.issues.some((x) => String(x.activityId) === '2'), JSON.stringify(net.issues));
  });

  test('simulate and calibration inputs follow the contract', () => {
    const p = { activities: [{ id: 'a', duration: 2 }] };
    assert.equal(simulateInput(p, { iterations: 50, seed: 3 }).input.iterations, 100);
    assert.throws(() => simulateInput(p, { seed: -1 }), MappingError);
    const cal = calibrationInput({ calibrationTrail: [{ capturedAt: '2026-01-01T00:00:00Z', resolved: true, actualFinishDate: '2026-02-01', errorDaysVsDefendable: 3 }, { resolved: false }] });
    assert.equal(validate('ComputeCalibrationInput', { organization_id: 'o', ...cal.input }).valid, true);
    assert.equal(cal.issues.length, 1);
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
