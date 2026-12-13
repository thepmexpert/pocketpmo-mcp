# @pocketpmo/mcp-contract 1.4.0

The shared MCP contract between **Agent Waffle** (`waffle-os`, MCP client) and
**PocketPMO** (verification server). Both sides build against this folder;
neither side defines its own copy of these shapes.

Zero dependencies. Node ≥ 18 to use, Node ≥ 20.11 to run the tests.

## What's here

| File | Purpose |
|---|---|
| `schemas/mcp-contract.schema.json` | **Source of truth.** JSON Schema 2020-12, one `$def` per type. Readable by Python `jsonschema` (Waffle) as-is. |
| `index.d.ts` | TypeScript types. Hand-written; `test/contract.types.test.js` fails if a field or its optionality drifts from the schema. |
| `index.js` | Re-exports everything below. |
| `validate.js` | `validate(typeName, value)`: the schema plus the cross-field rules a schema can't express. Also `analyzeDependencies`, `applyEstimateShift`, `applyRiskMitigation`. |
| `errors.js` + `error-codes.json` | Error catalog, `makeContractError(name, data)`, `errorInfo(code)`. |
| `errors.js` + `retry-policy.json` | Retry policy and `retryDecision(failure, retriesSoFar)`. |
| `tools.js` | MCP `tools/list` descriptors for the six contract tools, with self-contained `inputSchema` and `outputSchema`. |
| `fixtures/valid`, `fixtures/invalid` | Golden payloads. Each invalid fixture lists the exact issues (`path` + `rule`) a validator must report. Phase 2 and Phase 3 run these too. |

## Tools

| Tool | Input | Output |
|---|---|---|
| `get_capabilities` | `GetCapabilitiesInput` | `Capabilities` |
| `verify_project` | `VerifyProjectInput` (= `ProjectArtifactBundle`) | `VerificationResult` |
| `reverify_with_mitigations` | `ReverifyWithMitigationsInput` | `ReverifyResult` |
| `get_verification` | `GetVerificationInput` | `StoredVerification` |
| `list_projects` | `ListProjectsInput` | `ListProjectsResult` |
| `get_project_latest` | `GetProjectLatestInput` | `GetProjectLatestResult` |
| `compute_pert` *(1.4.0)* | `ComputePertInput` | `ComputePertResult` |
| `compute_critical_path` *(1.4.0)* | `ComputeCriticalPathInput` | `ComputeCriticalPathResult` |
| `compute_evm` *(1.4.0)* | `ComputeEvmInput` | `ComputeEvmResult` |
| `score_risks` *(1.4.0)* | `ScoreRisksInput` | `ScoreRisksResult` |
| `estimate_rom` *(1.4.0)* | `EstimateRomInput` | `EstimateRomResult` |
| `chance_of_date` *(1.4.0)* | `ChanceOfDateInput` | `ChanceOfDateResult` |
| `explain_forecast` *(1.4.0)* | `ExplainForecastInput` | `ExplainForecastResult` |
| `preview_whatif` *(1.4.0)* | `PreviewWhatIfInput` | `PreviewWhatIfResult` |

Tools come in two groups (`VERIFICATION_TOOLS`, `COMPUTE_TOOLS` in
`tools.js`). Every descriptor carries MCP `annotations`: only
`verify_project` and `reverify_with_mitigations` write, every tool is
idempotent, and none reaches an open world.

Inputs are closed (`additionalProperties: false`, so typos and stray fields
are rejected). Results and their result-only objects (`VerificationResult`,
`ReverifyResult`, `Capabilities`, `ResolvedCalendar`, `RiskDriver`,
`ConfidenceInterval`, error data) are open, so an older client keeps working
when a newer server adds a field to one of them in a minor version. Objects
shared with inputs (for example the echoed `estimate_elicitation`) stay
closed, so adding a field to those is a breaking change.

Routing: `verify_project` carries `organization_id`, `project_id`,
`slack_channel_id` and `slack_thread_ts` at the top level of the bundle;
`reverify_with_mitigations` and `get_verification` take them as a nested
`context` (`RequestContext`); `get_capabilities` takes only `organization_id`.

