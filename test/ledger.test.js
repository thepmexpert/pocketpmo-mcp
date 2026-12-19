// Issue #16: recorded spend from the cost ledger (costData.expenses) is
// reported beside EVM's derived AC, as the app's hosted compute_evm reports
// burn_rate, and never replaces it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ledgerActuals, evmMetrics } from '../lib/calculators.js';
import { evmInput, MAX_HOSTED_EXPENSES } from '../lib/exportMapping.js';
import { validate } from '../contract/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = JSON.parse(fs.readFileSync(path.join(here, '..', 'data', 'sample-project.json'), 'utf8'));

test('ledgerActuals: actual and committed spend to the status date', () => {
  const out = ledgerActuals({
    statusDate: '2026-03-31',
    expenses: [
      { amount: 1000, date: '2026-01-10', type: 'actual' },
      { amount: 250.5, date: '2026-02-01' }, // type defaults to actual
      { amount: -100, date: '2026-02-15', type: 'actual' }, // a refund
      { amount: '400', date: '2026-03-01T10:00:00Z', type: 'committed' }, // numeric text, timestamp date
      { amount: 999, date: '2026-04-01', type: 'actual' } // after the status date: not spent yet
    ]
  });
  assert.equal(out.actualCost, 1150.5);
  assert.equal(out.committedCost, 400);
  assert.equal(out.counted, 4);
  assert.equal(out.afterStatusDate, 1);
  assert.deepEqual(out.issues, []);
  assert.deepEqual(out.expenses[3], { amount: 400, date: '2026-03-01', type: 'committed' });
});

test('ledgerActuals: unusable entries are left out with EXPENSE_INVALID', () => {
  const out = ledgerActuals({
    statusDate: '2026-12-31',
    expenses: [
      null,
      { id: 'x1', amount: 10 },
      { id: 'x2', amount: 10, date: '2026-02-30' },
      { id: 'x3', amount: 'ten', date: '2026-01-01' },
      { id: 'x4', amount: '0x1F', date: '2026-01-01' },
      { id: 'x5', amount: 10, date: '2026-01-01', type: 'forecast' },
      { id: 'ok', amount: 5, date: '2026-01-01' }
    ]
  });
  assert.equal(out.actualCost, 5);
  assert.deepEqual(out.issues.map((i) => [i.code, i.severity, i.expenseId, i.field]), [
    ['EXPENSE_INVALID', 'error', null, 'expenses'],
    ['EXPENSE_INVALID', 'error', 'x1', 'date'],
    ['EXPENSE_INVALID', 'error', 'x2', 'date'],
    ['EXPENSE_INVALID', 'error', 'x3', 'amount'],
    ['EXPENSE_INVALID', 'error', 'x4', 'amount'],
    ['EXPENSE_INVALID', 'error', 'x5', 'type']
  ]);
});

const { buildToolSurface, handleRequest } = await import('../server.js');

