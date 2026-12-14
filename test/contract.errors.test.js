import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CONTRACT_VERSION,
  ERROR_CODES,
  ERROR_CATALOG,
  errorInfo,
  makeContractError,
  RETRY_POLICY,
  retryDecision,
  validate,
  analyzeDependencies,
  invalidParamsError,
} from '../contract/index.js';

const CONTRACT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'contract');
const readJson = (f) => JSON.parse(fs.readFileSync(path.join(CONTRACT_DIR, f), 'utf8'));

describe('error codes', () => {
  test('spec section 4 codes are unchanged', () => {
    assert.equal(ERROR_CODES.ENTITLEMENT_EXCEEDED, -32001);
    assert.equal(ERROR_CODES.CALENDAR_NOT_FOUND, -32002);
    assert.equal(ERROR_CODES.INVALID_NETWORK_DAG, -32003);
    assert.equal(ERROR_CODES.ENGINE_TIMEOUT, -32004);
    assert.equal(ERROR_CODES.SERVICE_UNAVAILABLE, -32500);
  });

  test('1.1.0 additions', () => {
    assert.equal(ERROR_CODES.NOT_ENTITLED, -32005);
    assert.equal(ERROR_CODES.UNAUTHORIZED, -32006);
    assert.equal(ERROR_CODES.VERIFICATION_NOT_FOUND, -32007);
    assert.equal(ERROR_CODES.INVALID_PARAMS, -32602);
  });

  test('codes are unique and the catalog matches error-codes.json', () => {
    const codes = Object.values(ERROR_CODES);
    assert.equal(new Set(codes).size, codes.length);
    assert.deepEqual(ERROR_CATALOG, readJson('error-codes.json').errors);
    assert.deepEqual(Object.fromEntries(ERROR_CATALOG.map((e) => [e.name, e.code])), ERROR_CODES);
  });

  test('retryable codes are exactly ENGINE_TIMEOUT and SERVICE_UNAVAILABLE', () => {
    const retryable = ERROR_CATALOG.filter((e) => e.retryable).map((e) => e.name).sort();
    assert.deepEqual(retryable, ['ENGINE_TIMEOUT', 'SERVICE_UNAVAILABLE']);
  });

  test('user actions drive the Waffle fallback UX', () => {
    const action = Object.fromEntries(ERROR_CATALOG.map((e) => [e.name, e.user_action]));
    assert.deepEqual(action, {
      ENTITLEMENT_EXCEEDED: 'upgrade',
      CALENDAR_NOT_FOUND: 'fix_calendar',
      INVALID_NETWORK_DAG: 'fix_dependencies',
      ENGINE_TIMEOUT: 'verify_once_connected',
      NOT_ENTITLED: 'upgrade',
      UNAUTHORIZED: 'reconnect',
      VERIFICATION_NOT_FOUND: 'none',
      INVALID_PARAMS: 'fix_input',
      SERVICE_UNAVAILABLE: 'verify_once_connected',
      WBS_CONFLICT: 'refresh',
      PROJECT_NOT_LINKED: 'link_project',
      INSUFFICIENT_SCOPE: 'reconnect',
      CHANGE_NOT_FOUND: 'none',
    });
  });

  test('errorInfo looks up by code and returns null for unknown codes', () => {
    assert.equal(errorInfo(-32001).name, 'ENTITLEMENT_EXCEEDED');
    assert.equal(errorInfo(-32603), null);
    assert.equal(errorInfo('-32001'), null);
  });
});

