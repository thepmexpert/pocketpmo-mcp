// Zero-dependency validator for the subset of JSON Schema 2020-12 that
// schemas/mcp-contract.schema.json uses, plus the cross-field rules a schema
// cannot express (the "x-semantics" notes in the schema).
//
// Confidentiality: issues carry a JSON Pointer, a rule name and a fixed
// message. They never contain submitted values or unknown property names, so
// a server can return them to the client (and log them) without leaking
// document contents or secrets.

import fs from 'node:fs';

export const SCHEMA = deepFreeze(
  JSON.parse(fs.readFileSync(new URL('./schemas/mcp-contract.schema.json', import.meta.url), 'utf8')),
);
export const TYPE_NAMES = Object.freeze(Object.keys(SCHEMA.$defs));

export const MAX_ISSUES = 100;
/** WbsNode nesting the validator accepts; deeper is a max_depth issue. */
export const MAX_WBS_DEPTH = 64;
const MAX_REF_DEPTH = 256;
export const VALIDATION_RULES = Object.freeze([...SCHEMA.$defs.ValidationIssue.properties.rule.enum]);
const RULES = new Set(VALIDATION_RULES);

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME_RE = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,9})?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/;

const FORMAT_HINT = { date: 'a real calendar date (YYYY-MM-DD)', 'date-time': 'an RFC 3339 timestamp with Z or an offset' };

const patternCache = new Map();
// Patterns come only from the frozen contract schema, never from input.
const compiled = (pattern) => {
  let re = patternCache.get(pattern);
  if (!re) {
    re = new RegExp(pattern, 'u');
    patternCache.set(pattern, re);
  }
  return re;
};

export function isRealDate(value) {
  const m = typeof value === 'string' ? DATE_RE.exec(value) : null;
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 1) return false; // Python's date.fromisoformat has no year 0000
  // setUTCFullYear, not Date.UTC: Date.UTC maps years 0-99 to 1900-1999.
  const t = new Date(0);
  t.setUTCFullYear(y, mo - 1, d);
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

function isDateTime(value) {
  const m = DATE_TIME_RE.exec(value);
  return Boolean(m) && isRealDate(m[1]);
}

function jsonType(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return 'non-finite';
    return Number.isInteger(v) ? 'integer' : 'number';
  }
  return typeof v;
}

const typeMatches = (want, got) => want === got || (want === 'number' && got === 'integer');

