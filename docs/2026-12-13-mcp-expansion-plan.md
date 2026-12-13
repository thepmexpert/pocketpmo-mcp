# PocketPMO MCP expansion plan

Status: proposal · 2026-12-13
Scope: `pocketpmo-mcp` (contract + stdio server), `cloudpocketpmo`
(`src/server/mcp`, hosted at `mcp.pocketpmo.com`), `waffle-os`
(`src/waffle_os/pocketpmo`, `tools/metrics.py`, `skills/project`).

## 1. Findings: what the review turned up

### 1.1 Waffle uses only 6 of PocketPMO's capabilities, and all 6 are about verification

| Surface | Tools | Used by waffle-os? |
|---|---|---|
| Hosted contract server (`cloudpocketpmo/src/server/mcp`) | `get_capabilities`, `verify_project`, `reverify_with_mitigations`, `get_verification`, `list_projects`, `get_project_latest` | **Yes.** This is the only path (`pocketpmo/client.py`) |
| stdio server (`pocketpmo-mcp/server.js`) | `list_projects`, `get_project`, `pert_estimate`, `critical_path`, `monte_carlo`, `evm_metrics`, `portfolio_rollup`, `risk_register`, `calibration_history` | **No.** It reads local JSON exports (`PMO_PROJECTS_DIR`), which waffle installs don't have. Only Claude Desktop and Hermes users get it |

### 1.2 Waffle reimplements PocketPMO math instead of calling it

- `waffle-os/src/waffle_os/tools/metrics.py` has its own Python `evm_metrics`
  and `critical_path`. The `earned-value-report`, `schedule-critical-path` and
  related skills call these local copies. They drift from the app's
  `evmCalculator` and `cpmCalculator`: there is no milestone weighting, no
  lag or dependency types, and no TCPI or EAC variants that match the app.
- `waffle-os/packages/pocketpmo-pulse/lib/projects.js` is a copy of
  `pocketpmo-mcp/lib/projects.js`.
- The hosted engine `server/mcp/engine/simulate.js` is a third Monte Carlo
  implementation, separate from the app's `monteCarloEngine.js` and the stdio
  port. No parity test ties them together.

### 1.3 The hosted server can't see the app's real projects

The D1 `projects` table holds only verification bundles and versions. It
can't see a project's EVM milestones, cost ledger, risk register, calibration
trail, stakeholders, resources, vitals or status reports, all of which live
in the app's Apper store. So once a plan is verified, Waffle can't follow it
through delivery.

### 1.4 App capabilities that no MCP exposes

| App module (`cloudpocketpmo/src`) | What it does | Waffle consumer that would benefit |
|---|---|---|
| `utils/romCalculator.computeROM` | Rough-order-of-magnitude estimate | `business-case-review`, `project-charter-draft` |
| `utils/forecastSentence.chanceOfDueDate`, `probeCommittedDate`, `selectDecidingTasks`, `buildForecastSentence` | "X% chance of hitting date D; these tasks decide it" | `status-update-draft`, Slack answers to "will we make it?" |
| `utils/forecastDrivers.computeForecastDrivers` | Variance drivers and stakeholder notes | `project-health-review`, `exception-report` |
| `utils/cpmWhatIfMitigations.buildLocalWhatIfBundle` | Free, local what-if on CPM/PERT | `scope-tradeoff-watch`, `change-request-assessment` (today only the billable `reverify` exists) |
| `utils/calibrationNudges.evaluateCalibrationNudges` | Bias, commitment-risk and precision nudges | `lessons-learned`, coaching in Pulse |
| `utils/forecastDrift`, `driftComparison` | Forecast drift copy and per-item drift | `exception-report`, Pulse digests |
| `utils/ragStatusUtils.computeRagStatus` | RAG status and whether a notification is warranted | `project-health-review`, `stage-gate-review` |
| `utils/budgetCalculator` (`computeBurnRate`, `computeAlertUsage`, `getAlertSeverity`, `computeMonthlySpending`) | Burn rate and budget alerts | `earned-value-report` |
| `utils/vitalsUtils` (`evaluateVitalStatus`, `getOffTrackStreak`, `computeRiskInfluxForWeek`, …) | Weekly vitals scorecard | `project-health-review` |
| `utils/assuranceUtils.evaluateAssurance`, `assuranceImpact.assessScheduleImpact`, `assessResourceCapacity` | Assurance (Truth Engine) findings and impact | `risk-detection`, `change-request-assessment` |
| `utils/decisionsOwedUtils.extractPendingDecisions` | Decisions owed, sorted by wait | `meeting-actions`, `status-update-draft` |
| `utils/progressNarrative.buildProgressNarrative` | Plain-language progress narrative | `status-update-draft` |
| `utils/statusReportUtils.diffStatusReports` | Week-over-week report diff | `status-update-draft` |
| `utils/portfolioMetricsCalculator`, `portfolioSummaryPack`, `strategyAlignment` | Portfolio metrics, summary pack, strategy alignment | Monday portfolio briefing (PRD Phase 3) |
| `utils/templateScaling.scaleTemplateWBS`, `wbsForecastUpdates.buildWbsFromForecastTasks` | WBS from a template or forecast | `wbs-planner`, project build |
| `utils/stakeholderUtils.getQuadrant` | Influence and interest matrix | `stakeholder-analysis`, `communications-plan` |
| `services/analysis/analyzeSchedule`, `probability-engine.validateTaskPlan` | Analyzing an uploaded schedule; plan validation | Project build from CSV |

