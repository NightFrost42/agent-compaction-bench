# Changelog

All notable changes to `agent-compaction-bench` are documented in this file.

## [0.9.1] - 2026-12-12

### Report navigation and paired regression review

- Lead with paired quality, points lost, severe regressions and the weakest source. Keep compression, latency, spending and coverage separate. Report the effective evidence in Markdown, offline HTML and JSON without changing the leaderboard.
- Open the weakest benchmark from the overview. Explore grouped diagnostics, change the reference arm and switch between all tasks and public sources when available.
- Plot task-weighted version differences by source with an overall paired interval and optional margin. Select a source and outcome to inspect individual records. Suppress deltas for incompatible runs.

## [0.9.0] - 2026-12-12

### Long-session diagnostics

- Track post-compaction occupancy, headroom, history-tool payloads, trigger positions and completed intervals between compactions. Report task quality alongside instant and recall-adjusted estimates. Keep unfinished intervals separate.
- Compare spend at the first aligned action boundary and over the same follow-up tasks. Reprice observed cache reads without a read discount and show spend per successful task with complete cost coverage.
- Record worker, adapter mount, CPU and scratch usage. Add `replay-trace` for isolated, fixed-response replay of locally supplied redacted messages with no leaderboard scores.

## [0.8.1] - 2026-12-12

### Optional public benchmarks and verified grading

- Add `audit-source` for pinned ContextBench v0.1 and LongBench v2 files. Check stream order, pressure and shared material without running agents, exporting source text or changing the leaderboard.
- Add optional B15 and B16 workers, verified local indexing, material-aware splits and stratified fixed and rolling papers. Default suites and automatic downloads stay unchanged.
- Verify ContextBench host snapshots with the pinned upstream v0.1 grader and offline o200k tokenizer. Keep blocked input out of the graded context. Report early failures separately from the raw verifier reward.
- Support whole-document and chunked LongBench v2 delivery with strict deterministic choice scoring. Report trigger coverage, overflow, unavailable grades and window budgets. Label external preflight cost assumptions explicitly.

## [0.8.0] - 2026-12-12

### Mixed public benchmark papers

- Freeze fixed and rolling papers from existing splits. Balance capabilities and sources, deduplicate shared material, interleave upstream difficulty and input length bands, and disclose exposure, revisits and shortages.
- Run exact paper selections with the original workers and window profiles. Bind paper identity to resume, paired comparisons and repeats. Reject incomplete papers and rolling holdouts.
- Show a separate capability-balanced quality ranking and source breakdowns in JSON, Markdown and offline HTML. Keep the existing leaderboard and billing rules.

## [0.7.1] - 2026-12-12

### Trial weighting and quality losses

- Compare equal record, task, benchmark and capability weights on the same scored cohort in JSON, Markdown and HTML. Show rank reversals separately from ties. The historical headline scores, Pareto plots and cost ledger keep their original semantics.
- Pair exact trials before computing task means in version comparisons, grouped intervals and repeated-run statistics. Keep single-trial regressions visible alongside task-level losses, perfect-to-zero transitions and worst-tail means.

### Generalization features included from the 0.7.0 development cycle

- Add read-only `analyze` / `stability` and `compare` reports for task discrimination, grouped uncertainty, ranking sensitivity, version regressions and paired costs. Separate legacy observations from matched controls.
- Add `audit-dataset`, deterministic `split` and split-aware preflight for cached public tasks. Existing profiles, task pools and default scoring stay unchanged.
- Add preflight for multiple seeds and repetitions, `series` analysis, and hashes of judge inputs. The new experiment fingerprint separates sampling from runtime, dataset and protocol controls. Earlier runs remain readable. Resume requires a matching runner.

## [0.6.0] - 2026-12-12

- Reserve estimated cost under a shared lock before every physical request. Reconcile settled attempts by identity, recover crashed workers, report uncertain exposure and count underestimates. The gate remains an estimate.
- Reuse indexes within a single preparation run, stream ledger aggregation, schedule from model and Docker queues, and report parent and worker resources.
- Reuse the first B04 question at observed depths with optional `--depth-probes`. Track source provenance and input after retrieval. Add `--no-recall`, B10 first-action diagnostics and tool-group checks. History-only calls and tool errors no longer satisfy B10's required business-tool check. Explicit no-op results no longer create phantom generations.
- Add `diagnose` for offline, body-free host observations. Separate task continuity, window and lifecycle checks, paired cache and prewarm costs, and D4 surfaces. All existing suites and question pools are unchanged. Start a fresh live run after updating the runner.

## [0.5.1] - 2026-12-12

