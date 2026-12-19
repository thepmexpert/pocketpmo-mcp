# pocketpmo-mcp

**Read-only MCP server exposing PocketPMO's computational core — PERT, CPM,
Monte Carlo, EVM, risk scoring — as typed tools over stdio.**

Agents ask, PocketPMO computes. Any MCP host (Hermes, Claude Desktop, the
waffle-os coordinator, agent packs) can now run forecast queries against
PocketPMO project data without a human driving the UI.

Part of the **PocketPMO × Waffle OS** bundle: PocketPMO is the workspace,
Waffle is the staff.

---

## Quickstart

```bash
git clone https://github.com/thepmexpert/pocketpmo-mcp && cd pocketpmo-mcp   # no dependencies
npm test                                     # needs Node ≥ 20.11 — see below
node demo/demo.mjs                           # end-to-end demo transcript
```

> **Node version:** the server itself runs on Node ≥ 18 (zero-dep ESM, no
> test-runner involvement). The **test suite** needs Node ≥ 20.11: it uses
> `node:test`'s `describe`/`it` (stable from Node 20) plus MockTimers via the
> options-object `enable()` and `setTime()`, both added in Node v20.11.0.

Serve over stdio (what MCP hosts launch):

```bash
echo '{"jsonrpc":"2.0","id":1,"method":"ping"}' | PMO_PROJECTS_DIR=./data node server.js

# installed from npm instead of a checkout:
echo '{"jsonrpc":"2.0","id":1,"method":"ping"}' | PMO_PROJECTS_DIR=./data npx -y pocketpmo-mcp
```

## Project data

Projects are read from JSON export files in `PMO_PROJECTS_DIR`
(default `./data`). Export them from the PocketPMO app (pocketpmo.com); the
schema is the PocketPMO project object — see `data/sample-project.json` for
a complete example (activities with distributions, EVM milestones, risks,
cost ledger). Malformed files are skipped with a warning; the server never
crashes on bad input.

## Tools (all read-only)

