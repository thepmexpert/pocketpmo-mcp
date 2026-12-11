import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SCHEMA,
  validate,
  analyzeDependencies,
  applyEstimateShift,
  applyRiskMitigation,
} from '../contract/index.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'contract', 'fixtures');
const fixture = (name) => JSON.parse(fs.readFileSync(path.join(FIXTURES, 'valid', `${name}.json`), 'utf8')).value;
const wp = (id, dependencies = []) => ({
  id, name: id, estimate: { optimistic: 1, most_likely: 2, pessimistic: 3 }, dependencies, risk_categories: [],
});

describe('analyzeDependencies (INVALID_NETWORK_DAG detection)', () => {
  test('acyclic network has no problems', () => {
    const r = analyzeDependencies([wp('a'), wp('b', ['a']), wp('c', ['a', 'b'])]);
    assert.deepEqual(r, { cycle: null, unknown: [] });
  });

  test('reports a cycle as a closed path of work package ids', () => {
    const r = analyzeDependencies([wp('a', ['c']), wp('b', ['a']), wp('c', ['b']), wp('d')]);
    assert.ok(Array.isArray(r.cycle));
    assert.equal(r.cycle[0], r.cycle[r.cycle.length - 1], 'cycle path is closed');
    assert.deepEqual(new Set(r.cycle), new Set(['a', 'b', 'c']));
  });

  test('self dependency is a cycle', () => {
    assert.deepEqual(analyzeDependencies([wp('a', ['a'])]).cycle, ['a', 'a']);
  });

  test('unknown predecessors are reported separately, not as cycles', () => {
    const r = analyzeDependencies([wp('a', ['zz'])]);
    assert.equal(r.cycle, null);
    assert.deepEqual(r.unknown, [{ work_package_id: 'a', dependency: 'zz' }]);
  });

  test('cycles do not fail schema validation (server reports them as -32003)', () => {
    const b = fixture('verify_project.input');
    b.work_packages[0].dependencies = ['wp-3'];
    assert.equal(validate('VerifyProjectInput', b).valid, true);
    assert.ok(analyzeDependencies(b.work_packages).cycle);
  });

  test('deep chains do not overflow the stack', () => {
    // w0 -> w1 -> ... -> wN: the first DFS start walks the whole chain.
    const n = 100000;
    const chain = Array.from({ length: n }, (_, i) => wp(`w${i}`, i < n - 1 ? [`w${i + 1}`] : []));
    assert.equal(analyzeDependencies(chain).cycle, null);
    chain[n - 1].dependencies = ['w0'];
    assert.equal(analyzeDependencies(chain).cycle.length, n + 1);
  });
});

describe('applyEstimateShift (estimate_shift is a signed delta in working days)', () => {
  const base = { optimistic: 15, most_likely: 25, pessimistic: 45, distribution: 'pert' };

  test('applies deltas to named fields only and keeps the distribution', () => {
    const r = applyEstimateShift(base, { pessimistic: -10 });
    assert.deepEqual(r, { ok: true, estimate: { optimistic: 15, most_likely: 25, pessimistic: 35, distribution: 'pert' } });
  });

  test('does not mutate its input', () => {
    const copy = structuredClone(base);
    applyEstimateShift(base, { optimistic: -5, most_likely: -5 });
    assert.deepEqual(base, copy);
  });

  test('rejects a shift that breaks O <= ML <= P', () => {
    assert.deepEqual(applyEstimateShift(base, { pessimistic: -25 }), { ok: false, rule: 'estimate_order' });
  });

  test('rejects a shift past the ThreePointEstimate maximum, allows reaching it', () => {
    const big = { optimistic: 99000, most_likely: 99500, pessimistic: 99999 };
    assert.deepEqual(applyEstimateShift(big, { pessimistic: 1 }), { ok: true, estimate: { ...big, pessimistic: 100000 } });
    assert.deepEqual(applyEstimateShift(big, { pessimistic: 2 }), { ok: false, rule: 'maximum' });
  });

  test('rejects a shift that makes a bound negative', () => {
    assert.deepEqual(applyEstimateShift(base, { optimistic: -16 }), { ok: false, rule: 'minimum' });
  });
});

