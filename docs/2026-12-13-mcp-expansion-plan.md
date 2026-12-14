# PocketPMO MCP expansion plan

Status: implemented (§7), with owner decisions (§6) · 2026-12-13, updated 2026-12-14
Scope: `pocketpmo-mcp` (contract + stdio server), `cloudpocketpmo`
(`src/server/mcp`, hosted at `mcp.pocketpmo.com`), `waffle-os`
(`src/waffle_os/pocketpmo`, `tools/metrics.py`, `skills/project`).

## 1. Findings: what the review turned up

### 1.1 Waffle uses only 6 of PocketPMO's capabilities: verification and project-memory lookups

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
| `utils/cpmWhatIfMitigations.buildLocalWhatIfBundle` | Local what-if (no quota used) on CPM/PERT | `scope-tradeoff-watch`, `change-request-assessment` (today only the billable `reverify` exists) |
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

1. **One engine, no copies.** PocketPMO's maths lives only in
   `cloudpocketpmo/src/utils`. The hosted server is in the same repo and
   imports those modules directly. The stdio server's port in
   `lib/calculators.js` is retired (see §6.3).
2. **PocketPMO compute is for paying plans only.** Every new tool is gated
   by entitlement and returns `-32005 NOT_ENTITLED` with an `upgrade_url`
   otherwise. Calculations don't count against verification quota; only
   `verify_project` and committed `reverify` do.
3. **Waffle works without PocketPMO.** Waffle keeps a small local tier of
   its own (see Phase B-W). It is **not** a copy of PocketPMO: it uses only
   public textbook formulas (single-point CPM, basic EVM ratios), never
   PocketPMO's probabilistic engine. Its results are labelled as Waffle
   estimates, and the upgrade path is shown where PocketPMO would add value.
4. **Additive contract.** Ship everything as additive
   `@pocketpmo/mcp-contract` minor releases (1.4.0 compute, 1.5.0 reads,
   1.6.0 writes, 1.7.0 events) with closed inputs, open results, golden
   fixtures and the existing error and retry catalog. Older Waffle builds
   keep working.
5. **Discoverable.** `get_capabilities` lists which tool groups the org can
   use, so Waffle can degrade per tool group rather than all at once.
6. **Keep the existing guarantees.** Deterministic seeds, fail-soft
   `issues[]`, no submitted values in errors, and idempotency keys on every
   write.

## 3. Phases

### Phase A: one engine, imported in place (foundation, no new tools)

- A1. Make the calculators the server needs importable in the edge build
  without UI code. Most are already pure (`pertCalculator`, `cpmCalculator`,
  `romCalculator`, `forecastSentence`, `forecastDrivers`,
  `calibrationMetrics`, `progressNarrative`). Split out the few with UI or
  service imports: `ragStatusUtils` (imports `ApperIcon`),
  `evmCalculator` and `monteCarloEngine` (`errorLoggingService`, which
  becomes an injected logger), and `cpmWhatIfMitigations`
  (`wbsUtilityService`).
- A2. Add an ESLint boundary: `src/server/mcp/**` may import
  `src/utils/<pure list>` but nothing under `components`, `services` or
  `pages`.
- A3. Decide on `engine/simulate.js`: either fold its RAID-risk injection
  into `monteCarloEngine` so there is one Monte Carlo engine, or keep it as
  the verification engine and add a golden-fixture test that pins how and
  why it differs from the app's engine.
- A4. Add tool annotations (`readOnlyHint`, `idempotentHint`,
  `openWorldHint: false`) and an `outputSchema` to every tool.

Exit: the hosted server answers using the app's own code, and nothing
duplicates it. One deliberate exception: `engine/simulate.js` stays as the
verification engine because it models RAID risks, which the app's forecast
engine does not; a golden test pins how the two engines differ (A3).

### Phase B: stateless compute on the hosted server (contract 1.4.0)