async function evmTool(project, statusDate) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmo-mcp-ledger-'));
  fs.writeFileSync(path.join(dir, 'p.json'), JSON.stringify(project));
  const prev = process.env.PMO_PROJECTS_DIR;
  process.env.PMO_PROJECTS_DIR = dir;
  try {
    const surface = buildToolSurface({ env: {}, log: () => {} });
    const res = await handleRequest(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'evm_metrics', arguments: { project: project.name, statusDate } } },
      surface.handlers,
      null,
      surface.tools
    );
    assert.equal(res.result.isError, false, res.result.content[0].text);
    return res.result.structuredContent;
  } finally {
    if (prev === undefined) delete process.env.PMO_PROJECTS_DIR;
    else process.env.PMO_PROJECTS_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('evm_metrics: ledger spend sits beside the derived AC, which it never changes', async () => {
  const out = await evmTool(SAMPLE, '2026-09-30');
  assert.deepEqual(out.ledger, {
    actualCostFromLedger: 150000,
    committedCostFromLedger: 53500,
    expensesCounted: 3,
    expensesAfterStatusDate: 0
  });
  assert.equal(out.derivedActualCost, out.actualCost);

  const { costData: _ledger, ...withoutLedger } = SAMPLE;
  const bare = await evmTool(withoutLedger, '2026-09-30');
  assert.equal(bare.ledger, undefined, 'no ledger in the export: no ledger block');
  assert.equal(bare.actualCost, out.actualCost, 'AC does not depend on the ledger');
  assert.equal(bare.cpi, out.cpi);

  const early = await evmTool(SAMPLE, '2026-08-31');
  assert.equal(early.ledger.actualCostFromLedger, 62000);
  assert.equal(early.ledger.expensesAfterStatusDate, 2);
});

test('evm_metrics: unusable ledger entries are reported in issues', async () => {
  const project = { ...SAMPLE, costData: { expenses: [...SAMPLE.costData.expenses, { id: 'bad', amount: 'n/a', date: '2026-09-01' }] } };
  const out = await evmTool(project, '2026-09-30');
  assert.equal(out.ledger.actualCostFromLedger, 150000);
  assert.ok(out.issues.some((i) => i.code === 'EXPENSE_INVALID' && i.expenseId === 'bad'));
});

test('bridge: compute_evm input carries the ledger and stays valid under the contract', () => {
  const { input, issues } = evmInput(SAMPLE, '2026-09-30');
  assert.deepEqual(input.expenses, [
    { amount: 62000, date: '2026-08-14', type: 'actual' },
    { amount: 88000, date: '2026-09-04', type: 'actual' },
    { amount: 53500, date: '2026-09-18', type: 'committed' }
  ]);
  assert.deepEqual(issues, []);
  assert.deepEqual(validate('ComputeEvmInput', { organization_id: 'org_acme', ...input }), { valid: true, issues: [] });

  const { costData: _c, ...bare } = SAMPLE;
  assert.equal(evmInput(bare, '2026-09-30').input.expenses, undefined, 'no ledger, no expenses');
});

test('bridge: same-day entries combine; past the cap the oldest dates merge and totals hold', () => {
  const day = (i) => new Date(Date.UTC(1990, 0, 1) + i * 86400000).toISOString().slice(0, 10);
  const expenses = [];
  for (let i = 0; i < MAX_HOSTED_EXPENSES + 50; i++) expenses.push({ amount: 1, date: day(i) }, { amount: 2, date: day(i) });
  expenses.push({ amount: 7, date: day(0), type: 'committed' });
  const project = { ...SAMPLE, costData: { expenses } };
  const statusDate = '2026-12-31';
  const { input, issues } = evmInput(project, statusDate);
  assert.ok(input.expenses.length <= MAX_HOSTED_EXPENSES);
  const total = (type) => input.expenses.filter((e) => e.type === type).reduce((t, e) => t + e.amount, 0);
  const local = ledgerActuals({ expenses, statusDate });
  assert.equal(total('actual'), local.actualCost);
  assert.equal(total('committed'), local.committedCost);
  assert.ok(issues.some((i) => i.code === 'EXPENSES_TRUNCATED'));
  assert.deepEqual(validate('ComputeEvmInput', { organization_id: 'org_acme', ...input }), { valid: true, issues: [] });
});

test('evmMetrics itself is unchanged by the ledger (parity with the app)', () => {
  const args = { budget: 1000, milestones: [{ percentage: 100, cost: 900, progress: 1 }], startDate: '2026-01-01', endDate: '2026-02-01', statusDate: '2026-01-16' };
  assert.equal(evmMetrics(args).actualCost, 900);
});

test('ledgerActuals: a date with trailing text is not a date', () => {
  const out = ledgerActuals({
    statusDate: '2026-12-31',
    expenses: [
      { id: 'a', amount: 1, date: '2026-01-01garbage' },
      { id: 'b', amount: 2, date: '2026-01-01T10:00:00Z' },
      { id: 'c', amount: 4, date: '2026-01-01 10:00' }
    ]
  });
  assert.equal(out.actualCost, 6);
  assert.deepEqual(out.issues.map((i) => i.expenseId), ['a']);
});

test('ledgerActuals: an unusable status date is reported, not replaced with today', () => {
  const out = ledgerActuals({ statusDate: 'not-a-date', expenses: [{ amount: 5, date: '2020-01-01' }] });
  assert.equal(out.asOf, null);
  assert.equal(out.actualCost, null);
  assert.deepEqual(out.issues.map((i) => [i.code, i.field]), [['DATE_INVALID', 'statusDate']]);
});

test('evm_metrics: no ledger block when the status date is unusable', async () => {
  const out = await evmTool(SAMPLE, '2026-13-45');
  assert.equal(out.ledger, undefined);
  assert.ok(out.issues.some((i) => i.code === 'DATE_INVALID' && i.field === 'statusDate'));
});

test('bridge: combining same-day entries never passes the per-entry amount limit', () => {
  const big = 9e14;
  const project = { ...SAMPLE, costData: { expenses: [{ amount: big, date: '2026-08-10' }, { amount: big, date: '2026-08-10' }] } };
  const { input } = evmInput(project, '2026-09-30');
  assert.equal(input.expenses.length, 2);
  assert.ok(input.expenses.every((e) => Math.abs(e.amount) <= 1e15));
  assert.deepEqual(validate('ComputeEvmInput', { organization_id: 'org_acme', ...input }), { valid: true, issues: [] });
});

test('ledgerActuals: a timestamp with an impossible clock or offset is not a date', () => {
  const out = ledgerActuals({
    statusDate: '2026-12-31',
    expenses: [
      { id: 'h', amount: 1, date: '2026-01-01T25:00Z' },
      { id: 'o', amount: 1, date: '2026-01-01T10:00+99:00' },
      { id: 'ok', amount: 2, date: '2026-01-01T23:59:59+05:30' }
    ]
  });
  assert.equal(out.actualCost, 2);
  assert.deepEqual(out.issues.map((i) => i.expenseId), ['h', 'o']);
});

test('bridge: past the entry cap, large amounts fold into several bounded chunks', () => {
  const day = (i) => new Date(Date.UTC(1990, 0, 1) + i * 86400000).toISOString().slice(0, 10);
  const expenses = [4e14, 4e14, 4e14].map((amount, i) => ({ amount, date: day(i) }));
  for (let i = 3; i < MAX_HOSTED_EXPENSES + 1; i++) expenses.push({ amount: 1, date: day(i) });
  const { input, issues } = evmInput({ ...SAMPLE, costData: { expenses } }, '2026-12-31');
  assert.ok(input.expenses.length <= MAX_HOSTED_EXPENSES);
  assert.ok(input.expenses.every((e) => Math.abs(e.amount) <= 1e15));
  const total = input.expenses.reduce((t, e) => t + e.amount, 0);
  assert.equal(total, ledgerActuals({ expenses, statusDate: '2026-12-31' }).actualCost);
  assert.ok(issues.some((i) => i.code === 'EXPENSES_TRUNCATED'));
  assert.deepEqual(validate('ComputeEvmInput', { organization_id: 'org_acme', ...input }), { valid: true, issues: [] });
});

test('ledgerActuals: a timezone-less status timestamp is rejected, as evmMetrics rejects it', () => {
  const naive = ledgerActuals({ statusDate: '2026-03-01T10:00', expenses: [{ amount: 5, date: '2026-01-01T10:00' }] });
  assert.equal(naive.asOf, null);
  assert.ok(naive.issues.some((i) => i.code === 'DATE_INVALID' && i.field === 'statusDate'));
  const zoned = ledgerActuals({ statusDate: '2026-03-01T10:00Z', expenses: [{ amount: 5, date: '2026-01-01T10:00' }] });
  assert.equal(zoned.actualCost, 5);
});

test('bridge: past the cap, a row folds into the first chunk it fits (6e14 + 4e14 around a 1e15 row)', () => {
  const day = (i) => new Date(Date.UTC(1990, 0, 1) + i * 86400000).toISOString().slice(0, 10);
  const expenses = [6e14, 1e15, 4e14].map((amount, i) => ({ amount, date: day(i) }));
  for (let i = 3; i < MAX_HOSTED_EXPENSES + 1; i++) expenses.push({ amount: 1e15, date: day(i) });
  const { input, issues } = evmInput({ ...SAMPLE, costData: { expenses } }, '2100-12-31');
  assert.equal(input.expenses.length, MAX_HOSTED_EXPENSES);
  assert.ok(input.expenses.every((e) => Math.abs(e.amount) <= 1e15));
  assert.equal(input.expenses[0].amount, 1e15); // 6e14 + 4e14
  assert.ok(issues.some((i) => i.code === 'EXPENSES_TRUNCATED'));
});

test('ledgerActuals: small amounts survive large entries that cancel', () => {
  const r = ledgerActuals({ statusDate: '2026-12-31', expenses: [
    { amount: 1e15, date: '2026-01-01' }, { amount: 0.06, date: '2026-01-02' }, { amount: -1e15, date: '2026-01-03' },
    { amount: 9e14, date: '2026-01-01', type: 'committed' }, { amount: 0.01, date: '2026-01-02', type: 'committed' }, { amount: -9e14, date: '2026-01-03', type: 'committed' }
  ] });
  assert.equal(r.actualCost, 0.06);
  assert.equal(r.committedCost, 0.01);
});

test('bridge: a same-day combine that would lose cents keeps a separate row', () => {
  const expenses = [{ amount: 9e14, date: '2026-01-01' }, { amount: -9e14, date: '2026-01-02' }, { amount: 0.01, date: '2026-01-01' }];
  const { input } = evmInput({ ...SAMPLE, costData: { expenses } }, '2026-12-31');
  const amounts = input.expenses.map((e) => e.amount);
  assert.ok(amounts.includes(0.01), `cent kept as its own row: ${amounts}`);
  assert.equal(input.expenses.length, 3);
  // ordinary amounts still combine per day
  const small = evmInput({ ...SAMPLE, costData: { expenses: [{ amount: 0.1, date: '2026-01-01' }, { amount: 0.2, date: '2026-01-01' }] } }, '2026-12-31');
  assert.equal(small.input.expenses.length, 1);
});

test('bridge: an unfoldable oversized ledger is refused quickly, not after a quadratic scan', () => {
  const day = (i) => new Date(Date.UTC(1900, 0, 1) + i * 86400000).toISOString().slice(0, 10);
  const expenses = [];
  for (let i = 0; i < 4 * MAX_HOSTED_EXPENSES; i++) expenses.push({ amount: 1e15, date: day(i) });
  const t0 = Date.now();
  assert.throws(() => evmInput({ ...SAMPLE, costData: { expenses } }, '2100-12-31'), /cannot be sent/);
  assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
});