- Index B01, B06, B07 and B13 by task ID and byte range during preparation. Isolated workers verify selected records against the sampled source. Dry runs and list-only preparation leave the cache unchanged.
- This release includes the 0.5.0 diagnostics below. Existing runs can be replayed. Changes to the runner require a fresh experiment for live execution. Budget checks still use reported spend, so simultaneous requests and missing usage can exceed the configured limit.

## [0.5.0] - 2026-12-12

- Compare eligible arms directly with shared stratified bootstrap draws, weighted retention differences, task outcomes and quality rank stability. Choose a reference in offline HTML.
- Report paired input plus output tokens and per-task latency percentiles. Separate observed compaction requests outside the foreground call, retries and judging.
- Reconcile physical requests with task attempts, including retries without results. Align net savings across fixed task cohorts after compaction and distinguish first from sustained payback. Historical results without turn landmarks retain whole-task comparisons.
- Keep raw errors and task details out of HTML and Markdown alert lists. Local JSON retains source records.

## [0.4.4] - 2026-12-12

- Check experiment identity on resume and protect read-only replay paths. Show planned coverage and omit partial ranks.
- Validate judge schemas and require exact matches for deterministic shortcuts. These scoring changes can affect judge volume and comparability with older runs.
- Preserve unknown usage, account for gateway retries and distinguish disjoint cache buckets. Budget checks and scheduler result checks read newly appended data.
- Add task-paired uncertainty, whole-task input savings, generation diagnostics, B04 source evidence, latency percentiles and post-compaction cost tracking.
- Existing results remain readable. Start a fresh run for older experiments without fingerprints or after changing a model, window or plugin. A USD budget requires explicit input and output prices for every participating model and judge. Budget stops use reported spend and can overshoot with concurrent requests or missing usage.

## [0.4.3] - 2026-12-12

### Added & Fixed
- **DSH `0.3.0-alpha.1` Compatibility (`lib/dsh-session-compat.mjs`, `lib/openai-wire.mjs`, `adapters/dsh-basic.mjs`, `adapters/dsh-plugin.mjs`, `test/dsh-session-compat.test.mjs`)**:
  - Implemented `getState(key)` and `getStates(keys)` on both writable `SessionData` and `readonlyView` in `createInMemorySessionData()` (supporting incremental `'requestHeader'`, `'requestContext'`, `'toolHistory'`, and custom `registerState(def)` states) and added `createCompatSessionDataService()` for `SessionProjectionRegistry` `sessionData` injection.
  - Updated `loadHostModules()` and `createOpenAiPiAdapter()` to treat `@deepseek-ai/dsh-llm-pi-ai` as optional and fall back cleanly to `createStandaloneOpenAiAdapter()` when `host.pi` is absent on `0.3.0-alpha.1`.
  - Preserved full three-version compatibility across DSH `0.2.2-rc.*`, `0.2.3-alpha.4`, and `0.3.0-alpha.1` with `dependencies: {}` zero-dependency invariants intact.

## [0.4.2] - 2026-12-07

### Added & Fixed
- **DSH `0.2.3-alpha.4` & `0.2.2-rc.*` Dual-Compatibility (`lib/dsh-session-compat.mjs`, `lib/config.mjs`, `lib/openai-wire.mjs`, `lib/session-runner.mjs`, `adapters/dsh-basic.mjs`, `adapters/dsh-plugin.mjs`, `test/dsh-session-compat.test.mjs`)**:
  - Added `hasDshSessionRuntime`, `resolveDshSessionAnchorPkg`, and `loadDshSessionModule` to detect and load `Session`/`SessionStore` from either `@deepseek-ai/dsh-session` (`0.2.2-rc.*`) or `@deepseek-ai/dsh-session-store` (`0.2.3-alpha.4+`).
  - Added `createInMemorySessionData` and `createDshSession` to support both legacy `Session.create(...)` and `0.2.3-alpha.4` `Session.fromData(data, { mode: 'create' })` with incremental `evaluateState` and stable `readonlyView()`.
  - Updated `DshBasicAdapter.mount` and `DshPluginAdapter` compat context to support `BasicCompactionEngine` injecting `sessionProjections` (`SessionProjectionRegistry` or lightweight compat fallback) and awaiting child Cordis service initialization (`async [Service.init]()`), plus offline unit regression tests in `test/dsh-session-compat.test.mjs`.
