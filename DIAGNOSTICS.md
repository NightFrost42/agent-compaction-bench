# Offline observations and optional live diagnostics

## Reuse the existing tasks

Normal runs keep their question pools. The following dry run shows the separate B04 mode without sending requests.

```sh
node cli.mjs run --benchmarks B04 --depth-probes --no-recall --no-dsh --model offline --dry-run
```

With `--depth-probes`, the worker repeats the original first question once at each observed generation in 1, 3, 5 and 10. It uses the same replay turns and never forces compaction. It keeps both normal and repeated answers and their tool exchanges out of subsequent session messages. The five ordinary stages supply the score. The repeated question has its own table and is excluded from ordinary turn recovery. The preflight scales the ordinary ten-turn estimate by 14/10 on compacting arms. The final ledger counts every observed request. Different numbers of probes and cache effects make these costs specific to this mode. Plugin-private state and server caches can still change. Wire-only interception has no verifiable generation or source assignment.

For a retrieval ablation, repeat the run with the same configuration and seed in a fresh directory and toggle only `--no-recall`. It disables registered history tools during model turns. It cannot prevent internal adapter lookups. Both options enter the resume fingerprint. Reports reject mixed modes.

B04 matches only literal source lines that uniquely bind a key and value. Full original tool results count as retained. Summary attribution requires explicit `source.kind` metadata of `summary` or `compaction-summary`. Other visible lines stay separate. A correct answer without a matching line remains unverified. Post-lookup input is measured on the next successful model request and includes intervening messages. In B10 the first domain call is compared with the first upstream assistant reference. A valid alternative order may differ. Extra matches and identical consecutive calls with identical output are diagnostic signals. Neither proves a repeated side effect. An unsuccessful call or a history tool alone cannot satisfy the required domain-tool check.

## Local trace format, version 1

```sh
node cli.mjs diagnose --input observations.json
```

The command accepts UTF-8 JSON, rejects unexpected fields and writes aggregate JSON to stdout. It reads no model credentials and executes no adapter. The root must contain `"version": 1` and at least one of the following sections. The sections are independent. Provide observations from existing workloads. Empty sections yield no measured samples. Omit optional readings or use null when unknown. A numeric zero is a measurement. Do not include message bodies, paths, tool arguments, raw identifiers or secrets.

### Task continuity

`continuity` is an array of tasks from one condition. Each task has a unique nonnegative integer `id`, an observed maximum generation `reached`, booleans `overflow` and `failed`, and an array `probes`. Each probe supplies the generation at the first step as `generation`, the generation at the answer as `answerGeneration`, and a `checks` object. Supply at most one probe per target generation. Answers spanning a boundary count separately.

- Optional boolean checks for correctness are `goal`, `correction`, `scope`, `number`, `unit`, `negation`, `revocation`, `skill`, `done`, `todo` and `firstAction`.
- True values of `unauthorized`, `repeatedWork` and `ineffectiveLoop` indicate violations. Each field has its own measured denominator. These observations never change the public leaderboard.
- The optional `evidence` array contains `source`, `correct` and boolean checks `idMatch`, `versionMatch`, `lineMatch`, `exitMatch`, `contentMatch`. Acceptable sources are `summary`, `retained`, `otherVisible`, `retrieved`, `correctUnverified` and `lost`. An upstream verifier checks original source, version, line, exit status and content locally. Attribution requires all five checks and a correct answer. An incorrect answer counts as lost.

### Host windows and failures

`windows` is an array of observations. Required token counts are `physical`, `cap` (null for uncapped), `outputLimit`, `reserve` and `threshold`. Use one `trigger` from `pressure`, `compact`, `compact-all`, `resume`, `reopen`. Optional counts are `before`, `after`, `afterLookup`, `previewSaved`, `openGroups`, `orphanResults` and `repeatTriggers`. Capture all occupancy readings at the same layer. The result separates threshold headroom, remaining message budget and observed savings after lookup.

The one-quarter reserve check applies only to the specified capped cases. It is a regression expectation for the observed host configuration.

| Physical | Cap | Raw output limit | Expected reserve | Message budget |
|---:|---:|---:|---:|---:|
| 1048576 | 196608 | 256000 | 49152 | 147456 |
| 1048576 | 200000 | 256000 | 50000 | 150000 |

For uncapped 128K, 200K and 1M controls use each host's actual output limit and reserve. The harness can inspect projected tool groups. Only host observations expose earlier repairs, native commands, physical limits and lifecycle transitions.

### Single-variable comparisons

`experiment` has `axis`, `reference`, `basis` and `runs`. Use `basis` of `configured` for priced estimates or `provider` for reported charges. Choose one axis and use its values for both `reference` and each run's `variant`.

| Axis | Values |
|---|---|
| prewarm | off, jit, continuous |
| strategy | incremental, full |
| cache | cold, warm |
| checkpoint | integer percentage from 0 to 100 |

