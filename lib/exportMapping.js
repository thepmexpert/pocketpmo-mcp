/**
 * PocketPMO project export (JSON file) -> contract 1.4.0 compute inputs.
 *
 * The stdio bridge reads export files locally and sends their data inline to
 * PocketPMO's hosted compute tools. This module only reshapes data; it does
 * no project maths. Anything it cannot send faithfully is refused or
 * reported in `issues`, never guessed.
 *
 * Contract ids must match ^[A-Za-z0-9][A-Za-z0-9._:-]*$ (max 64). Export ids
 * are free-form, so ids that do not fit are replaced on the wire by stable
 * aliases (`id-1`, `id-2`, ...) and translated back in the result.
 */
import { dependencyTypeIssues, effectivePertTriple, ledgerActuals, validPertOrdering } from './calculators.js';
import { issueCode } from './issueCodes.js';

const WIRE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export class MappingError extends Error {}

function predecessorIds(activity) {
  const preds = activity.predecessors;
  if (Array.isArray(preds)) {
    return preds.map((p) => (typeof p === 'string' || typeof p === 'number' ? String(p) : p && p.id != null ? String(p.id) : null)).filter(Boolean);
  }
  if (typeof preds === 'string' && preds.trim()) return preds.split(',').map((s) => s.trim()).filter(Boolean);
  return [];
}

/** Map export ids to wire-safe ids and back. */
export function createIdMap(ids) {
  const toWire = new Map();
  const fromWire = new Map();
  const taken = new Set(ids.map(String).filter((id) => WIRE_ID_RE.test(id)));
  let n = 0;
  for (const raw of ids.map(String)) {
    if (toWire.has(raw)) continue;
    let wire = raw;
    if (!WIRE_ID_RE.test(raw)) {
      do { n += 1; wire = `id-${n}`; } while (taken.has(wire));
      taken.add(wire);
    }
    toWire.set(raw, wire);
    fromWire.set(wire, raw);
  }
  return { wire: (id) => toWire.get(String(id)), local: (id) => fromWire.get(id) ?? id, aliased: n > 0 };
}

function activityNetwork(project) {
  const acts = Array.isArray(project.activities) ? project.activities : [];
  if (!acts.length) throw new MappingError('project has no activities');
  const seen = new Set();
  for (const a of acts) {
    if (a?.id === undefined || a?.id === null || String(a.id) === '') throw new MappingError('every activity needs an id');
    if (seen.has(String(a.id))) throw new MappingError(`duplicate activity id '${String(a.id).slice(0, 64)}'`);
    seen.add(String(a.id));
  }
  const ids = createIdMap(acts.map((a) => a.id));
  // SS/FF/lag declarations are sent as finish-to-start; say so, as the local tools do.
  // Checked on the same normalized ids the mapper sends: a numeric predecessor
  // id with type/lag is reported too, not silently made finish-to-start.
  const issues = dependencyTypeIssues(acts.map((a) => (a && Array.isArray(a.predecessors)
    ? { ...a, predecessors: a.predecessors.map((p) => (p && typeof p === 'object' && typeof p.id === 'number' ? { ...p, id: String(p.id) } : p)) }
    : a)));
  const deps = (a) => predecessorIds(a).filter((p) => {
    if (seen.has(p)) return true;
    issues.push({ ...issueCode('PREDECESSOR_UNKNOWN'), activityId: String(a.id), field: 'predecessors', message: `predecessor '${p.slice(0, 64)}' matches no activity id; left out` });
    return false;
  }).map((p) => ids.wire(p));
  const name = (a) => (typeof a.name === 'string' && a.name.trim() ? a.name.trim().slice(0, 500) : undefined);
  return { acts, ids, issues, deps, name };
}

/** compute_critical_path input from an export. */
export function criticalPathInput(project) {
  const { acts, ids, issues, deps, name } = activityNetwork(project);
  const tasks = acts.map((a) => {
    const d = a.duration;
    if (!(typeof d === 'number' && Number.isFinite(d) && d >= 0)) {
      throw new MappingError(`activity '${String(a.id).slice(0, 64)}' has no usable duration`);
    }
    return { id: ids.wire(a.id), ...(name(a) ? { name: name(a) } : {}), duration_days: d, dependencies: [...new Set(deps(a))] };
  });
  return { input: { tasks }, ids, issues };
}

