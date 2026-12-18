#!/usr/bin/env node
/**
 * pocketpmo-mcp — read-only MCP server exposing PocketPMO's forecast tools.
 *
 * Speaks newline-delimited MCP JSON-RPC over stdio (the same minimal framing
 * as waffle-os's McpStdioServer): initialize / ping / tools/list / tools/call.
 * Handler errors are reported in-band (isError: true); the process never dies
 * on bad input. Strictly read-only: no tool writes to any project data.
 *
 * Two modes (1.0):
 *  - bridge (PPMO_API_KEY set): pert_estimate, critical_path, evm_metrics and
 *    risk_register send the export's data to PocketPMO's hosted compute
 *    tools, and the hosted compute tools are listed here too. The numbers
 *    then come from PocketPMO's own engine (paid plans).
 *  - legacy (no key): the local calculators answer, with a deprecation
 *    notice; 2.0 removes them in favour of the hosted service.
 * In bridge mode every calculation runs on PocketPMO; only file discovery
 * (list_projects, get_project, calibration_history without a project) stays local.
 */

import { createInterface } from 'node:readline';
import fs from 'node:fs';
import {
  pertStats,
  pertRollup,
  pertCompletionProbability,
  cpmNetwork,
  runMonteCarlo,
  runMonteCarloAsync,
  MonteCarloCancelledError,
  makeRng,
  evmMetrics,
  ledgerActuals,
  validateActivities,
  validDuration,
  effectivePertTriple,
  validPertOrdering,
  round2,
  round4
} from './lib/calculators.js';
import { createPortfolioFold } from './lib/portfolio.js';
import { issueCode } from './lib/issueCodes.js';
import { LOCAL_OUTPUT_SCHEMAS, BRIDGE_OUTPUT_SCHEMAS } from './lib/outputSchemas.js';
import {
  readTrailSummary,
  computeCalibrationHistory,
  MAX_LISTED_ENTRIES
} from './lib/calibration.js';
import { loadAllProjects, listProjects, getProject, projectsDir, displayString } from './lib/projects.js';
import { bridgeConfig, createHostedClient, describeHostedError, HostedError } from './lib/hosted.js';
import {
  MappingError, calibrationInput, criticalPathInput, evmInput, localizeCriticality, localizeIds, pertInput, risksInput, simulateInput,
} from './lib/exportMapping.js';

// Derived from package.json at startup (cubic PR #24: the initialize
// response advertised 0.1.0 while the release metadata said 0.3.0 — the
// hardcode drifted from every release). package.json always ships beside
// server.js (git checkout and npm package both); the fallback only covers
// a hypothetically unreadable manifest.
function readServerInfo() {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
    return { name: String(pkg.name), version: String(pkg.version) };
  } catch {
    return { name: 'pocketpmo-mcp', version: '0.0.0' };
  }
}
const SERVER_INFO = readServerInfo();
const PROTOCOL_VERSION = '2025-06-18';
// Tighter than the lib-level hard ceiling in lib/calculators.js (1,000,000):
// the server clamps agent-supplied iteration counts here BEFORE the lib sees
// them (garbage gets the default workload, not the maximum).
export const MAX_ITERATIONS = 20000;
// §4.2: targets are clamped like iterations — an unbounded array would
// otherwise inflate both compute and response size from a single argument.
export const MAX_TARGETS = 100;
// §2.2 defaults. All three are read DYNAMICALLY (env can tune them per
// request; same discipline as the cache caps) so tests and operators drive
// them without module-reload gymnastics.
const DEFAULT_MAX_ACTIVITIES = 5000;
const DEFAULT_MAX_CONCURRENT = 2;

const maxIterations = () => {
  const raw = Number(process.env.PMO_MAX_ITERATIONS);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : MAX_ITERATIONS;
};
const maxActivities = () => {
  const raw = Number(process.env.PMO_MAX_ACTIVITIES);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : DEFAULT_MAX_ACTIVITIES;
};
const maxConcurrent = () => {
  const raw = Number(process.env.PMO_MAX_CONCURRENT);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : DEFAULT_MAX_CONCURRENT;
};
const maxTargets = () => {
  const raw = Number(process.env.PMO_MAX_TARGETS);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : MAX_TARGETS;
};

// §1.3: MCP tool annotations. All tools are pure reads over the projects
// directory (deterministic: monte_carlo is seeded by default), so every
// tool carries the same read-only/idempotent hints — hosts read these
// instead of scraping `read_only` out of every response payload.
const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
};

// ---------------------------------------------------------------------------
// Tool surface
// ---------------------------------------------------------------------------

const LOCAL_TOOLS = [
  {
    name: 'list_projects',
    description:
      'List PocketPMO projects available to the server (from export files).',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'get_project',
    description: 'Get a project summary: schedule, budget, and data-shape counts.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: { project: { type: 'string', description: 'Project id or name' } },
      required: ['project']
    }
  },
  {
    name: 'pert_estimate',
    description:
      'PERT three-point estimates per activity plus roll-up and completion probability against an optional target duration (days). ASSUMPTION: the variance roll-up assumes activity durations are independent — correlated durations (shared resources, common risks) make the true project variance larger, so treat the roll-up and completion probability as optimistic in that case.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string' },
        targetDuration: { type: 'number', description: 'Target duration in days' }
      },
      required: ['project']
    }
  },
  {
    name: 'critical_path',
    description:
      'CPM analysis: early/late start-finish, float, critical activities, project duration.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: { project: { type: 'string' } },
      required: ['project']
    }
  },
  {
    name: 'monte_carlo',
    description:
      'Monte Carlo schedule simulation: duration percentiles, mean, stdDev, probability of finishing by target dates, and criticality — criticalActivityFrequency is the per-activity probability of sitting on the critical path in a simulation run (criticalPathFrequency is a deprecated alias with the same per-activity shares; whole-path frequencies are not reported because simulated path identity is unstable). Deterministic (seeded). Targets beyond the cap (default 100; PMO_MAX_TARGETS) are ignored.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string' },
        iterations: { type: 'number', description: 'Default 2000, max 20000 (PMO_MAX_ITERATIONS)' },
        targets: {
          type: 'array',
          items: { type: 'number' },
          description: 'Target durations (days) for completion probability. Beyond the cap (default 100; PMO_MAX_TARGETS) targets are ignored.'
        },
        seed: { type: 'number', description: 'RNG seed for reproducible runs (default 42)' }
      },
      required: ['project']
    }
  },
  {
    name: 'evm_metrics',
    description:
      'Earned value metrics: PV, EV, AC, CPI, SPI, EAC, VAC and timeline percentage. SEMANTICS: AC is DERIVED (milestone cost x progress under the PocketPMO export model), not ledger-recorded spend; it is also returned as derivedActualCost. When the export has a cost ledger (costData.expenses), recorded spend to the status date is reported beside it in ledger (actualCostFromLedger, committedCostFromLedger), never substituted for AC.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string' },
        statusDate: { type: 'string', description: 'ISO date, defaults to today' }
      },
      required: ['project']
    }
  },
  {
    name: 'portfolio_rollup',
    description:
      'Cross-project roll-up over ALL projects in the projects directory: per-project and portfolio PERT totals (raw sums rounded once at the boundary; activity/project durations assumed independent) and EVM aggregates (EV/AC/PV summed; portfolio CPI/SPI computed from the sums, never averaged from project indices). PERT + EVM only — no Monte Carlo. Projects that fail to load or carry no activities/EVM data are skipped and reported, never silently dropped. Declared SS/FF/lag dependency semantics are counted per project and modeled as finish-to-start.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        statusDate: {
          type: 'string',
          description: 'As-of date for EVM calculations (YYYY-MM-DD); default: today'
        }
      }
    }
  },
  {
    name: 'risk_register',
    description:
      'Project risks scored by probability x impact, ranked highest first.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: { project: { type: 'string' } },
      required: ['project']
    }
  },
  {
    name: 'calibration_history',
    description:
      'Read a project\'s own forecast-vs-actual record (its calibration trail) used for coaching: week by week, whether resolved finish forecasts landed late or early against the actual finish date, by how many whole days, and whether the gap is shrinking over time. Without projectId, lists every project\'s trail status (no_trail / insufficient_data / ready) with open and resolved counts so you can discover what is coachable. Honesty contract: fewer than 3 usable resolved entries is insufficient_data with no numeric claims; entries with missing, malformed, or impossible dates are excluded and the exclusion is reported, never scored. This is the project\'s own recorded history — no ratings, no peer comparison.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        projectId: {
          type: 'string',
          description: 'Project id or name; omit to list trail status for every project'
        }
      }
    }
  }
].map((t) => ({ ...t, outputSchema: LOCAL_OUTPUT_SCHEMAS[t.name] }));

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

