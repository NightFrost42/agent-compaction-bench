# `agent-compaction-bench`

An open, model-agnostic, plugin-agnostic benchmark harness for fair, reproducible N-way evaluation of AI agent context-compaction plugins and algorithms (`P0` + `B01–B11`), featuring isolated per-arm subprocess execution, pluggable `adapters/`, OpenAI-compatible wire telemetry, and distortion-free **Metrics v2** + Pareto Frontier reporting.

[中文文档 (README.zh-CN.md)](./README.zh-CN.md)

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

> Or run offline self-tests first with zero API key / network:
> `npm run check && npm test`

---

## Architecture & Pluggable `adapters/`

Every evaluated arm runs in an **isolated worker subprocess**, with its own session, scratch/archive directory, `DSH_HOME`, and loopback OpenAI wire proxy port. Compaction plugins never share a Node.js process (`PLUGIN_COEXISTENCE_FORBIDDEN`).

```
cli.mjs / scheduler.mjs (controlled concurrency, 429 throttle, file-locked billing)
   └── worker subprocess (P0, B01–B11)
         └── lib/session-runner.mjs (isolated wire proxy + Metrics telemetry)
               └── adapters/
                     ├── uncompressed.mjs   (baseline, DSH-free)
                     ├── dsh-basic.mjs      (DSH BasicCompactionEngine + ToolResultPruner)
                     ├── dsh-plugin.mjs     (any local/npm DSH plugin + threshold alignment guard)
                     └── generic-fn.mjs     (any standalone JS algorithm, DSH-free)
```

---

## Offline Self-Check (Zero API Key / Network / DSH)

Before spending any API tokens, verify syntax, CLI helpers (`doctor`/`init`), adapter isolation, Metrics v2 assertions, and `B01–B11` wiring completely offline:

```bash
npm run check            # node --check across all .mjs files
npm test                 # full offline unit & integration test suite
npm run test:full-suite  # B01-B11 manifest, custom generic-fn live mock, 4-arm report & CLI replay
```

---

## Tiered Setup: Core (1 Minute) vs Extensions

### 1. Core (1 Minute, Pure Node.js + API — No Docker / Python Required)

**Included Benchmarks (`--profile core`)**: `P0` (Synthetic Smoke), `B01` (LongMemEval), `B02` (Complex-IF), `B03` (Compact-Bench), `B04` (Multi-Stage Code Audit), `B11` (BrowseComp-Plus).

- **Requirements**: Node.js `>= 20.0.0`, an OpenAI-compatible API key.
- **Default Arms (`uncompressed`, `dsh-basic`, `sliding-window`)**: Both [`config.example.json`](./config.example.json) and [`config.arena.example.json`](./config.arena.example.json) include `uncompressed` and `dsh-basic` by default so every competitor is scored against both the uncompressed ceiling and DSH's native compaction baseline.
- **Locating DSH Runtime Modules (for `dsh-basic` & `dsh-plugin`)**: Standard DeepSeek Harness desktop installs are detected automatically. If your DSH install lives elsewhere, pass `--host-modules <path-to-node_modules>` or set `DSH_HOST_MODULES` / `DSH_TEST_NODE_MODULES`.
- **Pure-Algorithm `--no-dsh` Mode**: Pass `--no-dsh` when evaluating standalone `generic-fn` algorithms without DeepSeek Harness (`dsh`) installed; this defaults `arms` to `uncompressed,sliding-window` and omits the `vs dsh-basic` report section.

Set your API key first:

```bash
# macOS / Linux (Bash/Zsh)
export OPENAI_API_KEY="sk-..."
```

```powershell
# Windows (PowerShell)
$env:OPENAI_API_KEY="sk-..."
```

Quick zero-download smoke verification (`P0`), then Core suite (`P0, B01–B04, B11`):

