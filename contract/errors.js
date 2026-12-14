// Error catalog and retry policy (contract sections 4 and 5). The data lives
// in error-codes.json and retry-policy.json so non-JS clients (Waffle is
// Python) read exactly the same values.

import fs from 'node:fs';
import { CONTRACT_VERSION } from './version.js';
import { SCHEMA, validate, deepFreeze } from './validate.js';

const readJson = (name) => JSON.parse(fs.readFileSync(new URL(`./${name}`, import.meta.url), 'utf8'));

export const ERROR_CATALOG = deepFreeze(readJson('error-codes.json').errors);
export const ERROR_CODES = Object.freeze(Object.fromEntries(ERROR_CATALOG.map((e) => [e.name, e.code])));
export const RETRY_POLICY = deepFreeze(readJson('retry-policy.json'));

const BY_CODE = new Map(ERROR_CATALOG.map((e) => [e.code, e]));
const BY_NAME = new Map(ERROR_CATALOG.map((e) => [e.name, e]));

const DATA_TYPE = Object.freeze({
  ENTITLEMENT_EXCEEDED: 'EntitlementErrorData',
  NOT_ENTITLED: 'EntitlementErrorData',
  CALENDAR_NOT_FOUND: 'CalendarNotFoundErrorData',
  INVALID_NETWORK_DAG: 'InvalidNetworkDagErrorData',
  ENGINE_TIMEOUT: 'EngineTimeoutErrorData',
  SERVICE_UNAVAILABLE: 'ServiceUnavailableErrorData',
  UNAUTHORIZED: 'UnauthorizedErrorData',
  VERIFICATION_NOT_FOUND: 'VerificationNotFoundErrorData',
  INVALID_PARAMS: 'InvalidParamsErrorData',
  WBS_CONFLICT: 'WbsConflictErrorData',
  PROJECT_NOT_LINKED: 'ProjectNotLinkedErrorData',
  INSUFFICIENT_SCOPE: 'InsufficientScopeErrorData',
  CHANGE_NOT_FOUND: 'ChangeNotFoundErrorData',
});
export const ERROR_DATA_TYPES = DATA_TYPE;

/** Catalog entry for a numeric JSON-RPC error code, or null if not a contract code. */
export function errorInfo(code) {
  return (typeof code === 'number' && BY_CODE.get(code)) || null;
}

/**
 * Build the JSON-RPC `error` member for a contract error. `data` gets the
 * standard fields (error, retryable, contract_version) and is validated
 * against the code's ErrorData schema; a bad payload throws, so a server can
 * never emit an error the client cannot parse. Messages are fixed strings
 * from the catalog and never include request content.
 */
export function makeContractError(name, data = {}) {
  const info = BY_NAME.get(name);
  if (!info) throw new Error(`unknown contract error: ${String(name)}`);
  // Allowlist: copy only the fields the code's *ErrorData type declares, so a
  // stray request field or secret in `data` can never reach the client.
  const declared = SCHEMA.$defs[DATA_TYPE[name]].properties;
  const picked = {};
  for (const key of Object.keys(data ?? {})) {
    if (Object.hasOwn(declared, key)) picked[key] = data[key];
  }
  if (name === 'INVALID_PARAMS' && Array.isArray(picked.issues)) {
    picked.issues = picked.issues.map((i) => ({ path: i?.path, rule: i?.rule, message: i?.message }));
  }
  const full = { ...picked, error: info.name, retryable: info.retryable, contract_version: CONTRACT_VERSION };
  const r = validate(DATA_TYPE[name], full);
  if (!r.valid) {
    const first = r.issues[0];
    throw new Error(`invalid error data for ${name}: ${first.rule} at ${first.path || '/'}`);
  }
  return { code: info.code, message: info.message, data: full };
}

/**
 * The -32602 error for a failed validate() result. Prefer this over building
 * INVALID_PARAMS by hand: issue paths and rules are constrained by the schema,
 * and validator messages are fixed text that never echoes submitted values.
 */
export function invalidParamsError(result) {
  if (!result || result.valid !== false) throw new TypeError('invalidParamsError requires a failed validate() result');
  const data = { issues: result.issues };
  if (result.truncated) data.truncated = true;
  return makeContractError('INVALID_PARAMS', data);
}

const TRANSPORT = new Set(RETRY_POLICY.retryable_transport_failures);

/**
 * What a client does after a failed attempt.
 * @param failure {kind: 'rpc_error', code: number} | {kind: 'transport', reason: 'timeout' | 'disconnected'}
 * @param retriesSoFar retries already made for this call (0 after the first attempt fails)
 * @returns {action: 'retry', delay_ms} | {action: 'give_up', user_action}
 */
export function retryDecision(failure, retriesSoFar) {
  if (!Number.isInteger(retriesSoFar) || retriesSoFar < 0) throw new TypeError('retriesSoFar must be a non-negative integer');
  let retryable;
  let userAction;
  if (failure && failure.kind === 'rpc_error' && typeof failure.code === 'number') {
    const info = errorInfo(failure.code);
    retryable = RETRY_POLICY.retryable_codes.includes(failure.code);
    userAction = info ? info.user_action : 'none';
  } else if (failure && failure.kind === 'transport' && TRANSPORT.has(failure.reason)) {
    retryable = true;
  } else {
    throw new TypeError('failure must be {kind:"rpc_error", code} or {kind:"transport", reason:"timeout"|"disconnected"}');
  }
  if (!retryable) return { action: 'give_up', user_action: userAction };
  if (retriesSoFar < RETRY_POLICY.max_retries) return { action: 'retry', delay_ms: RETRY_POLICY.backoff_ms[retriesSoFar] };
  return { action: 'give_up', user_action: RETRY_POLICY.on_exhausted };
}