| Tool | Input | Returns |
|---|---|---|
| `list_projects` | — | projects with counts, dir, warnings |
| `get_project` | `project` | schedule/budget metadata + data-shape counts |
| `pert_estimate` | `project`, `targetDuration?` | per-activity expected/variance/stdDev, roll-up, P(completion ≤ target). Assumes independent activity durations — correlated durations (shared resources, common risks) make the true variance larger; treat roll-up as optimistic |
| `critical_path` | `project` | es/ef/ls/lf/float, critical set, project duration |
| `monte_carlo` | `project`, `iterations?`, `targets?`, `seed?` | p10/p50/p90 (R-7), mean/σ, P(≤ target), criticalActivityFrequency |
| `evm_metrics` | `project`, `statusDate?` | PV, EV, AC, CPI, SPI, EAC, VAC, timeline % (EAC/VAC null when CPI can't be computed, e.g. AC=0 or EV=0). AC is derived (milestone cost × progress, also as `derivedActualCost`); with a cost ledger, `ledger` adds recorded spend to the status date (`actualCostFromLedger`, `committedCostFromLedger`) beside it, never in its place |
| `portfolio_rollup` | `statusDate?` | cross-project PERT totals + EVM aggregates over ALL projects; projects that fail to load or carry no data are skipped and reported. Independence assumed; CPI/SPI computed from summed EV/AC/PV, never averaged from project indices; PERT + EVM only (no Monte Carlo) |
| `risk_register` | `project` | risks scored P×I, ranked |
| `calibration_history` | `projectId?` | the project's own forecast-vs-actual record used for coaching: trail status (no_trail / insufficient_data / ready), bias label, per-series signed/absolute error means, precision trend, resolved entries newest-first (capped at 20). Omit `projectId` for a per-project status list. Fewer than 3 usable resolved entries is `insufficient_data` with no numeric claims; entries with missing or impossible dates are excluded and reported, never scored. No ratings, no peer comparison |

Design guarantees:

- **Deterministic** — seeded LCG RNG; identical calls return identical output.
- **Fail-soft** — any tool failure is an in-band `isError` result; the server
  keeps running. `issues[]` in responses flags suspect inputs (never silently
  fabricates statistics).
- **Read-only** — no tool writes to project data. Write-back is a future
  milestone gated on PocketPMO cloud persistence.
- **Faithful semantics** — the calculators are ports of the app's
  `pertCalculator`, `cpmCalculator`, `monteCarloEngine`, `evmCalculator`;
  each documents its source function in `lib/calculators.js`.

### Structured output and issue codes

Every tool lists an `outputSchema` (`lib/outputSchemas.js`), and every
successful result carries its payload twice: as `structuredContent` for
clients that read structured results, and as JSON text in `content` for those
that do not. Error results (`isError: true`) carry only the text message. In
bridge mode the per-project tools (`pert_estimate`, `critical_path`,
`evm_metrics`, `risk_register`, `monte_carlo`, and `calibration_history` with
a `projectId`) answer with an envelope around PocketPMO's hosted result
(`project`, `source`, `result`, `issues`); `portfolio_rollup` is flat, and
`calibration_history` without a `projectId` lists the projects directory
locally, as in local mode.

Every entry in an `issues[]` array has a stable `code` and a `severity`
(`lib/issueCodes.js`) next to its human-readable `message`, so a client can
act on the code without parsing text. Codes are part of the contract:
adding one is not a breaking change, renaming or removing one is. Issues
never fail a call (warn and continue); `error` marks an item that was left
out or has no usable result, `warning` an input that was repaired, `info` an
adjustment within documented limits.

| Code | Severity | Meaning |
|---|---|---|
| `ACTIVITIES_EMPTY` | error | No activities to analyse. |
| `ACTIVITY_ID_MISSING` | error | An activity has no id; it is left out. |
| `DUPLICATE_ACTIVITY_ID` | error | Two activities share an id; references to it are ambiguous. |
| `DEPENDENCY_CYCLE` | error | Activities depend on each other in a loop; they cannot be scheduled. |
| `PREDECESSOR_UNKNOWN` | warning | A predecessor reference matches no activity; it is ignored. |
| `DEPENDENCY_TYPE_UNSUPPORTED` | warning | A dependency declares SS/FF/SF or a lag; it is treated as finish-to-start with zero lag. |
| `DURATION_INVALID` | warning | An activity duration is not a positive finite number; a fallback is used. |
| `ESTIMATES_INVALID` | error | Three-point estimates are missing or invalid; the activity has no PERT statistics. |
| `ESTIMATES_OUT_OF_ORDER` | warning | Estimates violate optimistic <= most likely <= pessimistic; they are sorted. |
| `ACTIVITY_EXCLUDED_FROM_ROLLUP` | error | An activity has no finite statistics and is left out of the roll-up. |
| `DISTRIBUTION_NOT_OBJECT` | warning | A distribution is not an object; the default distribution is used. |
| `DISTRIBUTION_TYPE_UNKNOWN` | warning | A distribution type is not recognised; triangular is used. |
| `DISTRIBUTION_PARAM_INVALID` | warning | A distribution parameter is not usable; it is replaced or clamped. |
| `DISTRIBUTION_MEAN_IGNORED` | warning | A triangular distribution states a mean that disagrees with its triple; the mean is ignored. |
| `DISTRIBUTION_KEY_UNKNOWN` | warning | A distribution names no known activity; it is ignored. |
| `BUDGET_INVALID` | warning | The budget is not a usable number; 0 is used. |
| `IN_PROGRESS_VALUE_INVALID` | warning | The in-progress value is out of range or not a number; it is clamped or defaulted. |
| `MILESTONE_INVALID` | warning | A milestone percentage or cost is not usable; it is clamped. |
| `MILESTONE_PROGRESS_UNKNOWN` | warning | A milestone progress value is not recognised; the milestone earns nothing. |
| `MILESTONE_PERCENT_OVER_100` | warning | Milestone percentages total more than 100; earned value may exceed BAC. |
| `DATE_INVALID` | warning | A date is not a valid YYYY-MM-DD date or timezone-qualified timestamp; it is not used. |
| `DATES_MISSING` | warning | The start or finish date is missing; the timeline percentage is 0. |
| `DATE_RANGE_INVALID` | warning | The finish date is not after the start date; the timeline percentage is 0. |
| `EXPENSE_INVALID` | error | A cost ledger expense has no valid date, amount or type; it is left out of ledger spend. |
| `EXPENSES_TRUNCATED` | warning | The cost ledger has more entries than PocketPMO accepts; the oldest were combined. |
| `RISK_INVALID` | error | A risk needs an id, probability and impact on the 1-5 scale; it is left out. |
| `RISK_DUPLICATE_ID` | error | A risk repeats an earlier risk id; it is left out. |
| `ITERATIONS_ADJUSTED` | info | The iteration count was moved into the allowed range. |
| `TARGETS_TRUNCATED` | warning | Targets beyond the cap were ignored. |
| `CALIBRATION_ENTRY_INVALID` | error | A calibration entry is unusable; it is left out. |
| `CALIBRATION_FIELD_INVALID` | warning | A calibration field is not usable; it is sent as null or a default. |
| `CALIBRATION_VALUE_CLAMPED` | warning | A calibration value is outside the allowed range; it is clamped. |
| `CALIBRATION_TEXT_TRUNCATED` | warning | A calibration text field is too long; it is cut. |
| `CALIBRATION_TRAIL_TRUNCATED` | warning | Only the newest calibration entries were sent. |

## PocketPMO bridge (1.0)

Set `PPMO_API_KEY` (PocketPMO paid plans) and the server becomes a bridge to
PocketPMO's hosted MCP service, so the numbers come from PocketPMO's own
engine rather than a local copy of it:

| Setting | Meaning |
|---|---|
| `PPMO_API_KEY` | API key (secret). Unset: local calculators, deprecated. |
| `PPMO_ORGANIZATION_ID` | Organization id; optional with an org-prefixed key (`ppmo_live_<org>__…`). |
| `PPMO_ENDPOINT` | Defaults to `https://mcp.pocketpmo.com/mcp`; https only (http allowed for loopback). |

In bridge mode:

- `pert_estimate`, `critical_path`, `evm_metrics` and `risk_register` read
  the export file locally and send its data to the hosted `compute_pert`,
  `compute_critical_path`, `compute_evm` and `score_risks`. The response is
  `{project, source: "pocketpmo", result, issues, read_only}`; `result` is the
  contract result. `monte_carlo` maps to `simulate_schedule`,
  `calibration_history` for one project to `compute_calibration`, and
  `portfolio_rollup` sums PocketPMO's per-project `compute_pert` and
  `compute_evm` results (only the sums and the CPI/SPI of the sums are
  taken locally). Export ids that do not fit the contract's id pattern are
  aliased on the wire and translated back. Data the hosted tools would
  misread is refused or reported, never guessed: risks without integer 1–5
  probability and impact and duplicate risk ids are left out and listed in
  `issues`; SS/FF/lag predecessors are sent as finish-to-start and listed;
  a missing budget or milestone cost, or a percentage outside 0–100, is an
  error.
- The hosted compute tools are listed as well (see the "stdio bridge" column
  of the table in `contract/README.md`), with `structuredContent` and
  `organization_id` defaulting to the configured one. `preview_whatif` is not
  bridged: it needs a verification run stored through the hosted verify flow.
  Project reads, writes and events are not bridged either: they are scoped
  to Slack channels an app owner shared a project with.
- Only file discovery stays local: `list_projects`, `get_project` and
  `calibration_history` without a `projectId`.
- Hosted errors (not entitled, invalid input, rate limits) come back in-band
  with the upgrade link where there is one. Timeouts, dropped connections,
  `-32004`/`-32500` and HTTP 429 are retried three times (500/1500/3500 ms,
  or, when larger, the server's hint within 3.5 s: `retry_after_ms` in
  milliseconds, or the `Retry-After` header as delta-seconds or an HTTP date;
  a longer hint ends the retries). The 15 s deadline covers reading the reply,
  SSE replies are read to the matching response, and an `Mcp-Session-Id`
  from the server is sent on later requests. A key or endpoint that is set
  but unusable is reported on stderr at startup and in each calculation
  result; failures of individual hosted calls are reported in-band only.

Without a key, the calculation tools add a `notice` field saying the
local calculators are deprecated. **2.0** removes them; the server then
needs a key for calculations. `lib/hosted-tools.json` is generated from the
contract with `node scripts/gen-hosted-tools.mjs` (a test fails on drift).

## Calibration history

`calibration_history` reads the calibration trail the app records on each
project (weekly finish forecasts and, once a week resolves, the actual
finish date and the signed whole-day errors against it). It is the
project's own forecast-vs-actual record used for coaching — no scores, no
ratings, no peer comparison.

The lib (`lib/calibration.js`) is a port of the app's
`calibrationMetrics.js` and mirrors its semantics exactly: entries are
usable only when resolved with a real calendar `actualFinishDate`
(impossible dates like `2026-02-30` are excluded, and the exclusion is
reported); the `defendable` and `promised` series are computed
independently over the entries that recorded each forecast type; fewer
than 3 usable entries is an explicit `insufficient_data` with no numeric
claims; a non-finite stored error is excluded from its series, never
propagated. Older exports without a `calibrationTrail` key read as an
honest `no_trail` status, never an error. The entry list in a response is
capped at 20 (newest first) and the cap is reported.

## Shared contract with Agent Waffle (`contract/`)

`contract/` is `@pocketpmo/mcp-contract` 1.7.0: the shared types, JSON
Schema, error codes, retry policy and golden fixtures for the Waffle ×
PocketPMO tools (verification, project memory, stateless compute,
channel-shared project reads, Slack-approved writes, and events). It defines
the contract only; the hosted server implements it separately. See
[`contract/README.md`](https://github.com/thepmexpert/pocketpmo-mcp/blob/main/contract/README.md)
(absolute link — `contract/` is not part of the npm tarball).

## Register with Hermes

```yaml
# ~/.hermes/config.yaml
mcp_servers:
  pocketpmo:
    command: "node"
    args: ["/absolute/path/to/pocketpmo-mcp/server.js"]
    env:
      PMO_PROJECTS_DIR: "/absolute/path/to/project-exports"
```

Restart Hermes; tools appear as `mcp_pocketpmo_list_projects`, etc.

## Register with Claude Desktop

```json
{
  "mcpServers": {
    "pocketpmo": {
      "command": "npx",
      "args": ["-y", "pocketpmo-mcp"],
      "env": { "PMO_PROJECTS_DIR": "/absolute/path/to/project-exports" }
    }
  }
}
```

`npx -y` fetches the package from npm on first launch (Node ≥ 18). To run a
checkout instead, set `"command": "node"` and point `args` at the absolute
path of `server.js`.

## Register with Claude Code

Project scope (`.mcp.json` in the repo root) or user scope (`~/.claude.json`):

```json
{
  "mcpServers": {
    "pocketpmo": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "pocketpmo-mcp"],
      "env": { "PMO_PROJECTS_DIR": "/absolute/path/to/project-exports" }
    }
  }
}
```

## Register with Cursor

`~/.cursor/mcp.json` (global) or `.cursor/mcp.json` (per project) takes the
same `mcpServers` block. In VS Code, add the server through the MCP pane in
Settings.

## Waffle OS agent packs

The `pmo-analyst` pack declares all 9 tools in `tools/mcp.servers.json`
(`origin: "mcp:pocketpmo"`, `x-waffle.read_only: true`) and consumes them via
its `pocketpmo-forecast-query` skill. Other PM-domain packs
(portfolio-pmo-manager, project-controls-lead, senior-project-manager,
project-manager, program-manager) inherit by copying the same
`mcp.servers.json` block and adding the tools to their permissions.

Launch the server from a pack context by pointing `PMO_PROJECTS_DIR` at the
organisation's project export directory.

## Error policy and limits

Two distinct error channels, per the MCP convention:

- **JSON-RPC protocol errors** (`-32600`/`-32601`/`-32602`/`-32700`): malformed
  JSON, unknown method, invalid params shape, oversized input lines.
- **Tool-level error results** (`isError: true` inside a successful
  `tools/call` response): unknown tool, project not found, empty projects
  directory, malformed project data, domain validation failures. Expected
  domain errors carry operator-facing messages; unexpected internal errors are
  logged to stderr with full detail and reported in-band as a generic
  "internal tool error" so internals never leak to clients.

Absolute filesystem paths never appear in tool responses — the configured
projects directory is logged to stderr only.

Input limits (env-tunable, read per request):

| Limit | Default | Effect |
|---|---|---|
| `PMO_MAX_MESSAGE_BYTES` | 1048576 | Lines above the cap are rejected with `-32600` before `JSON.parse`; the server keeps serving. |
| `PMO_MAX_TARGETS` | 100 | `monte_carlo` uses only the first 100 targets. |
| `PMO_MAX_ITERATIONS` | 20000 | `monte_carlo` iteration clamp (dynamic env read). |
| `PMO_MAX_ACTIVITIES` | 5000 | `monte_carlo` rejects larger networks in-band, naming the limit. |
| `PMO_MAX_CONCURRENT` | 2 | Live `monte_carlo` runs beyond the cap get a predictable busy rejection. |

The pipeline cap (`MAX_PENDING` = 1000 admitted responses) and the per-file
read gates (symlink/regular-file/size) are documented in the source.

## Responsiveness and cancellation

`monte_carlo` runs on a yielding, cancellable engine: the simulation returns
to the event loop every 250 iterations (ping/protocol handling never
starves), honours `notifications/cancelled` (a cancelled request gets no
response, per the MCP cancellation contract), and emits
`notifications/progress` when the request carries a
`_meta.progressToken`. Results are identical to the synchronous engine for
the same seed. CPM evaluation inside the simulation is a topological
single-pass (O(V + E) per iteration) whose output is pinned byte-identical
to the app-port `cpmNetwork` by a randomized equivalence test.

## Architecture

```
server.js           MCP framing (initialize/ping/tools/list/tools/call) + 9 handlers
lib/calculators.js  PERT · CPM · Monte Carlo · EVM (pure, documented ports)
lib/calibration.js  calibration trail metrics (port of the app's calibrationMetrics.js)
lib/projects.js     JSON export-file store (tolerant loader)
data/               sample project fixture
demo/demo.mjs       real-subprocess E2E demo → markdown transcript
contract/           shared Waffle × PocketPMO MCP contract (schema, types, fixtures)
server.json         official MCP Registry metadata (published with mcp-publisher)
test/               node:test suites (zero deps; run on Node ≥ 20.11)
test/golden/        parity goldens taken from the app's calculators
```

## Parity with the app

The local calculators (the deprecated mode without `PPMO_API_KEY`) are ports of the PocketPMO app's
(`cloudpocketpmo/src/utils/{cpmCalculator,pertCalculator,monteCarloEngine,evmCalculator}.js`),
and they must stay faithful to them. `test/parity.test.js` enforces that:
`test/golden/*.json` hold the app's own results for fixed cases (linear chain,
diamond, merge node, independent terminals, disconnected networks,
zero-duration milestones, cycles, seeded Monte Carlo runs, EVM status dates),
each file naming the app commit it came from, and the local ports must match
them within a stated tolerance. The harness covers the local ports only; in
bridge mode the app's own engines answer, and `test/bridge.test.js` covers the
mapping to them.

When an app calculator changes, regenerate the goldens from an app checkout
(with its `node_modules` installed) and port the change in the same PR:

```bash
TZ=UTC node scripts/gen-golden.mjs --app ../cloudpocketpmo
```

Divergences are allowed only where `test/golden/parity.js` lists them with a
reason. For those, the bridge's own output is pinned, so a port change still
fails the build until the goldens are regenerated. Today's list:

| Calculator | Case | Status |
|---|---|---|
| CPM | unknown predecessor reference | open: the app leaves the activity unscheduled; the bridge drops the reference and reports it |
| PERT | reversed or negative triple | deliberate: the bridge answers NaN, as the app's UI never stores one |
| PERT probability | zero stdDev | deliberate: the bridge answers a deterministic 0 or 1 for zero spread (the app answers 50%) |

## Roadmap

1. **v0.3** — read-only over export files: nine forecast
   tools, portfolio roll-up, calibration history, the shared Waffle ×
   PocketPMO contract, npm distribution. ✅
1. **v1.0 (this release)** — bridge to PocketPMO's hosted compute tools
   (contract 1.4.0); local calculators deprecated. ✅
1. **v2.0** — local PERT/CPM/EVM/risk calculators removed; calculations need
   a PocketPMO key.
2. **Next** — write tools (actuals capture, status returns) after PocketPMO's
   projectRepository → Supabase persistence ships; approval-gated in waffle.
3. **Later** — hosted endpoint and the `pocketpmo-connector` pack as a
   first-class distributable; watcher integration (project change → waffle
   health review); scheduler jobs (Monday portfolio briefing with live
   CPI/SPI).

## License

MIT — see [LICENSE](LICENSE).
