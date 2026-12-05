import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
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
    const chain = Array.from({ length: 5000 }, (_, i) => wp(`w${i}`, i ? [`w${i - 1}`] : []));
    assert.equal(analyzeDependencies(chain).cycle, null);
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