describe('applyRiskMitigation (probability and impact deltas are clamped)', () => {
  const risk = { id: 'r-1', type: 'risk', title: 't', description: 'd', probability: 0.4, impact_days: 15, status: 'open', related_wp_ids: [] };

  test('applies both deltas', () => {
    const r = applyRiskMitigation(risk, { risk_probability_delta: -0.25, impact_days_delta: -5 });
    assert.equal(r.impact_days, 10);
    assert.ok(Math.abs(r.probability - 0.15) < 1e-12);
  });

  test('clamps probability to [0, 1] and impact to >= 0', () => {
    assert.deepEqual(
      applyRiskMitigation(risk, { risk_probability_delta: -0.9, impact_days_delta: -99 }),
      { probability: 0, impact_days: 0 },
    );
    assert.equal(applyRiskMitigation(risk, { risk_probability_delta: 0.9 }).probability, 1);
  });

  test('missing values on the RAID item are treated as 0', () => {
    const r = applyRiskMitigation({ ...risk, probability: undefined, impact_days: undefined }, { impact_days_delta: 3 });
    assert.deepEqual(r, { probability: 0, impact_days: 3 });
  });
});

describe('confidentiality: issues never echo submitted values', () => {
  const SECRET = 'CONFIDENTIAL-dossier-text-sk_live_123';

  test('messages and paths contain no input values', () => {
    const b = fixture('verify_project.input');
    b.calendar.country_code = SECRET;
    b.slack_channel_id = SECRET;
    b.estimate_elicitation.mode = SECRET;
    b.created_at = SECRET;
    b[SECRET] = SECRET;
    b.work_packages[0].dependencies = [SECRET];
    const r = validate('VerifyProjectInput', b);
    assert.equal(r.valid, false);
    const text = JSON.stringify(r.issues);
    assert.ok(!text.includes('CONFIDENTIAL'), `leaked value in: ${text}`);
  });

  test('a team_rationale key is never echoed, even when its value is invalid', () => {
    const b = fixture('verify_project.input');
    b.estimate_elicitation.team_rationale = { 'sk_live_key_as_map_key': '' };
    const r = validate('VerifyProjectInput', b);
    assert.equal(r.valid, false);
    assert.deepEqual(r.issues.map((i) => i.path), ['/estimate_elicitation/team_rationale']);
    assert.ok(!JSON.stringify(r.issues).includes('sk_live'));
  });

  test('every issue path uses only indices and contract property names', () => {
    const b = fixture('verify_project.input');
    b.estimate_elicitation.team_rationale = { 'wp-1': '', 'Weird Key!': 'x' };
    b['Another Unknown'] = 1;
    for (const i of validate('VerifyProjectInput', b).issues) assert.match(i.path, /^(\/([0-9]+|[a-z][a-z0-9_]*))*$/);
  });

  test('an unknown property name is not echoed either', () => {
    const b = fixture('verify_project.input');
    b['sk_live_secret_key_name'] = 1;
    assert.ok(!JSON.stringify(validate('VerifyProjectInput', b).issues).includes('sk_live'));
  });
});