// §8.2: expected domain failures (project not found, empty projects dir,
// no activities) throw this marker so the dispatch catch-all can pass their
// SAFE, operator-facing messages through verbatim. Anything ELSE reaching
// the catch-all is an internal bug whose message may carry filesystem paths
// or library internals — that gets logged to stderr (the MCP log channel)
// and a generic message in-band.
class DomainError extends Error {}

function loadOrFail(idOrName, paramName = 'project') {
  // §4.1: reject non-string project args with a field+type error BEFORE any
  // lookup. The old coercion turned {x:1} into a "[object Object]" lookup —
  // inert, but a project literally named "[object Object]" could match, and
  // the error named neither the field nor the expected type. The param name
  // rides along so tools with a differently-named id parameter (e.g.
  // calibration_history's optional `projectId`) still name their own field.
  if (typeof idOrName !== 'string') {
    throw new DomainError(
      `invalid parameter '${paramName}': expected a string, received ${idOrName === null ? 'null' : typeof idOrName}`
    );
  }
  const { project, error } = getProject(idOrName);
  if (error) throw new DomainError(error);
  return project;
}

function projectKeyAndLabel(project, file) {
  try {
    if (project.id !== null && project.id !== undefined) {
      const rendered = String(project.id);
      return {
        key: `id:${rendered}`,
        // An empty id renders as '': name the file instead, as before.
        label: (typeof project.id === 'string' || typeof project.id === 'number') && rendered !== '' ? rendered : file,
      };
    }
  } catch {
    // Non-stringable id (e.g. { toString: null }) falls back to file namespace.
  }
  return { key: `file:${file}`, label: file };
}

function noProjectsError(skippedFiles, failedFiles) {
  const cap = (files) => {
    const shown = files.slice(0, 3).join(', ');
    const rest = files.length - 3;
    return `${shown}${rest > 0 ? ` (+${rest} more; full list via list_projects)` : ''}`;
  };
  const parts = [];
  if (skippedFiles.length) parts.push(`files skipped (invalid or unreadable): ${cap(skippedFiles)}`);
  if (failedFiles.length) parts.push(`files not analyzed (internal error): ${cap(failedFiles)}`);
  return new DomainError(
    `no project files in the configured projects directory${parts.length ? `; ${parts.join('; ')}` : ''}`
  );
}