`get_verification` returns the full stored record as a `StoredVerification`:
a `VerificationResult` plus a required, server-set `run_kind` (`"verify"` or
`"reverify"`). When `run_kind` is `"reverify"`, all five `ReverifyResult`
fields (`baseline_verification_id`, the three deltas, `mitigations_applied`)
are required; when it is `"verify"`, they must be absent (`if`/`then`/`else`).
Clients branch on `run_kind`, never on which fields happen to be present.

## Errors

Contract tools return JSON-RPC error frames (not `isError` tool results) whose
`data` always carries `error`, `retryable` and `contract_version`, plus the
fields of that code's `*ErrorData` type.

| Code | Name | Retry | Waffle user action | Data |
|---|---|---|---|---|
| -32001 | `ENTITLEMENT_EXCEEDED` | no | `upgrade` | `reason: "quota_exhausted"`, `upgrade_url?` |
| -32002 | `CALENDAR_NOT_FOUND` | no | `fix_calendar` | `supported_country_codes` |
| -32003 | `INVALID_NETWORK_DAG` | no | `fix_dependencies` | `cycle` (closed path) |
| -32004 | `ENGINE_TIMEOUT` | yes | `verify_once_connected` | `timeout_ms` |
| -32005 | `NOT_ENTITLED` *(1.1.0)* | no | `upgrade` | `reason: "not_entitled"`, `upgrade_url?` |
| -32006 | `UNAUTHORIZED` *(1.1.0)* | no | `reconnect` | — |
| -32007 | `VERIFICATION_NOT_FOUND` *(1.1.0)* | no | `none` | `verification_id` |
| -32500 | `SERVICE_UNAVAILABLE` | yes | `verify_once_connected` | `retry_after_ms?` |
| -32602 | `INVALID_PARAMS` | no | `fix_input` | `issues[]` (max 100) |

`-32500` is kept as the spec wrote it, although it sits outside JSON-RPC's
implementation-defined server-error band (-32000 to -32099).

## Retry policy

Retry only `-32004`, `-32500` and transport failures (`timeout`,
`disconnected`). Wait 500, 1500 and 3500 ms between attempts, with a 15 s
limit per attempt (65.5 s worst case). After the third retry, give up with
`verify_once_connected`: queue the request, keep the Waffle baseline, and
post the "Verify once connected" button. Every other code gives up at once
with its catalog `user_action`.

Retries are safe because `verify_project` and `reverify_with_mitigations`
require an `idempotency_key`, scoped to the organization:

- **Clients** generate the key once per logical request and reuse it,
  unchanged, for every automatic retry and for "Verify once connected".
- **Servers** charge at most once per key. A repeated key for a completed
  run returns the stored result. A repeated key while the first call is
  still running must not start a second run: the server either waits for
  the first run and returns its result, or answers `-32500
  SERVICE_UNAVAILABLE` with `retry_after_ms`, so the client retries the same
  key later. A timed-out client therefore never causes a double charge.
- **Retention:** servers keep each key and its result for at least 30 days.
  Clients must not replay a key older than 30 days: Waffle drops such a
  queued "Verify once connected" request and asks the user to verify again,
  which creates a new key. After the window a server may forget the key and
  treat a reused one as a new request.

## Confidentiality

Validation issues carry a JSON Pointer, a rule name and a fixed message. They
never contain submitted values or submitted keys (unknown property names and
map keys such as `team_rationale` ids are never echoed; paths hold only array
indices and contract property names, which the schema enforces), so they can
be returned and logged without leaking document contents or secrets. Error
messages are fixed catalog strings. `makeContractError` copies only the
fields its `*ErrorData` type declares; build `-32602` with
`invalidParamsError(validate(...))` so issue messages are validator text. API keys travel in the connection
config, never in payloads (an unknown `api_key` field is rejected).

## Changes in 1.4.0 (additive minor release)

1. **Compute tools:** eight stateless calculations on submitted data
   (`compute_pert`, `compute_critical_path`, `compute_evm`, `score_risks`,
   `estimate_rom`, `chance_of_date`, `explain_forecast`, `preview_whatif`).
   They run PocketPMO's own calculators, store nothing, are for **paid plans
   only** (`-32005 NOT_ENTITLED` with `upgrade_url` otherwise) and never count
   against the verification quota. Task lists must have unique ids and
   dependencies that name tasks in the same list (`unique_id`,
   `unknown_reference`); a dependency cycle is `-32003 INVALID_NETWORK_DAG`.
   `preview_whatif` takes a `RequestContext` like `reverify_with_mitigations`,
   because it reads the stored baseline.