- **Wire Attempt Timeout & Cross-Platform Test Runner (`lib/openai-wire.mjs`, `scripts/run-tests.mjs`, `package.json`, `test/core-bugfixes.test.mjs`)**: Kept wire timeout timers ref'd during active retry attempts and added cross-platform Node test discovery (`scripts/run-tests.mjs`) for `npm test`.
- **Fairness & AI-Assisted Disclosure (`README.md`, `README.zh-CN.md`)**: Added and surfaced fairness, impartiality, and AI-assisted development disclosures at the top of both README files.

## [0.4.1] - 2026-12-05

### Fixed
- **DSH Disjoint 3-Bucket Stream Usage (`lib/openai-wire.mjs`)**: Added `toDisjointStreamUsage` so `createStandaloneOpenAiAdapter` emits disjoint `inputTokens` / `cacheReadTokens` / `cacheWriteTokens` / `outputTokens` plus `totalTokens` matching `@deepseek-ai/dsh-llm-pi-ai` and `@deepseek-ai/dsh-token-meter` without double-counting cached tokens (leaving `normUsage` and billing ledgers untouched).
- **B12 Grounded-History Judge (`workers/b12.mjs`, `lib/dataset-utils.mjs`, `workers/_common.mjs`)**: Passed full `slicedHistory` (preserving turn, day, and logical timestamps with a `160,000`-char anchor+tail truncation guard) in KV-prefix-cache-friendly order ahead of the assistant response, updated grounding rules so real historical details are no longer penalized as `forbidden_violated`, recorded `judgeGroundedHistory: true`, and added optional `reasoningEffort` / usage return to `runLlmJudge`.
- **B11 Evidence-Grounded Bidirectional Judge (`workers/b11.mjs`, `lib/dataset-utils.mjs`)**: Extracted `±1` evidence excerpts from `qItem.evidence` `dia_id`s (preserving agent turn input without `blip_caption`), tightened `cat=1..4` multi-item completeness & date/entity accuracy rules while exempting non-contradictory extra conversation details, fixed `cat=5` premise-correction grading when naming the real entity, and tagged judge outputs with `judgeVersion: 'b11-v2-evidence-grounded'`.

## [0.4.0] - 2026-12-04

### Added
- **Same-Scale `long-100k` 6-Dimension Track (`--profile long-100k`, `--window-scale 100k`)**: Added full 100K long-window track (`contextWindow=100000`, `thresholdRatio=0.80`, `retainRatio=0.10`) with continuous multi-task `chain:` shifts across `B02/B03/B06/B07/B09/B10/B11/B12/B14` (`B06` 3×7-issue, `B07` 3×6-issue, `B10` 1×40 airline + 3×35 retail mutating chains) and `[Window-Incompatible]` auto-badging under `<= 40K` strict windows.
- **2D Pareto Scatter Plot & Upgraded Engineering Radar (`lib/charts.mjs`)**: Added synchronized static SVG + interactive HTML 2D Pareto scatter plots featuring compacting-arm focused X-axes, 70% usable-gate reference guide, true 2D bounding-box and scatter-dot collision avoidance, soft leader lines, and arm-color label swatches; upgraded Engineering Radar with `log2` relative E2E speed, task-weighted KV cache recovery, and reference `Cum R (×)`.
- **Smart `--resume` & Work-Stealing Scheduler (`lib/scheduler.mjs`)**: Added deterministic non-transient failure skipping (`DETERMINISTIC_NON_TRANSIENT_FAILURE_RE`, incl. `SUMMARY_ALL_FAILED`, overridable via `--retry-failed`), cross-model work-stealing with Docker pending-demand caps, configurable `dockerConcurrency`, `step/end` + `sessionMemory` plugin telemetry hooks, and collision-free Docker container naming.

### Changed & Fixed
- **Pareto Gate, Linear Savings Dominance & Risk Summary Clarity (`lib/metrics.mjs`, `lib/charts.mjs`, `lib/report.mjs`)**: Raised `MIN_FRONTIER_QUALITY_PCT` to `70%` and switched Pareto compression dominance to linear `Token Savings %` (`±3.0%` dead-zone, quality `±1.0 pp`); aligned `[BASELINE_INCOMPLETE]` retention denominators, paired `Total Cost Δ%` / `E2E Δ%`, full-attempt `Total USD`, and per-arm failure attribution in executive summaries (keeping `AUDIT_RETRY` strictly inside diagnostics).
- **Wire Streaming Timeouts, Protocol & 100K Fixes (`lib/openai-wire.mjs`, `lib/session-runner.mjs`, `workers/_common.mjs`, `workers/b03.mjs`, `adapters/`)**: Replaced fixed 210s/240s timeouts with dual first-byte (`180s`) / per-chunk idle (`120s`, `WIRE_STREAM_IDLE_TIMEOUT`) + `600s` total (`callModelWithRetry` `660s` + `AbortSignal.any`) streaming guards; normalized DSH `tool/result` `role: 'tool'` + `toolCallId`, namespaced `B03` chain `call_id`s, narrowed `B10` email follow-up regex, bounded 100K `dsh-basic`/`naive-summary` token limits, and switched `resolvePythonExecutable` module probing to lightweight `importlib.util.find_spec` (`45s` timeout + explicit env `ETIMEDOUT` fallback).