New tools, available only to entitled (paying) orgs. They don't persist
anything and don't use verification quota. Each accepts **inline** data (a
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
| `preview_whatif` | `buildLocalWhatIfBundle` (PERT/CPM, no MC persistence) | A quota-free "try it" before Re-verify, which counts against quota |
| `validate_plan` | `validateTaskPlan`, `analyzeSchedule` | Pre-flight for project build (cycles, bad ranges) |
| `scale_template_wbs` | `scaleTemplateWBS` | `wbs-planner` |
| `simulate_schedule` | the app's `ProbabilityEngine` (`tasksToMonteCarloInput`, PERT/CPM simulation) | Hosted stdio `monte_carlo` bridge |
| `compute_calibration` | the app's `computeProjectCalibration` (`calibrationMetrics.js`) | Hosted stdio `calibration_history` bridge |

Waffle changes:
- B-W1. Extend `TOOLS` in `pocketpmo/client.py` and make the vendored
  validator sync with `scripts/sync_pocketpmo_contract.py`.
- B-W2. Route `evm_metrics` and `critical_path` in `tools/builtin.py` by
  capability. When `get_capabilities` says the org is entitled to
  `compute`, call PocketPMO. Otherwise, or while PocketPMO is unreachable,
  use `metrics.py`.
- B-W2a. Define the local tier explicitly and keep it small. It covers
  `metrics.py` (EVM ratios, deterministic CPM) and the existing
  single-estimate finish date in project build. It does not port PERT
  roll-ups, Monte Carlo, chance-of-date, drivers or calibration; those are
  what PocketPMO is paid for. A test in waffle-os asserts that the local
  tier's tool list stays within this boundary.
- B-W2b. Every local result carries `source: "waffle_local"` and a fixed
  caveat line ("deterministic estimate; no uncertainty"). Skills render an
  upgrade hint only where a PocketPMO tool exists for the same question,
  and at most once per thread.
- B-W2c. Pin the local tier to the same answer as PocketPMO on
  deterministic inputs: run the shared `compute_evm` and
  `compute_critical_path` golden fixtures against `metrics.py`. This
  keeps the two from contradicting each other when an org upgrades.
- B-W3. Add `preview_whatif` to the Add Mitigation flow so users see a quota-free
  preview before they click Re-verify.

Limits: payload cap (same as `verify_project`), iteration cap on any MC-backed
compute, and a per-org rate limit returned as `-32500` with
`retry_after_ms`.

### Phase C: read the live project (contract 1.5.0)

Prerequisite: an explicit, user-initiated link (see §6.4). In the app, a
project owner chooses **Share with Waffle** and picks the Slack channel or
channels. Nothing is shared by default. Waffle may *suggest* a link: it
sends the name of the project the channel already verified (a name Waffle
already knows) as a link request. The server never tells Waffle whether an
app project of that name exists; the owner sees the request in the app,
where the match is made, and approves or declines it.

Channel authorization: an organization's API key belongs to its Waffle
install, which serves many channels, so the server cannot tell channels
apart from the key alone. Every read, write and event call names its
`slack_channel_id`, and the server checks the link for that channel; an
administrator can also mint a key bound to a list of channels, which the
server enforces. Webhook deliveries and resource updates go only to
channels the project is shared with at the moment of the event, so
unsharing stops them at once. Unlinking
revokes access at once. The `ConnectWaffle` page and `waffle-connect-token`
edge function already establish org trust; extend them with a
`project_links` table (project, channel, linked_by, linked_at, revoked_at),
and add a store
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
`idempotency_key`, a `requested_by` and an `approved_by` (Slack users), and a
server-side audit row. Waffle's pack policy requires a human approval click
for each one. Because a write-scoped key alone cannot prove that a person
approved, the server never applies a write itself: it queues the change,
and the owner's PocketPMO app applies it. The decision is made in Slack,
where the team works in real time; the owner sets a **standing rule** once
per project in Settings, Agent Waffle (see §6.5), not a click per change.
Keys can be minted without the `write` scope.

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
| 1 | A1–A3 (import app code in place) | Everything else rests on it | M |
| 2 | B: `compute_evm`, `compute_critical_path` + B-W2…B-W2c | Paying orgs get PocketPMO maths; the local tier gets explicit limits | S |
| 3 | B: `chance_of_date`, `explain_forecast`, `preview_whatif` | The most user-visible value in Slack for paying orgs | M |
| 3a | stdio 2.0 as a hosted bridge (§6.3) | Ends the third copy of the maths; can run in parallel with 3 | S |
| 4 | B: the rest | — | S |
| 5 | C link and reader, then `get_health` and `get_status_brief` | Unlocks delivery-phase Waffle skills and Pulse | L |
| 6 | D writes | Needs C, plus approval UX in Waffle | L |
| 7 | E push | Needs C | M |