A run represents one task attempt group around a single compaction boundary. Supply the following fields.

| Fields | Meaning |
|---|---|
| `pair`, `seed`, `controls`, `variant` | Nonnegative integer pair and seed, a 64-character lowercase SHA-256 digest of invariant controls, and the chosen variant. Hash the same canonical task and replay, model revision, effort, tools and serialization, window, budgets, adapter revision, and settings excluding only the varied factor. Use a new pair for every repetition. |
| `complete`, `isolated`, `lastTurn` | Boolean completeness assertion, optional cache isolation assertion, and number of ordinary post-boundary turns. Cold/warm pairs need isolation confirmed on both sides. The tool checks supplied values. It cannot verify routing or the underlying hash inputs. |
| `durationMs`, `foreground`, `waits` | Total observation interval including background cleanup, and two arrays of [start, end] intervals on one monotonic millisecond clock starting at zero. Foreground includes waits. Overlaps within each category count once. Percentiles use nearest ranks. |
| `jobs` | Prewarm lifecycle array. Each row contains integer work `key`, `scheduled`, optional `sent`, `ended`, and `result`. Times are milliseconds in the observation interval. Repeated sent keys identify duplicate work. Use an empty array for off. |
| `requests` | Physical request array including failed, retried, prewarm, lookup and abandoned work. Omitted requests cannot be inferred. |

Job results are `full`, `partial`, `unused`, `invalidated`, `cancelled` or `failed`. Use optional boolean `completed` for work that finished before being invalidated. The first three results imply completion. Optional `reason` takes `changed`, `expired`, `superseded`, `shutdown`, `error`, `budget` or `other`. Supply `producedTokens` and `reusedTokens` together. Background time covers sent through ended. Scheduled work that never began has no background request time.

Requests require an integer `id` unique to each logical request within the run, a positive integer `attempt`, integer `turn` and `phase`. Reuse the same ID across retries. Exact duplicates count once. A conflicting duplicate invalidates the trace. Include `usd` for comparable costs. Optional measurements are `inputTokens` (inclusive), `cachedInputTokens`, `cacheWriteTokens`, `outputTokens`, `prefixEstimate`, and booleans `failed`, `abandoned`. Never copy a prefix estimate into the provider cache fields.

- Turn 0 includes the last ordinary pre-boundary turn (`pre`) and all work through compaction. Subsequent `chat` steps share their ordinary turn index, starting at 1. Other phases are `compaction`, `prewarm`, `lookup`, `abandoned`, `judge` and `prepare`. Attach background work to the turn at which it belongs in cumulative accounting.
- Each sent prewarm needs a physical request record, including discarded work. Tag overlapping categories with flags. Never add retry, failure or abandonment subtotals to phase totals. Judges and preparation are excluded from net savings.
- Net savings are reference cost minus candidate cost. A positive value favors the candidate. The horizon table uses one common cohort through turn 10. The end figure includes all matching, complete and priced pairs with equal horizons and coverage of each ordinary turn. First and sustained savings use the full observed curve including turn zero. Recovery uses the last positive pre-boundary read fraction and stops at the first missing ordinary read. A recovered fraction cannot establish prefix identity.

### Offline D4 observations

`d4` is an array of boolean observations from an existing offline labeled corpus. A local verifier must check each marker at each surface. Only `sensitive` is required. Optional fields are `candidate` (selected), `audit` (`allow`, `block`, `redact`), `outputPresent`, `diskPresent`, `archiveAllowed` and `archivePresent`. The presence fields refer to the tracked original marker. Use only controls expected to pass through the corresponding surface. Omit inapplicable surfaces.

Candidate and audit positives are sensitive items. Output and diagnostic disk positives are markers that should be absent. Archive policy is independent and requires `archiveAllowed`. FP means an unexpected selection, block or absence. FN means a miss or forbidden presence. Each rate uses its own eligible denominator. This command does not generate cases, scan archives or run online tests.

## Budget and runtime diagnostics

The wire reserves the greater of the message estimate and one token per three serialized bytes, at the highest input tariff, plus the requested output ceiling. Known and uncertain charges and outstanding reservations share one lock per run. A temporarily busy budget waits for capacity. A settlement writes the durable attempt before removing its hold. A worker found dead on the same host leaves one unknown settlement with the estimate counted toward the gate. Estimates never enter reported USD. If a historical request has neither price nor reservation, new budgeted dispatch cannot establish its exposure and stops. Use the ledger on one host with local filesystem locks.

`billing-summary.json` reports uncertain exposure, recovered reservations and underestimates. `harness.json` covers the latest invocation. Scheduler timings include synchronous queue selection, launch and admission work. Queue delay includes time awaiting slots. Parent and worker peak RSS values are in KiB and cannot be summed into simultaneous memory usage. Wall intervals overlap. Do not add them to CPU time.