## [0.3.0] - 2026-12-02

### Added
- **Anti-Leakage Calibration Gate**: Added `adapters/head-drop.mjs` (extreme-amnesia baseline retaining only `retainTokens` with tool-call/toolResult pairing intact) and `scripts/calibrate-discrimination.mjs` (`GOOD_SIGNAL` / `LEAK_SUSPECT` / `DEAD_TASK` / `NO_TRIG` sensitivity audit), plus offline `test/anti-leakage.test.mjs`.
- **Built-in `~5×` Pareto Baseline (`naive-summary`)**: Added DSH-free single-turn summarizer `adapters/examples/naive-summary.mjs` (shorthand `naive-summary` / `builtin:naive-summary`) respecting `assertThresholdAlignment` with `maxTokens = max(256, round(droppedTokens / 5))`.
- **Zero-Truncation Data Prep & Pure-Node Parquet**: Added hard rejection of HF `datasets-server` `truncated_cells` (`assertNoTruncatedCells`) in `scripts/prepare-datasets.mjs` and zero-dependency pure-JS Parquet/Snappy/Thrift/RLE reader `lib/parquet-mini.mjs`.
- **Four New Pure-Node Public Benchmarks (`B11–B14`) & Suite Expansion**:
  - `B11` LoCoMo (`workers/b11.mjs`, 15 stratified early-evidence tasks, adversarial cat-5 amnesia guard).
  - `B12` Ornn8 Companion Memory (`workers/b12.mjs`, public dataset only, 15 high-suffix-padding tasks across 5 personas).
  - `B13` OpenAI MRCR (`workers/b13.mjs`, pure-Node Parquet decoding + deterministic prefix & `SequenceMatcher` scoring across `2n`/`4n`/`8n`).
  - `B14` MemoryAgentBench (`workers/b14.mjs`, `Conflict_Resolution` multi-hop/single-hop memory overwrite tasks).
  - Expanded `B01` LongMemEval to 16 curated tasks, restored 6 capability dimensions (`memory`, `precision`, `instruction`, `fidelity`, `coding`, `policy`), added `roleplay`, `core`, `quick`, `b01-b14`, and `full` suite presets, raised `--concurrency` ceiling to `32`, and regenerated `examples/sample-report/{en,zh}/`.

### Changed & Fixed
- **Anti-Leakage & Grading Repairs (`P0`, `B02`, `B03`, `B04`, `B05`, `B07`, `B10`)**: Removed synthetic answer leaks and added neutral retain-tail padding, fixed `B03` early-only atom selection, `B05` JSON criteria partial-credit parsing, `B07` Mocha JSON f2p/p2p test matching, `B10` mutating tasks + zero-tool guard, and `runLlmJudge` trailing-JSON / thinking-truncation retry hardening.
- **Removed Zero-Signal Legacy `B11`**: Retired the synthetic BrowseComp-Plus + injection suite (`KILL` verified by blinded provenance calibration) and cleaned all references across workers, docs, and tests.

## [0.2.0] - 2026-12-01

### Added
- **Reproducible Sample Reports (`npm run sample-report`)**: Added [`scripts/generate-sample-report.mjs`](./scripts/generate-sample-report.mjs) and generated neutral `B01–B11` demonstration artifacts under [`examples/sample-report/en/`](./examples/sample-report/en/) and [`examples/sample-report/zh/`](./examples/sample-report/zh/).
- **Dual Visualization & Live Bilingual Support (`lib/charts.mjs`, `--lang en|zh`)**:
  - Added static light-theme SVG charts (`charts/capability-radar-*.svg`, `charts/engineering-radar-*.svg`) with centered layout, `<tspan>` axis label wrapping (no edge clipping), and automatic bar-chart fallback when `< 3` capability dimensions are active.
  - Added self-contained offline interactive `report.html` (zero CDN, hover tooltips with raw values and deltas, bilingual hover glossary & formula cards `HELP_GLOSSARY`/`data-help` across Section 1/3/4 headers and badges, arm pill checkboxes, `All Benchmarks` / `Official-Only` live toggle, and real-time `中文 / EN` language switching).