```bash
# 0. Instant zero-download smoke test (DSH-free --no-dsh, or omit --no-dsh to include dsh-basic)
node cli.mjs run \
  --base-url https://api.openai.com/v1 \
  --api-key-env OPENAI_API_KEY \
  --model gpt-4.1 \
  --profile smoke \
  --no-dsh

# 1. Inspect datasets and licenses offline
node cli.mjs prepare --list

# 2. Download public Core JSON datasets into gitignored .cache/
node cli.mjs prepare --benchmarks B01,B02,B03,B11

# 3. Run Core suite with default arms (uncompressed, dsh-basic, sliding-window)
node cli.mjs run \
  --base-url https://api.openai.com/v1 \
  --api-key-env OPENAI_API_KEY \
  --model gpt-4.1 \
  --profile core \
  --reasoning-effort high \
  --concurrency 2
```

> **Unpriced / Local Endpoints (Tokens-Only Mode)**: Omit `--price-input` / `--price-output` to skip USD billing while retaining full token telemetry, KV cache hit curves (`CompSelf%` / `R1%` / `R2-R6%`), and compression ratios. Pass `--reasoning-effort none` for models that do not support `reasoning_effort` (the wire proxy also auto-strips unsupported `reasoning_effort` on HTTP 400).

### 2. Extensions (Optional — Docker / Python)

- **Docker Coding Suite (`B05–B08`)**:
  - `B05` Terminal-Bench, `B06` SWE-bench Verified, `B07` Multi-SWE-bench (Mini), `B08` SWE-bench Pro.
  - Requires a running Docker daemon. Prepare datasets and pull curated images:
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
  - Run `node cli.mjs doctor` to verify both Python environments turn `[OK]`.

### Reusing Existing Local Datasets & Venvs (`--cache-dir`)

Third-party benchmark datasets are **never committed into Git** (`.cache/` and `.venv*/` are gitignored). If you already have datasets or Python venvs on disk, point `--cache-dir` directly at that directory:

```bash
node cli.mjs prepare --benchmarks B01,B02,B03,B11 --cache-dir /path/to/shared-cache
node cli.mjs run --config config.example.json --cache-dir /path/to/shared-cache
```

---

## Mounting Into Your Plugin or Algorithm Repository

`agent-compaction-bench` is designed to stay completely external to your plugin or algorithm repository — zero harness files need to be copied into your repo.

### Option 1: Sibling Repository or `npm link` (`acb` CLI)

Keep `agent-compaction-bench` alongside your repo (or link its `acb` binary globally once):

```bash
# One-time link inside agent-compaction-bench/
npm link
```

Then run directly inside your plugin repository root (`my-compaction-plugin/`):

```bash
# Generate bench.config.json automatically for the current directory
acb init --type dsh-plugin --entry .

# Quick smoke directly against the current directory (`.` resolves to repo name `my-compaction-plugin`)
acb run --model gpt-4.1 --profile smoke --arms uncompressed,dsh-basic,dsh-plugin:.

# Or without npm link, invoke cli.mjs from the sibling directory:
node ../agent-compaction-bench/cli.mjs run --config ./bench.config.json --profile core
```

### Option 2: `devDependency` + `package.json` Scripts

Add `agent-compaction-bench` to your repo's `devDependencies` (Git URL, npm package, or local `"file:../agent-compaction-bench"`), place a minimal `bench.config.json` in your repo root (with `"entry": "."`), ignore `.cache/` and `runs/` in `.gitignore`, and expose scripts in `package.json`:

```json
{
  "devDependencies": {
    "agent-compaction-bench": "file:../agent-compaction-bench"
  },
  "scripts": {
    "bench:smoke": "acb run --config ./bench.config.json --profile smoke",
    "bench:core": "acb run --config ./bench.config.json --profile core",
    "bench:full": "acb run --config ./bench.config.json --profile b01-b11"
  }
}
```

### Option 3: Git Submodule (Pinned Reproducibility in CI / Papers)

```bash
git submodule add <agent-compaction-bench-repo-url> benchmarks/harness
node benchmarks/harness/cli.mjs run --config ./bench.config.json --profile core
```

### Relative Path Resolution Rule

- Inside `--config <file>`, relative `entry` paths (such as `"."`, `"./src/compactor.mjs"`, or `"../worktrees/my-plugin-v1"`) resolve **relative to the config file's directory**, and the arm label comes from your declared `id`.
- On the CLI (`--arms dsh-plugin:.`, `--arms generic-fn:./compactor.mjs`), relative paths resolve against the current working directory and derive the arm `id` from the resolved directory or filename.

