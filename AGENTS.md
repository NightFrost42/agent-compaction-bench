# AI Assistant Guide (`AGENTS.md`)

`agent-compaction-bench` is a standalone, zero-dependency ESM (Node.js `>= 20`) benchmark harness for evaluating AI agent context-compaction plugins and standalone compaction algorithms across `P0` and `B01–B14`.

## Repository Layout

- `cli.mjs`: Main CLI entrypoint (`doctor`, `init`, `prepare`, `run`, `report`, `replay`).
- `adapters/`: Pluggable compaction target layer.
  - `base.mjs`: `CompactionAdapter`, same-process coexistence lock (`PLUGIN_COEXISTENCE_FORBIDDEN`), budget & threshold alignment (`computeAlignedBudget`, `assertThresholdAlignment`).
  - `uncompressed.mjs`: DSH-free uncompressed baseline.
  - `dsh-basic.mjs`: DSH native `BasicCompactionEngine + ToolResultPruner`.
  - `dsh-plugin.mjs`: Generic loader for external local/npm DSH plugins (`apply(ctx, config)`).
  - `generic-fn.mjs`: DSH-free adapter for standalone JS algorithms (`compact(...)`), including built-ins `sliding-window` and `naive-summary` (`~5×` single-turn LLM summarizer).
  - `head-drop.mjs`: Calibration-only extreme amnesia baseline dropping earlier history after `retainTokens`.
  - `examples/`: Minimal reference implementations (`sliding-window.mjs`, `naive-summary.mjs`, `minimal-dsh-plugin.mjs`).
- `lib/`: Core harness infrastructure (`config.mjs`, `doctor.mjs`, `init.mjs`, `preflight.mjs`, `session-runner.mjs`, `standalone-session.mjs`, `openai-wire.mjs`, `scheduler.mjs`, `billing.mjs`, `sampling.mjs`, `metrics.mjs`, `summarize.mjs`, `report.mjs`, `dataset-utils.mjs`, `parquet-mini.mjs`, `docker-agent.mjs`, `b04-fixtures.mjs`).
- `scripts/`: Repo maintenance & dataset automation (`check.mjs` syntax + hygiene gate, `prepare-datasets.mjs` enforcing `truncated_cells` rejection + `HF_ENDPOINT`/`PIP_INDEX_URL`/`GITHUB_MIRROR` + automated `B05`/`B09`/`B10`/`B11–B14` setup, `generate-sample-report.mjs`, `calibrate-discrimination.mjs`).
- `workers/`: Isolated per-benchmark worker subprocesses (`smoke.mjs`, `b01.mjs`–`b14.mjs`, `_common.mjs`, Python bridges).
- `manifests/curated.json`: Suite definitions (`smoke`, `core`, `roleplay`, `long-100k`, `quick`, `b01-b10`, `b01-b14`, `full`) and upstream dataset licenses.
- `test/`: Offline Node test suite (`node --test test/*.test.mjs`).

## Hard Invariants

1. **Zero external npm runtime dependencies** (`package.json` `dependencies: {}`) and **zero downstream plugin branding / private URLs / personal paths** in source, configs, tests, or docs.
2. **Strict per-arm process isolation**: Two compaction plugins must never run in the same Node process (`acquirePluginProcessLock` throws `PLUGIN_COEXISTENCE_FORBIDDEN`).
3. **Baselines & Section 4 comparison**:
   - Default arms always include `uncompressed` and `dsh-basic` (unless explicit `--no-dsh` is passed for pure-algorithm mode).
   - Reports always emit Section 4 (`Head-to-Head vs dsh-basic` Win/Tie/Loss + 5-dimension deltas) whenever `noDsh` is false.