const LOCAL_HANDLERS = {
  list_projects() {
    const { projects, warnings } = listProjects();
    // `dir` stays server-side: it is the operator's configured location and
    // must not leak into MCP client responses (same rationale as #3).
    return { projects, warnings, read_only: true };
  },

  get_project(args) {
    const p = loadOrFail(args.project);
    return {
      id: p.id,
      name: p.name,
      status: p.status ?? null,
      startDate: p.startDate ?? null,
      endDate: p.endDate ?? null,
      budget: p.budget ?? null,
      spent: p.spent ?? null,
      manager: p.manager ?? null,
      counts: {
        activities: Array.isArray(p.activities) ? p.activities.length : 0,
        risks: Array.isArray(p.risks) ? p.risks.length : 0,
        milestones: Array.isArray(p.evmData?.milestones) ? p.evmData.milestones.length : 0,
        expenses: Array.isArray(p.costData?.expenses) ? p.costData.expenses.length : 0
      },
      read_only: true
    };
  },

  pert_estimate(args) {
    const p = loadOrFail(args.project);
    const acts = Array.isArray(p.activities) ? p.activities : [];
    const issues = [];
    if (!acts.length) throw new DomainError(`project '${args.project}' has no activities`);
    const detailed = acts.map((a) => {
      // Single-source derivation shared with the portfolio roll-up.
      const { o, m, pe } = effectivePertTriple(a);
      if (
        !validDuration(a.duration) &&
        !(a.distribution && typeof a.distribution.mostLikely === 'number')
      ) {
        issues.push({ ...issueCode('ESTIMATES_INVALID'), activityId: a.id ?? null, field: 'duration', message: 'no usable duration; pert stats will be NaN', received: a.duration ?? null });
      }
      // Raw distribution triples bypass the app's edit-mode validation, so
      // ordering/positivity violations surface here as issues — checked on
      // the EFFECTIVE values (after duration-derived fallbacks), via the
      // same shared predicate pertStats uses.
      if (!validPertOrdering(o, m, pe)) {
        issues.push({
          ...issueCode('ESTIMATES_INVALID'),
          activityId: a.id ?? null,
          field: 'distribution',
          message: `estimates violate optimistic <= mostLikely <= pessimistic with all values finite >= 0; pert stats will be NaN`,
          received: { optimistic: o, mostLikely: m, pessimistic: pe }
        });
      }
      const stats = pertStats(o, m, pe);
      // Full precision flows into the rollup (which rounds once at its own
      // boundary); per-activity display values are rounded here.
      return {
        id: a.id,
        name: a.name ?? a.id,
        ...stats
      };
    });
    const rollup = pertRollup(detailed);
    for (const id of rollup.skipped) {
      issues.push({
        ...issueCode('ACTIVITY_EXCLUDED_FROM_ROLLUP'),
        activityId: id,
        field: 'statistics',
        message: `activity excluded from roll-up: expected/variance are not finite (invalid or missing estimates)`
      });
    }
    const { skipped: _skipped, ...rollupStats } = rollup;
    // Rollup has consumed the raw per-activity stats; round the activity
    // display values now, at the response boundary.
    const detailedDisplay = detailed.map((s) => ({
      ...s,
      expected: round2(s.expected),
      variance: round2(s.variance),
      stdDev: round2(s.stdDev)
    }));
    const result = {
      project: p.name,
      activities: detailedDisplay,
      rollup: rollupStats,
      read_only: true,
      issues
    };
    if (args.targetDuration !== undefined) {
      result.completionProbability = {
        targetDuration: Number(args.targetDuration),
        probability: pertCompletionProbability(rollup.expected, rollup.stdDev, Number(args.targetDuration))
      };
    }
    return result;
  },

  critical_path(args) {
    const p = loadOrFail(args.project);
    const acts = Array.isArray(p.activities) ? p.activities : [];
    if (!acts.length) throw new DomainError(`project '${args.project}' has no activities`);
    const issues = validateActivities(acts);
    const net = cpmNetwork(structuredClone(acts));
    return {
      project: p.name,
      ...(issues.length ? { issues } : {}),
      ...net,
      criticalActivities: net.activities.filter((a) => a.critical).map((a) => a.id),
      read_only: true
    };
  },

  monte_carlo(args, context) {
    const p = loadOrFail(args.project);
    const acts = Array.isArray(p.activities) ? p.activities : [];
    if (!acts.length) throw new DomainError(`project '${args.project}' has no activities`);
    // §2.2: reject absurd workloads PREDICTABLY instead of running the
    // process hot for minutes — the limit names itself so the caller can
    // raise it consciously (env) or split the network.
    const activityCap = maxActivities();
    if (acts.length > activityCap) {
      throw new DomainError(
        `project '${args.project}' has ${acts.length} activities; monte carlo is capped at ${activityCap} (PMO_MAX_ACTIVITIES) — split the network or raise the limit`
      );
    }
    // Coerce → default, floor fractional, clamp to [1, maxIterations()].
    // runMonteCarlo throws on non-integers, so floor before it sees the value.
    // Default (2000) only for non-finite input — a floored finite value like
    // 0.5 → 0 must clamp to 1, not silently become the full default.
    const requested = Number(args.iterations);
    const floored = Number.isFinite(requested) ? Math.floor(requested) : 2000;
    const iterations = Math.min(Math.max(floored, 1), maxIterations());
    // ?? not ||: seed 0 is a legitimate seed — `Number(0) || 42` silently
    // replaced it with 42. makeRng itself guards the LCG-zero edge
    // (state 0 produces an all-zero sequence, so 0 maps to state 1 there).
    const seedArg = args.seed === undefined || args.seed === null ? undefined : Number(args.seed);
    const seed =
      seedArg !== undefined && Number.isFinite(seedArg)
        ? seedArg
        : 42;
    const runArgs = {
      activities: structuredClone(acts),
      iterations,
      rng: makeRng(seed),
      // §4.2: clamped like iterations (documented in the tool description —
      // "beyond the cap are ignored"); items are still coerced/reported
      // downstream.
      targets: Array.isArray(args.targets) ? args.targets.slice(0, maxTargets()) : []
    };
    // §2.2: with a request context (serve() provides one for every
    // monte_carlo call), the run is cancellable and yields to the event
    // loop; progress rides the MCP progress notification when the client
    // supplied a progressToken. Direct handleRequest calls without a
    // context keep the synchronous path (identical results).
    if (context && context.signal) {
      return runMonteCarloAsync({
        ...runArgs,
        signal: context.signal,
        onProgress:
          context.progressToken !== undefined && context.progressToken !== null
            ? (progress, total) => context.emitProgress(progress, total)
            : undefined
      }).then((result) => ({ project: p.name, ...result, read_only: true }));
    }
    const result = runMonteCarlo(runArgs);
    return { project: p.name, ...result, read_only: true };
  },

  evm_metrics(args) {
    const p = loadOrFail(args.project);
    const statusDate = args.statusDate ?? new Date().toISOString().slice(0, 10);
    const result = evmMetrics({
      budget: p.evmData?.projectBudget ?? p.budget,
      milestones: p.evmData?.milestones ?? [],
      inProgressValue: p.evmData?.inProgressValue ?? 50,
      startDate: p.startDate,
      endDate: p.endDate,
      statusDate
    });
    // Issue #16: AC stays derived (named explicitly as derivedActualCost);
    // recorded spend from the cost ledger is reported beside it, as the
    // app's hosted compute_evm does with burn_rate, never in its place.
    const out = { project: p.name, ...result, derivedActualCost: result.actualCost };
    const expenses = p.costData?.expenses;
    if (Array.isArray(expenses)) {
      const ledger = ledgerActuals({ expenses, statusDate });
      if (ledger.asOf) out.ledger = {
        actualCostFromLedger: ledger.actualCost,
        committedCostFromLedger: ledger.committedCost,
        expensesCounted: ledger.counted,
        expensesAfterStatusDate: ledger.afterStatusDate
      };
      out.issues = [...result.issues, ...ledger.issues];
    }
    return { ...out, read_only: true };
  },

  portfolio_rollup(args) {
    // STREAMING + ONE scan (round-1/2 bot findings): rows fold one project
    // at a time via loadAllProjects — parsed bodies are never retained
    // (forEachEntry hands out the cache's own evictable objects; collecting
    // them re-peaks memory past the caps), there is no id-or-name
    // re-resolution (a project NAMED like another's id could steal its
    // row), and no per-project rescans (quadratic syscalls).
    const fold = createPortfolioFold({ statusDate: args.statusDate ?? undefined });
    const seen = new Set();
    const loadSkipped = [];
    const { count, skippedFiles, failedFiles, warnings, fatal } = loadAllProjects((project, file) => {
      // Identity key = TAGGED id/file namespace, never the name (cubic
      // round 3 + CR round 4): untagged `project.id ?? file` let a project
      // with id 'y.json' collide with the name-only project in file
      // y.json. Distinct key namespaces keep them distinct; the loader
      // deliberately accepts distinct files that share a name.
      const { key, label } = projectKeyAndLabel(project, file);
      if (seen.has(key)) {
        // Duplicate ids across files: first occurrence analyzed, later ones
        // reported — first-match-wins must not double-count a project.
        loadSkipped.push({
          project: label,
          file,
          reason: 'duplicate id; first occurrence analyzed'
        });
        return;
      }
      // Reserve the key only AFTER a successful add (CR + cubic round 5,
      // converged): if fold.add throws, loadAllProjects records the file in
      // failedFiles — and a LATER valid file with the same id must still be
      // analyzed instead of being skipped as a duplicate of a project that
      // was never analyzed.
      fold.add(project);
      seen.add(key);
    });
    if (fatal) {
      // An unreadable directory is NOT an empty one — pass the lib's own
      // generic diagnostic through instead of misreporting it.
      throw new DomainError(fatal);
    }
    if (!count) throw noProjectsError(skippedFiles, failedFiles);
    return {
      ...fold.result(),
      projectCount: count,
      warnings,
      loadSkipped,
      read_only: true
    };
  },

  risk_register(args) {
    const p = loadOrFail(args.project);
    const risks = (Array.isArray(p.risks) ? p.risks : [])
      .map((r) => ({
        id: r.id ?? null,
        name: r.name ?? r.title ?? 'unnamed risk',
        probability: r.probability ?? null,
        impact: r.impact ?? null,
        score:
          typeof r.probability === 'number' && typeof r.impact === 'number'
            ? r.probability * r.impact
            : null,
        status: r.status ?? null,
        owner: r.owner ?? null,
        mitigation: r.mitigation ?? null
      }))
      .sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
    return { project: p.name, risks, read_only: true };
  },

  calibration_history(args) {
    // Discovery mode: one row per project across the repository, streamed
    // via loadAllProjects (rows are bounded metadata — the parsed bodies
    // are never retained). Malformed neighbors are skipped and reported by
    // the loader; they cannot break a good project's row.
    if (args.projectId === undefined || args.projectId === null) {
      const projects = [];
      const { skippedFiles, failedFiles, warnings, fatal } = loadAllProjects((project, file) => {
        const summary = readTrailSummary(project);
        projects.push({
          // displayString coercion matches list_projects byte-for-byte:
          // truthy non-string names (hand-edited files) must not leak raw
          // JSON objects into the payload.
          id: displayString(project.id),
          name: displayString(project.name || project.id),
          file,
          status: summary.status,
          resolvedCount: summary.resolvedCount,
          openCount: summary.openCount,
          excludedCount: summary.excludedCount
        });
      });
      if (fatal) {
        throw new DomainError(fatal);
      }
      return {
        projects,
        loadSkipped: [
          ...skippedFiles.map((file) => ({ file, reason: 'invalid or unreadable' })),
          ...failedFiles.map((file) => ({ file, reason: 'analysis error' }))
        ],
        warnings,
        read_only: true
      };
    }

    // Single-project mode: full record. Same id-or-name resolution and
    // unknown-id error convention as every other per-project tool.
    const p = loadOrFail(args.projectId, 'projectId');
    const history = computeCalibrationHistory(p);
    return {
      // Same displayString coercion as discovery/list_projects so a
      // hand-edited truthy object in id or name cannot change the
      // response shape.
      id: p.id == null ? null : displayString(p.id),
      name: displayString(p.name || p.id),
      ...history,
      entryCap: MAX_LISTED_ENTRIES,
      read_only: true
    };
  }
};

