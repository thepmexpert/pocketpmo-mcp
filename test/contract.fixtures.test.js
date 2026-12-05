// Golden fixtures are the cross-repo contract: Phase 2 (PocketPMO server) and
// Phase 3 (Waffle, Python jsonschema) run the same files. Every valid fixture
// must pass; every invalid fixture must fail with exactly the issues it names.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate, TYPE_NAMES } from '../contract/index.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'contract', 'fixtures');
const load = (dir) =>
  fs.readdirSync(path.join(FIXTURES, dir))
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => ({ file: f, ...JSON.parse(fs.readFileSync(path.join(FIXTURES, dir, f), 'utf8')) }));

const valid = load('valid');
const invalid = load('invalid');

describe('contract fixtures', () => {
  test('fixture sets are non-trivial', () => {
    assert.ok(valid.length >= 10, 'expected at least 10 valid fixtures');
    assert.ok(invalid.length >= 30, 'expected at least 30 invalid fixtures');
  });

  test('every fixture names a known contract type', () => {
    for (const f of [...valid, ...invalid]) {
      assert.ok(TYPE_NAMES.includes(f.type), `${f.file}: unknown type ${f.type}`);
    }
  });

  for (const f of valid) {
    test(`valid: ${f.file}`, () => {
      const r = validate(f.type, f.value);
      assert.deepEqual(r.issues, [], `${f.file} should validate`);
      assert.equal(r.valid, true);
    });
  }

  for (const f of invalid) {
    test(`invalid: ${f.file}`, () => {
      const r = validate(f.type, f.value);
      assert.equal(r.valid, false, `${f.file} should be rejected`);
      const got = r.issues.map(({ path: p, rule }) => ({ path: p, rule }));
      assert.deepEqual(got, f.expect, `${f.file} issues`);
    });
  }

  test('validate rejects unknown type names loudly', () => {
    assert.throws(() => validate('NoSuchType', {}), /unknown contract type/);
  });
});
