/**
 * outputSchema for every tool this server lists (issue #17). With an
 * outputSchema, a tool result also carries `structuredContent` (the same
 * payload the text content holds as JSON), so MCP clients can read the
 * result without parsing text.
 *
 * The schemas describe what the handlers return today: the fields every
 * result has are required, the rest are described but optional, and objects
 * stay open (additional properties allowed) so adding a field is not a
 * breaking change. Values copied verbatim from a hand-edited export file
 * (ids, names, owners) are left untyped, and not required: an export may
 * carry only an id or only a name, and a missing one is left out of the JSON. test/output-schemas.test.js runs
 * every tool and checks its result against these.
 */
import { ISSUE_SCHEMA } from './issueCodes.js';

const SCHEMA = 'https://json-schema.org/draft/2020-12/schema';
const num = { type: 'number' };
const numOrNull = { type: ['number', 'null'] };
const str = { type: 'string' };
const bool = { type: 'boolean' };
const any = {};
const readOnly = { const: true };
const issues = { type: 'array', items: { $ref: '#/$defs/Issue' } };
const strings = { type: 'array', items: str };
const loadSkipped = {
  type: 'array',
  items: { type: 'object', required: ['file', 'reason'], properties: { project: any, file: str, reason: str } }
};
// A deprecated local result carries this notice (see LEGACY_NOTICE).
const notice = { type: 'string', description: 'Set when the result comes from the deprecated local calculator.' };

const object = (required, properties) => ({ type: 'object', required, properties });

function tool(required, properties) {
  return { $schema: SCHEMA, ...object(required, properties), $defs: { Issue: ISSUE_SCHEMA } };
}

const pertStats = { expected: numOrNull, variance: numOrNull, stdDev: numOrNull };

const calibrationTrailRow = object(
  ['id', 'name', 'file', 'status', 'resolvedCount', 'openCount', 'excludedCount'],
  {
    id: any,
    name: any,
    file: str,
    status: { enum: ['no_trail', 'insufficient_data', 'ready'] },
    resolvedCount: num,
    openCount: num,
    excludedCount: num
  }
);

const calibrationDiscovery = object(['projects', 'loadSkipped', 'warnings', 'read_only'], {
  projects: { type: 'array', items: calibrationTrailRow },
  loadSkipped,
  warnings: any,
  read_only: readOnly,
  notice
});

const calibrationRecord = object(['status', 'read_only'], {
  id: any,
  name: any,
  status: { enum: ['no_trail', 'insufficient_data', 'ready'] },
  trailSummary: { type: 'object' },
  entryCap: num,
  read_only: readOnly,
  notice
});