// ---------------------------------------------------------------------------
// Bridge / legacy surface (1.0)
// ---------------------------------------------------------------------------

const HOSTED_TOOLS = JSON.parse(fs.readFileSync(new URL('./lib/hosted-tools.json', import.meta.url), 'utf8')).tools;

/** Calculation tools that move to PocketPMO's hosted service in 2.0. */
export const BRIDGED_PROJECT_TOOLS = Object.freeze(['pert_estimate', 'critical_path', 'evm_metrics', 'risk_register', 'monte_carlo', 'calibration_history', 'portfolio_rollup']);

export const LEGACY_NOTICE =
  'Deprecated: this result comes from pocketpmo-mcp\'s local calculator. Version 2.0 runs these calculations on PocketPMO\'s hosted service (paid plans): set PPMO_API_KEY to use it now.';

const PROJECT_DESCRIPTION_SUFFIX =
  ' Calculated by PocketPMO\'s hosted service from the project export (bridge mode); the result is under `result`.';
/** Bridge-mode wording where the generic suffix would be wrong. */
const BRIDGE_DESCRIPTION_SUFFIXES = {
  portfolio_rollup: ' Bridge mode: each project\'s PERT and EVM numbers come from PocketPMO\'s hosted service; the portfolio sums and the CPI/SPI of those sums are taken locally. Results are flat (no `result` field); a project whose hosted call failed carries `pertError` or `evmError`.',
  monte_carlo: ' Calculated by PocketPMO\'s hosted service from the project export (bridge mode); the result is under `result`. Iterations default to 2000 and are kept within 100 and PMO_MAX_ITERATIONS (at most 50000); targets within PMO_MAX_TARGETS (at most 100). A moved value is listed in `issues`.',
  evm_metrics: ' Calculated by PocketPMO\'s hosted service from the project export (bridge mode); the result is under `result`. The cost ledger is sent along, so recorded spend comes back as `result.burn_rate` (spent, committed) while `result.metrics.ac` stays derived; ledger entries left out are listed in `issues`.',
  calibration_history: ' Bridge mode: with `projectId` the calibration is calculated by PocketPMO\'s hosted service (result under `result`); without it, the projects directory is listed locally.',
};
const bridgeDescription = (t) => t.description + (BRIDGE_DESCRIPTION_SUFFIXES[t.name] ?? PROJECT_DESCRIPTION_SUFFIX);

function mapOrFail(fn) {
  try {
    return fn();
  } catch (e) {
    if (e instanceof MappingError) throw new DomainError(e.message);
    throw e;
  }
}

// Hosted failures that are not about one project's data: a portfolio roll-up
// stops at the first of these instead of trying every project.
const SYSTEMIC_HOSTED_ERRORS = new Set(['UNAUTHORIZED', 'NOT_ENTITLED', 'INSUFFICIENT_SCOPE', 'TRANSPORT', 'RATE_LIMITED', 'SESSION_EXPIRED', 'PROTOCOL', 'BAD_RESPONSE', 'CONFIG', 'SERVICE_UNAVAILABLE', 'ENGINE_TIMEOUT', 'ERROR', 'HOSTED_ERROR']);

