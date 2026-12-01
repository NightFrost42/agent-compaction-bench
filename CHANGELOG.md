# Changelog

All notable changes to `agent-compaction-bench` are documented in this file.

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