2. **`Capabilities.tool_groups` (optional):** `tool_groups.compute` says
   whether the organization may call compute tools and which ones the server
   offers. `Capabilities.tools` keeps listing only the 1.3.0 tools, so a 1.3.0
   client, which rejects unknown `ToolName` values, still accepts a 1.4.0
   server's capabilities. When `tool_groups.compute.entitled` is `false`,
   `upgrade_url` is required.
3. **Tool annotations** on every descriptor (see above).

**Compatibility:** every 1.3.0 payload is valid in 1.4.0, and a 1.4.0 server
sends nothing a 1.3.0 client rejects. Only clients that call the new tools
need the 1.4.0 validator.

## Changes in 1.3.0 (additive minor release)

1. **Project memory & versioning discovery tools (`list_projects`, `get_project_latest`):** read-only lookups keyed by `organization_id` and `project_id` / `slack_channel_id`, returning `ProjectSummary`, `ProjectArtifactBundle`, `StoredVerification`, and `ProjectBaselineSummary` (`v1_summary`). `GetProjectLatestInput` requires at least one of `project_id` or `slack_channel_id`.
2. **Non-committed What-If previews (`ReverifyWithMitigationsInput.commit_baseline`):** optional `boolean` (default `true`). When `false`, runs a counted What-If simulation without overwriting the project's committed baseline.
3. **Version & drift metadata on results (`VerificationResult`, `ReverifyResult`, `StoredVerification`):** optional `version_number` (`integer >= 1`), `is_committed_baseline` (`boolean`), and `baseline_v1_p80` (`IsoDate`).

## Changes in 1.2.0 (additive minor release)

**Compatibility note:** Existing `1.1.0` clients speaking `1.1.0` payloads remain fully compatible with a `1.2.0` server (every `1.1.0` input is valid in `1.2.0`, and the server echoes only submitted `Mitigation` fields and omits `tradeoff_options` unless `1.2.0` change scenarios are sent). Clients that opt into the new optional fields on closed inputs (`RequestContext`, `Mitigation`) require a `1.2.0` server and `1.2.0` validator on both sides, because `1.1.0` closed-object validators reject unknown properties on `RequestContext` and `Mitigation` (including when echoed inside `mitigations_applied`).

1. **Multi-channel routing, `RequestContext` only:** optional `channel_provider` (`slack | teams | web`), `channel_id`, and `thread_id` on `RequestContext`, which is the routing shape for `reverify_with_mitigations` and `get_verification`. `verify_project` is unchanged: it still takes `organization_id`, `project_id`, `slack_channel_id` and `slack_thread_ts` at the top level of the bundle and has no provider-agnostic routing fields. `slack_channel_id` and `slack_thread_ts` remain required on `RequestContext` in `1.2.0` for `1.1.0` wire compatibility; `channel_id`/`thread_id` take precedence for non-Slack providers when set.
2. **Structured `Mitigation` change scenarios:** optional `kind` (`add_work_package | defer_work_package | slip_dependency | shift_estimate | mitigate_risk`), `added_work_package`, `cost_delta`, `currency` (ISO-4217), and `attribution` (`internal | client | vendor`).
3. **Trade-off outputs on `ReverifyResult` / `StoredVerification`:** optional `tradeoff_options[]` (`TradeOffOption`), `target_date_probability_delta`, and `decision_signoff_url` (all forbidden on `StoredVerification` when `run_kind` is `"verify"`).
4. **Governed project counts on `Capabilities`:** optional `active_governed_projects` and `governed_projects_limit`.
5. **Holiday coverage flag on `ResolvedCalendar`:** optional `holidays_available` (`boolean`), `true` when the server has national holiday rows covering every calendar year of the simulated window and `false` when coverage is missing or incomplete.

## Changes from the 1.0.0 spec

1.0.0 was a specification only: nothing implemented or shipped it, so 1.1.0
makes no backward-compatibility promise to it. From 1.1.0 on, semver applies:
breaking input changes need a major version.

Agreed with David in the Phase 1 plan review (2026-12-05):