function hostedProjectHandlers(client) {
  const call = async (name, input, { signal, ids } = {}) => {
    try {
      return await client.callTool(name, { organization_id: client.organizationId, ...input }, { signal });
    } catch (e) {
      // notifications/cancelled: no reply at all (serve() drops this error).
      if (signal?.aborted) throw new MonteCarloCancelledError();
      // A cycle names the export's own task ids, not the wire aliases.
      if (ids?.aliased && e instanceof HostedError && Array.isArray(e.data?.cycle)) {
        e.data = { ...e.data, cycle: e.data.cycle.map((id) => ids.local(id)) };
      }
      const err = new DomainError(describeHostedError(e));
      // A failure of the whole service (key, plan, network), not of one request.
      err.systemic = !(e instanceof HostedError) || SYSTEMIC_HOSTED_ERRORS.has(e.errorName);
      throw err;
    }
  };
  const envelope = (p, result, issues = []) => ({ project: p.name, source: 'pocketpmo', result, issues, read_only: true });
  return {
    async pert_estimate(args) {
      const p = loadOrFail(args.project);
      const { input, ids, issues } = mapOrFail(() => pertInput(p));
      if (args.targetDuration !== undefined) {
        const target = typeof args.targetDuration === 'number' ? args.targetDuration : NaN;
        if (!Number.isFinite(target) || target < 0) {
          throw new DomainError("invalid parameter 'targetDuration': expected a number >= 0");
        }
        input.target_duration_days = target;
      }
      return envelope(p, localizeIds(await call('compute_pert', input, { ids }), ids), issues);
    },
    async critical_path(args) {
      const p = loadOrFail(args.project);
      const { input, ids, issues } = mapOrFail(() => criticalPathInput(p));
      return envelope(p, localizeIds(await call('compute_critical_path', input, { ids }), ids), issues);
    },
    async evm_metrics(args) {
      const p = loadOrFail(args.project);
      const statusDate = args.statusDate ?? new Date().toISOString().slice(0, 10);
      const { input, issues } = mapOrFail(() => evmInput(p, statusDate));
      return envelope(p, await call('compute_evm', input), issues);
    },
    async risk_register(args) {
      const p = loadOrFail(args.project);
      const { input, ids, issues } = mapOrFail(() => risksInput(p));
      return envelope(p, localizeIds(await call('score_risks', input), ids), issues);
    },
    async monte_carlo(args, context) {
      const p = loadOrFail(args.project);
      const { input, ids, issues } = mapOrFail(() => simulateInput(p, {
        // Seed 42 when omitted, as the local tool: repeated runs give the same numbers.
        iterations: args.iterations, seed: args.seed ?? 42, targets: args.targets,
        maxIterations: maxIterations(), maxTargets: maxTargets(),
      }));
      return envelope(p, localizeCriticality(await call('simulate_schedule', input, { signal: context?.signal, ids }), ids), issues);
    },
    async portfolio_rollup(args) {
      // Per-project numbers come from PocketPMO; only the portfolio sums and
      // the CPI/SPI ratios of those sums are taken here.
      const statusDate = args.statusDate ?? new Date().toISOString().slice(0, 10);
      const mapped = [];
      const skipped = [];
      const seen = new Set();
      const { skippedFiles, failedFiles, warnings, fatal } = loadAllProjects((project, file) => {
        const { key, label } = projectKeyAndLabel(project, file);
        if (seen.has(key)) {
          skipped.push({ project: label, file, reason: 'duplicate id; first occurrence analyzed' });
          return;
        }
        const name = displayString(project.name || label);
        const entry = { name, file };
        try { ({ input: entry.pert, ids: entry.pertIds, issues: entry.pertIssues } = pertInput(project)); } catch (e) { entry.pertSkip = e instanceof MappingError ? e.message : 'unreadable'; }
        try { ({ input: entry.evm, issues: entry.evmIssues } = evmInput(project, statusDate)); } catch (e) { entry.evmSkip = e instanceof MappingError ? e.message : 'unreadable'; }
        // The id is reserved only by a file that can be analyzed, as in the
        // local roll-up: an unusable first file does not hide a usable duplicate.
        if (entry.pert || entry.evm) seen.add(key);
        mapped.push(entry);
      });
      if (fatal) throw new DomainError(fatal);
      if (!mapped.length) throw noProjectsError(skippedFiles, failedFiles);
      let exp = 0; let vari = 0; let pertCount = 0; let bac = 0; let pv = 0; let ev = 0; let ac = 0; let evmCount = 0;
      const projects = [];
      for (const m of mapped) {
        const row = { project: m.name, file: m.file, pert: null, evm: null };
        // As the local roll-up: how many declared dependency semantics were
        // sent as finish-to-start or left out, with the details.
        if (m.pertIssues?.length) row.dependencyWarnings = m.pertIssues.length;
        // Dependency issues and cost-ledger issues (entries left out of spend).
        const rowIssues = [...(m.pertIssues ?? []), ...(m.evmIssues ?? [])];
        if (rowIssues.length) row.issues = rowIssues;
        // A failed hosted call is recorded on its row; the other projects still count.
        if (m.pert) {
          try {
            const r = await call('compute_pert', m.pert, { ids: m.pertIds });
            row.pert = { expected: r.tasks.reduce((t, x) => t + x.expected_days, 0), variance: r.tasks.reduce((t, x) => t + x.variance, 0) };
            exp += row.pert.expected; vari += row.pert.variance; pertCount += 1;
          } catch (e) {
            if (!(e instanceof DomainError) || e.systemic) throw e;
            row.pertError = e.message;
          }
        } else row.pertSkipReason = m.pertSkip;
        if (m.evm) {
          try {
            const r = await call('compute_evm', m.evm);
            row.evm = { pv: r.metrics.pv, ev: r.metrics.ev, ac: r.metrics.ac, bac: r.metrics.bac ?? 0, rag_status: r.rag_status };
            pv += row.evm.pv; ev += row.evm.ev; ac += row.evm.ac; bac += row.evm.bac; evmCount += 1;
          } catch (e) {
            if (!(e instanceof DomainError) || e.systemic) throw e;
            row.evmError = e.message;
          }
        } else row.evmSkipReason = m.evmSkip;
        projects.push(row);
      }
      // Every attempted project failed: report it as the tool's error, as the other bridged tools do.
      const firstError = projects.map((p) => p.pertError || p.evmError).find(Boolean);
      if (firstError && !pertCount && !evmCount) throw new DomainError(firstError);
      return {
        source: 'pocketpmo',
        pert: pertCount ? { projectCount: pertCount, totalExpected: round2(exp), totalVariance: round2(vari), totalStdDev: round2(Math.sqrt(vari)) } : null,
        evm: evmCount ? { projectCount: evmCount, budgetAtComplete: round2(bac), plannedValue: round2(pv), earnedValue: round2(ev), actualCost: round2(ac), cpi: ac > 0 ? round4(ev / ac) : null, spi: pv > 0 ? round4(ev / pv) : null } : null,
        projects,
        projectCount: mapped.length,
        loadSkipped: skipped,
        warnings,
        read_only: true,
      };
    },
    async calibration_history(args) {
      // Discovery across the projects directory lists files: no maths, stays local.
      if (args.projectId === undefined || args.projectId === null) return LOCAL_HANDLERS.calibration_history(args);
      const p = loadOrFail(args.projectId, 'projectId');
      const { input, issues } = calibrationInput(p);
      return envelope(p, await call('compute_calibration', input), issues);
    }
  };
}

function hostedComputeHandlers(client) {
  return Object.fromEntries(
    HOSTED_TOOLS.map((t) => [
      t.name,
      async (args) => {
        try {
          return await client.callTool(t.name, { ...args, organization_id: args.organization_id ?? client.organizationId });
        } catch (e) {
          throw new DomainError(describeHostedError(e));
        }
      }
    ])
  );
}

function legacyHandlers(extraNotice) {
  const notice = extraNotice ? `${LEGACY_NOTICE} ${extraNotice}` : LEGACY_NOTICE;
  const wrapped = { ...LOCAL_HANDLERS };
  for (const name of BRIDGED_PROJECT_TOOLS) {
    const local = LOCAL_HANDLERS[name];
    wrapped[name] = (args, context) => {
      const out = local(args, context);
      // monte_carlo with a request context answers with a promise.
      return out && typeof out.then === 'function' ? out.then((v) => ({ ...v, notice })) : { ...out, notice };
    };
  }
  return wrapped;
}

/**
 * Build the tool surface for an environment. Without PPMO_API_KEY the
 * local (legacy) calculators answer; with it, the bridge forwards to
 * PocketPMO. A broken bridge configuration never falls back silently: the
 * calculation tools report it in their notice and on stderr.
 */
