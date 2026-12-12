<div align="center">

# agent-compaction-bench

**Fair, model-agnostic, subprocess-isolated benchmarking for AI agent context compaction.**

Turn context-compaction plugins and standalone algorithms into distortion-free **Metrics v2** Pareto leaderboards, KV cache recovery curves, and interactive offline visual reports across `P0` + `B01–B14`.

[English](README.md) · [简体中文](README.zh-CN.md)

[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520-339933?style=flat-square&logo=node.js&logoColor=white)](package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-22A06B?style=flat-square)](LICENSE)
[![Languages](https://img.shields.io/badge/docs-English%20%7C%20%E4%B8%AD%E6%96%87-0F766E?style=flat-square)](README.zh-CN.md)

Subprocess Isolation · Metrics v2 · 2D ε-Pareto Frontier · KV Cache Recovery · Offline Interactive Reports

[Sample Preview](#live-sample-report-preview-b01b14-on-gpt-41) · [Storage & Cost Guide](#storage--api-cost-guide-before-you-run) · [Quickstart](#3-step-quickstart-doctor--init--run---profile-smoke) · [Adapters](#adapter-contracts-dsh-plugin--generic-fn) · [Arena & Weights](#n-way-arena-custom-sampling---bench-limits--weighted-replay---weights) · [Fairness & AI Notice](#fairness-impartiality--ai-assisted-development-disclosure) · [Changelog](CHANGELOG.md)

</div>

---

## Fairness, Impartiality & AI-Assisted Development Disclosure

- **Fairness & Impartiality Commitment**: `agent-compaction-bench` is a neutral, model-agnostic, and plugin-agnostic open-source evaluation harness. All competing arms run in isolated subprocesses under uniform aligned trigger/retain budgets, identical task sets, paired baseline denominators, and open, auditable grading scripts and `results/*.jsonl` transcripts—without vendor favoritism or hidden score adjustments.
- **AI-Assisted Development Notice**: Large portions of this repository—including harness code, prompt templates, and LLM-as-a-Judge rubrics—were developed and maintained with AI assistance. AI-generated artifacts and automated judges inevitably have occasional gaps, blind spots, or edge-case oversights.
- **Feedback & Issue Reporting**: If you encounter any **scoring/judging errors**, false positives/negatives, edge-case bugs, or potential fairness issues, please open a [GitHub Issue](https://github.com/NightFrost42/agent-compaction-bench/issues) with the benchmark/task ID, relevant excerpt from `results/*.jsonl`, and reproduction steps so we can fix and verify them transparently.

---

## Why `agent-compaction-bench`?

| Common Evaluation Pitfall | How `agent-compaction-bench` Solves It |
|---|---|
| **Cross-plugin process contamination** | Strict **per-arm worker subprocess isolation** (`PLUGIN_COEXISTENCE_FORBIDDEN`), separate `DSH_HOME`, scratch/archive directories, and loopback wire proxy ports. |
| **Silent threshold & budget misalignment** | Pre-flight `computeAlignedBudget` + `assertThresholdAlignment` (5% tolerance) catches `window == headroom` collapse before spending API tokens, and flags `NO_TRIGGER_DRIFT` in reports. |
| **Tiny-sample `200%` distortion & hidden proxy latency** | Task-weighted `Pooled Ret. %`, `Macro RoM %`, **2D ε-Pareto Frontier**, same-scale `R`, unified `E2E Wall` (`Mean E2E (s)` / `E2E Δ%`), honest `N/A (inline)` for request-path proxies, and total-USD `Total Cost Δ%`. |
| **Upstream 502 / rate-limit mid-run crashes** | Wire-level retries plus scheduler FIFO queue-tail **`--job-retries`** requeue only transient upstream errors while never hiding plugin bugs or `BUDGET_HARD_STOP`. |

---

## Live Sample Report Preview (`B01–B14` on `GPT-4.1`)

> Generated directly from neutral sample telemetry via **`npm run sample-report`** (reproducible offline with zero API calls).
> Browse the full outputs: [**Full Sample `report.md`**](./examples/sample-report/en/report.md) · [**Interactive `report.html`**](./examples/sample-report/en/report.html) · [**`summary.json`**](./examples/sample-report/en/summary.json)

![Capability Profile (GPT-4.1)](./examples/sample-report/en/charts/capability-radar-gpt-4.1.svg)
![Engineering Trade-offs (GPT-4.1)](./examples/sample-report/en/charts/engineering-radar-gpt-4.1.svg)

<details open>
<summary><strong>Sample Output Snippet — Arena Leaderboard & Head-to-Head vs <code>dsh-basic</code></strong></summary>

#### Arena Leaderboard & Pareto Analysis

| Rank | Engine | Pareto | Signal Benches | Mean Completion % | Pooled Acc % | Pooled Ret. % | Macro RoM % | GeoMean R (×) | Mean Comp ms | Mean E2E (s) | E2E Δ% | Total USD | Total Cost Δ% | Total Steps Δ% |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | `plugin-a` | ★ Frontier (Best Quality) | 13 | 100.00% | 76.13% | 108.81% | 108.64% | 3.27× | 13344 ms | 64.9 s | +21.0% | \$2.42 | +29.3% | +12.3% |
| 2 | `plugin-b-inline` | — | 13 | 100.00% | 57.21% | 81.78% | 82.17% | 2.08× | N/A (inline) | 95.9 s | +78.7% | \$3.53 | +88.7% | +14.6% |
| 3 | `dsh-basic` | ★ Frontier (High R) | 13 | 97.62% | 49.34% | 70.52% | 70.26% | 4.19× | 9549 ms | 56.5 s | +10.5% | \$1.53 | -18.0% | +1.3% |

#### Head-to-Head vs `dsh-basic` (Win/Tie/Loss & 5-Dimension Deltas)

| Competitor | Paired Benches (Tasks) | Bench W-T-L | Task W-T-L | Δ Acc (pp) | Δ R (×) | Δ Comp (ms) | Δ E2E (s / %) | Δ Cache (pp) | Total Cost Δ% / Steps Δ% |
|---|---:|---|---|---:|---:|---|---|---:|---|
| `plugin-a` | 14 (56) | 13W-1T-0L | 29W-27T-0L | +26.79 pp | -0.93× | +4284 ms | +5.3 s (+9.3%) | +5.31 pp | +50.2% / +10.9% |
| `plugin-b-inline` | 14 (56) | 7W-6T-1L | 20W-31T-5L | +7.88 pp | -2.10× | N/A (inline) | +34.9 s (+61.7%) | -15.05 pp | +119.4% / +13.0% |

</details>

---

## Report Visualization Highlights

For a read-only review of an existing run, use `node cli.mjs analyze --run-dir <run> --out-dir <outside-runs>`.
The [generalization guide](GENERALIZATION.md) covers task discrimination, rank changes, paired version comparisons, public material splits, multi-seed repeats and their evidence limits. These diagnostics leave the default suites and leaderboard unchanged.

Use [mixed papers](GENERALIZATION.md#mixed-papers) for fixed regressions or seeded rolling rounds across cached public sources. Each paper selects one task per material group and keeps native graders. A separate capability-balanced ranking requires full paired coverage.

Use `audit-source --list` to locate pinned snapshots and [prepare the optional sources](GENERALIZATION.md) with `prepare-source`. Select B15 (ContextBench v0.1 streams) and B16 (LongBench v2 multiple choice) explicitly for mixed papers. Reports separate triggers, overflows and grading evidence. Default suites stay unchanged. Scores describe local adaptations.

New runs show quality with recall-adjusted compression, headroom on turns 1, 3, 5 and 10 and complete intervals between compactions. Cache discounts, cost per success and worker resources are reported separately. Use `node cli.mjs replay-trace --input redacted.json --no-dsh --out-dir review/trace` for isolated local replay. See [trace format and metric definitions](DIAGNOSTICS.md).

The 0.7.1 quality tables compare equal record, task, benchmark and capability weights. They flag pair reversals and show the share of paired tasks losing at least 20, 50 or 80 percentage points. `compare` pairs trials before averaging within a task. Spend still counts every attributable attempt.

### Reading the overview

Open `report.html` offline. Start with retention and lost reference points. Select the weakest source to inspect the benchmark rows. The next tables separate compression and latency, spending, and evidence coverage. Hiding arms leaves the original ranks and comparisons intact. For paired version changes, open `comparison.html` from `compare` and select a source or outcome to inspect the underlying records. See [reading the overview and version plots](GENERALIZATION.md#reading-the-overview-and-version-plots).

### Reading the diagnostics

Review task quality and coverage first, then compression and latency. Cost is reported separately. Markdown, HTML and `summary.json` show paired accuracy differences, sample sizes, whole-task input savings, snapshot reach and P50/P95 latency. Accuracy differences use task counts against completed uncompressed references. The 95% interval uses 2,000 stratified paired bootstrap draws with seed 42. Chains stay intact and B10 trials are grouped by task. Custom leaderboard weights do not affect this diagnostic. Degenerate intervals are omitted. Sampling seeds do not control model output.

- **Coverage** — Scored failures count as zero. Missing rows, budget interruptions, invalid verdicts and malformed records flag partial coverage and suppress ranks. Without a plan, only the observed task union is available.
- **Depth** — Reaching 1, 3, 5 or 10 snapshots measures coverage. B04 scores probes only when the generation stays constant through the answer. Source evidence tracks literal lines visible initially or recovered through tools. Unverified correct answers and incorrect answers are separate. Generic tool hits remain heuristic.
- **Usage** — `usageTimeline` groups requests by generation and actual turn, including multiple tool steps. `cacheSegments` tracks cumulative post-compaction spend and recovery to the preceding generation’s last positive ordinary-turn cache rate when available. Equal rates cannot establish prefix identity. Markdown and JSON include ledger coverage. Foreground, pre-probe and end-to-end timings can overlap.
- **Budget** — Set input and output prices for each model and judge. Enter zero explicitly for free tokens. Each physical attempt, including a retry, reserves estimated input at the highest applicable input rate plus its output ceiling. The gate checks known charges, uncertainty and live reservations together against 97.5% of the configured budget. Missing usage and interrupted workers leave an estimate under `uncertainUsd`. Actual prices, token counts and traffic outside the harness can still exceed the estimate. Judges enter the global ledger. The leaderboard cost delta uses mutually completed tasks with measured costs.

### Optional diagnostics

- `--benchmarks B04 --depth-probes` repeats the existing first question after observed compactions 1, 3, 5 and 10. All question turns stay out of the continuing history in this mode. The separate table reports reached and measured counts. Extra probes cost tokens and may affect caches. Compare like modes only.
- `--no-recall` hides and disables registered history tools. Task tools remain available. B10 first-action agreement uses the upstream reference when available. Tool integrity checks observe the projected message history.
- `node cli.mjs diagnose --input observations.json` reads local body-free measurements and writes aggregate JSON to stdout. See the [observation format and measurement limits](DIAGNOSTICS.md). It never loads a plugin or calls a model.
- `harness.json` separates parent process CPU and peak RSS, preparation, scheduling, queue delay, worker time, billing and report generation. Per-task records include worker CPU and peak RSS. These process-level measurements include locally loaded adapters.

#### Comparing two arms

Choose a **Reference arm** in the offline HTML. By default, quality differences use the leader and costs use `uncompressed`. JSON exposes `comparisons[modelId]` and a separate `comparisonsOfficialOnly` split.

- **Quality** — Eligible arms share 2,000 stratified paired draws with seed 42. Retention differences and 95% intervals follow effective leaderboard weights. Partial, window-incompatible and budget-drift arms are excluded. Only completed uncompressed references enter the sample. Zero-denominator draws are skipped. First-place ties split credit. Shares describe resampling of this task set only. W/T/L counts tasks.
- **Space and latency** — Input plus output token savings use mutually completed tasks. Per-task P50/P95 and sample counts cover foreground checks and waits, pre-probe waits, observed compaction requests outside the foreground call, retried requests, judging and end-to-end latency. Overlapping intervals within each category count once. Full prewarm scheduling, cancellation and reuse require host or plugin telemetry.
- **Net savings** — Positive values mean lower cost at configured rates, calculated as reference minus candidate. Separate totals include scored failures or only mutual completions. Reconciled reruns and earlier calls without a final record count toward spend. Judges are separate. Ledger mismatches and unpriced attempts exclude a pair. Estimated cache read credit uses the ordinary input rate and cannot identify a reused prefix.
- **Payback** — `turnLandmarks` align the same scripted steps at ordinary turns 1, 3, 5 and 10 after the candidate first compacts. Spend accumulates from task start across generations. Each row holds the cohort reaching the furthest displayed checkpoint fixed and shows coverage at each horizon. Sustained savings must remain positive at every subsequent observed turn and task end. Incomplete follow-up suppresses this result. Older records without landmarks support whole-task comparisons only.

Input plus output totals include fully measured reruns. The older input-only column uses the selected attempt. Without a ledger, replay cannot detect attempts that left no result. HTML and Markdown alerts retain identifiers, error codes and diagnostic counts. Review raw results and `summary.json` for task content before sharing them.

### Charts

- **Static Light-Theme SVGs (`charts/*.svg`)**: Centered canvas with `<tspan>` multi-line axis wrapping (zero edge clipping), high-contrast colorblind-friendly palette, dashed `uncompressed` ceiling contour, and automatic degradation to grouped horizontal bars when `< 3` capability dimensions are active (e.g., `--profile smoke`).
- **Single-File Interactive `report.html`** *(zero server, zero external CDN — double-click to open)*:
  - Hover any radar vertex or legend row to highlight that arm and inspect raw scores + deltas vs `uncompressed` and `dsh-basic`.
  - Interactive **arm filter pills**, **`All Benchmarks` vs `Official-Only` toggle** (live re-plot excluding `P0`/`B04`), **model tabs**, and a live **`中文 / EN` language switch** (`--lang en|zh`).
  - Separates completed internal self-audit retries (`AUDIT_RETRY`, info-only) from genuine anomalies (`status !== 'completed'`, `protocolErrorCount > 0`, grouped `NO_TRIGGER_DRIFT`).

---

## Storage & API Cost Guide (Before You Run)

Run **`--dry-run`** anytime for an exact per-benchmark readiness check, disk estimate, and model-specific USD projection before downloading anything or spending a single token (estimates below assume **3 arms × 1 model** at 50%–75% KV cache hit):

| Profile | Included Suites | Jobs (3 arms) | New Disk Footprint | Prerequisites | Est. Tokens (In / Out) | Ref. USD (Light `$0.25/$1` vs Flagship `$2.5/$10`) |
|---|---|---:|---:|---|---|---|
| `smoke` | `P0` | 3 | `0 MB` | Node `>= 20` | `0.56M / 0.01M` | `$0.07–$0.09` / `$0.68–$0.94` |
| `core` *(default)* | `P0, B01–B04, B11–B14` | 276 | `~70 MB` | Node `>= 20` | `29.27M / 0.91M` | `$4.11–$5.49` / `$41.14–$54.86` |
| `roleplay` | `B01, B11, B12` | 138 | `~43 MB` | Node `>= 20` | `10.97M / 0.28M` | `$1.47–$1.99` / `$14.75–$19.89` |
| `long-100k` | `B01–B04, B06–B07, B09–B14` *(all 6 dims, 100K window)* | 129 | `~13.8 GB` | Node + Docker + Python `>= 3.10` | `42.85M / 1.17M` | `$5.85–$7.86` / `$58.54–$78.62` |
| `long-100k` *(pure-Node)* | `--benchmarks B01,B02,B03,B04,B11,B12,B13,B14` | 108 | `~70 MB` | Node `>= 20` | `23.78M / 0.81M` | `$3.41–$4.53` / `$34.11–$45.26` |
| `quick` | 10 sampled suites | 78 | `~4.6 GB` | Node + Docker + Python `>= 3.10` | `11.54M / 0.35M` | `$1.61–$2.15` / `$16.10–$21.51` |
| `full` | `P0, B01–B14` | 333 | `~24.1 GB` | Node + Docker + Python `>= 3.10` + Git | `49.01M / 1.88M` | `$7.24–$9.54` / `$72.44–$95.41` |

```bash
# Zero-download, zero-cost preflight cost & disk inspection
node cli.mjs run --config bench.config.json --profile core --dry-run

# Auto-prepare missing datasets/images/venvs and start immediately (-y skips interactive prompt)
node cli.mjs run --config bench.config.json --profile b01-b14 -y

# Disable auto-download (fail fast with exact manual `prepare` command if anything is missing)
node cli.mjs run --config bench.config.json --profile core --no-auto-prepare

# Optional mirror acceleration (HuggingFace / PyPI / GitHub)
HF_ENDPOINT=https://hf-mirror.com PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple node cli.mjs prepare --profile full --pull-docker
```

---

## 3-Step Quickstart (`doctor` → `init` → `run --profile smoke`)

Choose either the **DSH Plugin** path or the **Zero-DSH Pure-Algorithm** path:

```bash
# Step 1: Check Node.js, API keys, DSH runtime, datasets, Docker & Python readiness
node cli.mjs doctor

# Step 2A (DSH Plugin): Generate bench.config.json (includes uncompressed + dsh-basic + your plugin)
node cli.mjs init --type dsh-plugin --entry .

# Step 2B (Zero-DSH Algorithm): Generate bench.config.json + starter my-compactor.mjs
node cli.mjs init --type generic-fn --no-dsh

# Step 3: Run a zero-download smoke verification on P0
node cli.mjs run --config bench.config.json --profile smoke
```

> Or verify the entire codebase offline with zero API keys / network:
> `npm run check && npm test`

---

## Architecture & Pluggable `adapters/`

Every evaluated arm runs in an **isolated worker subprocess**, with its own session, scratch/archive directory, `DSH_HOME`, and loopback OpenAI wire proxy port. Compaction plugins never share a Node.js process (`PLUGIN_COEXISTENCE_FORBIDDEN`).

```text
cli.mjs / scheduler.mjs (concurrency 1–32, 429 throttle, FIFO tail --job-retries, file-locked billing)
   └── worker subprocess (P0, B01–B14)
         └── lib/session-runner.mjs (isolated wire proxy, E2E wall & KV cache telemetry)
               └── adapters/
                     ├── uncompressed.mjs   (baseline, DSH-free)
                     ├── dsh-basic.mjs      (DSH BasicCompactionEngine + ToolResultPruner)
                     ├── dsh-plugin.mjs     (any local/npm DSH plugin + threshold alignment guard)
                     └── generic-fn.mjs     (standalone JS algorithms: sliding-window, naive-summary, custom)
```

---

## Offline Self-Check (Zero API Key / Network / DSH)

Before spending any API tokens, verify syntax, repository hygiene, CLI helpers (`doctor`/`init`), adapter isolation, Metrics v2 assertions, and `B01–B14` wiring completely offline:

```bash
npm run check            # syntax check across all .mjs files + open-source hygiene gate
npm test                 # full offline unit & integration test suite
npm run test:full-suite  # B01-B14 manifest, custom generic-fn live mock, 4-arm report & CLI replay
npm run sample-report    # regenerate examples/sample-report/{en,zh} artifacts
```

---

## Tiered Setup: Core (1 Minute) vs Extensions

### 1. Core (1 Minute, Pure Node.js + API — No Docker / Python Required)

**Included Benchmarks (`--profile core`)**: `P0` (Synthetic Smoke), `B01` (LongMemEval), `B02` (Complex-IF), `B03` (Compact-Bench), `B04` (Multi-Stage Code Audit), `B11` (LoCoMo), `B12` (Ornn8 Companion Memory), `B13` (OpenAI MRCR), `B14` (MemoryAgentBench). Companion/roleplay subset: `--profile roleplay` (`B01, B11, B12`).

- **Requirements**: Node.js `>= 20.0.0` and an OpenAI-compatible API key.
- **Default Arms (`uncompressed`, `dsh-basic`, `sliding-window`) & Built-in `naive-summary`**: Both [`config.example.json`](./config.example.json) and [`config.arena.example.json`](./config.arena.example.json) include `uncompressed` and `dsh-basic` by default. You can also add the DSH-free `~5×` single-turn LLM summarizer baseline via `--arms uncompressed,naive-summary,dsh-basic,...` (`naive-summary` has zero `ToolResultPruner` and zero retrieval tools).
- **Locating DSH Runtime Modules (for `dsh-basic` & `dsh-plugin`)**: Standard DeepSeek Harness desktop installs are detected automatically. Pass `--host-modules <path-to-node_modules>` or set `DSH_HOST_MODULES` / `DSH_TEST_NODE_MODULES` if installed elsewhere.
- **Pure-Algorithm `--no-dsh` Mode**: Pass `--no-dsh` when evaluating standalone `generic-fn` algorithms without DeepSeek Harness (`dsh`) installed; defaults `arms` to `uncompressed,sliding-window` and omits the `vs dsh-basic` table.

Set your API key:

```bash
# macOS / Linux (Bash/Zsh)
export OPENAI_API_KEY="sk-..."
```

```powershell
# Windows (PowerShell)
$env:OPENAI_API_KEY="sk-..."
```

Run zero-download smoke verification (`P0`), then Core suite (`P0, B01–B04`):

```bash
# 0. Instant zero-download smoke test (--no-dsh skips DSH; omit --no-dsh to include dsh-basic)
node cli.mjs run \
  --base-url https://api.openai.com/v1 \
  --api-key-env OPENAI_API_KEY \
  --model gpt-4.1 \
  --profile smoke \
  --no-dsh

# 1. Inspect datasets and licenses offline
node cli.mjs prepare --list

# 2. Download public Core JSON datasets into gitignored .cache/
node cli.mjs prepare --benchmarks B01,B02,B03

# 3. Run Core suite with default arms (uncompressed, dsh-basic, sliding-window)
node cli.mjs run \
  --base-url https://api.openai.com/v1 \
  --api-key-env OPENAI_API_KEY \
  --model gpt-4.1 \
  --profile core \
  --reasoning-effort high \
  --concurrency 2 \
  --job-retries 2
```

> **Unpriced / Local Endpoints (Tokens-Only Mode)**: Omit `--price-input` / `--price-output` to skip USD billing while keeping full token telemetry, KV cache curves (`CompSelf` / `R1` / `R2-R6`), E2E timing, and compression ratios. Pass `--reasoning-effort none` for models that reject `reasoning_effort` (the wire proxy also auto-strips unsupported `reasoning_effort` on HTTP 400).

### 2. Extensions (Optional — Docker / Python)

- **Docker Coding Suite (`B05–B08`)**: `B05` Terminal-Bench, `B06` SWE-bench Verified, `B07` Multi-SWE-bench (Mini), `B08` SWE-bench Pro.
  ```bash
  node cli.mjs prepare --benchmarks B05,B06,B07,B08 --pull-docker
  ```
- **Python Agent Environments (`B09–B10`)**:
  - **`B09` AppWorld**:
    ```bash
    python -m venv .cache/venvs/appworld
    .cache/venvs/appworld/bin/pip install appworld
    .cache/venvs/appworld/bin/appworld download data --root .cache/datasets/b09_appworld
    export APPWORLD_PYTHON="$(pwd)/.cache/venvs/appworld/bin/python"
    export APPWORLD_ROOT="$(pwd)/.cache/datasets/b09_appworld"
    # PowerShell: $env:APPWORLD_PYTHON="...\Scripts\python.exe"; $env:APPWORLD_ROOT="...\b09_appworld"
    ```
  - **`B10` tau2-bench**:
    ```bash
    python -m venv .cache/venvs/tau2
    .cache/venvs/tau2/bin/pip install git+https://github.com/sierra-research/tau2-bench.git
    git clone https://github.com/sierra-research/tau2-bench .cache/datasets/tau2-bench
    export TAU2_PYTHON="$(pwd)/.cache/venvs/tau2/bin/python"
    export TAU2_DATA_DIR="$(pwd)/.cache/datasets/tau2-bench/data"
    ```
  - Run `node cli.mjs doctor` to verify both turn `[OK]`.

### Reusing Existing Local Datasets & Venvs (`--cache-dir`)

```bash
node cli.mjs prepare --benchmarks B01,B02,B03 --cache-dir /path/to/shared-cache
node cli.mjs run --config config.example.json --cache-dir /path/to/shared-cache
```

For B01, B06, B07 and B13, `prepare` also builds a small `*.acb-index.json` beside supported JSON datasets, including previously cached files. The index contains task IDs, byte ranges and SHA-256 checksums. Sampling verifies the source hash. Workers read and verify only selected records, including chain members. A changed record stops the worker. With no valid index, sampling builds one in memory. Both `prepare --list` and `run --dry-run` leave the cache untouched. Other layouts retain their existing loaders.

---

## Mounting Into Your Plugin or Algorithm Repository

Keep `agent-compaction-bench` outside your plugin or algorithm repository — zero harness files need to be copied into your repo:

1. **Option 1: Sibling Repo or `npm link` (`acb` CLI)**:
   ```bash
   npm link                                       # run once inside agent-compaction-bench/
   cd ../my-compaction-plugin
   acb init --type dsh-plugin --entry .
   acb run --model gpt-4.1 --profile smoke --arms uncompressed,dsh-basic,dsh-plugin:.
   ```
2. **Option 2: `devDependency` + `package.json` Scripts**:
   ```json
   {
     "devDependencies": { "agent-compaction-bench": "file:../agent-compaction-bench" },
     "scripts": {
       "bench:smoke": "acb run --config ./bench.config.json --profile smoke",
       "bench:core": "acb run --config ./bench.config.json --profile core",
       "bench:full": "acb run --config ./bench.config.json --profile b01-b10"
     }
   }
   ```
3. **Option 3: Git Submodule**:
   ```bash
   git submodule add <agent-compaction-bench-repo-url> benchmarks/harness
   node benchmarks/harness/cli.mjs run --config ./bench.config.json --profile core
   ```

> **Relative Path Resolution**: Inside `--config <file>`, relative `entry` paths resolve against **the config file's directory** (`id` comes from config). On CLI (`--arms dsh-plugin:.`), paths resolve against CWD and derive `id` from the resolved basename.

---

## Adapter Contracts (`dsh-plugin` & `generic-fn`)

### Testing Your DSH Plugin (`dsh-plugin`)

`adapters/dsh-plugin.mjs` auto-probes `exports['./engine']` → `exports['./dsh']` → `exports['.']` → `main` → fallback entry files (`lib/engine-entry.js`, `lib/index.js`, `dist/index.js`, `index.js`). It supports both standard `apply(ctx, config)` + `ctx.provide('compaction', engine)` plugins ([starter template](./adapters/examples/minimal-dsh-plugin.mjs)) and tool/wire-intercept plugins (`"wireIntercept": true`, optional `"standaloneHost": true`).

```bash
node cli.mjs run --model gpt-4.1 --profile smoke --arms uncompressed,dsh-basic,dsh-plugin:../my-dsh-plugin
```

### Testing Standalone Algorithms Without DSH (`generic-fn`)

Export `compact({ messages, thresholdTokens, retainTokens, tools, trigger, signal, estimateTokens, config }) => { messages, extraTools? }` (scaffold via `node cli.mjs init --type generic-fn --no-dsh`; reference implementation at [`adapters/examples/sliding-window.mjs`](./adapters/examples/sliding-window.mjs)).

**Block-Structured `messages` Schema** (keep leading `system` messages and never split `assistant(tool-call)` from trailing `toolResult`):

```json
[
  { "role": "system", "content": [{ "type": "text", "text": "You are an engineer." }] },
  { "role": "user", "content": [{ "type": "text", "text": "Inspect app.js" }] },
  {
    "role": "assistant",
    "content": [
      { "type": "tool-call", "id": "tc_1", "name": "read_file", "arguments": "{\"path\":\"app.js\"}" }
    ]
  },
  {
    "role": "toolResult",
    "content": [{ "type": "text", "text": "export const version = 1;" }],
    "isError": false,
    "source": { "kind": "tool-result", "callId": "tc_1", "toolName": "read_file" }
  }
]
```

```bash
# Pure-algorithm mode without DSH vs Head-to-Head with dsh-basic
node cli.mjs run --model gpt-4.1 --profile smoke --no-dsh --arms uncompressed,generic-fn:./my-compactor.mjs
node cli.mjs run --model gpt-4.1 --profile core --arms uncompressed,dsh-basic,generic-fn:./my-compactor.mjs
```

---

## N-Way Arena, Custom Sampling (`--bench-limits`) & Weighted Replay (`--weights`)

Use [`config.arena.example.json`](./config.arena.example.json) to compare arbitrary combinations of `uncompressed`, `dsh-basic`, multiple plugin versions, wire-intercept proxies, and `generic-fn` algorithms under identical task IDs and PRNG seeds:

```bash
# Custom per-benchmark task counts (priority: benchLimits[benchId] > --limit > quickLimits > full)
node cli.mjs run \
  --config my-arena.json \
  --profile b01-b10 \
  --sampling random --seed 2026 --limit 4 \
  --bench-limits B01:8,B02:6,B06:6 \
  --job-retries 2 \
  --budget-usd 50
```

- **Custom Scoring Weights (`--weights`)**: Defaults to objective task-count weighting (`mode: "task-count"`). Pass `--weights` with either benchmark IDs (`B01:2,B06:3`) or the 6 capability categories (`memory`, `precision`, `instruction`, `fidelity`, `coding`, `policy` — never mixed) on `run`, `report`, or `replay`. Whenever custom weights are active, `report.md`, `summary.json`, and `report.html` transparently disclose `Weighting: custom (...)` and exact per-benchmark effective weights.
- **Compact Track (`core` / `full`) vs. 100K Long-Window Track (`--profile long-100k` / `--window-scale 100k`)**: Default `core` and `full` suites exercise compact strict windows (`<= 40K` strict limit on memory/roleplay benchmarks) to stress tight-budget compression. For proxy-style or high-overhead architectures (flagged `[Window-Incompatible]` if `> 50%` of non-`P0` tasks hit strict hard-window rejections under `<= 40K`), run `--profile long-100k` across all 6 capability dimensions (`B01, B04, B13` long native tasks plus `chain:` continuous multi-task shifts for `B02, B03, B06, B07, B09, B10, B11, B12, B14` at `contextWindow=100000`, `thresholdRatio=0.80`, `retainRatio=0.10` (~8.4K–9.2K retain tail, leaving `20K` headroom — or pass `--benchmarks B01,B02,B03,B04,B11,B12,B13,B14` for the pure-Node zero-Docker/Python 4-dimension subset) or pass `--window-scale 100k` to apply the 100K/80K/10% (~8.4K–9.2K) scale uniformly to any suite. In Docker/Python shifts (`B06, B07, B09, B10`), each sub-task runs in a fresh isolated container/bridge while sharing one continuous session (zero synthetic log padding in `B10`, reporting both overall pass rate and `postCompactionTicketAcc`).
- **Resuming** — Existing results or ledger events require explicit `--resume` and matching task, dataset, model, window, scorer and existing arm fingerprints. Additional arms are allowed. Resume skips completed and deterministic failed jobs, retrying transient failures and budget interruptions. Add `--retry-failed` to rerun deterministic failures in the same experiment. Use a fresh directory after a plugin or window change. Legacy runs without fingerprints remain readable via report and replay.

### Read-Only Offline Replay & Zero-Cost Re-Weighting

Replay never modifies source `results/` files:

```bash
# Replay an existing run directory (filters extra undeclared historical arms by default)
node cli.mjs report --run-dir runs/run-2026-11-30T12-00-00Z --out-dir runs/replay-out

# Zero-cost offline weighted replay + Chinese report output
node cli.mjs report \
  --run-dir runs/run-2026-11-30T12-00-00Z \
  --out-dir runs/replay-custom-weights \
  --weights coding:30,memory:20,precision:15,instruction:15,fidelity:10,policy:10 \
  --lang zh

# Useful report/replay flags:
#   --weights <csv>        Custom scoring weights (disclosed in report.md / summary.json / report.html)
#   --lang <en|zh>         Initial output language (report.html also provides a live toggle)
#   --official-only        Exclude synthetic benchmarks (P0, B04) globally
#   --no-charts            Skip generating charts/*.svg and report.html
#   --include-extra-arms   Include undeclared arms present in results/
```

---

## Output Layout & Reading Your Report

```text
runs/run-2026-12-01T12-00-00Z/
├── report.md               # Primary human-readable Markdown report
├── report.html             # Self-contained offline interactive report (zero CDN)
├── charts/                 # Static light-theme SVGs embedded in report.md
├── summary.json            # Full machine-readable Metrics v2 + weighting + chart index JSON
├── resolved-config.json    # Snapshot of arms, models, limits & weights
├── billing-events.jsonl    # Append-only file-locked token/cost telemetry log
├── budget-inflight.json    # Live reservations when a USD budget is enabled
├── harness.json            # Resource usage and scheduling of the latest invocation
├── results/                # Per-benchmark deduped JSONL records (B01.jsonl ...)
└── scratch/                # Per-arm isolated DSH_HOME / archive / diagnostics
```

- **Quality Metrics**: Ranked by `Pooled Ret. %` (task-weighted Ratio of Means across all non-`P0` benchmarks including `0→1` rescues, or `Weighted Ret. %` when `--weights` is set), alongside `Macro RoM %` (equal-benchmark Ratio of Means), eliminating tiny-sample `200%` distortion.
- **Pareto Frontier (`★ Frontier`)**: Computed over `(Quality Retention, GeoMean R)` with an engineering noise dead-zone (`±1.0%` quality, `±0.15×` ratio). Partial-coverage arms are tagged `[Partial]` and excluded from dominating full-coverage arms.
- **KV Cache & Latency**: `CompSelf / R1 / R2-R6` capture summarization self-hit, post-compaction turn-1 recovery hit, and steady multi-turn cache hit; `Mean E2E (s)` / `E2E Δ%` track end-to-end wall latency uniformly across all arms (even when `Mean Comp ms` is `N/A (inline)` for wire-intercept proxies).

---

## Upstream Benchmark Datasets & Licenses

> **Stress-Adaptation Disclosure**: `P0` and `B04` are built-in synthetic suites. `B02` (`Complex-IF`) adds long review-log context padding and 4 programmatic formatting checks. `B01, B03, B05–B14` remain unmodified `Official` upstream evaluations.

| ID | Benchmark | Tier | Origin | Upstream Source & Notes | License |
|---|---|---|---|---|---|
| `P0` | Smoke Calibration | 0 (Core) | Synthetic | Built-in self-contained protocol smoke generator | MIT |
| `B01` | LongMemEval | 1 (Core) | Official | [xiaowu0162/longmemeval-cleaned](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned) | MIT |
| `B02` | ComplexIF / Multi-IF | 1 (Core) | Official+Stress | [Tongyi-CCAI/Complex-IF](https://huggingface.co/datasets/Tongyi-CCAI/Complex-IF) *(+ long log padding & 4 format checks)* | Apache-2.0 |
| `B03` | Compact-Bench | 1 (Core) | Official | [caijanfeng/compact-bench](https://huggingface.co/datasets/caijanfeng/compact-bench) | Apache-2.0 |
| `B04` | CompactionBench (Multi-Stage Audit) | 1 (Core) | Synthetic | Built-in multi-stage codebase audit generator | MIT |
| `B05` | Terminal-Bench | 2 (Ext) | Official | [harbor-framework/terminal-bench](https://github.com/harbor-framework/terminal-bench) | Apache-2.0 |
| `B06` | SWE-bench Verified | 2 (Ext) | Official | [princeton-nlp/SWE-bench_Verified](https://huggingface.co/datasets/princeton-nlp/SWE-bench_Verified) | MIT |
| `B07` | Multi-SWE-bench (Mini) | 2 (Ext) | Official | [ByteDance-Seed/Multi-SWE-bench_mini](https://huggingface.co/datasets/ByteDance-Seed/Multi-SWE-bench_mini) | Apache-2.0 |
| `B08` | SWE-bench Pro | 2 (Ext) | Official | [ScaleAI/SWE-bench_Pro](https://huggingface.co/datasets/ScaleAI/SWE-bench_Pro) | Apache-2.0 |
| `B09` | AppWorld | 3 (Ext) | Official | [stonybrooknlp/appworld](https://github.com/stonybrooknlp/appworld) | Apache-2.0 |
| `B10` | tau2-bench | 3 (Ext) | Official | [sierra-research/tau2-bench](https://github.com/sierra-research/tau2-bench) | MIT |
| `B11` | LoCoMo | 1 (Core) | Official | [snap-research/locomo](https://github.com/snap-research/locomo) *(long multi-session conversations + adversarial cat-5)* | CC-BY-NC-4.0 |
| `B12` | Ornn8 Companion Memory | 1 (Core) | Official | [Ornn8/chat-memory-benchmark](https://github.com/Ornn8/chat-memory-benchmark) *(public `natural-timegrid` dev split)* | MIT |
| `B13` | OpenAI MRCR | 1 (Core) | Official | [openai/mrcr](https://huggingface.co/datasets/openai/mrcr) *(2/4/8-needle deterministic `SequenceMatcher`)* | MIT |
| `B14` | MemoryAgentBench | 1 (Core) | Official | [ai-hyz/MemoryAgentBench](https://huggingface.co/datasets/ai-hyz/MemoryAgentBench) *(Conflict Resolution & Accurate Retrieval)* | Apache-2.0 |

## Changelog & License

- Release notes: [`CHANGELOG.md`](./CHANGELOG.md)
- License: MIT — see [`LICENSE`](./LICENSE).

---

Thanks to [LINUX DO](https://linux.do/) for providing an open-source technical community space for discussion and sharing.