describe('validator robustness', () => {
  test('non-object input gives a type issue, not a throw', () => {
    for (const v of [null, 42, 'x', [], undefined]) {
      const r = validate('VerifyProjectInput', v);
      assert.equal(r.valid, false);
      assert.equal(r.issues[0].rule, 'type');
    }
  });

  test('years 0-99 are real dates (no Date.UTC 1900 remap)', async () => {
    const { isRealDate } = await import('../contract/index.js');
    assert.equal(isRealDate('0099-12-31'), true);
    assert.equal(isRealDate('0004-02-29'), true);
    assert.equal(isRealDate('0001-02-29'), false);
    assert.equal(isRealDate('0001-01-01'), true);
    assert.equal(isRealDate('0000-01-01'), false, 'Python has no year 0000');
    assert.equal(isRealDate('2028-02-29'), true);
    assert.equal(isRealDate('2027-02-29'), false);
  });

  test('a trailing newline never satisfies an anchored pattern', () => {
    const r = validate('GetCapabilitiesInput', { organization_id: 'org_acme\n' });
    assert.equal(r.valid, false);
    assert.equal(r.issues[0].rule, 'pattern');
  });

  test('https URLs need a host', () => {
    const r = fixture('verification_result');
    for (const [url, ok] of [
      ['https://app.pocketpmo.com/verifications/1', true],
      ['https://localhost:8443', true],
      ['https://app.pocketpmo.com?run=1#top', true],
      ['https://#run', false],
      ['https:///path', false],
      ['https://', false],
      ['https://a..b', false],
      ['https://-bad.example', false],
      ['https://app.example:65535/x', true],
      ['https://app.example:65536', false],
      ['https://app.example:0', false],
      ['https://10.0.0.1/run', true],
    ]) {
      r.web_app_url = url;
      assert.equal(validate('VerificationResult', r).valid, ok, url);
    }
  });

  test('non-finite numbers are rejected', () => {
    const b = fixture('verify_project.input');
    b.work_packages[0].estimate.pessimistic = Infinity;
    assert.equal(validate('VerifyProjectInput', b).valid, false);
  });

  test('prototype-polluting keys are unknown properties, not merged', () => {
    const b = JSON.parse(JSON.stringify(fixture('get_capabilities.input')).replace('{', '{"__proto__":{"x":1},'));
    const r = validate('GetCapabilitiesInput', b);
    assert.equal(r.valid, false);
    assert.equal(r.issues[0].rule, 'additionalProperties');
    assert.equal(({}).x, undefined);
  });

  test('results accept unknown fields so older clients survive newer servers', () => {
    const r = fixture('verification_result');
    r.some_future_field = { added_in: '1.2.0' };
    assert.equal(validate('VerificationResult', r).valid, true);
  });

  test('issue list is capped so a hostile payload cannot blow up responses', () => {
    const b = fixture('verify_project.input');
    b.work_packages = Array.from({ length: 2000 }, (_, i) => ({ id: `w${i}` }));
    const r = validate('VerifyProjectInput', b);
    assert.ok(r.issues.length <= 100);
    assert.equal(r.truncated, true);
  });
});

describe('StoredVerification: run_kind is the trusted discriminator', () => {
  const REVERIFY_FIELDS = ['baseline_verification_id', 'p50_delta_days', 'p80_delta_days', 'p90_delta_days', 'mitigations_applied'];
  const strip = (v) => {
    const out = { ...v };
    for (const f of REVERIFY_FIELDS) delete out[f];
    return out;
  };

  test('a reverify run with all five reverify fields missing is rejected', () => {
    const r = validate('StoredVerification', strip(fixture('get_verification.output.reverify_run')));
    assert.equal(r.valid, false);
    assert.deepEqual(r.issues.map((i) => i.rule), REVERIFY_FIELDS.map(() => 'required'));
    for (const f of REVERIFY_FIELDS) assert.ok(r.issues.some((i) => i.message.includes(`"${f}"`)), `names ${f}`);
  });

  test('the same record labelled as a verify run is valid', () => {
    const v = { ...strip(fixture('get_verification.output.reverify_run')), run_kind: 'verify' };
    assert.deepEqual(validate('StoredVerification', v), { valid: true, issues: [] });
  });

  test('a verify run carrying a reverify field is rejected without echoing its value', () => {
    const v = { ...fixture('get_verification.output.verify_run'), mitigations_applied: [{ secret: 'Project Nightingale' }] };
    const r = validate('StoredVerification', v);
    assert.equal(r.valid, false);
    assert.ok(r.issues.some((i) => i.path === '/mitigations_applied' && i.rule === 'not_allowed'));
    assert.ok(!JSON.stringify(r).includes('Nightingale'));
  });

  test('run_kind is declared only on StoredVerification, and the tool outputs stay valid without it', () => {
    assert.ok(!('run_kind' in SCHEMA.$defs.VerificationResult.properties));
    assert.ok(!('run_kind' in SCHEMA.$defs.ReverifyResult.properties));
    assert.ok(SCHEMA.$defs.StoredVerification.required.includes('run_kind'));
    assert.ok(!('run_kind' in fixture('verification_result')));
    assert.ok(!('run_kind' in fixture('reverify_result')));
    assert.equal(validate('VerificationResult', fixture('verification_result')).valid, true);
    assert.equal(validate('ReverifyResult', fixture('reverify_result')).valid, true);
  });
});

