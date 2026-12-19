// Shared by scripts/gen-golden.mjs (which runs the APP's calculators on these
// cases) and test/parity.test.js (which runs the BRIDGE's ports on the same
// cases). Each calculator has:
//
//   cases      fixed inputs, named after the network shape they guard
//   bridge     the bridge result projected into the comparable shape
//   tolerance  how far the bridge may sit from the app, and why
//   divergent  cases where the bridge deliberately differs from the app;
//              the bridge's own output is pinned for those instead, so a
//              port change still fails until the goldens are regenerated
//
// Rule (issue #2): bridge semantics stay faithful to the app calculators.
// A divergence is listed here only with its reason; anything else that
// differs fails the build.
import {
  pertStats,
  pertCompletionProbability,
  cpmNetwork,
  runMonteCarlo,
  evmMetrics,
  makeRng
} from '../../lib/calculators.js';

export const SEED = 20260921;

const round = (n, dp) => (Number.isFinite(n) ? Math.round(n * 10 ** dp) / 10 ** dp : null);

// ---------------------------------------------------------------------------
// CPM
// ---------------------------------------------------------------------------

const act = (id, duration, predecessors = []) => ({ id, duration, predecessors });

export const CPM_CASES = [
  { name: 'single activity', input: [act('A', 5)] },
  { name: 'linear chain', input: [act('A', 3), act('B', 4, ['A']), act('C', 2, ['B'])] },
  {
    name: 'diamond',
    input: [act('A', 2), act('B', 5, ['A']), act('C', 3, ['A']), act('D', 1, ['B', 'C'])]
  },
  {
    name: 'parallel paths with merge node',
    input: [act('A', 4), act('B', 6), act('C', 2, ['A']), act('M', 3, ['B', 'C'])]
  },
  {
    // PR #1 bug 1: terminal late finish is the project end, not the activity's own EF.
    name: 'two independent terminal activities',
    input: [act('A', 3), act('B', 7)]
  },
  {
    name: 'disconnected networks',
    input: [act('A', 2), act('B', 3, ['A']), act('X', 4), act('Y', 6, ['X'])]
  },
  {
    name: 'zero-duration milestone in a chain',
    input: [act('A', 3), act('MS', 0, ['A']), act('B', 2, ['MS']), act('C', 6)]
  },
  {
    name: 'fractional (expected PERT) durations',
    input: [act('A', 2.5), act('B', 3.1666666666666665, ['A']), act('C', 5.75)]
  },
  {
    name: 'comma-separated predecessor string',
    input: [act('A', 2), act('B', 3), { id: 'C', duration: 4, predecessors: 'A, B' }]
  },
  {
    name: 'dependency cycle',
    input: [act('A', 2), act('B', 3, ['A', 'C']), act('C', 1, ['B']), act('D', 4, ['A'])]
  },
  {
    name: 'unknown predecessor reference',
    input: [act('A', 2), act('B', 3, ['A', 'GHOST']), act('C', 1, ['B'])]
  }
];

export function cpmBridge(input) {
  const out = cpmNetwork(input);
  const schedule = {};
  for (const a of out.activities) {
    schedule[a.id] = { es: a.es, ef: a.ef, ls: a.ls, lf: a.lf, slack: a.float };
  }
  return {
    schedule,
    unscheduled: [...out.unresolved].sort(),
    projectDuration: out.projectDuration,
    critical: out.activities.filter((a) => a.critical).map((a) => a.id).sort()
  };
}

// ---------------------------------------------------------------------------
// PERT
// ---------------------------------------------------------------------------

export const PERT_CASES = [
  { name: 'symmetric triple', input: [2, 4, 6] },
  { name: 'right-skewed triple', input: [3, 5, 14] },
  { name: 'degenerate triple', input: [5, 5, 5] },
  { name: 'fractional triple', input: [0.5, 1.25, 4] },
  { name: 'reversed triple', input: [9, 5, 2] },
  { name: 'negative optimistic', input: [-1, 2, 3] },
  { name: 'numeric strings', input: ['1', '2', '9'] }
];

export function pertBridge([o, m, p]) {
  const s = pertStats(o, m, p);
  return { expected: round(s.expected, 2), variance: round(s.variance, 2), stdDev: round(s.stdDev, 2) };
}

export const PERT_PROBABILITY_CASES = [
  { name: 'target at the mean', input: [20, 3, 20] },
  { name: 'one sigma above', input: [20, 3, 23] },
  { name: 'one sigma below', input: [20, 3, 17] },
  { name: 'half sigma above', input: [40, 4, 42] },
  { name: 'two sigma above', input: [10, 2, 14] },
  { name: 'beyond three sigma', input: [10, 1, 14] },
  { name: 'zero standard deviation', input: [10, 0, 12] }
];