const escapePointer = (key) => key.replace(/~/g, '~0').replace(/\//g, '~1');

function report(ctx, path, rule, message) {
  if (!RULES.has(rule)) throw new Error(`contract bug: rule ${rule} is not in ValidationIssue.rule`);
  if (ctx.issues.length >= MAX_ISSUES) {
    ctx.truncated = true;
    return;
  }
  ctx.issues.push({ path, rule, message });
}

const defName = (ref) => ref.slice('#/$defs/'.length);

function check(schema, value, path, ctx) {
  if (ctx.truncated) return;
  if (schema === true) return;
  if (schema === false) {
    report(ctx, path, 'not_allowed', 'must not be present');
    return;
  }

  if (schema.$ref) {
    const name = defName(schema.$ref);
    // Recursive defs (WbsNode.children) are bounded, so a deep chain is a
    // validation issue, never a stack overflow.
    const depth = (ctx.depth ?? 0) + 1;
    const wbsDepth = (ctx.wbsDepth ?? 0) + (name === 'WbsNode' ? 1 : 0);
    if (wbsDepth > MAX_WBS_DEPTH || depth > MAX_REF_DEPTH) {
      report(ctx, path, 'max_depth', `nests deeper than ${wbsDepth > MAX_WBS_DEPTH ? `${MAX_WBS_DEPTH} WBS levels` : `${MAX_REF_DEPTH} levels`}`);
      return;
    }
    const saved = [ctx.depth, ctx.wbsDepth];
    ctx.depth = depth;
    ctx.wbsDepth = wbsDepth;
    const before = ctx.issues.length;
    try {
      check(SCHEMA.$defs[name], value, path, ctx);
    } finally {
      [ctx.depth, ctx.wbsDepth] = saved;
    }
    if (ctx.issues.length === before) ctx.visits.push({ name, value, path });
  }

  if (schema.type !== undefined) {
    const got = jsonType(value);
    const wants = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!wants.some((w) => typeMatches(w, got))) {
      report(ctx, path, 'type', `must be ${wants.join(' or ')}`);
      return;
    }
  }

  if ('const' in schema && value !== schema.const) {
    report(ctx, path, 'const', `must equal ${JSON.stringify(schema.const)}`);
    return;
  }
  if (schema.enum && !schema.enum.includes(value)) {
    report(ctx, path, 'enum', `must be one of: ${schema.enum.join(', ')}`);
    return;
  }

  if (typeof value === 'string') {
    const len = [...value].length;
    if (schema.minLength !== undefined && len < schema.minLength) report(ctx, path, 'minLength', `must be at least ${schema.minLength} characters`);
    if (schema.maxLength !== undefined && len > schema.maxLength) report(ctx, path, 'maxLength', `must be at most ${schema.maxLength} characters`);
    // One issue per string: format is only checked once the pattern holds.
    if (schema.pattern !== undefined && !compiled(schema.pattern).test(value)) {
      report(ctx, path, 'pattern', schema.format ? `must be ${FORMAT_HINT[schema.format]}` : 'does not match the required pattern');
    } else if (schema.format === 'date' && !isRealDate(value)) {
      report(ctx, path, 'format', `must be ${FORMAT_HINT.date}`);
    } else if (schema.format === 'date-time' && !isDateTime(value)) {
      report(ctx, path, 'format', `must be ${FORMAT_HINT['date-time']}`);
    }
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) report(ctx, path, 'minimum', `must be >= ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) report(ctx, path, 'maximum', `must be <= ${schema.maximum}`);
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) report(ctx, path, 'minItems', `must have at least ${schema.minItems} items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      report(ctx, path, 'maxItems', `must have at most ${schema.maxItems} items`);
      return; // do not walk oversized arrays
    }
    if (schema.uniqueItems) {
      const seen = new Set();
      value.forEach((item, i) => {
        const key = typeof item === 'object' && item !== null ? JSON.stringify(item) : `${typeof item}:${item}`;
        if (seen.has(key)) report(ctx, `${path}/${i}`, 'uniqueItems', 'duplicates an earlier item');
        seen.add(key);
      });
    }
    if (schema.items) value.forEach((item, i) => check(schema.items, item, `${path}/${i}`, ctx));
  }

  if (schema.if !== undefined) {
    // Evaluate "if" silently; only the chosen branch reports issues.
    const probe = { issues: [], truncated: false, visits: [] };
    check(schema.if, value, path, probe);
    const branch = probe.issues.length === 0 && !probe.truncated ? schema.then : schema.else;
    if (branch !== undefined) check(branch, value, path, ctx);
  }

  if (jsonType(value) === 'object') {
    const props = schema.properties ?? {};
    for (const req of schema.required ?? []) {
      if (!Object.hasOwn(value, req)) report(ctx, path, 'required', `missing required property "${req}"`);
    }
    const keys = Object.keys(value);
    if (schema.minProperties !== undefined && keys.length < schema.minProperties) {
      report(ctx, path, 'minProperties', `must have at least ${schema.minProperties} properties`);
    }
    for (const key of keys) {
      const child = `${path}/${escapePointer(key)}`;
      if (Object.hasOwn(props, key)) {
        check(props[key], value[key], child, ctx);
        continue;
      }
      if (schema.propertyNames) {
        const before = ctx.issues.length;
        check(schema.propertyNames, key, path, ctx);
        if (ctx.issues.length > before) {
          // Re-label so the message refers to the key, not the value; no key echo.
          ctx.issues.length = before;
          report(ctx, path, 'propertyNames', 'has a property name that is not a valid id');
          continue;
        }
      }
      if (schema.additionalProperties === false) {
        report(ctx, path, 'additionalProperties', 'has a property that is not in the contract');
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        // Map values (e.g. team_rationale): report at the map's path so the
        // submitted key never appears in an issue.
        check(schema.additionalProperties, value[key], path, ctx);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Semantic rules (run only when the structure is valid)
// ---------------------------------------------------------------------------

const ORDERED_PERCENTILES = [10, 50, 80, 90];


const riskLevel = (score) => (score >= 16 ? 'critical' : score >= 10 ? 'high' : score >= 6 ? 'medium' : 'low');

/** score = probability x impact, level from the score, highest score first (ties allowed). Returns the level tally. */
function scoredRisks(risks, basePath, ctx) {
  const levels = { critical: 0, high: 0, medium: 0, low: 0 };
  risks.forEach((risk, i) => {
    const score = risk.probability * risk.impact;
    if (risk.score !== score) report(ctx, `${basePath}/${i}/score`, 'const', 'must equal probability x impact');
    const level = riskLevel(score);
    if (risk.level !== level) report(ctx, `${basePath}/${i}/level`, 'const', 'must match the score (critical >= 16, high >= 10, medium >= 6, else low)');
    // Counts describe the rows as listed: tally each row's own level.
    if (Object.hasOwn(levels, risk.level)) levels[risk.level] += 1;
    if (i > 0 && risk.score > risks[i - 1].score) report(ctx, `${basePath}/${i}/score`, 'sort_order', 'risks must be listed highest score first');
  });
  return levels;
}

function uniqueIds(items, basePath, ctx, field = 'id') {
  const seen = new Set();
  items.forEach((item, i) => {
    if (seen.has(item[field])) report(ctx, `${basePath}/${i}/${field}`, 'unique_id', 'duplicates an earlier id');
    seen.add(item[field]);
  });
}

// A task list: ids unique, every dependency names a task in the same list.
function taskSet(tasks, basePath, ctx) {
  uniqueIds(tasks, basePath, ctx);
  const ids = new Set(tasks.map((t) => t.id));
  tasks.forEach((t, i) => t.dependencies.forEach((dep, j) => {
    if (!ids.has(dep)) report(ctx, `${basePath}/${i}/dependencies/${j}`, 'unknown_reference', 'is not a task id in this list');
  }));
}

// Tasks inline or from a stored verification (1.4.0): exactly one source.
function taskSource(x, path, ctx, { calendar = false } = {}) {
  if (x.tasks === undefined && x.verification_id === undefined) {
    report(ctx, path, 'required', 'requires one of tasks or verification_id');
    return;
  }
  if (x.tasks !== undefined && x.verification_id !== undefined) {
    report(ctx, `${path}/verification_id`, 'not_allowed', 'must be omitted when tasks is given');
    return;
  }
  if (x.tasks !== undefined) {
    taskSet(x.tasks, `${path}/tasks`, ctx);
    if (calendar && x.calendar === undefined) report(ctx, path, 'required', 'missing required property "calendar"');
  }
}

// Optional fields that only make sense together with another field.
function onlyWith(x, path, ctx, field, other, message) {
  if (x[field] !== undefined && x[other] === undefined) report(ctx, `${path}/${field}`, 'not_allowed', message);
}

function checkResult(r, path, ctx) {
  const p = { 10: r.p10, 50: r.p50, 80: r.p80, 90: r.p90 };
  for (let i = 1; i < ORDERED_PERCENTILES.length; i += 1) {
    const lo = ORDERED_PERCENTILES[i - 1];
    const hi = ORDERED_PERCENTILES[i];
    if (p[hi] < p[lo]) report(ctx, `${path}/p${hi}`, 'percentile_order', `p${hi} must not be earlier than p${lo}`);
  }

  const seenPct = new Map();
  r.confidence_intervals.forEach((ci, i) => {
    if (seenPct.has(ci.percentile)) {
      report(ctx, `${path}/confidence_intervals/${i}/percentile`, 'unique_percentile', 'duplicates an earlier percentile');
      return;
    }
    seenPct.set(ci.percentile, i);
    if (p[ci.percentile] !== undefined && p[ci.percentile] !== ci.date) {
      report(ctx, `${path}/confidence_intervals/${i}/date`, 'percentile_mismatch', `must equal p${ci.percentile}`);
    }
  });
  if (ORDERED_PERCENTILES.some((pct) => !seenPct.has(pct))) {
    report(ctx, `${path}/confidence_intervals`, 'percentile_missing', 'must include percentiles 10, 50, 80 and 90');
  }
  // Extra percentiles must keep dates non-decreasing. Pairs of standard
  // percentiles are already covered by the p-field order check above.
  const sorted = [...seenPct.entries()].sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < sorted.length; i += 1) {
    const [loPct, loIdx] = sorted[i - 1];
    const [hiPct, hiIdx] = sorted[i];
    if (ORDERED_PERCENTILES.includes(loPct) && ORDERED_PERCENTILES.includes(hiPct)) continue;
    if (r.confidence_intervals[hiIdx].date < r.confidence_intervals[loIdx].date) {
      report(ctx, `${path}/confidence_intervals/${hiIdx}/date`, 'percentile_order', 'must not be earlier than a lower percentile');
    }
  }

  const total = r.risk_drivers.reduce((s, d) => s + d.variance_contribution_pct, 0);
  if (total > 100 + 1e-9) report(ctx, `${path}/risk_drivers`, 'variance_total', 'variance contributions must sum to 100 or less');

  if (r.target_date_probability !== undefined && r.target_go_live_date === undefined) {
    report(ctx, `${path}/target_date_probability`, 'requires_target', 'requires target_go_live_date');
  }
  if (r.target_date_probability_delta !== undefined && r.target_go_live_date === undefined) {
    report(ctx, `${path}/target_date_probability_delta`, 'requires_target', 'requires target_go_live_date');
  }
  if (Array.isArray(r.tradeoff_options) && r.target_go_live_date === undefined) {
    r.tradeoff_options.forEach((o, i) => {
      if (o.target_date_probability !== undefined) {
        report(ctx, `${path}/tradeoff_options/${i}/target_date_probability`, 'requires_target', 'requires target_go_live_date');
      }
    });
  }
  if (r.is_committed_baseline === false && r.version_number !== undefined) {
    report(ctx, `${path}/version_number`, 'not_allowed', 'must be omitted when is_committed_baseline is false');
  }
}

const SEMANTICS = {
  ThreePointEstimate(e, path, ctx) {
    if (!(e.optimistic <= e.most_likely && e.most_likely <= e.pessimistic)) {
      report(ctx, path, 'estimate_order', 'must satisfy optimistic <= most_likely <= pessimistic');
    }
  },

  ScheduleCalendarConfig(c, path, ctx) {
    if (c.target_go_live_date !== undefined && c.target_go_live_date < c.start_date) {
      report(ctx, `${path}/target_go_live_date`, 'date_order', 'must not be before start_date');
    }
  },

  ProjectArtifactBundle(b, path, ctx) {
    uniqueIds(b.work_packages, `${path}/work_packages`, ctx);
    uniqueIds(b.raid_log, `${path}/raid_log`, ctx);
    uniqueIds(b.estimate_elicitation.assumptions_ledger, `${path}/estimate_elicitation/assumptions_ledger`, ctx);

    const wpIds = new Set(b.work_packages.map((w) => w.id));
    b.work_packages.forEach((w, i) => w.dependencies.forEach((d, j) => {
      if (!wpIds.has(d)) report(ctx, `${path}/work_packages/${i}/dependencies/${j}`, 'unknown_reference', 'is not a work package id in this bundle');
    }));
    b.raid_log.forEach((r, i) => r.related_wp_ids.forEach((d, j) => {
      if (!wpIds.has(d)) report(ctx, `${path}/raid_log/${i}/related_wp_ids/${j}`, 'unknown_reference', 'is not a work package id in this bundle');
    }));
    b.estimate_elicitation.assumptions_ledger.forEach((a, i) => {
      if (a.work_package_id !== undefined && !wpIds.has(a.work_package_id)) {
        report(ctx, `${path}/estimate_elicitation/assumptions_ledger/${i}/work_package_id`, 'unknown_reference', 'is not a work package id in this bundle');
      }
    });
    const rationale = b.estimate_elicitation.team_rationale ?? {};
    if (Object.keys(rationale).some((k) => !wpIds.has(k))) {
      report(ctx, `${path}/estimate_elicitation/team_rationale`, 'unknown_reference', 'has a key that is not a work package id in this bundle');
    }
  },

  Mitigation(m, path, ctx) {
    const riskEffect = m.risk_probability_delta !== undefined || m.impact_days_delta !== undefined;
    const isDefer = m.kind === 'defer_work_package';
    const isAdd = m.kind === 'add_work_package';
    let reportedTarget = false;

    if (isDefer) {
      if (m.work_package_id === undefined) {
        report(ctx, path, 'mitigation_target', 'defer_work_package needs work_package_id');
        reportedTarget = true;
      }
    } else if (isAdd) {
      if (m.added_work_package === undefined) {
        report(ctx, path, 'mitigation_effect', 'add_work_package needs added_work_package');
      }
    } else {
      if (m.estimate_shift === undefined && !riskEffect) {
        report(ctx, path, 'mitigation_effect', 'needs estimate_shift, risk_probability_delta or impact_days_delta');
      }
      if (m.work_package_id === undefined && m.raid_item_id === undefined) {
        report(ctx, path, 'mitigation_target', 'needs work_package_id or raid_item_id');
        reportedTarget = true;
      }
    }

    if (!reportedTarget) {
      if (m.estimate_shift !== undefined && m.work_package_id === undefined) {
        report(ctx, path, 'mitigation_target', 'estimate_shift needs work_package_id');
      } else if (riskEffect && m.raid_item_id === undefined) {
        report(ctx, path, 'mitigation_target', 'risk deltas need raid_item_id');
      }
    }
    if (m.cost_delta !== undefined && m.currency === undefined) {
      report(ctx, path, 'required', 'missing required property "currency"');
    }
  },

  TradeOffOption(o, path, ctx) {
    if (o.p80 < o.p50) report(ctx, `${path}/p80`, 'percentile_order', 'p80 must not be earlier than p50');
    if (o.p90 < o.p80) report(ctx, `${path}/p90`, 'percentile_order', 'p90 must not be earlier than p80');
    if (o.cost_delta !== undefined && o.currency === undefined) {
      report(ctx, path, 'required', 'missing required property "currency"');
    }
  },

  ReverifyWithMitigationsInput(r, path, ctx) {
    uniqueIds(r.mitigations, `${path}/mitigations`, ctx);
  },

  GetProjectLatestInput(g, path, ctx) {
    if (g.project_id === undefined && g.slack_channel_id === undefined) {
      report(ctx, path, 'required', 'requires at least one of project_id or slack_channel_id');
    }
  },

  ProjectSummary(s, path, ctx) {
    if (s.p50 !== undefined && s.p80 !== undefined && s.p80 < s.p50) {
      report(ctx, `${path}/p80`, 'percentile_order', 'p80 must not be earlier than p50');
    }
    if (s.p80 !== undefined && s.p90 !== undefined && s.p90 < s.p80) {
      report(ctx, `${path}/p90`, 'percentile_order', 'p90 must not be earlier than p80');
    } else if (s.p50 !== undefined && s.p90 !== undefined && s.p80 === undefined && s.p90 < s.p50) {
      report(ctx, `${path}/p90`, 'percentile_order', 'p90 must not be earlier than p50');
    }
    if (s.target_date_probability !== undefined && s.target_go_live_date === undefined) {
      report(ctx, `${path}/target_date_probability`, 'requires_target', 'requires target_go_live_date');
    }
  },

  ProjectBaselineSummary(s, path, ctx) {
    if (s.p80 < s.p50) report(ctx, `${path}/p80`, 'percentile_order', 'p80 must not be earlier than p50');
    if (s.p90 < s.p80) report(ctx, `${path}/p90`, 'percentile_order', 'p90 must not be earlier than p80');
  },

  VerificationResult: checkResult,
  ReverifyResult: checkResult,
  StoredVerification: checkResult,

  Capabilities(c, path, ctx) {
    // Capabilities.tools is limited to VerificationToolName by the schema
    // (1.3.0 clients reject unknown names there; newer groups go in tool_groups).
    if ((!c.verification_entitled || c.verifications_remaining === 0) && c.upgrade_url === undefined) {
      report(ctx, `${path}/upgrade_url`, 'requires_upgrade_url', 'is required when verification is not entitled or the quota is used up');
    } else if (c.tool_groups?.compute?.entitled === false && c.upgrade_url === undefined) {
      report(ctx, `${path}/upgrade_url`, 'requires_upgrade_url', 'is required when compute tools are not entitled');
    }
  },

  // ---- 1.4.0 compute tools ----------------------------------------------
  ComputePertInput(x, path, ctx) {
    taskSource(x, path, ctx);
  },

  ComputePertResult(r, path, ctx) {
    if (r.completion_probability !== undefined && r.target_duration_days === undefined) {
      report(ctx, `${path}/completion_probability`, 'requires_target', 'requires target_duration_days');
    }
  },

  ComputeCriticalPathInput(x, path, ctx) {
    taskSource(x, path, ctx);
  },

  EvmMilestoneBasis(b, path, ctx) {
    if (b.planned_finish_date < b.start_date) {
      report(ctx, `${path}/planned_finish_date`, 'date_order', 'must not be before start_date');
    }
  },

  ComputeEvmInput(x, path, ctx) {
    if (x.figures === undefined && x.milestone_basis === undefined) {
      report(ctx, path, 'required', 'requires one of figures or milestone_basis');
    } else if (x.figures !== undefined && x.milestone_basis !== undefined) {
      report(ctx, `${path}/milestone_basis`, 'not_allowed', 'must be omitted when figures is given');
    } else if (x.milestone_basis !== undefined && x.status_date === undefined) {
      report(ctx, path, 'required', 'missing required property "status_date"');
    }
    onlyWith(x, path, ctx, 'expenses', 'milestone_basis', 'is only allowed with milestone_basis');
  },

  ValidatePlanResult(r, path, ctx) {
    if (r.valid !== (r.issues.length === 0)) report(ctx, `${path}/valid`, 'const', 'must be true exactly when issues is empty');
  },

  ScaleTemplateWbsInput(x, path, ctx) {
    if (x.template_id === undefined && x.template_wbs === undefined) {
      report(ctx, path, 'required', 'requires one of template_id or template_wbs');
    } else if (x.template_id !== undefined && x.template_wbs !== undefined) {
      report(ctx, `${path}/template_wbs`, 'not_allowed', 'must be omitted when template_id is given');
    }
  },

  // ---- 1.5.0 project reads ------------------------------------------------
  GetCalibrationResult(r, path, ctx) {
    if (r.series !== undefined && r.status !== 'ready') report(ctx, `${path}/series`, 'not_allowed', 'is only reported when status is ready');
  },

  // ---- 1.6.0 approval-gated writes ----------------------------------------
  RecordProgressInput(x, path, ctx) {
    if (!(x.milestones?.length) && !(x.expenses?.length)) report(ctx, path, 'required', 'requires at least one milestone or expense');
    if (x.milestones) uniqueIds(x.milestones, `${path}/milestones`, ctx, 'milestone_id');
  },

  UpdateRiskInput(x, path, ctx) {
    if (x.status === undefined && x.probability === undefined && x.impact === undefined) {
      report(ctx, path, 'required', 'requires at least one of status, probability or impact');
    }
  },

  WbsLeafEstimate(e, path, ctx) {
    if (!(e.optimistic <= e.most_likely && e.most_likely <= e.pessimistic)) {
      report(ctx, path, 'estimate_order', 'must satisfy optimistic <= most_likely <= pessimistic');
    }
  },

  CommitWhatIfInput(x, path, ctx) {
    uniqueIds(x.patches, `${path}/patches`, ctx, 'wbs_code');
    uniqueIds(x.expected, `${path}/expected`, ctx, 'wbs_code');
    const expected = new Set(x.expected.map((e) => e.wbs_code));
    x.patches.forEach((patch, i) => {
      if (!expected.has(patch.wbs_code)) report(ctx, `${path}/patches/${i}/wbs_code`, 'unknown_reference', 'has no entry in expected');
    });
  },

  SaveStatusReportInput(x, path, ctx) {
    if (x.finish_p50 !== undefined && x.finish_p90 !== undefined && x.finish_p90 < x.finish_p50) {
      report(ctx, `${path}/finish_p90`, 'date_order', 'must not be before finish_p50');
    }
  },

  ChangeReceipt(r, path, ctx) {
    if (r.applied_at !== undefined && r.status !== 'applied') report(ctx, `${path}/applied_at`, 'not_allowed', 'is only reported when status is applied');
    if (r.rejection_reason !== undefined && r.status !== 'rejected') report(ctx, `${path}/rejection_reason`, 'not_allowed', 'is only reported when status is rejected');
  },

  ScoreRisksInput(x, path, ctx) {
    uniqueIds(x.risks, `${path}/risks`, ctx);
  },

  ScoreRisksResult(r, path, ctx) {
    const levels = scoredRisks(r.risks, `${path}/risks`, ctx);
    // Every risk is listed, so the counts must tally with the rows.
    for (const level of Object.keys(levels)) {
      if (r.counts[level] !== levels[level]) report(ctx, `${path}/counts/${level}`, 'const', `must equal the number of ${level} risks listed (${levels[level]})`);
    }
  },

  GetRiskRegisterResult(r, path, ctx) {
    // A page: the counts cover every risk, so only the rows are checked.
    scoredRisks(r.risks, `${path}/risks`, ctx);
  },

  ChanceOfDateResult(r, path, ctx) {
    if (r.date_passed && r.chance_pct !== null) report(ctx, `${path}/chance_pct`, 'const', 'must be null when date_passed is true');
    if (!r.date_passed && r.chance_pct === null) report(ctx, `${path}/chance_pct`, 'type', 'must be a number when the date has not passed');
  },

  SimulateScheduleInput(x, path, ctx) {
    taskSource(x, path, ctx);
  },

  DurationPercentiles(p, path, ctx) {
    if (p.p50 < p.p10) report(ctx, `${path}/p50`, 'percentile_order', 'p50 must not be below p10');
    if (p.p80 < p.p50) report(ctx, `${path}/p80`, 'percentile_order', 'p80 must not be below p50');
    if (p.p90 < p.p80) report(ctx, `${path}/p90`, 'percentile_order', 'p90 must not be below p80');
  },

  ComputeCalibrationResult(r, path, ctx) {
    if (r.series !== undefined && r.status !== 'ready') report(ctx, `${path}/series`, 'not_allowed', 'is only reported when status is ready');
  },

  EstimateRomInput(x, path, ctx) {
    const field = { effort: 'effort_days', developers: 'developers', months: 'months' };
    const solved = field[x.solve_for];
    if (x[solved] !== undefined) report(ctx, `${path}/${solved}`, 'not_allowed', 'must be omitted: it is the quantity being solved for');
    for (const name of Object.values(field)) {
      if (name !== solved && x[name] === undefined) report(ctx, path, 'required', `missing required property "${name}"`);
    }
  },

  ChanceOfDateInput(x, path, ctx) {
    taskSource(x, path, ctx, { calendar: true });
  },

  ExplainForecastInput(x, path, ctx) {
    taskSource(x, path, ctx, { calendar: true });
  },

  ForecastPercentiles(f, path, ctx) {
    if (f.p80 < f.p50) report(ctx, `${path}/p80`, 'percentile_order', 'p80 must not be earlier than p50');
    if (f.p90 < f.p80) report(ctx, `${path}/p90`, 'percentile_order', 'p90 must not be earlier than p80');
  },

  ExplainForecastResult(r, path, ctx) {
    if (r.target_chance !== undefined && r.target_go_live_date === undefined) {
      report(ctx, `${path}/target_chance`, 'requires_target', 'requires target_go_live_date');
    }
  },

  PreviewWhatIfInput(x, path, ctx) {
    uniqueIds(x.mitigations, `${path}/mitigations`, ctx);
  },

  EntitlementErrorData(d, path, ctx) {
    const expected = d.error === 'NOT_ENTITLED' ? 'not_entitled' : 'quota_exhausted';
    if (d.reason !== expected) report(ctx, `${path}/reason`, 'reason_mismatch', `must be "${expected}" for ${d.error}`);
  },

  InvalidNetworkDagErrorData(d, path, ctx) {
    if (d.cycle[0] !== d.cycle[d.cycle.length - 1]) report(ctx, `${path}/cycle`, 'cycle_closed', 'must start and end with the same work package id');
  },
};

/**
 * Validate a value against a named contract type.
 * @returns {{ valid: boolean, issues: {path: string, rule: string, message: string}[], truncated?: true }}
 */
export function validate(typeName, value) {
  if (typeof typeName !== 'string' || !Object.hasOwn(SCHEMA.$defs, typeName)) {
    throw new Error(`unknown contract type: ${String(typeName)}`);
  }
  const ctx = { issues: [], truncated: false, visits: [] };
  check({ $ref: `#/$defs/${typeName}` }, value, '', ctx);
  if (ctx.issues.length === 0) {
    for (const { name, value: v, path } of ctx.visits) {
      if (Object.hasOwn(SEMANTICS, name)) SEMANTICS[name](v, path, ctx);
    }
  }
  const out = { valid: ctx.issues.length === 0, issues: ctx.issues };
  if (ctx.truncated) out.truncated = true;
  return out;
}

// ---------------------------------------------------------------------------
// Helpers both sides use, so the semantics live in one place
// ---------------------------------------------------------------------------

/**
 * Find dependency problems in a work package network. Edges point from a
 * work package to its predecessors. Unknown predecessors are reported
 * separately and ignored for cycle detection. Iterative (no recursion limit).
 * @returns {{ cycle: string[] | null, unknown: {work_package_id: string, dependency: string}[] }}
 */
export function analyzeDependencies(workPackages) {
  const byId = new Map();
  for (const w of workPackages) if (!byId.has(w.id)) byId.set(w.id, w);

  const unknown = [];
  for (const w of workPackages) {
    for (const d of w.dependencies) if (!byId.has(d)) unknown.push({ work_package_id: w.id, dependency: d });
  }

  const WHITE = 0;
  const GREY = 1;
  const BLACK = 2;
  const color = new Map([...byId.keys()].map((k) => [k, WHITE]));
  for (const start of byId.keys()) {
    if (color.get(start) !== WHITE) continue;
    const stack = [{ id: start, next: 0 }];
    color.set(start, GREY);
    while (stack.length) {
      const top = stack[stack.length - 1];
      const deps = byId.get(top.id).dependencies;
      if (top.next < deps.length) {
        const d = deps[top.next];
        top.next += 1;
        if (!byId.has(d)) continue;
        if (color.get(d) === GREY) {
          const from = stack.findIndex((f) => f.id === d);
          return { cycle: [...stack.slice(from).map((f) => f.id), d], unknown };
        }
        if (color.get(d) === WHITE) {
          color.set(d, GREY);
          stack.push({ id: d, next: 0 });
        }
      } else {
        color.set(top.id, BLACK);
        stack.pop();
      }
    }
  }
  return { cycle: null, unknown };
}

const BOUNDS = ['optimistic', 'most_likely', 'pessimistic'];
const ESTIMATE_MAX = SCHEMA.$defs.ThreePointEstimate.properties.pessimistic.maximum;

/**
 * Apply a Mitigation.estimate_shift. Shifts are signed deltas in working
 * days, not absolute values. Rejects results that go negative, exceed the
 * ThreePointEstimate maximum, or break O <= ML <= P. Never mutates its inputs.
 */
export function applyEstimateShift(estimate, shift) {
  const next = { ...estimate };
  for (const k of BOUNDS) if (shift[k] !== undefined) next[k] = estimate[k] + shift[k];
  if (BOUNDS.some((k) => next[k] < 0)) return { ok: false, rule: 'minimum' };
  if (BOUNDS.some((k) => next[k] > ESTIMATE_MAX)) return { ok: false, rule: 'maximum' };
  if (!(next.optimistic <= next.most_likely && next.most_likely <= next.pessimistic)) return { ok: false, rule: 'estimate_order' };
  return { ok: true, estimate: next };
}

/**
 * Apply a mitigation's risk deltas to a RAID item. Probability is clamped to
 * [0, 1] and impact to >= 0 (a mitigation can remove a risk, not invert it).
 */
export function applyRiskMitigation(item, mitigation) {
  const probability = Math.min(1, Math.max(0, (item.probability ?? 0) + (mitigation.risk_probability_delta ?? 0)));
  const impact_days = Math.max(0, (item.impact_days ?? 0) + (mitigation.impact_days_delta ?? 0));
  return { probability, impact_days };
}

export function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}
