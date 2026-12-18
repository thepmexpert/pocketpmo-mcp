/**
 * Stable, machine-readable codes for every entry in an `issues[]` array
 * (issue #17). Each issue object carries `code` and `severity` alongside its
 * existing fields (`activityId`, `field`, `message`, `received`, ...), so a
 * client can dispatch on the code and filter on the severity without parsing
 * the message. Messages stay human-readable and may change; codes do not:
 * renaming or removing one is a breaking change, adding one is not.
 *
 * Severity:
 *   error    the named item is left out or its result is not usable
 *            (an unscheduled cycle member, NaN statistics, a dropped risk)
 *   warning  the input was repaired and the result uses the repaired value
 *            (a fallback, a clamp, a sort, an ignored reference)
 *   info     an adjustment within documented limits
 *
 * Contract: issues never fail a call. A tool always answers with its result
 * and every issue it found (warn and continue); clients that want a hard stop
 * decide it from `severity` themselves.
 */

export const ISSUE_SEVERITIES = Object.freeze(['error', 'warning', 'info']);

const code = (severity, summary) => Object.freeze({ severity, summary });

export const ISSUE_CODES = Object.freeze({
  // Activities and the dependency graph
  ACTIVITIES_EMPTY: code('error', 'No activities to analyse.'),
  ACTIVITY_ID_MISSING: code('error', 'An activity has no id; it is left out.'),
  DUPLICATE_ACTIVITY_ID: code('error', 'Two activities share an id; references to it are ambiguous.'),
  DEPENDENCY_CYCLE: code('error', 'Activities depend on each other in a loop; they cannot be scheduled.'),
  PREDECESSOR_UNKNOWN: code('warning', 'A predecessor reference matches no activity; it is ignored.'),
  DEPENDENCY_TYPE_UNSUPPORTED: code('warning', 'A dependency declares SS/FF/SF or a lag; it is treated as finish-to-start with zero lag.'),
  DURATION_INVALID: code('warning', 'An activity duration is not a positive finite number; a fallback is used.'),

  // Estimates and distributions
  ESTIMATES_INVALID: code('error', 'Three-point estimates are missing or invalid; the activity has no PERT statistics.'),
  ESTIMATES_OUT_OF_ORDER: code('warning', 'Estimates violate optimistic <= most likely <= pessimistic; they are sorted.'),
  ACTIVITY_EXCLUDED_FROM_ROLLUP: code('error', 'An activity has no finite statistics and is left out of the roll-up.'),
  DISTRIBUTION_NOT_OBJECT: code('warning', 'A distribution is not an object; the default distribution is used.'),
  DISTRIBUTION_TYPE_UNKNOWN: code('warning', 'A distribution type is not recognised; triangular is used.'),
  DISTRIBUTION_PARAM_INVALID: code('warning', 'A distribution parameter is not usable; it is replaced or clamped.'),
  DISTRIBUTION_MEAN_IGNORED: code('warning', 'A triangular distribution states a mean that disagrees with its triple; the mean is ignored.'),
  DISTRIBUTION_KEY_UNKNOWN: code('warning', 'A distribution names no known activity; it is ignored.'),

  // Earned value
  BUDGET_INVALID: code('warning', 'The budget is not a usable number; 0 is used.'),
  IN_PROGRESS_VALUE_INVALID: code('warning', 'The in-progress value is out of range or not a number; it is clamped or defaulted.'),
  MILESTONE_INVALID: code('warning', 'A milestone percentage or cost is not usable; it is clamped.'),
  MILESTONE_PROGRESS_UNKNOWN: code('warning', 'A milestone progress value is not recognised; the milestone earns nothing.'),
  MILESTONE_PERCENT_OVER_100: code('warning', 'Milestone percentages total more than 100; earned value may exceed BAC.'),
  DATE_INVALID: code('warning', 'A date is not a valid YYYY-MM-DD date or timezone-qualified timestamp; it is not used.'),
  DATES_MISSING: code('warning', 'The start or finish date is missing; the timeline percentage is 0.'),
  DATE_RANGE_INVALID: code('warning', 'The finish date is not after the start date; the timeline percentage is 0.'),
  EXPENSE_INVALID: code('error', 'A cost ledger expense has no valid date, amount or type; it is left out of ledger spend.'),
  EXPENSES_TRUNCATED: code('warning', 'The cost ledger has more entries than PocketPMO accepts; the oldest were combined.'),

  // Requests mapped for PocketPMO's hosted tools
  RISK_INVALID: code('error', 'A risk needs an id, probability and impact on the 1-5 scale; it is left out.'),
  RISK_DUPLICATE_ID: code('error', 'A risk repeats an earlier risk id; it is left out.'),
  ITERATIONS_ADJUSTED: code('info', 'The iteration count was moved into the allowed range.'),
  TARGETS_TRUNCATED: code('warning', 'Targets beyond the cap were ignored.'),
  CALIBRATION_ENTRY_INVALID: code('error', 'A calibration entry is unusable; it is left out.'),
  CALIBRATION_FIELD_INVALID: code('warning', 'A calibration field is not usable; it is sent as null or a default.'),
  CALIBRATION_VALUE_CLAMPED: code('warning', 'A calibration value is outside the allowed range; it is clamped.'),
  CALIBRATION_TEXT_TRUNCATED: code('warning', 'A calibration text field is too long; it is cut.'),
  CALIBRATION_TRAIL_TRUNCATED: code('warning', 'Only the newest calibration entries were sent.')
});

/**
 * The `code` and `severity` of an issue, to spread into the issue object:
 * `issues.push({ ...issueCode('DEPENDENCY_CYCLE'), field, message })`.
 * An unknown code is a programming error and throws.
 */
export function issueCode(name) {
  const entry = typeof name === 'string' && Object.hasOwn(ISSUE_CODES, name) ? ISSUE_CODES[name] : undefined;
  if (!entry) throw new Error(`pocketpmo-mcp bug: issue code ${name} is not in lib/issueCodes.js`);
  return { code: name, severity: entry.severity };
}

/** JSON Schema for one issue object, as the tools' outputSchemas use it. */
export const ISSUE_SCHEMA = Object.freeze({
  type: 'object',
  required: ['code', 'severity', 'message'],
  properties: {
    code: { type: 'string', enum: Object.keys(ISSUE_CODES) },
    severity: { type: 'string', enum: [...ISSUE_SEVERITIES] },
    message: { type: 'string' },
    activityId: {},
    riskId: {},
    expenseId: {},
    field: { type: 'string' },
    path: { type: 'string' },
    index: { type: 'integer' },
    received: {}
  }
});