export function pertProbabilityBridge([expected, stdDev, target]) {
  return { percent: Math.round(pertCompletionProbability(expected, stdDev, target) * 100) };
}

// ---------------------------------------------------------------------------
// Monte Carlo
// ---------------------------------------------------------------------------

const tri = (optimistic, mostLikely, pessimistic) => ({ type: 'triangular', optimistic, mostLikely, pessimistic });

export const MC_ITERATIONS = 4000;

export const MC_CASES = [
  {
    name: 'linear chain, explicit triangular',
    input: {
      activities: [act('A', 3), act('B', 4, ['A']), act('C', 2, ['B'])],
      distributions: { A: tri(2, 3, 6), B: tri(3, 4, 8), C: tri(1, 2, 3) }
    }
  },
  {
    name: 'parallel paths with merge node, default distributions',
    input: { activities: [act('A', 4), act('B', 6), act('C', 2, ['A']), act('M', 3, ['B', 'C'])] }
  },
  {
    name: 'diamond, mixed triangular and normal',
    input: {
      activities: [act('A', 2), act('B', 5, ['A']), act('C', 5, ['A']), act('D', 1, ['B', 'C'])],
      distributions: {
        A: tri(1, 2, 4),
        B: { type: 'normal', mean: 5, stdDev: 1 },
        C: tri(3, 5, 9),
        D: tri(1, 1, 2)
      }
    }
  },
  {
    name: 'two independent terminal activities',
    input: { activities: [act('A', 5), act('B', 5)], distributions: { A: tri(3, 5, 9), B: tri(4, 5, 7) } }
  }
];

export function mcBridge({ activities, distributions }) {
  const out = runMonteCarlo({
    activities,
    distributions,
    iterations: MC_ITERATIONS,
    rng: makeRng(SEED)
  });
  const criticality = {};
  for (const { id, share } of out.criticalActivityFrequency) criticality[id] = round(share, 2);
  return {
    mean: out.mean,
    stdDev: out.stdDev,
    p50: out.percentiles.p50,
    p90: out.percentiles.p90,
    criticality
  };
}

// ---------------------------------------------------------------------------
// EVM
// ---------------------------------------------------------------------------

const COMPLETE = 1;
const IN_PROGRESS = 0.1;
const NOT_STARTED = 0;

export const EVM_CASES = [
  {
    name: 'mid-project, mixed progress',
    input: {
      budget: 100000,
      startDate: '2026-01-01',
      endDate: '2026-07-01',
      statusDate: '2026-04-01',
      milestones: [
        { percentage: 30, cost: 28000, progress: COMPLETE },
        { percentage: 40, cost: 30000, progress: IN_PROGRESS },
        { percentage: 30, cost: 25000, progress: NOT_STARTED }
      ]
    }
  },
  {
    name: 'custom in-progress value',
    input: {
      budget: 50000,
      inProgressValue: 25,
      startDate: '2026-03-01',
      endDate: '2026-12-31',
      statusDate: '2026-06-15',
      milestones: [
        { percentage: 50, cost: 20000, progress: COMPLETE },
        { percentage: 50, cost: 26000, progress: IN_PROGRESS }
      ]
    }
  },
  {
    name: 'status date before start',
    input: {
      budget: 80000,
      startDate: '2026-05-01',
      endDate: '2026-11-01',
      statusDate: '2026-04-01',
      milestones: [{ percentage: 100, cost: 80000, progress: NOT_STARTED }]
    }
  },
  {
    name: 'status date after finish, all complete',
    input: {
      budget: 120000,
      startDate: '2026-01-01',
      endDate: '2026-03-01',
      statusDate: '2026-04-15',
      milestones: [
        { percentage: 60, cost: 70000, progress: COMPLETE },
        { percentage: 40, cost: 55000, progress: COMPLETE }
      ]
    }
  },
  {
    name: 'no recorded cost',
    input: {
      budget: 30000,
      startDate: '2026-01-01',
      endDate: '2026-02-01',
      statusDate: '2026-01-16',
      milestones: [{ percentage: 100, cost: 0, progress: IN_PROGRESS }]
    }
  }
];