export function buildToolSurface({ env = process.env, fetchImpl, sleep, log = (m) => console.error(m) } = {}) {
  let config = null;
  let configError = null;
  try {
    config = bridgeConfig(env);
  } catch (e) {
    configError = e.message;
  }
  if (!config) {
    if (configError) log(`pocketpmo-mcp: PocketPMO bridge not started: ${configError}. Using the deprecated local calculators.`);
    return {
      mode: 'legacy',
      handlers: legacyHandlers(configError ? `The PocketPMO bridge is not configured correctly: ${configError}.` : ''),
      tools: LOCAL_TOOLS
    };
  }
  const client = createHostedClient({ config, fetchImpl, sleep, clientInfo: SERVER_INFO });
  const tools = [
    ...LOCAL_TOOLS.map((t) => (BRIDGED_PROJECT_TOOLS.includes(t.name)
      ? { ...t, description: bridgeDescription(t), outputSchema: BRIDGE_OUTPUT_SCHEMAS[t.name] }
      : t)),
    ...HOSTED_TOOLS
  ];
  return {
    mode: 'bridge',
    handlers: { ...LOCAL_HANDLERS, ...hostedProjectHandlers(client), ...hostedComputeHandlers(client) },
    tools
  };
}

const SURFACE = buildToolSurface();
const HANDLERS = SURFACE.handlers;
const TOOLS = SURFACE.tools;

// ---------------------------------------------------------------------------
// JSON-RPC framing
// ---------------------------------------------------------------------------

function textResult(payload, { structured = false } = {}) {
  // §4.2: machine-readable payloads ship COMPACT — pretty-printing was
  // pure response bloat for JSON consumers (every MCP client parses this
  // text as JSON; indentation helps no one). Every tool declares an
  // outputSchema, so results also carry the payload as structuredContent;
  // the text copy stays for clients that read only content (issue #17).
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    ...(structured ? { structuredContent: payload } : {}),
    isError: false,
  };
}

/** Required arguments, following a top-level $ref (hosted descriptors) to its def. */
function requiredArgs(tool) {
  const schema = tool?.inputSchema;
  if (!schema) return [];
  let root = schema;
  for (let hops = 0; root?.$ref && hops < 5; hops += 1) root = schema.$defs?.[root.$ref.split('/').pop()];
  // organization_id is filled from the bridge configuration.
  return [...new Set([...(schema.required ?? []), ...(root?.required ?? [])])].filter((k) => k !== 'organization_id');
}

function errorResult(message) {
  return { content: [{ type: 'text', text: message }], isError: true };
}

export function handleRequest(request, handlers = HANDLERS, context = null, tools = TOOLS) {
  if (!request || typeof request !== 'object') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request: expected an object' } };
  }
  const method = request.method ?? '';
  const id = request.id;
  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO
      }
    };
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (typeof method === 'string' && method.startsWith('notifications/')) return null;
  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools } };
  }
  if (method === 'tools/call') {
    const params = request.params ?? {};
    if (!params || typeof params !== 'object') {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: 'invalid params: expected an object' } };
    }
    // Object.hasOwn rejects inherited properties ('constructor',
    // 'toString', 'hasOwnProperty', '__proto__'), which a plain lookup
    // would resolve off Object.prototype — a malicious client could
    // invoke inherited functions instead of getting 'unknown tool'.
    if (typeof params.name !== 'string' || !Object.hasOwn(handlers, params.name)) {
      return { jsonrpc: '2.0', id, result: errorResult(`unknown tool: ${params.name}`) };
    }
    // Enforce the declared inputSchema contract (required params only —
    // the handlers own type coercion and clamping). MCP clients rely on
    // the schema for validation; without this gate the contract is
    // one-sided and a missing required param fails deep inside a handler
    // with a less helpful error.
    const tool = tools.find((t) => t.name === params.name);
    if (params.arguments !== undefined && params.arguments !== null && (typeof params.arguments !== 'object' || Array.isArray(params.arguments))) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: 'invalid params: arguments must be an object' } };
    }
    const args = params.arguments ?? {};
    const missing = requiredArgs(tool).filter((k) => args[k] === undefined);
    if (missing.length) {
      return {
        jsonrpc: '2.0',
        id,
        result: errorResult(`missing required parameter(s): ${missing.join(', ')}`)
      };
    }
    const handler = handlers[params.name];
    try {
      const value = handler(args, context);
      // §2.2: monte_carlo with a request context returns a PROMISE (the
      // cancellable, yielding run). Same response envelope, settled async —
      // serve() tracks the promise so notifications/cancelled can reach it.
      if (value && typeof value.then === 'function') {
        return value.then(
          (payload) => ({ jsonrpc: '2.0', id, result: textResult(payload, { structured: Boolean(tool?.outputSchema) }) }),
          (error) => {
            // Cancellation propagates: serve() owns the "no response" side
            // of the MCP cancellation contract.
            if (error instanceof MonteCarloCancelledError) throw error;
            if (error instanceof DomainError) {
              return { jsonrpc: '2.0', id, result: errorResult(error.message) };
            }
            console.error(`pocketpmo-mcp: internal error in tool '${params.name}':`, error);
            return { jsonrpc: '2.0', id, result: errorResult('internal tool error; see server logs') };
          }
        );
      }
      return { jsonrpc: '2.0', id, result: textResult(value, { structured: Boolean(tool?.outputSchema) }) };
    } catch (error) {
      // §8.2: expected domain errors keep their safe operator-facing
      // messages; anything else is an internal bug — full detail to stderr
      // (the MCP log channel, never the protocol channel), generic message
      // in-band so paths/internals cannot leak to clients.
      if (error instanceof DomainError) {
        return { jsonrpc: '2.0', id, result: errorResult(error.message) };
      }
      console.error(`pocketpmo-mcp: internal error in tool '${params.name}':`, error);
      return { jsonrpc: '2.0', id, result: errorResult('internal tool error; see server logs') };
    }
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } };
}