## 6. Owner decisions (2026-12-13)

### 6.1 No local copies of PocketPMO maths: confirmed, with one clarification

The decision is right for PocketPMO's own surfaces. Copies drift, and they
have already: the stdio port, Waffle's Python and the hosted
`simulate.js` are three versions of logic the app already has. Phase A
removes the hosted copies by importing the app's code in place; the stdio
port's local calculators stay, deprecated, for users without a key, until
2.0 removes them (§6.3). `simulate.js`
stays only as the verification engine, because it models RAID risks the
app's forecast engine does not; the A3 golden test pins how the two differ
(see the Phase A exit criterion).

It does **not** forbid Waffle from having its own maths for users without
PocketPMO. That is a different thing: a deliberately simpler Waffle
feature, built from public formulas, labelled as Waffle's and with a fixed
boundary (B-W2a). The rule to apply is: *Waffle may compute what any PM
textbook gives; anything probabilistic or PocketPMO-specific comes only
from PocketPMO.*

### 6.2 Compute tools: paying plans only

Applied in principle 2 and Phase B. `get_capabilities` reports
`tool_groups.compute` so Waffle can choose PocketPMO or its local tier
before making a call.

### 6.3 The stdio server: becomes a bridge to the hosted server (judgement call)

Recommendation: release `pocketpmo-mcp` 2.0 as a **thin stdio-to-HTTP
bridge** to `mcp.pocketpmo.com`, authenticated with `PPMO_API_KEY`, and
remove its local calculators. The reasons:

- **One engine and one billing gate.** A local server that computes on
  its own breaks both "no copies" and "paying plans only". Any user with
  an export file gets PocketPMO's Monte Carlo free.
- **It matches current MCP practice.** Remote servers over Streamable
  HTTP are the recommended way to ship a hosted service. A stdio bridge
  is the usual compatibility layer for hosts or locked-down environments
  that can only launch local processes. Claude Desktop, Claude Code and
  Waffle can connect to the remote endpoint directly, and the README
  should lead with that.
- **It keeps what's useful about local files.** The bridge keeps
  `PMO_PROJECTS_DIR`. It reads an export locally and sends it **inline**
  to the hosted `compute_*` tools, so the "point it at my exports"
  workflow still works, and entitlement is checked server-side.
- **Migration:**
  1. Release 1.x with a deprecation notice in tool results and on stderr.
  2. Release 2.0 with the same tool names, each mapped to its hosted
     equivalent (1.0 already maps every calculation: `monte_carlo` to
     `simulate_schedule`, `calibration_history` to `compute_calibration`,
     `portfolio_rollup` to per-project `compute_pert`/`compute_evm`).
     `list_projects` and `get_project` stay: they only read export files.
  3. Without a key, 2.0 lists the tools and returns `UNAUTHORIZED` (no
     credential) with a pointer to the upgrade page; a key whose
     organization lacks a paid plan gets `NOT_ENTITLED`.