/** compute_pert input from an export (three-point estimates, or the app's 0.7/1.5 default band). */
export function pertInput(project) {
  const { acts, ids, issues, deps, name } = activityNetwork(project);
  const tasks = acts.map((a) => {
    const { o, m, pe } = effectivePertTriple(a);
    if (!validPertOrdering(o, m, pe)) {
      throw new MappingError(`activity '${String(a.id).slice(0, 64)}' has no valid estimate (optimistic <= most likely <= pessimistic)`);
    }
    return {
      id: ids.wire(a.id),
      ...(name(a) ? { name: name(a) } : {}),
      estimate: { optimistic: o, most_likely: m, pessimistic: pe },
      dependencies: [...new Set(deps(a))],
    };
  });
  return { input: { tasks }, ids, issues };
}

// Decimal text only: Number() also reads hex/octal/binary literals
// ('0x1F' -> 31) and turns [] into 0 and [50] into 50, none of which the
// local evm_metrics (parseFloat for budget) treats as a number.
const DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const decimalNumber = (value) => {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && DECIMAL_RE.test(value)) return Number(value);
  return NaN;
};

// compute_evm takes at most this many expenses (contract EvmExpense list).
export const MAX_HOSTED_EXPENSES = 10000;
// ... and at most this amount per entry (contract EvmExpense.amount).
export const MAX_HOSTED_AMOUNT = 1e15;

// Largest rounding error one combine may introduce. At most
// MAX_HOSTED_EXPENSES combines feed any row, so a row drifts by at most
// 1e-3 in all, well under the cent the totals are reported to.
const MAX_COMBINE_ERROR = 1e-7;
// Past the cap, a row folds into one of the newest this-many chunks of its type.
const FOLD_WINDOW = 64;
// The floating-point error of a + b (Knuth's TwoSum): exactly
// (a + b) - fl(a + b).
function addError(a, b) {
  const s = a + b;
  const bb = s - a;
  return (a - (s - bb)) + (b - bb);
}

/**
 * Counted ledger entries as compute_evm takes them. Entries are combined per
 * date and type (only the totals to the status date matter), which keeps the
 * totals exact; past the contract's cap the oldest dates are merged into the
 * oldest kept date, so the totals still match and the issue says so.
 */
function ledgerForHosted(counted, issues) {
  // A combined row never passes the contract's per-entry amount limit: past
  // it, the date and type start a new row.
  // A combine must also be exact to well under a cent: near 1e15 a float
  // cannot hold cents (9e14 + 0.01 === 9e14), and that cent would be lost.
  const fits = (a, b) => Math.abs(a + b) <= MAX_HOSTED_AMOUNT && Math.abs(addError(a, b)) <= MAX_COMBINE_ERROR;
  const byKey = new Map();
  for (const e of counted) {
    const key = `${e.date}|${e.type}`;
    const list = byKey.get(key) ?? [];
    const last = list[list.length - 1];
    if (last && fits(last.amount, e.amount)) last.amount += e.amount;
    else list.push({ ...e });
    byKey.set(key, list);
  }
  let rows = [...byKey.values()].flat().sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.type < b.type ? -1 : 1));
  if (rows.length > MAX_HOSTED_EXPENSES) {
    // Past the cap, the oldest rows are folded, oldest first, into running
    // chunks per type, each kept within the per-entry amount limit. A chunk
    // takes the date of the newest row in it, so the spend stays on or
    // before the status date and the totals stay exact. Folding stops as
    // soon as the ledger fits.
    // A row goes into the first chunk of its type it fits (first fit), so
    // 6e14 and 4e14 share a chunk even with a 1e15 row between them.
    const out = [];
    const open = { actual: [], committed: [] };
    let folded = 0;
    let lastDate = null;
    for (let i = 0; i < rows.length; i += 1) {
      const e = rows[i];
      if (out.length + (rows.length - i) <= MAX_HOSTED_EXPENSES) {
        out.push(...rows.slice(i));
        break;
      }
      // Search only the newest FOLD_WINDOW chunks, so the cost stays linear
      // in the ledger size however many chunks are open.
      const list = open[e.type];
      let chunk = null;
      for (let k = Math.max(0, list.length - FOLD_WINDOW); k < list.length; k += 1) {
        if (fits(list[k].amount, e.amount)) { chunk = list[k]; break; }
      }
      if (chunk) {
        chunk.amount += e.amount;
        chunk.date = e.date;
        folded += 1;
      } else {
        const fresh = { amount: e.amount, date: e.date, type: e.type };
        open[e.type].push(fresh);
        out.push(fresh);
        // Rows only ever add chunks: once over the cap, no folding can fit.
        if (out.length > MAX_HOSTED_EXPENSES) break;
      }
      lastDate = e.date;
    }
    if (out.length > MAX_HOSTED_EXPENSES) {
      throw new MappingError(`the cost ledger cannot be sent within PocketPMO's limits (${MAX_HOSTED_EXPENSES} entries of at most ${MAX_HOSTED_AMOUNT} each)`);
    }
    rows = out;
    issues.push({ ...issueCode('EXPENSES_TRUNCATED'), field: 'expenses', message: `${folded} ledger entries up to ${lastDate} were combined into later-dated entries (PocketPMO accepts ${MAX_HOSTED_EXPENSES} entries); totals are unchanged` });
  }
  return rows;
}