4. **Threshold alignment & window tracks**: Every compacting arm must pass `assertThresholdAlignment` (no `window == headroom` zero-budget collapse, trigger threshold within 5% of baseline). Use compact tracks (`core`/`full`) for tight-budget `<= 40K` stress testing and `--profile long-100k` / `--window-scale 100k` (`contextWindow=100000`, `thresholdRatio=0.80`, `retainRatio=0.16`) for 100K long-window comparison across all 6 dimensions (including `chain:` continuous multi-task shifts; pass `--benchmarks B01,B02,B03,B04,B11,B12,B13,B14` for the pure-Node zero-Docker/Python subset); arms rejecting `> 50%` non-`P0` tasks under `<= 40K` strict windows are auto-badged `[Window-Incompatible]`.
5. **Read-only replay, resume skipping & transparent weighting**: `node cli.mjs report --results-dir <src> --out-dir <dest>` and `report --run-dir <run> --out-dir <dest>` must never modify files inside `<src>` / `<run>/results/`. `--resume` skips `completed` and deterministic non-transient failures by default (pass `--retry-failed` to force rerun). Sampling supports `profile.taskOverrides` and `--bench-limits` (`--tasks` / `benchLimits[benchId] > --limit > quickLimits > full`); scoring supports optional `--weights` (`run`/`report`/`replay`, benchmark IDs `B01–B14` or 6 categories `memory, precision, instruction, fidelity, coding, policy`, never mixed) and must always disclose `custom` effective weights in `report.md`, `summary.json`, and `report.html`.
6. **Pre-run preflight & mirror-aware auto-prepare**: `cli.mjs run` executes `buildPreflightPlan` before downloading or spawning workers (`--dry-run` exits cleanly with zero side effects; `-y`/`--yes` skips confirmation; `--no-auto-prepare` forbids automatic setup). `prepare` accepts `--profile` and respects `HF_ENDPOINT`, `HF_DATASETS_SERVER`, `PIP_INDEX_URL`, and `GITHUB_MIRROR`.

## Adapter Contracts

### 1. `dsh-plugin` (`adapters/dsh-plugin.mjs`)

- Supports local directory paths, `.js`/`.mjs` files, or npm package names via `entry` (plus optional `subpath`, `exportName`, `config`).
- Entry probe order: `exports['./engine']` -> `exports['./dsh']` -> `exports['.']` -> `main` -> fallback files (`lib/engine-entry.js`, `lib/index.js`, `dist/index.js`, `index.js`).
- Plugin exports `apply(ctx, config)` (or default export with `.apply`) and either registers `ctx.provide('compaction', engine)` (with `compactIfNeeded(agent, trigger, signal)`) or registers tools via `ctx.tools.register(...)` (`config.wireIntercept = true`).
- Minimal starter: `adapters/examples/minimal-dsh-plugin.mjs`.

### 2. `generic-fn` (`adapters/generic-fn.mjs`)

Exports `compact({ messages, thresholdTokens, retainTokens, tools, trigger, signal, estimateTokens, config }) => { messages, extraTools? }`.

**Critical — Block-Structured `messages` Schema**:
- `system`: `{ role: 'system', content: [{ type: 'text', text: '...' }] }`
- `user`: `{ role: 'user', content: [{ type: 'text', text: '...' }] }`
- `assistant`: `{ role: 'assistant', content: [{ type: 'tool-call', id: 'tc_1', name: 'tool_name', arguments: '{"k":"v"}' }] }` (or `{ type: 'text', text: '...' }`)
- `toolResult`: `{ role: 'toolResult', content: [{ type: 'text', text: '...' }], isError: false, source: { kind: 'tool-result', callId: 'tc_1', toolName: 'tool_name' } }`
- Always preserve leading `system` messages and keep `assistant(tool-call)` paired with its trailing `toolResult` messages.

## Mounting Into External Repositories

- Keep `agent-compaction-bench` outside the target plugin/algorithm repo (`npm link` / sibling dir / `devDependency` / git submodule).
- In the target repo, run `acb init --type dsh-plugin --entry .` or `acb init --type generic-fn --no-dsh` to scaffold `bench.config.json` (plus `my-compactor.mjs` for `generic-fn`).
- Relative `entry` fields inside `--config <file>` resolve relative to the **config file's directory**; CLI shorthands like `--arms uncompressed,dsh-basic,dsh-plugin:.` derive the arm `id` from the resolved basename.

## Verification Commands

```bash
npm run check            # node --check across all .mjs files
npm test                 # all offline unit & integration tests
npm run test:full-suite  # B01-B10 manifest, mock live loop, 4-arm report & replay
node cli.mjs doctor --json
```