/** The local calculators' results (no PPMO_API_KEY). */
export const LOCAL_OUTPUT_SCHEMAS = Object.freeze({
  list_projects: tool(['projects', 'warnings', 'read_only'], {
    projects: {
      type: 'array',
      items: object(['file'], {
        id: any,
        name: any,
        status: any,
        startDate: any,
        endDate: any,
        budget: any,
        activityCount: num,
        riskCount: num,
        milestoneCount: num,
        file: str
      })
    },
    warnings: any,
    read_only: readOnly
  }),

  get_project: tool(['counts', 'read_only'], {
    id: any,
    name: any,
    status: any,
    startDate: any,
    endDate: any,
    budget: any,
    spent: any,
    manager: any,
    counts: object(['activities', 'risks', 'milestones', 'expenses'], {
      activities: num,
      risks: num,
      milestones: num,
      expenses: num
    }),
    read_only: readOnly
  }),

  pert_estimate: tool(['activities', 'rollup', 'issues', 'read_only'], {
    project: any,
    activities: { type: 'array', items: object(['id', 'expected', 'variance', 'stdDev'], { id: any, name: any, ...pertStats }) },
    rollup: object(['expected', 'variance', 'stdDev'], pertStats),
    completionProbability: object(['targetDuration', 'probability'], { targetDuration: numOrNull, probability: numOrNull }),
    issues,
    read_only: readOnly,
    notice
  }),

  critical_path: tool(['activities', 'projectDuration', 'unresolved', 'cycles', 'criticalActivities', 'read_only'], {
    project: any,
    activities: {
      type: 'array',
      items: object(['id', 'es', 'ef', 'ls', 'lf', 'float', 'critical'], {
        id: any,
        name: any,
        duration: num,
        es: numOrNull,
        ef: numOrNull,
        ls: numOrNull,
        lf: numOrNull,
        float: numOrNull,
        critical: bool
      })
    },
    projectDuration: numOrNull,
    unresolved: { type: 'array' },
    cycles: { type: 'array', items: { type: 'array' } },
    criticalActivities: { type: 'array' },
    issues,
    read_only: readOnly,
    notice
  }),

  monte_carlo: tool(['iterations', 'mean', 'stdDev', 'percentiles', 'probabilityByTarget', 'criticalActivityFrequency', 'issues', 'read_only'], {
    project: any,
    iterations: num,
    mean: numOrNull,
    stdDev: numOrNull,
    percentiles: object(['p10', 'p50', 'p90'], { p10: numOrNull, p50: numOrNull, p90: numOrNull }),
    probabilityByTarget: {
      type: 'array',
      items: object(['target', 'probability'], { target: numOrNull, probability: num, issue: str })
    },
    criticalActivityFrequency: { type: 'array', items: object(['id', 'share'], { id: any, share: num }) },
    criticalPathFrequency: { type: 'array', description: 'Deprecated alias of criticalActivityFrequency.' },
    issues,
    read_only: readOnly,
    notice
  }),

  evm_metrics: tool(['budgetAtComplete', 'plannedValue', 'earnedValue', 'actualCost', 'cpi', 'spi', 'eac', 'vac', 'timeline', 'issues', 'read_only'], {
    project: any,
    budgetAtComplete: num,
    plannedValue: num,
    earnedValue: num,
    actualCost: num,
    derivedActualCost: { type: 'number', description: 'The same derived AC as actualCost, named for what it is (issue #16).' },
    cpi: num,
    spi: num,
    eac: numOrNull,
    vac: numOrNull,
    timeline: object(['projectDurationDays', 'elapsedDays', 'actualTimePercentage'], {
      projectDurationDays: numOrNull,
      elapsedDays: numOrNull,
      actualTimePercentage: numOrNull
    }),
    ledger: object(['actualCostFromLedger', 'committedCostFromLedger', 'expensesCounted', 'expensesAfterStatusDate'], {
      actualCostFromLedger: num,
      committedCostFromLedger: num,
      expensesCounted: num,
      expensesAfterStatusDate: num
    }),
    issues,
    read_only: readOnly,
    notice
  }),

  portfolio_rollup: tool(['pert', 'evm', 'projects', 'assumptions', 'projectCount', 'warnings', 'loadSkipped', 'read_only'], {
    // null when no project has PERT (or EVM) data: a schedule-only or
    // EVM-only portfolio.
    pert: { type: ['object', 'null'] },
    evm: { type: ['object', 'null'] },
    projects: { type: 'array', items: { type: 'object' } },
    assumptions: strings,
    projectCount: num,
    warnings: any,
    loadSkipped,
    read_only: readOnly,
    notice
  }),

  risk_register: tool(['risks', 'read_only'], {
    project: any,
    risks: {
      type: 'array',
      items: object(['id', 'name', 'probability', 'impact', 'score'], {
        id: any,
        name: any,
        probability: any,
        impact: any,
        score: numOrNull,
        status: any,
        owner: any,
        mitigation: any
      })
    },
    read_only: readOnly,
    notice
  }),

  calibration_history: {
    $schema: SCHEMA,
    type: 'object',
    description: 'Without projectId: every project\'s trail status. With projectId: that project\'s calibration record.',
    anyOf: [calibrationDiscovery, calibrationRecord],
    $defs: { Issue: ISSUE_SCHEMA }
  }
});

/**
 * Bridge mode (PPMO_API_KEY set): the project tools answer with PocketPMO's
 * hosted result in an envelope. `result` is the named hosted tool's result
 * (its outputSchema is on that tool in tools/list) with task ids mapped back
 * to the export file's ids, so it is described here, not re-validated.
 */
function envelope(hostedTool) {
  return tool(['source', 'result', 'issues', 'read_only'], {
    project: any,
    source: { const: 'pocketpmo' },
    result: {
      type: 'object',
      description: `The result of PocketPMO's ${hostedTool} tool, with task ids mapped back to the export file's ids.`
    },
    issues,
    read_only: readOnly
  });
}

export const BRIDGE_OUTPUT_SCHEMAS = Object.freeze({
  pert_estimate: envelope('compute_pert'),
  critical_path: envelope('compute_critical_path'),
  evm_metrics: envelope('compute_evm'),
  risk_register: envelope('score_risks'),
  monte_carlo: envelope('simulate_schedule'),
  calibration_history: {
    $schema: SCHEMA,
    type: 'object',
    description: 'Without projectId: every project\'s trail status (local). With projectId: PocketPMO\'s compute_calibration result in an envelope.',
    anyOf: [calibrationDiscovery, (({ $schema, $defs, ...rest }) => rest)(envelope('compute_calibration'))],
    $defs: { Issue: ISSUE_SCHEMA }
  },
  portfolio_rollup: tool(['source', 'pert', 'evm', 'projects', 'projectCount', 'loadSkipped', 'warnings', 'read_only'], {
    source: { const: 'pocketpmo' },
    pert: { type: ['object', 'null'] },
    evm: { type: ['object', 'null'] },
    projects: {
      type: 'array',
      items: object(['project', 'file', 'pert', 'evm'], {
        project: any,
        file: str,
        pert: { type: ['object', 'null'] },
        evm: { type: ['object', 'null'] },
        dependencyWarnings: num,
        issues,
        pertError: str,
        evmError: str,
        pertSkipReason: str,
        evmSkipReason: str
      })
    },
    projectCount: num,
    loadSkipped,
    warnings: any,
    read_only: readOnly
  })
});