**Conclusion:** yes, a lot more could be exposed. The biggest gains are not
new maths. They come from (a) putting the maths Waffle already needs behind
the hosted endpoint Waffle already uses, and (b) letting Waffle read the live
project after verification.

## 2. Principles

1. **One engine.** Extract the calculators into a shared package that the
   app, the stdio server and the hosted server all import. Retire Waffle's
   Python copies.
2. **Compute is free; persistence is billed.** Stateless calculations on
   inline data don't count against verification quota. Only
   `verify_project` and committed `reverify` charge.
3. **Additive contract.** Ship everything as `@pocketpmo/mcp-contract` 1.4.x
   minors with closed inputs, open results, golden fixtures and the existing
   error and retry catalog. Older Waffle builds keep working.
4. **Discoverable.** `get_capabilities` lists which tool groups the org can
   use, so Waffle can degrade per tool group rather than all at once.
5. **Keep the existing guarantees.** Deterministic seeds, fail-soft
   `issues[]`, no submitted values in errors, and idempotency keys on every
   write.

## 3. Phases

### Phase A: one engine and parity (foundation, no new tools)

- A1. Create `packages/calc` (published as `@pocketpmo/calc`) in the
  `pocketpmo-mcp` repo, holding the ported `pert`, `cpm` (with dependency
  types), `monteCarlo`, `evm`, `risk`, `calibration`, `rom`,
  `forecastSentence` and `forecastDrivers` modules. Point
  `pocketpmo-mcp/lib/calculators.js` at it.
- A2. Vendor it into `cloudpocketpmo` the way `vendor/mcp-contract` is
  vendored. Make the app's `utils/*` re-export from it, or add a parity test
  if the app must keep its copies.
- A3. Add a cross-implementation parity suite: golden inputs and outputs in
  `contract/fixtures/compute/`, run by the app's vitest, the stdio `node:test`
  and the hosted tests. Include `engine/simulate.js` and either merge it into
  `calc.monteCarlo` or document and test the difference (RAID-risk
  injection).
- A4. Add tool annotations (`readOnlyHint`, `idempotentHint`,
  `openWorldHint: false`) and an `outputSchema` to every stdio tool.

Exit: one source of truth, and a CI failure whenever any surface drifts.

### Phase B: stateless compute on the hosted server (contract 1.4.0)

New tools. They're free and non-persisting. Each accepts **inline** data (a
`ProjectArtifactBundle`, or a smaller `ActivitySet`) **or** a
`project_id` + `verification_id` reference to a stored bundle:

| Tool | Backed by | Replaces or enables in Waffle |
|---|---|---|
| `compute_pert` | `calc.pert` | — |
| `compute_critical_path` | `calc.cpm` | Replaces `metrics.critical_path` |
| `compute_evm` | `calc.evm` + `budgetCalculator.computeBurnRate` | Replaces `metrics.evm_metrics` |
| `score_risks` | `riskUtils.calculateRiskMatrix` | `risk-register-update` |
| `estimate_rom` | `computeROM` | `business-case-review` |
| `chance_of_date` | `chanceOfDueDate`, `probeCommittedDate`, `selectDecidingTasks` | "Will we hit 1 March?" in Slack |
| `explain_forecast` | `computeForecastDrivers`, `buildForecastSentence` | Plain-language forecast cards |
| `preview_whatif` | `buildLocalWhatIfBundle` (PERT/CPM, no MC persistence) | A free "try it" before the billable Re-verify |
| `validate_plan` | `validateTaskPlan`, `analyzeSchedule` | Pre-flight for project build (cycles, bad ranges) |
| `scale_template_wbs` | `scaleTemplateWBS` | `wbs-planner` |

Waffle changes:
- B-W1. Extend `TOOLS` in `pocketpmo/client.py` and make the vendored
  validator sync with `scripts/sync_pocketpmo_contract.py`.
- B-W2. Route `evm_metrics` and `critical_path` in `tools/builtin.py` to
  PocketPMO when it's configured. Keep `metrics.py` only as the offline
  fallback, and label its results "estimated locally".
- B-W3. Add `preview_whatif` to the Add Mitigation flow so users see a free
  preview before they click Re-verify.

