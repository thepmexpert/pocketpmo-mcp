#!/usr/bin/env node
// Regenerate the parity goldens (test/golden/*.json) from the PocketPMO app's
// own calculators, so test/parity.test.js can hold the bridge's ports to them
// (issue #2).
//
//   node scripts/gen-golden.mjs --app ../cloudpocketpmo
//
// The app checkout needs its node_modules installed (the Monte Carlo engine
// imports simple-statistics). Run this whenever an app calculator changes,
// and commit the regenerated goldens in the same bridge PR: the goldens name
// the app commit they came from.
//
// The app's calculators are run as they are; the only stand-ins are the
// browser error-logging service (silenced) and the "@/" import alias
// (resolved to the app's src/), both in scripts/golden/loader.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CALCULATORS, SEED, MC_ITERATIONS } from '../test/golden/parity.js';
import { makeRng } from '../lib/calculators.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(here, '..', 'test', 'golden');

// An absent flag gives undefined (the fallbacks apply); a flag with no
// operand is an error, so it never silently falls back to another checkout.
function argValue(flag) {
  const i = process.argv.indexOf(flag);
  if (i < 0) return undefined;
  const value = process.argv[i + 1];
  if (value === undefined || value === '' || value.startsWith('--')) {
    console.error(`gen-golden: ${flag} needs a path`);
    process.exit(2);
  }
  return value;
}

const app = path.resolve(argValue('--app') ?? process.env.POCKETPMO_APP ?? path.join(here, '..', '..', 'cloudpocketpmo'));
if (!fs.existsSync(path.join(app, 'src', 'utils', 'cpmCalculator.js'))) {
  console.error(`gen-golden: no PocketPMO app checkout at ${app} (pass --app <path>)`);
  process.exit(2);
}
// The app's EVM timeline uses local-time Date maths; pin the zone so the
// goldens do not depend on the machine that generated them.
if (process.env.TZ !== 'UTC') {
  console.error('gen-golden: run with TZ=UTC (the app EVM timeline reads local time)');
  process.exit(2);
}

register(pathToFileURL(path.join(here, 'golden', 'loader.mjs')), import.meta.url, { data: { app } });

const git = (...args) => execFileSync('git', ['-C', app, ...args], { encoding: 'utf8' }).trim();
// Goldens name the commit they came from, so the app checkout must be clean.
if (git('status', '--porcelain', '--untracked-files=no')) {
  console.error('gen-golden: the app checkout has uncommitted changes; commit or stash them so the goldens name their real source');
  process.exit(2);
}
const commit = git('rev-parse', 'HEAD');
const importApp = (file) => import(pathToFileURL(path.join(app, file)).href);

const round = (n, dp) => (Number.isFinite(n) ? Math.round(n * 10 ** dp) / 10 ** dp : null);
const clone = (v) => JSON.parse(JSON.stringify(v));

// Each runner takes a case input and returns the APP's result in the same
// comparable shape the bridge projections in test/golden/parity.js use.
const { calculateCpmNetwork } = await importApp('src/utils/cpmCalculator.js');
const { calculatePertStats, calculatePertCompletionProbability } = await importApp('src/utils/pertCalculator.js');
const { runMonteCarloEngine } = await importApp('src/utils/monteCarloEngine.js');
const { calculateEvmTotals } = await importApp('src/utils/evmCalculator.js');

const APP = {
  cpm(input) {
    const acts = calculateCpmNetwork(clone(input));
    const scheduled = acts.filter((a) => Number.isFinite(a.es) && Number.isFinite(a.ef));
    const schedule = {};
    for (const a of scheduled) schedule[a.id] = { es: a.es, ef: a.ef, ls: a.ls, lf: a.lf, slack: a.slack };
    return {
      schedule,
      unscheduled: acts.filter((a) => !Number.isFinite(a.es)).map((a) => a.id).sort(),
      projectDuration: scheduled.length ? Math.max(...scheduled.map((a) => a.ef)) : 0,
      critical: scheduled.filter((a) => Math.abs(a.slack) < 1e-9).map((a) => a.id).sort()
    };
  },
  pert([o, m, p]) {
    const s = calculatePertStats(o, m, p);
    return { expected: round(s.expected, 2), variance: round(s.variance, 2), stdDev: round(s.stdDev, 2) };
  },
  pertProbability([expected, stdDev, target]) {
    return { percent: calculatePertCompletionProbability(expected, stdDev, target) };
  },
  monteCarlo({ activities, distributions }) {
    const out = runMonteCarloEngine({
      activities: clone(activities),
      activityDistributions: distributions ? clone(distributions) : undefined,
      iterations: MC_ITERATIONS,
      rng: makeRng(SEED)
    });
    const criticality = {};
    for (const [id, share] of Object.entries(out.criticalityIndex)) criticality[id] = round(share, 2);
    return {
      mean: round(out.stats.mean, 2),
      stdDev: round(out.stats.stdDev, 2),
      p50: round(out.p50, 2),
      p90: round(out.p90, 2),
      criticality
    };
  },
  evm(input) {
    const out = calculateEvmTotals({
      milestones: input.milestones,
      inProgressValue: input.inProgressValue,
      projectBudget: input.budget,
      startDate: input.startDate,
      plannedFinishDate: input.endDate,
      statusDate: input.statusDate
    });
    return {
      bac: round(out.budgetAtComplete, 2),
      pv: round(out.plannedValue, 2),
      ev: round(out.earnedValue, 2),
      ac: round(out.actualCost, 2),
      cpi: round(out.cpi, 4),
      spi: round(out.spi, 4),
      projectDurationDays: out.timeline.projectDurationDays
    };
  }
};

for (const [name, calc] of Object.entries(CALCULATORS)) {
  const golden = {
    calculator: name,
    source: {
      repository: 'thepmexpert/cloudpocketpmo',
      commit,
      file: calc.file,
      functions: calc.functions
    },
    generatedBy: 'scripts/gen-golden.mjs',
    ...(name === 'monteCarlo' ? { seed: SEED, iterations: MC_ITERATIONS } : {}),
    tolerance: calc.tolerance,
    cases: calc.cases.map(({ name: caseName, input }) => {
      const divergence = calc.divergent[caseName];
      return {
        name: caseName,
        input,
        app: APP[name](input),
        ...(divergence ? { divergence: { ...divergence, bridge: calc.bridge(input) } } : {})
      };
    })
  };
  const file = path.join(outDir, `${name}.json`);
  fs.writeFileSync(file, `${JSON.stringify(golden, null, 2)}\n`);
  console.log(`gen-golden: wrote ${path.relative(process.cwd(), file)} (${golden.cases.length} cases, app ${commit.slice(0, 7)})`);
}