/** compute_evm input (milestone basis) from an export. */
export function evmInput(project, statusDate) {
  const evm = project.evmData ?? {};
  const rawBudget = evm.projectBudget ?? project.budget;
  // A missing budget is refused; an explicit 0 is a real budget.
  // Only a number or a decimal numeric string (see decimalNumber above).
  const budgetText = typeof rawBudget === 'string' ? rawBudget.trim() : rawBudget;
  const bac = decimalNumber(budgetText);
  if (!Number.isFinite(bac) || bac < 0 || bac > 1e15) throw new MappingError('project has no usable budget (evmData.projectBudget or budget)');
  // Same date precedence as the local evm_metrics tool.
  const start = project.startDate ?? evm.startDate;
  const finish = project.endDate ?? evm.plannedFinishDate;
  if (typeof start !== 'string' || typeof finish !== 'string') throw new MappingError('project needs a start date and a planned finish date');
  const raw = Array.isArray(evm.milestones) ? evm.milestones : [];
  if (!raw.length) throw new MappingError('project has no EVM milestones');
  const milestones = raw.map((m, i) => {
    // Missing costs are refused rather than sent as 0: the hosted EVM would compute from invented data.
    const ok = [0, 0.1, 1].includes(m?.progress)
      && Number.isFinite(m?.percentage) && m.percentage >= 0 && m.percentage <= 100
      && typeof m?.cost === 'number' && Number.isFinite(m.cost) && m.cost >= 0 && m.cost <= 1e15;
    if (!ok) throw new MappingError(`EVM milestone ${i + 1} needs a percentage (0-100), a cost (>= 0) and progress 0, 0.1 or 1`);
    return { percentage: m.percentage, cost: m.cost, progress: m.progress };
  });
  // Stricter than the local evm_metrics (which coerces with Number(), so
  // arrays and booleans count): only a number or a decimal numeric string.
  // Missing keeps the hosted default (50).
  const rawInProgress = evm.inProgressValue;
  const inProgressText = typeof rawInProgress === 'string' ? rawInProgress.trim() : rawInProgress;
  const missing = inProgressText === null || inProgressText === undefined || inProgressText === '';
  if (!missing && typeof inProgressText !== 'number' && typeof inProgressText !== 'string') {
    throw new MappingError('evmData.inProgressValue must be a number from 0 to 100');
  }
  const inProgress = missing ? undefined : decimalNumber(inProgressText);
  if (inProgress !== undefined && !(Number.isFinite(inProgress) && inProgress >= 0 && inProgress <= 100)) {
    throw new MappingError('evmData.inProgressValue must be a number from 0 to 100');
  }
  // Issue #16: the cost ledger goes along so PocketPMO reports recorded
  // spend (burn_rate) beside the derived AC. Same counting rule as the local
  // evm_metrics (ledgerActuals); invalid entries are reported, not sent.
  const ledger = Array.isArray(project.costData?.expenses)
    ? ledgerActuals({ expenses: project.costData.expenses, statusDate })
    : null;
  const expenses = ledger ? ledgerForHosted(ledger.expenses, ledger.issues) : null;
  return {
    input: {
      status_date: statusDate,
      milestone_basis: {
        bac,
        start_date: start.slice(0, 10),
        planned_finish_date: finish.slice(0, 10),
        ...(inProgress !== undefined ? { in_progress_value_pct: inProgress } : {}),
        milestones,
      },
      ...(expenses ? { expenses } : {}),
    },
    issues: ledger ? ledger.issues : [],
  };
}