- **Contract:** `contract/` stays in this repo as the source of truth
  for both sides. Only `lib/calculators.js`, `lib/calibration.js` and
  `lib/portfolio.js` go.

Waffle's `pocketpmo-pulse` stops using its copy of `lib/projects.js` once
Phase C ships, and reads via `get_portfolio` and `get_health` instead.

### 6.4 Project linking: explicit, with suggestions

Linking stays an explicit push from the app (§Phase C prerequisite). The
reason is privacy: whoever owns a project in the app decides whether a
Slack channel can see its budget and risks. Automatic matching would make
that decision for them. The convenience of automatic matching comes from
a **suggestion**: Waffle notices a likely match and offers a one-click
request, which the app owner approves. The user does almost no work, and
nothing is shared without consent.

### 6.5 Changes are decided in Slack; Settings holds only the standing rule (2026-12-14)

Owner feedback: real-time work happens in Slack, and people open Settings
only to administer. A per-change Apply / Reject step in Settings would put
an admin screen in the middle of everyday work. So:

- The approval in Slack is the decision. Waffle sends the approver as
  `approved_by`; an approval from outside Slack is refused.
- The project owner's **standing rule** per project, saved on the project:
  *Apply automatically* (default) or *Let me review first*. Under the
  default, any open session of the owner's workspace applies a change
  within a minute (or at the next launch), with the app's own rules, and
  acknowledges it. Only projects set to review list changes in Settings.
- `ChangeReceipt.apply_mode` (`auto` | `owner_review`, contract 1.7.0) lets
  Waffle tell the thread what happens next. Waffle never says "applied"
  before PocketPMO does; the `change_applied` / `change_rejected` event comes
  back to the channel through the events watcher, with PocketPMO's reason
  when a change was rejected (e.g. the WBS moved on).
- Applied change ids are recorded on the project, so two open devices
  apply a change once.

## 7. Implementation status (2026-12-14)

All phases are implemented on `claude/intelligent-cray-2ei143` in the three
repositories.

| Item | pocketpmo-mcp | cloudpocketpmo | waffle-os |
|---|---|---|---|
| A: one engine, A3 parity pin | contract fixtures from the engine | `compute.js` imports app utils; `engineParity.test.js` | vendored fixtures |
| B: compute tools (1.4.0) | 12 tool descriptors, schemas, semantics | `compute.js` (incl. `validate_plan`, `scale_template_wbs`, `simulate_schedule`, `compute_calibration`), burn rate, `verification_id` refs | `evm_metrics` / `critical_path` routed (B-W2), local tier pinned (B-W2a/c), upgrade hint once per thread (B-W2b), free `preview_whatif` before Re-verify (B-W3) |
| stdio bridge 1.0 (§6.3) | every calculation bridged, file discovery local | | |
| C: project reads (1.5.0) | 11 read tools | links, snapshots (D1 0005), read model, owner sharing UI | `pocketpmo_project` tool in six project skills; link requests through approval |
| D: writes (1.6.0) | 5 write tools + `get_change_status`, `ChangeReceipt` | outbox, owner's app applies under the standing rule (§6.5) | `pocketpmo_write` action, approval-gated, `approved_by` from the Slack approver |
| E: events, resources, prompts (1.7.0) | event, resource, prompt descriptors | events derived on push/ack, `list_events`, signed webhooks, `resources/*`, `prompts/*` | events watcher with per-channel cursors runs health reviews |
| Pulse | | | reads shared projects via `get_portfolio` and per-project reads when connected |
| Capabilities v2, version negotiation | `tool_groups`, `key_scopes`, `serverInfo.contract_version` | served | tools hidden where the server or plan lacks the group |
| Observability, scoped keys, docs table | `request_id`, generated tool table | per-tool metrics, scoped and channel-bound keys | |

Deferred by design: removing the stdio server's local calculators is the
2.0 release (§6.3).