- **Pre-Run Storage & Cost Preflight + Automated Dataset/Env Setup**:
  - Added `lib/preflight.mjs` (`buildPreflightPlan`, `formatPreflightPlan`) and `cli.mjs run` flags (`--dry-run`, `-y`/`--yes`, `--no-auto-prepare`) to inspect cache/Docker/Python readiness, disk headroom, and priced/reference USD cost before downloading or calling APIs.
  - Upgraded `scripts/prepare-datasets.mjs` with `--profile`, targeted Docker task selection, mirror support (`HF_ENDPOINT`, `HF_DATASETS_SERVER`, `PIP_INDEX_URL`, `GITHUB_MIRROR`), automated `B05` Harbor image builds, and automated `B09`/`B10` Python venv setup.
  - Added GitHub Actions CI workflow (`.github/workflows/ci.yml`), repository metadata (`package.json`), and header badges / community acknowledgements in `README.md` and `README.zh-CN.md`.
  - Added deterministic 3-line executive summary blocks (`buildDeterministicSummaryLines`) and clean separation of completed `AUDIT_RETRY` events from real anomalies and grouped `NO_TRIGGER_DRIFT` alerts.
- **Custom Per-Benchmark Sampling & Weighted Scoring Replay**:
  - Added `--bench-limits` / `benchLimits` config overrides (`benchLimits[benchId] > --limit > quickLimits[benchId] > full`).
  - Added `--weights` / `weights` (non-`P0` benchmark IDs or the 6 capability categories `memory`, `instruction`, `fidelity`, `coding`, `policy`, `web`) across `run`, `report`, and `replay`, with mandatory transparent disclosure of effective normalized weights in `report.md`, `summary.json`, and `report.html`.
- **Scheduler Reliability & Repo Hygiene**:
  - Refactored `lib/scheduler.mjs` for dynamic FIFO queue-tail retries (`--job-retries <0..5>`) on transient upstream errors while inspecting both worker exit codes and latest `results/*.jsonl` status records (never retrying plugin logic errors or `BUDGET_HARD_STOP`).
  - Added automated open-source hygiene scanning (`scanRepoHygiene`) to `npm run check` and expanded `.gitignore` rules for local configs and scratch scripts.
- **Benchmark Provenance & `Official-Only` Reporting**: Tagged `manifests/curated.json` entries with `origin` (`official`, `official-adapted`, `synthetic`), disclosed `B02`/`B11` stress adaptations, added `--official-only` filtering, and generalized `pluginToolsCalled` telemetry while removing plugin-specific tool hints from worker prompts.

### Changed
- **Metrics v2 Anti-Distortion Upgrades**:
  - Upgraded Section 3 ranking & Pareto quality axis from unweighted Mean-of-Ratios to task-weighted `Pooled Acc %` / `Pooled Ret. %` across all non-`P0` benchmarks (plus `Macro RoM %` and 2D ε-Pareto Frontier role badges over `(Quality, Compression)`).
  - Fixed Section 3 denominator unification (`allSamples`), same-scale compression ratio pairing (`compressionRatioSource`), weighted geometric mean `R`, total-USD `Total Cost Δ%`, total-steps `Total Steps Δ%`, task-weighted `E2E Wall` telemetry (`Mean E2E (s)`, `E2E Δ%`, Section 4 `Δ E2E (s / %)`), attempted Section 4 pairing, and `N/A (inline)` reporting for `wireIntercept` / `wireProxy` arms.
  - Enforced benchmark-level `uncompressed === 0%` Floor classification, excluded undeclared historical extra arms by default when `resolved-config.json` exists (`--include-extra-arms` to opt in), and added B11 empty-`r1` fallback to `r2`.
- **Packaging**: Updated `package.json` to `0.2.0` with an explicit `"files"` publish allowlist.

## [0.1.0] - 2026-11-30

### Added
- Initial open-source release of `agent-compaction-bench` (zero external npm runtime dependencies, Node.js `>= 20`).
- Strictly isolated per-arm worker subprocess architecture across `P0` calibration and `B01–B11` benchmarks.
- Pluggable adapter layer (`uncompressed`, `dsh-basic`, `dsh-plugin`, `generic-fn`) with `PLUGIN_COEXISTENCE_FORBIDDEN` coexistence lock and `assertThresholdAlignment` pre-flight validation.
- CLI (`doctor`, `init`, `prepare`, `run`, `report`, `replay`), deterministic sampling (`curated` / `random --seed` / `custom`), file-locked billing ledger with soft/hard budget guards, and offline test suite including Metrics v2 mandatory assertions.