/** score_risks input from an export; risks off the 1-5 scale are reported, not guessed. */
export function risksInput(project) {
  const raw = Array.isArray(project.risks) ? project.risks : [];
  const scale = (v) => Number.isInteger(v) && v >= 1 && v <= 5;
  const issues = [];
  const seen = new Set();
  const usable = raw.filter((r, i) => {
    if (!(r?.id != null && scale(r.probability) && scale(r.impact))) {
      issues.push({ ...issueCode('RISK_INVALID'), riskId: r?.id != null ? String(r.id).slice(0, 64) : null, index: i, message: 'needs an id and probability and impact on the 1-5 scale; left out' });
      return false;
    }
    if (seen.has(String(r.id))) {
      issues.push({ ...issueCode('RISK_DUPLICATE_ID'), riskId: String(r.id).slice(0, 64), index: i, message: 'duplicates an earlier risk id; left out' });
      return false;
    }
    seen.add(String(r.id));
    return true;
  });
  if (!usable.length) throw new MappingError('project has no risks with probability and impact on the 1-5 scale');
  const ids = createIdMap(usable.map((r) => r.id));
  const risks = usable.map((r) => {
    const title = r.name ?? r.title;
    return {
      id: ids.wire(r.id),
      ...(typeof title === 'string' && title.trim() ? { title: title.trim().slice(0, 500) } : {}),
      probability: r.probability,
      impact: r.impact,
    };
  });
  return { input: { risks }, ids, issues };
}

/** Translate wire ids in a hosted result back to the export's ids. */
export function localizeIds(result, ids) {
  if (!ids?.aliased) return result;
  const out = structuredClone(result);
  for (const key of ['tasks', 'risks']) {
    if (Array.isArray(out[key])) out[key] = out[key].map((x) => (x && typeof x.id === 'string' ? { ...x, id: ids.local(x.id) } : x));
  }
  if (Array.isArray(out.critical_path)) out.critical_path = out.critical_path.map((id) => ids.local(id));
  return out;
}

/** simulate_schedule input from an export (the stdio monte_carlo, hosted). */
// The hosted simulate_schedule accepts 100-50000 iterations and 100 targets.
const HOSTED_MIN_ITERATIONS = 100;
const HOSTED_MAX_ITERATIONS = 50000;
const HOSTED_MAX_TARGETS = 100;

/**
 * simulate_schedule input. The stdio descriptor's limits apply: the default
 * of 2000 iterations, `maxIterations` (PMO_MAX_ITERATIONS) and `maxTargets`
 * (PMO_MAX_TARGETS), within what the hosted service accepts. A value moved to
 * fit is reported in `issues`.
 */
export function simulateInput(project, { iterations, seed, targets, maxIterations = 20000, maxTargets = HOSTED_MAX_TARGETS, defaultIterations = 2000 } = {}) {
  const { input, ids, issues } = pertInput(project);
  const out = { tasks: input.tasks };
  const ceiling = Math.max(HOSTED_MIN_ITERATIONS, Math.min(HOSTED_MAX_ITERATIONS, maxIterations));
  let n = defaultIterations;
  if (iterations !== undefined && iterations !== null) {
    n = Math.floor(Number(iterations));
    if (!Number.isFinite(n)) throw new MappingError("invalid parameter 'iterations': expected a number");
  }
  const fitted = Math.min(ceiling, Math.max(HOSTED_MIN_ITERATIONS, n));
  if (fitted !== n) issues.push({ ...issueCode('ITERATIONS_ADJUSTED'), path: '/iterations', message: `iterations ${n} moved to ${fitted} (allowed ${HOSTED_MIN_ITERATIONS}-${ceiling})` });
  out.iterations = fitted;
  if (seed !== undefined && seed !== null) {
    const n = Number(seed);
    if (!Number.isInteger(n) || n < 0 || n > 4294967295) throw new MappingError("invalid parameter 'seed': expected an integer from 0 to 4294967295");
    out.seed = n;
  }
  if (Array.isArray(targets)) {
    const cap = Math.max(1, Math.min(HOSTED_MAX_TARGETS, maxTargets));
    if (targets.length > cap) issues.push({ ...issueCode('TARGETS_TRUNCATED'), path: '/targets', message: `${targets.length - cap} targets beyond the cap of ${cap} were ignored` });
    const t = targets.slice(0, cap);
    if (!t.every((x) => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 100000)) {
      throw new MappingError("invalid parameter 'targets': expected durations in days from 0 to 100000");
    }
    out.targets_days = t;
  }
  return { input: out, ids, issues };
}