export function evmBridge(input) {
  const out = evmMetrics(input);
  return {
    bac: out.budgetAtComplete,
    pv: out.plannedValue,
    ev: out.earnedValue,
    ac: out.actualCost,
    cpi: out.cpi,
    spi: out.spi,
    projectDurationDays: out.timeline.projectDurationDays
  };
}

// ---------------------------------------------------------------------------

export const CALCULATORS = {
  cpm: {
    file: 'src/utils/cpmCalculator.js',
    functions: ['calculateCpmNetwork'],
    cases: CPM_CASES,
    bridge: cpmBridge,
    tolerance: { abs: 1e-9, why: 'exact port; float noise only' },
    divergent: {
      'unknown predecessor reference': {
        status: 'open',
        why:
          'The app leaves an activity with an unknown predecessor (and everything after it) unscheduled. ' +
          'The bridge drops the unknown reference, schedules the activity, and reports the bad reference in issues[]. ' +
          'Found by this harness; needs a decision on which behaviour is right before either side changes.'
      }
    }
  },
  pert: {
    file: 'src/utils/pertCalculator.js',
    functions: ['calculatePertStats'],
    cases: PERT_CASES,
    bridge: pertBridge,
    tolerance: { abs: 0.0051, why: 'the app rounds with toFixed(2), the bridge with Math.round at 2 dp' },
    divergent: {
      'reversed triple': {
        status: 'deliberate',
        why: 'The app computes stats for a reversed triple; the bridge returns NaN (null here) because the app UI never stores one.'
      },
      'negative optimistic': {
        status: 'deliberate',
        why: 'The app computes stats for negative estimates; the bridge returns NaN (null here) because the app UI never stores them.'
      }
    }
  },
  pertProbability: {
    file: 'src/utils/pertCalculator.js',
    functions: ['calculatePertCompletionProbability'],
    cases: PERT_PROBABILITY_CASES,
    bridge: pertProbabilityBridge,
    tolerance: {
      abs: 1,
      why: 'the app uses a closed-form normal CDF approximation rounded to whole percent; the bridge uses the A&S erf approximation'
    },
    divergent: {
      'zero standard deviation': {
        status: 'deliberate',
        why: 'The app answers 50% when stdDev is 0; the bridge answers a deterministic 0 or 1.'
      }
    }
  },
  monteCarlo: {
    file: 'src/utils/monteCarloEngine.js',
    functions: ['runMonteCarloEngine', 'buildDistributionsFromActivities'],
    cases: MC_CASES,
    bridge: mcBridge,
    tolerance: {
      abs: 0.06,
      // Criticality shares get their own, tighter bound (observed ~0.02).
      paths: { '.criticality': 0.03 },
      why:
        'both sides draw from the same seeded stream in the same order; the app rounds each sampled duration to 0.1 day, the bridge keeps it whole, ' +
        'so durations differ by at most 0.05 day and criticality shares by about 0.02 (the app rounded samples tie more often)'
    },
    divergent: {}
  },
  evm: {
    file: 'src/utils/evmCalculator.js',
    functions: ['calculateEvmTotals'],
    cases: EVM_CASES,
    bridge: evmBridge,
    tolerance: { abs: 0.0001, why: 'both sides round money to 2 dp and indices to 4 dp; only float noise may differ' },
    divergent: {}
  }
};

/**
 * Compare a bridge projection with an expected value. Returns a list of
 * "path: got X, want Y" strings; empty when they match within the tolerance.
 * `tol` is a number, or a calculator tolerance ({ abs, paths }) where
 * `paths` maps a path prefix such as '.criticality' to its own bound.
 */
export function diff(got, want, tol, path = '') {
  if (typeof want === 'number' && typeof got === 'number') {
    const abs = typeof tol === 'number'
      ? tol
      : Object.entries(tol.paths ?? {}).find(([prefix]) => path.startsWith(prefix))?.[1] ?? tol.abs;
    return Math.abs(got - want) <= abs ? [] : [`${path || '.'}: got ${got}, want ${want}`];
  }
  if (Array.isArray(want)) {
    if (!Array.isArray(got) || got.length !== want.length) return [`${path || '.'}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`];
    return want.flatMap((w, i) => diff(got[i], w, tol, `${path}[${i}]`));
  }
  if (want && typeof want === 'object') {
    if (!got || typeof got !== 'object') return [`${path || '.'}: got ${JSON.stringify(got)}, want an object`];
    const keys = new Set([...Object.keys(want), ...Object.keys(got)]);
    return [...keys].flatMap((k) => diff(got[k], want[k], tol, `${path}.${k}`));
  }
  return Object.is(got, want) ? [] : [`${path || '.'}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`];
}