---

## Testing Your Own DSH Plugin (`dsh-plugin`)

`adapters/dsh-plugin.mjs` lets you evaluate any DSH compaction plugin (a local directory/git worktree, a `.js`/`.mjs` entry file, or an npm package) alongside `uncompressed` and `dsh-basic` with full subprocess isolation (`DSH_HOME`, `archiveDir`, and wire proxy port) and automatic threshold alignment (`assertThresholdAlignment`).

- **Supported Entry Resolution**: Auto-probes `exports['./engine']` → `exports['./dsh']` → `exports['.']` → `main` → common entry files (`lib/engine-entry.js`, `lib/index.js`, `dist/index.js`, `index.js`). Override with `subpath` or `exportName` in config if needed.
- **Supported Plugin Contracts**: Standard `apply(ctx, config)` plugins calling `ctx.provide('compaction', engine)` (see starter example [`adapters/examples/minimal-dsh-plugin.mjs`](./adapters/examples/minimal-dsh-plugin.mjs)) **or** tool/wire-intercept plugins registering tools via `ctx.tools.register(...)` (set `"wireIntercept": true` in `config` if applicable; add `"standaloneHost": true` only if your plugin runs without DSH host packages).

### Method A: CLI One-Liner

```bash
node cli.mjs run \
  --model gpt-4.1 \
  --profile smoke \
  --arms uncompressed,dsh-basic,dsh-plugin:../my-dsh-plugin
```

(Pass `--host-modules /path/to/dsh/node_modules` if DSH is installed in a non-standard location.)

### Method B: JSON Config (Plugin Options, `subpath`/`exportName`, and Multi-Version A/B)

Generate via `node cli.mjs init --type dsh-plugin --entry ../my-dsh-plugin` or save as `my-plugin.json`:

```json
{
  "reasoningEffort": "high",
  "concurrency": 2,
  "models": [
    {
      "id": "primary",
      "baseUrl": "https://api.openai.com/v1",
      "apiKeyEnv": "OPENAI_API_KEY",
      "model": "gpt-4.1",
      "contextWindow": 200000
    }
  ],
  "arms": [
    { "id": "uncompressed", "adapter": "uncompressed" },
    { "id": "dsh-basic", "adapter": "dsh-basic" },
    {
      "id": "my-plugin-v1",
      "adapter": "dsh-plugin",
      "entry": "../my-dsh-plugin",
      "subpath": "./engine",
      "config": { "memoryEnabled": true }
    },
    {
      "id": "my-wire-plugin",
      "adapter": "dsh-plugin",
      "entry": "my-wire-compactor-pkg",
      "subpath": "./dsh",
      "config": { "wireIntercept": true }
    }
  ]
}
```

Run it:

```bash
node cli.mjs run --config my-plugin.json --profile core
```

---

## Evaluating Your Own Algorithm Without DSH (`generic-fn`)

Implement a single ESM module exporting `compact` (or run `node cli.mjs init --type generic-fn --no-dsh` to scaffold `my-compactor.mjs` automatically):

```js
// my-compactor.mjs
export async function compact({
  messages,
  thresholdTokens,
  retainTokens,
  tools,
  trigger,
  signal,
  estimateTokens,
  config,
}) {
  // Compact `messages` while keeping `assistant(tool-call)` / `toolResult` pairs intact.
  // Optional: return `extraTools: [{ name, description, parameters, execute }]`
  // so the agent can query archived context on later turns.
  return { messages: compactedMessages, extraTools: [] };
}
```

### Input `messages` Block Schema (Important!)

`messages` passed to `compact()` use **block-structured session messages** (NOT flat OpenAI `role: "tool"` / `tool_calls` strings):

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

> Never split an `assistant` (`tool-call`) message from its following `toolResult` message(s), and always preserve leading `system` messages.

### Method A: Pure-Algorithm Mode Without DSH (`--no-dsh`)

```bash
node cli.mjs run \
  --model gpt-4.1 \
  --profile smoke \
  --no-dsh \
  --arms uncompressed,generic-fn:./my-compactor.mjs
```

