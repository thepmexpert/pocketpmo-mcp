// Parity harness (issue #2): the bridge's calculators must match the
// PocketPMO app's, case by case. The expected values in test/golden/*.json
// come from running the APP's calculators (scripts/gen-golden.mjs); each file
// names the app commit it was generated from.
//
// A failure here means the port and the app disagree. Either the port drifted
// (fix it), or the app changed (regenerate the goldens with
// `TZ=UTC node scripts/gen-golden.mjs --app <cloudpocketpmo checkout>` and
// port the change in the same PR). Divergences are allowed only where
// test/golden/parity.js lists them with a reason; for those the bridge's own
// output is pinned, so a port change still fails until regenerated.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CALCULATORS, SEED, MC_ITERATIONS, diff } from './golden/parity.js';
import { runMonteCarlo, makeRng, cpmNetwork, cpmNetworkFast } from '../lib/calculators.js';

const goldenDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'golden');
const load = (name) => JSON.parse(fs.readFileSync(path.join(goldenDir, `${name}.json`), 'utf8'));

for (const [name, calc] of Object.entries(CALCULATORS)) {
  const golden = load(name);

  test(`parity ${name}: golden file matches the case list and names its app source`, () => {
    assert.equal(golden.calculator, name);
    assert.match(golden.source.commit, /^[0-9a-f]{40}$/);
    assert.equal(golden.source.file, calc.file);
    assert.deepEqual(golden.source.functions, calc.functions);
    assert.deepEqual(golden.tolerance, calc.tolerance, 'tolerance changed: regenerate the goldens');
    assert.deepEqual(
      golden.cases.map((c) => ({ name: c.name, input: c.input })),
      calc.cases.map((c) => ({ name: c.name, input: JSON.parse(JSON.stringify(c.input)) })),
      'case list or a case input changed: regenerate the goldens'
    );
    for (const c of golden.cases) {
      const declared = calc.divergent[c.name];
      assert.equal(Boolean(c.divergence), Boolean(declared), `${c.name}: divergence list changed: regenerate the goldens`);
      if (declared) assert.equal(c.divergence.why, declared.why);
    }
    if (name === 'monteCarlo') {
      assert.equal(golden.seed, SEED);
      assert.equal(golden.iterations, MC_ITERATIONS);
    }
  });

  for (const c of golden.cases) {
    const label = `parity ${name}: ${c.name}`;
    if (c.divergence) {
      test(`${label} (${c.divergence.status} divergence: bridge output pinned)`, () => {
        assert.deepEqual(diff(calc.bridge(c.input), c.divergence.bridge, 0), []);
      });
    } else {
      test(`${label} matches the app`, () => {
        assert.deepEqual(diff(calc.bridge(c.input), c.app, golden.tolerance.abs), []);
      });
    }
  }
}

test('parity: every golden case of the CPM fast path matches cpmNetwork', () => {
  for (const c of load('cpm').cases) {
    const fast = cpmNetworkFast(c.input);
    if (fast === null) {
      // Only cycles fall back to cpmNetwork; anything else means the fast path broke.
      assert.equal(c.name, 'dependency cycle', `${c.name}: unexpected fast-path fallback`);
      continue;
    }
    assert.deepEqual(fast, cpmNetwork(c.input), c.name);
  }
});

test('parity: seeded Monte Carlo is deterministic (same seed, identical output)', () => {
  for (const c of load('monteCarlo').cases) {
    const run = () => runMonteCarlo({ ...c.input, iterations: MC_ITERATIONS, rng: makeRng(SEED) });
    assert.deepEqual(run(), run(), c.name);
  }
});