const ERROR_LIMIT = 100000;
const TEXT_LIMIT = 40;
const WEEK_RE = /^[0-9]{4}-W(0[1-9]|[1-4][0-9]|5[0-3])$/;

/** compute_calibration input from an export's calibration trail (newest 500). */
export function calibrationInput(project) {
  const trail = Array.isArray(project.calibrationTrail) ? project.calibrationTrail : [];
  const issues = [];
  const entries = [];
  // Issues name the entry's index in the export's trail, not in the window sent.
  const offset = Math.max(0, trail.length - 500);
  trail.slice(-500).forEach((e, i) => {
    const index = offset + i;
    if (!e || typeof e !== 'object' || typeof e.capturedAt !== 'string' || !e.capturedAt.trim()) {
      issues.push({ ...issueCode('CALIBRATION_ENTRY_INVALID'), index, message: 'calibration entry without capturedAt; left out' });
      return;
    }
    // Every value changed on the way is reported: the hosted engine scores what is sent.
    const errorDays = (field) => {
      const v = e[field];
      if (v === undefined || v === null) return null;
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        issues.push({ ...issueCode('CALIBRATION_FIELD_INVALID'), index, field, message: `${field} is not a number; sent as null` });
        return null;
      }
      if (Math.abs(v) > ERROR_LIMIT) {
        issues.push({ ...issueCode('CALIBRATION_VALUE_CLAMPED'), index, field, message: `${field} ${v} is outside ±${ERROR_LIMIT}; clamped` });
        return Math.max(-ERROR_LIMIT, Math.min(ERROR_LIMIT, v));
      }
      return v;
    };
    // A date or timestamp: trimmed text up to 40 characters; anything else is reported.
    const text = (field, value) => {
      if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) return null;
      if (typeof value !== 'string') {
        issues.push({ ...issueCode('CALIBRATION_FIELD_INVALID'), index, field, message: `${field} is not text; sent as null` });
        return null;
      }
      const t = value.trim();
      if (t.length > TEXT_LIMIT) issues.push({ ...issueCode('CALIBRATION_TEXT_TRUNCATED'), index, field, message: `${field} is longer than ${TEXT_LIMIT} characters; cut` });
      return t.slice(0, TEXT_LIMIT);
    };
    if (e.weekId !== undefined && e.weekId !== null && !(typeof e.weekId === 'string' && WEEK_RE.test(e.weekId))) {
      issues.push({ ...issueCode('CALIBRATION_FIELD_INVALID'), index, field: 'weekId', message: 'weekId is not an ISO week (YYYY-Www); left out' });
    }
    if (e.resolved !== undefined && typeof e.resolved !== 'boolean') {
      issues.push({ ...issueCode('CALIBRATION_FIELD_INVALID'), index, field: 'resolved', message: 'resolved is not true or false; sent as false' });
    }
    let chance = null;
    if (e.chance !== undefined && e.chance !== null) {
      if (typeof e.chance === 'number' && e.chance >= 0 && e.chance <= 1) chance = e.chance;
      else issues.push({ ...issueCode('CALIBRATION_FIELD_INVALID'), index, field: 'chance', message: 'chance is not a number from 0 to 1; sent as null' });
    }
    entries.push({
      ...(typeof e.weekId === 'string' && WEEK_RE.test(e.weekId) ? { week_id: e.weekId } : {}),
      captured_at: text('capturedAt', e.capturedAt),
      resolved: e.resolved === true,
      actual_finish_date: text('actualFinishDate', e.actualFinishDate),
      defendable_date: text('defendableDate', e.defendableDate),
      promised_date: text('promisedDate', e.promisedDate),
      error_days_vs_defendable: errorDays('errorDaysVsDefendable'),
      error_days_vs_promised: errorDays('errorDaysVsPromised'),
      chance,
    });
  });
  if (trail.length > 500) issues.push({ ...issueCode('CALIBRATION_TRAIL_TRUNCATED'), message: `only the newest 500 of ${trail.length} entries were sent` });
  return { input: { trail: entries }, issues };
}

/** Translate wire ids in simulate_schedule criticality back to the export's ids. */
export function localizeCriticality(result, ids) {
  if (!ids?.aliased || !Array.isArray(result.criticality)) return result;
  return { ...result, criticality: result.criticality.map((c) => ({ ...c, id: ids.local(c.id) })) };
}