describe('makeContractError', () => {
  test('builds a JSON-RPC error whose data validates against its schema', () => {
    const cases = [
      ['ENTITLEMENT_EXCEEDED', { reason: 'quota_exhausted', plan_tier: 'standard', verifications_remaining: 0, upgrade_url: 'https://app.pocketpmo.com/billing/upgrade' }, 'EntitlementErrorData'],
      ['NOT_ENTITLED', { reason: 'not_entitled', plan_tier: 'free', upgrade_url: 'https://app.pocketpmo.com/billing/upgrade' }, 'EntitlementErrorData'],
      ['CALENDAR_NOT_FOUND', { country_code: 'XX', supported_country_codes: ['GB', 'IE'] }, 'CalendarNotFoundErrorData'],
      ['INVALID_NETWORK_DAG', { cycle: ['wp-1', 'wp-2', 'wp-1'] }, 'InvalidNetworkDagErrorData'],
      ['ENGINE_TIMEOUT', { timeout_ms: 10000 }, 'EngineTimeoutErrorData'],
      ['SERVICE_UNAVAILABLE', { retry_after_ms: 2000 }, 'ServiceUnavailableErrorData'],
      ['UNAUTHORIZED', {}, 'UnauthorizedErrorData'],
      ['VERIFICATION_NOT_FOUND', { verification_id: '3f6c2a9e-8d1b-4c7a-9f0e-2b5d6c7e8f90' }, 'VerificationNotFoundErrorData'],
      ['INVALID_PARAMS', { issues: [{ path: '/calendar/start_date', rule: 'format', message: 'must be a real calendar date (YYYY-MM-DD)' }] }, 'InvalidParamsErrorData'],
    ];
    for (const [name, data, type] of cases) {
      const err = makeContractError(name, data);
      assert.equal(err.code, ERROR_CODES[name]);
      assert.equal(typeof err.message, 'string');
      assert.equal(err.data.error, name);
      assert.equal(err.data.contract_version, CONTRACT_VERSION);
      assert.equal(err.data.retryable, errorInfo(err.code).retryable);
      const r = validate(type, err.data);
      assert.deepEqual(r.issues, [], `${name} data must validate as ${type}`);
    }
  });

  test('entitlement reason must match the code', () => {
    assert.throws(() => makeContractError('NOT_ENTITLED', { reason: 'quota_exhausted' }), /reason/);
    assert.throws(() => makeContractError('ENTITLEMENT_EXCEEDED', { reason: 'not_entitled' }), /reason/);
  });

  test('rejects unknown names and data that does not fit the schema', () => {
    assert.throws(() => makeContractError('NOPE', {}), /unknown contract error/);
    assert.throws(() => makeContractError('ENGINE_TIMEOUT', { timeout_ms: -1 }), /invalid error data/);
  });

  test('a cycle from analyzeDependencies fits INVALID_NETWORK_DAG data', () => {
    const est = { optimistic: 1, most_likely: 2, pessimistic: 3 };
    for (const wps of [
      [{ id: 'a', dependencies: ['a'], estimate: est }],
      [{ id: 'a', dependencies: ['c'] }, { id: 'b', dependencies: ['a'] }, { id: 'c', dependencies: ['b'] }],
    ]) {
      const { cycle } = analyzeDependencies(wps);
      assert.ok(cycle);
      assert.equal(validate('InvalidNetworkDagErrorData', makeContractError('INVALID_NETWORK_DAG', { cycle }).data).valid, true);
    }
  });

  test('only declared fields reach the wire (allowlist)', () => {
    const err = makeContractError('ENGINE_TIMEOUT', { timeout_ms: 10000, raw_bundle: { pid: 'secret' }, api_key: 'sk_live_x' });
    assert.deepEqual(Object.keys(err.data).sort(), ['contract_version', 'error', 'retryable', 'timeout_ms']);
  });

  test('caller data cannot override error, retryable or contract_version', () => {
    const err = makeContractError('UNAUTHORIZED', { error: 'SERVICE_UNAVAILABLE', retryable: true, contract_version: '9.9.9' });
    assert.deepEqual(err.data, { error: 'UNAUTHORIZED', retryable: false, contract_version: CONTRACT_VERSION });
  });

  test('INVALID_PARAMS issues are re-projected and constrained', () => {
    const ok = makeContractError('INVALID_PARAMS', { issues: [{ path: '/calendar/start_date', rule: 'format', message: 'm', value: 'secret' }] });
    assert.deepEqual(ok.data.issues, [{ path: '/calendar/start_date', rule: 'format', message: 'm' }]);
    assert.throws(() => makeContractError('INVALID_PARAMS', { issues: [{ path: '/team_rationale/sk_LIVE Key', rule: 'format', message: 'm' }] }), /invalid error data/);
    assert.throws(() => makeContractError('INVALID_PARAMS', { issues: [{ path: '', rule: 'value was sk_live_x', message: 'm' }] }), /invalid error data/);
  });

  test('invalidParamsError refuses a passing result', () => {
    assert.throws(() => invalidParamsError({ valid: true, issues: [] }), TypeError);
    assert.throws(() => invalidParamsError(undefined), TypeError);
  });

  test('invalidParamsError wraps a validate() result, truncation included', () => {
    const bundle = JSON.parse(fs.readFileSync(path.join(CONTRACT_DIR, 'fixtures/valid/verify_project.input.json'), 'utf8')).value;
    bundle.work_packages = Array.from({ length: 300 }, (_, i) => ({ id: `w${i}` }));
    const result = validate('VerifyProjectInput', bundle);
    const err = invalidParamsError(result);
    assert.equal(err.code, -32602);
    assert.equal(err.data.issues.length, result.issues.length);
    assert.equal(err.data.truncated, true);
  });
});

