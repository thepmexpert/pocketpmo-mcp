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
import { dependencyTypeIssues, effectivePertTriple, validPertOrdering } from './calculators.js';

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
  const issues = dependencyTypeIssues(acts);
  const deps = (a) => predecessorIds(a).filter((p) => {
    if (seen.has(p)) return true;
    issues.push({ activityId: String(a.id), field: 'predecessors', message: `predecessor '${p.slice(0, 64)}' matches no activity id; left out` });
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

/** compute_evm input (milestone basis) from an export. */
export function evmInput(project, statusDate) {
  const evm = project.evmData ?? {};
  const rawBudget = evm.projectBudget ?? project.budget;
  // A missing budget is refused; an explicit 0 is a real budget.
  const bac = rawBudget === null || rawBudget === undefined || rawBudget === '' ? NaN : Number(rawBudget);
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
  // Same coercion as the local evm_metrics (numeric strings count); missing keeps the hosted default (50).
  const rawInProgress = evm.inProgressValue;
  const inProgress = rawInProgress === null || rawInProgress === undefined || rawInProgress === '' ? undefined : Number(rawInProgress);
  if (inProgress !== undefined && !(Number.isFinite(inProgress) && inProgress >= 0 && inProgress <= 100)) {
    throw new MappingError('evmData.inProgressValue must be a number from 0 to 100');
  }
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
    },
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
      issues.push({ riskId: r?.id != null ? String(r.id).slice(0, 64) : null, index: i, message: 'needs an id and probability and impact on the 1-5 scale; left out' });
      return false;
    }
    if (seen.has(String(r.id))) {
      issues.push({ riskId: String(r.id).slice(0, 64), index: i, message: 'duplicates an earlier risk id; left out' });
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
export function simulateInput(project, { iterations, seed, targets } = {}) {
  const { input, ids, issues } = pertInput(project);
  const out = { tasks: input.tasks };
  if (iterations !== undefined) {
    const n = Math.floor(Number(iterations));
    if (!Number.isFinite(n)) throw new MappingError("invalid parameter 'iterations': expected a number");
    out.iterations = Math.min(50000, Math.max(100, n));
  }
  if (seed !== undefined && seed !== null) {
    const n = Number(seed);
    if (!Number.isInteger(n) || n < 0 || n > 4294967295) throw new MappingError("invalid parameter 'seed': expected an integer from 0 to 4294967295");
    out.seed = n;
  }
  if (Array.isArray(targets)) {
    const t = targets.slice(0, 100);
    if (!t.every((x) => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 100000)) {
      throw new MappingError("invalid parameter 'targets': expected durations in days from 0 to 100000");
    }
    out.targets_days = t;
  }
  return { input: out, ids, issues };
}

const dateOrNull = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 40) : null);
const numOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(-100000, Math.min(100000, v)) : null);

/** compute_calibration input from an export's calibration trail (newest 500). */
export function calibrationInput(project) {
  const trail = Array.isArray(project.calibrationTrail) ? project.calibrationTrail : [];
  const issues = [];
  const entries = [];
  trail.slice(-500).forEach((e, i) => {
    if (!e || typeof e !== 'object' || typeof e.capturedAt !== 'string' || !e.capturedAt.trim()) {
      issues.push({ index: i, message: 'calibration entry without capturedAt; left out' });
      return;
    }
    entries.push({
      ...(typeof e.weekId === 'string' && /^[0-9]{4}-W(0[1-9]|[1-4][0-9]|5[0-3])$/.test(e.weekId) ? { week_id: e.weekId } : {}),
      captured_at: e.capturedAt.trim().slice(0, 40),
      resolved: e.resolved === true,
      actual_finish_date: dateOrNull(e.actualFinishDate),
      defendable_date: dateOrNull(e.defendableDate),
      promised_date: dateOrNull(e.promisedDate),
      error_days_vs_defendable: numOrNull(e.errorDaysVsDefendable),
      error_days_vs_promised: numOrNull(e.errorDaysVsPromised),
      chance: typeof e.chance === 'number' && e.chance >= 0 && e.chance <= 1 ? e.chance : null,
    });
  });
  if (trail.length > 500) issues.push({ message: `only the newest 500 of ${trail.length} entries were sent` });
  return { input: { trail: entries }, issues };
}

/** Translate wire ids in simulate_schedule criticality back to the export's ids. */
export function localizeCriticality(result, ids) {
  if (!ids?.aliased || !Array.isArray(result.criticality)) return result;
  return { ...result, criticality: result.criticality.map((c) => ({ ...c, id: ids.local(c.id) })) };
}