Limits: payload cap (same as `verify_project`), iteration cap on any MC-backed
compute, and a per-org rate limit returned as `-32500` with
`retry_after_ms`.

### Phase C: read the live project (contract 1.5.0)

Prerequisite: link an app project (Apper) to an MCP org and project. The
`ConnectWaffle` page and `waffle-connect-token` edge function already
establish org trust; extend them to a per-project link, and add a store
adapter (`store/apperProjectReader.js`) that reads the app's project object
read-only with the org's scoped key.

| Tool | Returns |
|---|---|
| `get_project_snapshot` | Schedule, budget and EVM milestones, risks, resources, stakeholders (counts plus a bounded detail) |
| `get_evm_status` | EVM at a status date plus burn rate and budget alert severity |
| `get_risk_register` | Ranked risks with owner and status |
| `get_calibration` | `calibration_history` plus `evaluateCalibrationNudges` |
| `get_health` | RAG status, vitals scorecard, off-track streaks, forecast drift |
| `get_decisions_owed` | Pending decisions, most-waiting first |
| `get_status_brief` | `buildProgressNarrative` plus `diffStatusReports` against last week |
| `get_assurance_findings` | `evaluateAssurance` findings with schedule and resource impact |
| `get_portfolio` | Portfolio metrics, summary pack, strategy alignment across the org's linked projects |

Waffle: the `project-health-review`, `status-update-draft`,
`earned-value-report`, `stage-gate-review` and `exception-report` skills take
these as `tools_required`. Pulse switches from `PMO_PROJECTS_DIR` to
`get_portfolio` and `get_health` when the org is connected, which also
retires the `projects.js` copy.

All results are paginated (`cursor`, max 100) and capped, and the caps are
reported, as `calibration_history` does today.

### Phase D: approval-gated writes (contract 1.6.0)

These match PRD Phase 2 (`actuals-capture`). Every write carries an
`idempotency_key`, a `requested_by` (Slack user), and a server-side audit row.
Waffle's pack policy requires a human approval click for each one.

- `record_progress`: EVM milestone progress or actual cost entries.
- `update_risk`: status, probability or impact (`applyRiskStatusUpdate`).
- `commit_whatif_to_wbs`: applies `buildCommittedWbsPatches`, with
  `findConflictingWbsLeaves` returning `-32008 WBS_CONFLICT` on drift.
- `save_status_report`: stores a weekly snapshot.
- `log_decision`: resolves a decision owed.

New error codes go in `error-codes.json` with catalog user actions.

### Phase E: push instead of poll

- E1. MCP `resources`: `pocketpmo://project/{id}/snapshot` and
  `…/forecast`, with `resources/subscribe` on the hosted server.
- E2. Webhook or queue events to Waffle on RAG change, a new calibration
  nudge, forecast drift past a threshold, or a new assurance finding. These
  trigger Waffle health reviews (PRD Phase 3).
- E3. MCP `prompts` for common asks ("weekly status", "can we hit date X"),
  so any MCP host gets them, not just Waffle.

## 4. Cross-cutting robustness work

- **Capabilities v2:** `get_capabilities` returns `tool_groups:
  {compute, project_read, project_write, verification}` with
  entitlement and limits per group.
- **Version negotiation:** `contract_version` is already in error data. Add
  it to `initialize`'s `serverInfo`, and have Waffle hide tools the server
  doesn't list instead of failing at call time.
- **Observability:** per-tool latency and error counters (no payloads), plus
  a `request_id` echoed in results for support.
- **Security:** scoped API keys (`read`, `write`, `verify`). Today one key
  does everything.
- **Docs:** one table of every tool across both surfaces, in
  `contract/README.md`, generated from `tools.js`.

## 5. Suggested order and size

| Order | Item | Why first | Rough size |
|---|---|---|---|
| 1 | A1–A3 (shared engine and parity) | Everything else rests on it; it fixes the math drift that exists today | M |
| 2 | B: `compute_evm`, `compute_critical_path` + B-W2 | Immediately replaces Waffle's divergent Python math | S |
| 3 | B: `chance_of_date`, `explain_forecast`, `preview_whatif` | Most user-visible Slack value, and free | M |
| 4 | B: the rest | — | S |
| 5 | C link and reader, then `get_health` and `get_status_brief` | Unlocks delivery-phase Waffle skills and Pulse | L |
| 6 | D writes | Needs C, plus approval UX in Waffle | L |
| 7 | E push | Needs C | M |

## 6. Open questions for the owner

1. Should the app's `src/utils` import the shared `@pocketpmo/calc`
   directly, or keep its copies and rely on the parity suite?
2. Are compute tools free for all tiers, or limited to entitled orgs?
3. Does the stdio server stay supported, or does it become a thin proxy to
   the hosted endpoint once Phase C ships?
4. Project linking for Phase C: is it per project in the app UI, or
   automatic by Slack channel?