describe('1.3.0 project memory, versioning, and What-If previews', () => {
  test('GetProjectLatestInput accepts project_id alone, slack_channel_id alone, or both, and rejects neither', () => {
    assert.equal(validate('GetProjectLatestInput', { organization_id: 'org_acme', project_id: 'proj_drugx' }).valid, true);
    assert.equal(validate('GetProjectLatestInput', { organization_id: 'org_acme', slack_channel_id: 'C0123ABCD' }).valid, true);
    assert.equal(validate('GetProjectLatestInput', { organization_id: 'org_acme', project_id: 'proj_drugx', slack_channel_id: 'C0123ABCD' }).valid, true);
    const missing = validate('GetProjectLatestInput', { organization_id: 'org_acme' });
    assert.equal(missing.valid, false);
    assert.deepEqual(missing.issues.map(({ path: p, rule }) => ({ path: p, rule })), [{ path: '', rule: 'required' }]);
  });

  test('GetProjectLatestResult validates when found is false', () => {
    assert.equal(validate('GetProjectLatestResult', { contract_version: '1.3.0', found: false }).valid, true);
  });

  test('ProjectSummary enforces percentile order and target_date_probability requires target_go_live_date', () => {
    const base = {
      project_id: 'proj_drugx',
      project_name: 'Drug X',
      current_version: 1,
      current_verification_id: '3f6c2a9e-8d1b-4c7a-9f0e-2b5d6c7e8f90',
      updated_at: '2026-12-11T16:00:00Z',
      web_app_url: 'https://app.pocketpmo.com/verifications/3f6c2a9e-8d1b-4c7a-9f0e-2b5d6c7e8f90',
    };
    assert.equal(validate('ProjectSummary', base).valid, true);
    const badPct = validate('ProjectSummary', { ...base, p50: '2027-06-01', p90: '2027-05-01' });
    assert.equal(badPct.valid, false);
    assert.deepEqual(badPct.issues.map(({ path: p, rule }) => ({ path: p, rule })), [{ path: '/p90', rule: 'percentile_order' }]);

    const badTarget = validate('ProjectSummary', { ...base, target_date_probability: 0.7 });
    assert.equal(badTarget.valid, false);
    assert.deepEqual(badTarget.issues.map(({ path: p, rule }) => ({ path: p, rule })), [{ path: '/target_date_probability', rule: 'requires_target' }]);
  });

  test('VerificationResult and StoredVerification accept version_number, is_committed_baseline, and baseline_v1_p80', () => {
    const v = {
      ...fixture('verification_result'),
      contract_version: '1.3.0',
      version_number: 1,
      is_committed_baseline: true,
      baseline_v1_p80: '2027-06-18',
    };
    assert.equal(validate('VerificationResult', v).valid, true);

    const stVerify = { ...v, run_kind: 'verify' };
    assert.equal(validate('StoredVerification', stVerify).valid, true);

    const stPreview = {
      ...fixture('get_verification.output.reverify_run'),
      contract_version: '1.3.0',
      is_committed_baseline: false,
      baseline_v1_p80: '2027-06-18',
    };
    assert.equal(validate('StoredVerification', stPreview).valid, true);

    for (const [typeName, payload] of [
      ['VerificationResult', { ...fixture('verification_result'), is_committed_baseline: false, version_number: 1 }],
      ['ReverifyResult', { ...fixture('reverify_result.whatif'), version_number: 1 }],
      ['StoredVerification', { ...stPreview, version_number: 1 }],
    ]) {
      const bad = validate(typeName, payload);
      assert.equal(bad.valid, false, `${typeName} must reject version_number on preview`);
      assert.deepEqual(bad.issues.map(({ path: p, rule }) => ({ path: p, rule })), [{ path: '/version_number', rule: 'not_allowed' }]);
    }
  });
});