export function serve({ stdin = process.stdin, stdout = process.stdout, surface = SURFACE } = {}) {
  const rl = createInterface({ input: stdin, terminal: false });
  // Backpressure (review batch 5): when stdout's kernel buffer is full,
  // Response writes are chained so responses stay IN ORDER: the next
  // response is issued only after the previous write's COMPLETION CALLBACK
  // runs. Links resolve on the callback, never on write()'s boolean return
  // — on macOS, pipes are async and `true` does not mean flushed, so a
  // link resolved on the return value would let direct-run process.exit(0)
  // truncate buffered output. Write errors (EPIPE when the client closes
  // the pipe) are delivered TO the callback, consumed there, and the chain
  // continues with later responses; a destroyed stream settles its pending
  // callbacks, so the chain cannot wedge.
  // Set once the line handler exists (below); called as the backlog drains.
  let resumeInput = () => {};
  let tail = Promise.resolve();
  let pending = 0; // admitted responses not yet fully written
  const MAX_PENDING = 1000;
  const writeResponse = (payload) =>
    new Promise((resolve) => {
      try {
        stdout.write(JSON.stringify(payload) + '\n', () => {
          pending--;
          resumeInput(); // replay held lines, then unblock paused input
          resolve();
        });
      } catch {
        pending--; // synchronous write error: fail-soft, keep serving
        resumeInput();
        resolve();
      }
    });
  // A failed async write fires the completion callback AND emits 'error' on
  // the stream (verified: a Writable whose _write fails asynchronously does
  // both). Without a listener, an async EPIPE (client closed the pipe) is
  // an uncaught 'error' event that kills the process. The chain already
  // settles per-link via callbacks — consuming the event here is what keeps
  // the process alive to reach its clean exit. Minimal write-only sinks
  // (only .write — the previous documented contract) have no .on; they
  // forgo the crash guard by construction.
  if (typeof stdout.on === 'function') {
    stdout.on('error', (err) => {
      // stderr is the MCP log channel, never the protocol channel — safe
      // even when stdout is fully broken. EPIPE (client gone) is expected
      // and quiet; anything else (EIO, ENOSPC on a redirected file) means
      // output is being LOST and must be diagnosable, not swallowed — the
      // fail-soft posture is "never crash", not "never tell anyone".
      if (err && err.code !== 'EPIPE') {
        console.error(`pocketpmo-mcp: stdout error: ${err.code ?? ''} ${err.message ?? err}`.trimEnd());
      }
    });
  }
  // Admission control: past MAX_PENDING, PAUSE reading stdin. Backpressure
  // then propagates at the kernel level — the client's pipe buffer fills
  // and ITS writes block — so server memory stays bounded no matter how
  // fast the client pipelines. Requests past the cap are dropped without a
  // response: a pipeliner has already violated the sequential-request
  // convention MCP hosts follow, and a sequential client never reaches
  // this path. Writing a special "overloaded" error inline instead would
  // jump the queue — chained responses are issued from microtasks, so an
  // inline stdout.write overtakes responses to requests the server
  // received EARLIER (cubic round 2 verified this against the real
  // serve()). Reading resumes when the backlog drains below the cap.
  // `reserved`: the slot was taken when the async call was admitted, so its
  // reply is always written (never dropped by the cap it was admitted under).
  const respond = (id, payload, { reserved = false } = {}) => {
    if (!reserved) {
      if (pending >= MAX_PENDING) {
        rl.pause();
        return;
      }
      pending++;
    }
    tail = tail.then(() => writeResponse(payload));
  };
  // §4.2: input-line cap, read dynamically (env-tunable per use — the same
  // discipline as the cache caps). readline has already buffered the line
  // by the time this fires, but the cap keeps parse + dispatch from EVER
  // seeing oversized input: the expensive part (JSON.parse of an arbitrary
  // blob) is what gets refused.
  const DEFAULT_MAX_MESSAGE_BYTES = 1024 * 1024;
  const maxMessageBytes = () => {
    const raw = Number(process.env.PMO_MAX_MESSAGE_BYTES);
    return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : DEFAULT_MAX_MESSAGE_BYTES;
  };
  // §2.2: in-flight cancellable calculations, keyed by request id.
  // notifications/cancelled aborts the matching entry; the concurrency cap
  // bounds how many Monte Carlo runs can be live at once (a pipelining
  // client stacking dozens of 20k-iteration runs would otherwise queue
  // minutes of work with no bound).
  const inflight = new Map();
  const entryFor = (id) => (id !== undefined && id !== null ? inflight.get(id) : null);
  // Tracked async dispatch promises: the shutdown drain must wait for them,
  // or a direct-run exit truncates every in-flight monte carlo result (bot
  // sweep round 1, cubic P1 — same failure class as the batch-5 exit bug).
  const asyncSettlers = new Set();

  // Lines read while the output backlog is full are HELD, in order, and
  // replayed as it drains: rl.pause() does not stop lines already buffered
  // in the current chunk, and a held request must still run and be answered.
  // Cancellations are the exception: they never wait behind the queue (a
  // buffered abort must reach an in-flight calculation now, not after the
  // drain), and a held request they target is dropped, not replayed.
  const held = [];
  let heldWaiters = [];
  // A cancellation is a NOTIFICATION: jsonrpc 2.0, method
  // notifications/cancelled, and NO id field (an envelope with an id is not
  // a notification and must not drop held requests or skip a response).
  const isCancellationNotification = (request) =>
    Boolean(request) &&
    typeof request === 'object' &&
    request.jsonrpc === '2.0' &&
    request.method === 'notifications/cancelled' &&
    request.id === undefined;
  const abortRequest = (request) => {
    const rid = request.params?.requestId;
    const entry = entryFor(rid);
    if (entry && !entry.settled) entry.controller.abort();
    if (rid === undefined || rid === null) return;
    for (let i = 0; i < held.length; i++) {
      // Same byte cap as onLine: an oversized held line is refused on replay
      // and must never reach JSON.parse here either.
      if (Buffer.byteLength(held[i]) > maxMessageBytes()) continue;
      let queued;
      try {
        queued = JSON.parse(held[i]);
      } catch {
        continue;
      }
      if (queued && typeof queued === 'object' && queued.id === rid) {
        held.splice(i, 1);
        break;
      }
    }
  };
  const cancellationFromLine = (line) => {
    const trimmed = line.trim();
    // Oversized lines are never parsed (onLine rejects them), so they cannot
    // be cancellations — same byte cap as onLine, measured untrimmed.
    if (!trimmed || trimmed.charCodeAt(0) !== 123 || Buffer.byteLength(line) > maxMessageBytes()) return null;
    let request;
    try {
      request = JSON.parse(trimmed);
    } catch {
      return null;
    }
    return isCancellationNotification(request) ? request : null;
  };
  const drainHeld = () => {
    while (held.length && pending < MAX_PENDING) onLine(held.shift());
    if (!held.length) heldWaiters.splice(0).forEach((resolve) => resolve());
  };
  resumeInput = () => {
    drainHeld();
    if (!held.length && pending < MAX_PENDING && !inputClosed) rl.resume();
  };
  rl.on('line', (line) => {
    if (held.length) {
      const cancellation = cancellationFromLine(line);
      if (cancellation) {
        abortRequest(cancellation);
        return;
      }
      held.push(line); // keep arrival order behind the lines already held
      return;
    }
    onLine(line);
  });
  const onLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const limit = maxMessageBytes();
    // Measure the UNTRIMMED line (bot sweep round 1, both reviewers): trim()
    // strips unbounded whitespace, so a whitespace-padded oversized line
    // would sail past the cap and still reach JSON.parse.
    if (Buffer.byteLength(line) > limit) {
      // id null: the line is deliberately not parsed, so the request id is
      // unknowable (JSON-RPC allows id null for undetectable ids).
      respond(null, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: `invalid request: line exceeds ${limit} bytes (PMO_MAX_MESSAGE_BYTES)` }
      });
      return;
    }
    let request;
    try {
      request = JSON.parse(trimmed);
    } catch (error) {
      respond(null, { jsonrpc: '2.0', id: null, error: { code: -32700, message: `parse error: ${error.message}` } });
      return;
    }
    // §2.2: cancellation rides a NOTIFICATION, so it must be intercepted
    // before the generic notifications/ suppression in handleRequest.
    if (isCancellationNotification(request)) {
      abortRequest(request);
      return;
    }
    // §2.2: concurrency cap — a monte_carlo call beyond the cap gets a
    // PREDICTABLE in-band rejection instead of silently queueing minutes
    // of work behind the runs already live.
    // Non-object guard FIRST (bot sweep round 1, both reviewers): a valid
    // JSON `null` parsed cleanly and crashed the dereference below before
    // handleRequest's own invalid-request check could answer it.
    if (!request || typeof request !== 'object') {
      respond(null, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request: expected an object' } });
      return;
    }
    // Enforce MAX_PENDING before dispatching. A tools/call is HELD and
    // replayed once the backlog drains: a tool call always gets its reply
    // (as async calls did before this guard). Other requests past the cap
    // are dropped, per the admission policy at `respond` below.
    if (!(typeof request.method === 'string' && request.method.startsWith('notifications/')) && pending >= MAX_PENDING) {
      if (request.method === 'tools/call') held.push(line);
      rl.pause();
      return;
    }
    const isMonteCarlo =
      request.method === 'tools/call' &&
      request.params?.name === 'monte_carlo';
    if (isMonteCarlo && inflight.size >= maxConcurrent()) {
      respond(request.id, {
        jsonrpc: '2.0',
        id: request.id,
        result: errorResult(
          `server busy: ${inflight.size} monte carlo calculation(s) in flight (PMO_MAX_CONCURRENT=${maxConcurrent()}); retry when they complete or cancel one`
        )
      });
      return;
    }
    // §2.2: per-request context for monte_carlo — abort signal (wired to
    // notifications/cancelled via the inflight map) and the progress
    // notification emitter. Progress notifications join the SAME ordered
    // write chain as responses (an inline stdout.write would overtake
    // earlier responses — batch-6 round-sweep lesson) and are DROPPED
    // under admission pressure: they are expendable, responses are not.
    // Id-less (notification-style) monte carlo calls get a SYNTHETIC KEY
    // OBJECT: Map keys by identity, and a plain object is unreachable from
    // JSON-parsed request ids — a crafted `"#anon-1"` string id can never
    // collide with, overwrite, or cancel a run it does not own (bot sweep
    // round 2, cubic P1: the first draft reused a string key).
    let context = null;
    let inflightKey = null;
    if (isMonteCarlo) {
      inflightKey =
        request.id !== undefined && request.id !== null
          ? request.id
          : { synthetic: 'anon-monte-carlo' };
      const controller = new AbortController();
      const progressToken = request.params?._meta?.progressToken;
      context = {
        signal: controller.signal,
        progressToken,
        emitProgress: (progress, total) => {
          if (pending >= MAX_PENDING) return;
          pending++;
          tail = tail.then(() =>
            writeResponse({
              jsonrpc: '2.0',
              method: 'notifications/progress',
              params: { progressToken, progress, total }
            })
          );
        }
      };
      inflight.set(inflightKey, { controller, settled: false });
    }
    const releaseInflight = () => {
      if (inflightKey !== null && inflight.has(inflightKey)) {
        const entry = inflight.get(inflightKey);
        entry.settled = true;
        inflight.delete(inflightKey);
      }
    };
    const response = handleRequest(request, surface.handlers, context, surface.tools);
    if (response && typeof response.then === 'function') {
      const rid = request.id;
      // Reserve the reply's output slot now (CodeRabbit round 1): an admitted
      // async call (monte carlo or a hosted bridge call) always gets its reply.
      pending++;
      // A held call replayed during the close drain can lift pending to the cap
      // AFTER readline closed; pause() on a closed Interface throws.
      if (pending >= MAX_PENDING && !inputClosed) rl.pause();
      const tracked = response.then(
        (res) => {
          releaseInflight();
          respond(rid, res, { reserved: true });
        },
        (error) => {
          releaseInflight();
          // MCP cancellation contract: the receiver SHOULD NOT send a
          // response for a cancelled request — the client asked to stop.
          if (error instanceof MonteCarloCancelledError) {
            // No reply: hand the reserved slot back.
            pending--;
            resumeInput();
            return;
          }
          console.error(`pocketpmo-mcp: internal error in tool '${request.params?.name}':`, error);
          respond(rid, {
            jsonrpc: '2.0',
            id: rid,
            result: errorResult('internal tool error; see server logs')
          }, { reserved: true });
        }
      );
      // Remove-after-settle keeps the set bounded on a long-lived server;
      // the allSettled snapshot at close time only needs UNSETTLED entries.
      const trackedFinal = tracked.finally(() => {
        asyncSettlers.delete(trackedFinal);
      });
      asyncSettlers.add(trackedFinal);
      return;
    }
    // Sync-settled tracked requests (e.g. monte_carlo on a missing project
    // throws a DomainError that handleRequest converts in-band) MUST
    // release their slot here — otherwise two bad calls exhaust the
    // concurrency cap for the server's lifetime (bot sweep round 1, both
    // reviewers).
    releaseInflight();
    if (response === null) return;
    respond(response.id, response);
  };
  // HandleRequest is synchronous, but responses queue in the chain while
  // stdout applies backpressure — the direct-run exit path must await it.
  // inputClosed gates rl.resume(): resume() on a closed Interface throws
  // ERR_USE_AFTER_CLOSE (a capped-then-closed client fires write callbacks
  // after close), which would crash via the very callbacks meant to keep
  // the process alive.
  let inputClosed = false;
  rl.on('close', () => {
    inputClosed = true;
    // Async monte carlo dispatches settle AFTER the sync tail has drained:
    // the exit path must wait for those settlers, then for the responses
    // they enqueue, or a direct-run exit truncates every in-flight result
    // (bot sweep round 1, cubic P1 — same failure class as the batch-5
    // exit-truncation bug this await originally fixed).
    // Held lines were read before close: run them before exiting.
    (held.length ? new Promise((resolve) => heldWaiters.push(resolve)) : Promise.resolve())
      .then(() => tail.catch(() => {}))
      .then(() => Promise.allSettled([...asyncSettlers]))
      .then(() => tail.catch(() => {}))
      .then(() => rl.emit('drained'));
  });
  return rl;
}

const isDirectRun =
  process.argv[1] && (process.argv[1].endsWith('server.js') || process.argv[1].endsWith('pocketpmo-mcp'));

if (isDirectRun) {
  // Only when no key was given: a set but unusable key is already reported by buildToolSurface.
  if (SURFACE.mode === 'legacy' && !String(process.env.PPMO_API_KEY ?? '').trim()) {
    console.error(
      "pocketpmo-mcp: no PPMO_API_KEY, so PERT, CPM, EVM and risk scoring use the deprecated local calculators. Version 2.0 runs them on PocketPMO's hosted service (paid plans)."
    );
  }
  const rl = serve();
  // Keep the process alive on stdio; exit only after every queued response
  // has actually been written (process.exit here would truncate whatever is
  // still waiting for drain — 10k pings into an unread pipe lost ~83% of
  // responses before this await).
  process.stdin.on('end', () => {
    rl.on('drained', () => process.exit(0));
  });
}