1. **Mode names** are `guided | assist | delegate` (`default` renamed to `assist`).
2. **Licensing**: new `get_capabilities` tool and `-32005 NOT_ENTITLED`, so
   Waffle can tell "never licensed" from "quota used up" and check before
   calling. `Capabilities.upgrade_url` is required when not entitled or out of quota.
3. **Auth**: credentials stay in transport config; new `-32006 UNAUTHORIZED`.
4. **Routing context**: `reverify_with_mitigations` and `get_verification`
   take a `context: RequestContext`. A verification from another
   organization reads as `-32007 VERIFICATION_NOT_FOUND`.
5. **Calendars**: optional `calendar_id` selects a PocketPMO project
   calendar overlay (stored server-side, keyed by country and project);
   `custom_non_working_days` stays as a client overlay. Results report
   `resolved_calendar`. National holidays only; ISO weekdays for weekends.
6. **`estimate_shift`** is a signed delta (`EstimateShift`), not a
   `Partial<ThreePointEstimate>`; the result must keep 0 ≤ O ≤ ML ≤ P.
   Risk deltas are clamped (probability to [0, 1], impact to ≥ 0).
7. **Seed**: results carry `seed`; inputs take optional `simulation.seed`
   and `simulation.iterations` (1,000–100,000, default 10,000).
8. **Idempotency**: `idempotency_key` required on both billable calls.
9. **Errors**: JSON-RPC error frames with a typed `data` per code (table above).
10. **Timeouts**: 15 s per attempt, retry policy above.
11. Results also echo `slack_channel_id`, `slack_thread_ts` and
    `target_go_live_date`, and declare `contract_version`.

## Rules the validator adds to the schema

- `optimistic ≤ most_likely ≤ pessimistic`
- unique ids for work packages, RAID items, assumptions and mitigations
- dependencies, `related_wp_ids`, assumption `work_package_id` and
  `team_rationale` keys must name work packages in the bundle
- `target_go_live_date ≥ start_date`
- a mitigation needs a target and an effect (`defer_work_package` needs `work_package_id`; `add_work_package` needs `added_work_package`); for all kinds, `estimate_shift` needs `work_package_id`, risk deltas need `raid_item_id`, and `cost_delta` requires `currency`
- `TradeOffOption` requires `p50 ≤ p80 ≤ p90` and `currency` whenever `cost_delta` is present
- `StoredVerification` with `run_kind: "verify"` forbids all `ReverifyResult`-only fields (`baseline_verification_id`, delta fields, `mitigations_applied`, `tradeoff_options`, `target_date_probability_delta`, `decision_signoff_url`)
- `Capabilities.upgrade_url` is required when `verification_entitled` is
  false or `verifications_remaining` is 0 (not when it is `null`, unlimited)
- entitlement error `reason` matches the code (`quota_exhausted` for
  -32001, `not_entitled` for -32005); DAG error `cycle` is closed
- `p10 ≤ p50 ≤ p80 ≤ p90`; `confidence_intervals` include 10/50/80/90 and
  match the p-fields; risk driver percentages sum to ≤ 100;
  `target_date_probability`, `target_date_probability_delta`, and `tradeoff_options[].target_date_probability` all require `target_go_live_date`
- `GetProjectLatestInput` requires at least one of `project_id` or `slack_channel_id`
- `ProjectSummary` and `ProjectBaselineSummary` keep `p50 ≤ p80 ≤ p90` when present; `ProjectSummary.target_date_probability` requires `target_go_live_date`
- `VerificationResult`, `ReverifyResult`, and `StoredVerification` forbid `version_number` when `is_committed_baseline` is `false`

Dependency **cycles** are not a validation issue: servers detect them with
`analyzeDependencies` and return `-32003 INVALID_NETWORK_DAG` with the cycle.

## Using it from Python (Phase 3)

```python
import json
from jsonschema import Draft202012Validator, FormatChecker

schema = json.load(open("schemas/mcp-contract.schema.json"))
validator = Draft202012Validator({**schema, "$ref": "#/$defs/VerificationResult"},
                                 format_checker=FormatChecker())
```

Every end-anchored pattern ends in `$(?!\n)`, because Python's `re.search`
lets a bare `$` match before a trailing newline. Dates use years 0001-9999 in both validators (Python's `date.fromisoformat`
has no year 0000). The JS validator's cross-field rules (list above) are not in the schema;
Waffle should check the ones it relies on, using the invalid fixtures as tests.