describe('retry policy (spec section 5)', () => {
  test('3 retries at 500 / 1500 / 3500 ms, 15 s per attempt, matches retry-policy.json', () => {
    assert.deepEqual(RETRY_POLICY, readJson('retry-policy.json'));
    assert.equal(RETRY_POLICY.max_retries, 3);
    assert.deepEqual(RETRY_POLICY.backoff_ms, [500, 1500, 3500]);
    assert.equal(RETRY_POLICY.attempt_timeout_ms, 15000);
    assert.deepEqual(RETRY_POLICY.retryable_codes, [-32004, -32500]);
    assert.deepEqual(RETRY_POLICY.retryable_transport_failures, ['timeout', 'disconnected']);
    assert.equal(RETRY_POLICY.on_exhausted, 'verify_once_connected');
  });

  const sequence = (failure) => [0, 1, 2, 3].map((n) => retryDecision(failure, n));

  for (const failure of [
    { kind: 'rpc_error', code: -32500 },
    { kind: 'rpc_error', code: -32004 },
    { kind: 'transport', reason: 'timeout' },
    { kind: 'transport', reason: 'disconnected' },
  ]) {
    test(`transient ${JSON.stringify(failure)}: retry x3 then Verify once connected`, () => {
      assert.deepEqual(sequence(failure), [
        { action: 'retry', delay_ms: 500 },
        { action: 'retry', delay_ms: 1500 },
        { action: 'retry', delay_ms: 3500 },
        { action: 'give_up', user_action: 'verify_once_connected' },
      ]);
    });
  }

  test('non-retryable codes give up immediately with their own user action', () => {
    assert.deepEqual(retryDecision({ kind: 'rpc_error', code: -32001 }, 0), { action: 'give_up', user_action: 'upgrade' });
    assert.deepEqual(retryDecision({ kind: 'rpc_error', code: -32005 }, 0), { action: 'give_up', user_action: 'upgrade' });
    assert.deepEqual(retryDecision({ kind: 'rpc_error', code: -32003 }, 0), { action: 'give_up', user_action: 'fix_dependencies' });
    assert.deepEqual(retryDecision({ kind: 'rpc_error', code: -32006 }, 0), { action: 'give_up', user_action: 'reconnect' });
  });

  test('unknown codes are not retried and keep the Waffle baseline', () => {
    assert.deepEqual(retryDecision({ kind: 'rpc_error', code: -32603 }, 0), { action: 'give_up', user_action: 'none' });
  });

  test('bad arguments throw', () => {
    assert.throws(() => retryDecision({ kind: 'rpc_error', code: -32500 }, -1), TypeError);
    assert.throws(() => retryDecision({ kind: 'rpc_error', code: -32500 }, 1.5), TypeError);
    assert.throws(() => retryDecision({ kind: 'transport', reason: 'dns' }, 0), TypeError);
    assert.throws(() => retryDecision(null, 0), TypeError);
  });

  test('worst-case wall clock is bounded (4 attempts + backoff)', () => {
    const total = RETRY_POLICY.attempt_timeout_ms * (RETRY_POLICY.max_retries + 1)
      + RETRY_POLICY.backoff_ms.reduce((a, b) => a + b, 0);
    assert.equal(total, 65500);
  });
});