### Method B: Compare Directly Against `dsh-basic`

Omit `--no-dsh` and include `dsh-basic` so Section 4 of the report computes head-to-head Win/Tie/Loss and 5-dimension deltas vs `dsh-basic`:

```bash
node cli.mjs run \
  --model gpt-4.1 \
  --profile core \
  --arms uncompressed,dsh-basic,generic-fn:./my-compactor.mjs
```

### Method C: JSON Config for Hyperparameter Sweeps / Multi-Variant Runs

```json
{
  "arms": [
    { "id": "uncompressed", "adapter": "uncompressed" },
    { "id": "dsh-basic", "adapter": "dsh-basic" },
    {
      "id": "my-algo-keep4",
      "adapter": "generic-fn",
      "entry": "./my-compactor.mjs",
      "exportName": "compact",
      "config": { "keepRecentTurns": 4 }
    },
    {
      "id": "my-algo-keep8",
      "adapter": "generic-fn",
      "entry": "./my-compactor.mjs",
      "config": { "keepRecentTurns": 8 }
    }
  ]
}
```

See [`adapters/examples/sliding-window.mjs`](./adapters/examples/sliding-window.mjs) for a complete reference implementation.

---

## N-Way Arena: Comparing Plugins & Versions Side-by-Side

Use [`config.arena.example.json`](./config.arena.example.json) to benchmark arbitrary combinations of `uncompressed`, `dsh-basic`, multiple versions/worktrees of a compaction plugin (`plugin-a@v1`, `plugin-a@v2`, `plugin-a-memory`), wire-intercept plugins (`plugin-b-wire`), and standalone `generic-fn` algorithms under identical task IDs and PRNG seeds:

```bash
cp config.arena.example.json my-arena.json
# Edit `entry` paths in my-arena.json to point to your local checkouts/packages
node cli.mjs run --config my-arena.json --profile core --sampling random --seed 2026 --limit 5
```

You can also filter arms from a config file via `--arms`:

```bash
node cli.mjs run --config my-arena.json --arms uncompressed,dsh-basic,plugin-a@v2,plugin-b-wire,sliding-window
```

### Threshold Alignment Validation

Before spending any API tokens, `dsh-basic`, `dsh-plugin`, and `generic-fn` compute an aligned token budget (`computeAlignedBudget`) and assert (`assertThresholdAlignment`) that the mounted plugin's actual trigger threshold matches the benchmark baseline within 5% and never collapses to `<= 0` (catching misconfigurations such as `window == headroom` immediately).

---

## Full Benchmark Suite: `B01–B11` (`--profile b01-b11` / `--profile full`)

Two presets cover the entire 11-benchmark matrix:
- `--profile b01-b11`: All 11 real benchmarks (`B01`–`B11`).
- `--profile full`: `P0` smoke calibration + `B01`–`B11` (all 12 benchmarks).

```bash
# 1. Prepare Core + Docker benchmark datasets and pull curated Docker images
node cli.mjs prepare --benchmarks B01,B02,B03,B05,B06,B07,B08,B11 --pull-docker

# 2. Run the full B01-B11 suite (use --sampling random --limit N to cap cost/tasks)
node cli.mjs run \
  --config my-arena.json \
  --profile b01-b11 \
  --concurrency 2 \
  --budget-usd 50

# 3. Verify B01-B11 harness plumbing, sampling, live generic-fn loop & reporting offline
npm run test:full-suite
```

---

## Output Layout & Reading Your Report

Each run writes isolated outputs into `runs/run-<timestamp>/` (gitignored):

```text
runs/run-2026-11-30T12-00-00Z/
├── report.md               # Main human-readable Markdown report (start here!)
├── summary.json            # Full machine-readable Metrics v2 + leaderboard JSON
├── resolved-config.json    # Exact arms, sampling taskIds & model settings used
├── billing-events.jsonl    # Append-only file-locked token/cost telemetry log
├── results/                # Per-benchmark raw task JSONL records (B01.jsonl ...)
└── scratch/                # Per-arm isolated DSH_HOME / archive / logs
```

### How to Read `report.md` in 30 Seconds

1. **Start at Section 3 (`Arena Leaderboard & Pareto Analysis`)**:
   - Look at `Mean Macro %` and `Mean Δ pp` for overall quality vs `uncompressed`, `Mean R (×)` for compression ratio, and `★ Frontier` for non-dominated winners across `(Quality, Compression Ratio, Completion Rate)`.
2. **Check Section 4 (`Head-to-Head vs dsh-basic`)** *(shown whenever `--no-dsh` is off)*:
   - Shows each competitor's paired `Bench W-T-L` / `Task W-T-L` and 5-dimension deltas against DSH's built-in compaction: `Δ Acc (pp)`, `Δ R (×)`, `Δ Comp (ms)`, `Δ Cache (pp)`, and `Δ Cost / Steps (%)`.
3. **Key Metric Definitions (Plain-Language Glossary)**:
   - **`CompSelf / R1 / R2-R6`**: KV cache hit rate on the compaction call itself (`CompSelf`), the first turn right after compaction (`R1` — tests prefix recovery), and steady turns 2–6 (`R2-R6`).
   - **`Floor (0%)`**: Benchmarks where even `uncompressed` scored 0%. Excluded from `Mean Macro %` so divide-by-zero never inflates ratios; `0→1` rescues are reported separately below Section 3.
   - **`[Low-Base]` (`<15%`)**: Benchmarks where `uncompressed` accuracy is positive but `< 15%`. Excluded from both `Mean Macro %` and `Mean Attempted Retention %` so small denominators (e.g. `10% → 20% = 200%`) cannot distort the leaderboard, while still appearing in `Mean Δ pp`.

### Offline Read-Only Replay

Generate or re-analyze reports from existing `.jsonl` results without modifying the source `results/` directory:

```bash
node cli.mjs report --results-dir path/to/results --out-dir runs/replay-out
```

---

## Upstream Benchmark Datasets & Licenses

| ID | Benchmark | Tier | Upstream Source | License |
|---|---|---|---|---|
| `P0` | Smoke Calibration | 0 (Core) | Built-in self-contained generator | MIT |
| `B01` | LongMemEval | 1 (Core) | [xiaowu0162/longmemeval-cleaned](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned) | MIT |
| `B02` | ComplexIF / Multi-IF | 1 (Core) | [Tongyi-CCAI/Complex-IF](https://huggingface.co/datasets/Tongyi-CCAI/Complex-IF) | Apache-2.0 |
| `B03` | Compact-Bench | 1 (Core) | [caijanfeng/compact-bench](https://huggingface.co/datasets/caijanfeng/compact-bench) | Apache-2.0 |
| `B04` | CompactionBench (Multi-Stage Audit) | 1 (Core) | Built-in multi-stage codebase audit generator | MIT |
| `B05` | Terminal-Bench | 2 (Ext) | [harbor-framework/terminal-bench](https://github.com/harbor-framework/terminal-bench) | Apache-2.0 |
| `B06` | SWE-bench Verified | 2 (Ext) | [princeton-nlp/SWE-bench_Verified](https://huggingface.co/datasets/princeton-nlp/SWE-bench_Verified) | MIT |
| `B07` | Multi-SWE-bench (Mini) | 2 (Ext) | [ByteDance-Seed/Multi-SWE-bench_mini](https://huggingface.co/datasets/ByteDance-Seed/Multi-SWE-bench_mini) | Apache-2.0 |
| `B08` | SWE-bench Pro | 2 (Ext) | [ScaleAI/SWE-bench_Pro](https://huggingface.co/datasets/ScaleAI/SWE-bench_Pro) | Apache-2.0 |
| `B09` | AppWorld | 3 (Ext) | [stonybrooknlp/appworld](https://github.com/stonybrooknlp/appworld) | Apache-2.0 |
| `B10` | tau2-bench | 3 (Ext) | [sierra-research/tau2-bench](https://github.com/sierra-research/tau2-bench) | MIT |
| `B11` | BrowseComp-Plus | 3 (Core) | [Tevatron/browsecomp-plus](https://huggingface.co/datasets/Tevatron/browsecomp-plus) | MIT |

## License

MIT — see [`LICENSE`](./LICENSE).
