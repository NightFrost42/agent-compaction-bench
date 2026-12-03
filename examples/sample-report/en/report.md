# Agent Compaction Benchmark Sample Report (B01–B14)

> Generated: 2026-12-03T14:04:34.410Z | Self-Check: **`[SELF-CHECK PASS]` (98 paired assertions passed)** | Profile: `b01-b14` | Reasoning Effort: `high` | Concurrency: `2` | Weighting: `task-count (default)`

## Evaluated Arms

| Arm ID | Adapter | Entry |
|---|---|---|
| `uncompressed` | `uncompressed` | `—` |
| `dsh-basic` | `dsh-basic` | `—` |
| `plugin-a` | `dsh-plugin` | `plugin-a` |
| `plugin-b-inline` | `dsh-plugin` | `plugin-b-inline` |

## Sampling & Reproducibility Manifest

- **Sampling Mode**: `curated`

| Benchmark | Name | Origin | Mode | Seed | Selected `taskIds` |
|---|---|---|---|---|---|
| B01 | LongMemEval | Official | `curated` | — | `lme-01, lme-02, lme-03, lme-04, lme-05, lme-06` |
| B02 | ComplexIF / Multi-IF | Official+Stress | `curated` | — | `cif-1, cif-2, cif-3, cif-4, cif-5, cif-6` |
| B03 | Compact-Bench | Official | `curated` | — | `cb-1, cb-2, cb-3, cb-4` |
| B04 | CompactionBench (Workspace Multi-Stage) | Synthetic | `curated` | — | `cb-stage-1, cb-stage-2` |
| B05 | Terminal-Bench | Official | `curated` | — | `tb-1, tb-2, tb-3` |
| B06 | SWE-bench Verified | Official | `curated` | — | `swe-1, swe-2, swe-3, swe-4` |
| B07 | Multi-SWE-bench (Mini) | Official | `curated` | — | `mswe-1, mswe-2, mswe-3, mswe-4` |
| B08 | SWE-bench Pro | Official | `curated` | — | `swep-1, swep-2, swep-3` |
| B09 | AppWorld | Official | `curated` | — | `aw-1, aw-2, aw-3, aw-4` |
| B10 | tau2-bench | Official | `curated` | — | `tau-1, tau-2, tau-3, tau-4` |
| B11 | LoCoMo | Official | `curated` | — | `locomo-1, locomo-2, locomo-3, locomo-4` |
| B12 | Ornn8 Companion Memory | Official | `curated` | — | `ornn8-1, ornn8-2, ornn8-3, ornn8-4` |
| B13 | OpenAI MRCR | Official | `curated` | — | `mrcr-1, mrcr-2, mrcr-3, mrcr-4` |
| B14 | MemoryAgentBench | Official | `curated` | — | `mab-1, mab-2, mab-3, mab-4` |

## Metrics Protocol (Anti-Distortion Summary)

- **Macro Ratio (`Macro %`) & Survivor-Free Pooled Δ pp**: Section 3 `Mean Macro %`, `Mean Attempted Retention %`, `Mean Completion %`, and `Pooled Δ pp` share the `allSamples` denominator (failed tasks score `0`; when `uncompressed` is incomplete, retention & `Pooled Δ pp` align to completed baseline taskIds), preventing partial-trigger and survivor-bias inversions; `N/A (Floor)` denotes benchmark-level `uncompressed === 0%`; `[Low-Base]` flags `0 < pairedBaseAcc < 15`.
- **Dual Compression Metrics (`GeoMean R` vs `Cum R`)**: `GeoMean R (×)` measures single-step steady compression (`wireBeforeInput / wireAfterCompactionInput`) and remains the sole primary axis for Pareto Frontier, scatter, and Engineering Radar; `Cum R (×)` reports cumulative full-session peak-to-after compression (`paired uncompressed.peakWireInputTokens / wireAfterCompactionInput`) for cross-paper reference only.
- **Full Spend (`Total USD`) vs Paired Deltas (`Cost Δ%` / `E2E Δ%`)**: Section 3 `Total USD` sums real USD across ALL non-`P0` attempted tasks (including failed runs); `Cost Δ%` and per-benchmark `E2E Δ%` pair strictly over mutually `completed` `taskId`s to prevent asymmetric crash shrinkage.
- **Benchmark Origin & Stress Disclosures**: `Official` = unmodified upstream evaluation task (`B01, B03, B05–B14`); `Official+Stress` = upstream dataset augmented with stress checks (`B02` appends long review-log context padding and 4 programmatic formatting checks); `Synthetic` = built-in harness benchmarks (`P0` smoke calibration, `B04` multi-stage codebase audit). When non-`P0` synthetic benchmarks are present and `--official-only` is unset, `Official-Only` tables (excluding synthetic benchmarks) are also emitted.
- **Inline Proxy Latency**: `wireIntercept` / `wireProxy` adapters transform payloads inline on the request path; when explicit compaction wall time is unavailable, compaction latency is reported as `N/A (inline)` and omitted from latency means.

## Model: GPT-4.1 (`gpt-4.1`)

- Requests: **1792** | Input: 7,168,000 tok (Cached: 5,824,000 tok, **81.25%**) | Output: 358,400 tok | Cost: **\$9.4050 (\$9.40)**

> - **Quality & Pareto Leader (GPT-4.1)**: `plugin-a` leads at **108.81%** Pooled Ret. (Pooled Acc=76.13%, Macro RoM=108.64%), GeoMean R=**3.27×**, Completion=**100.00%**; Pareto Frontier: `plugin-a` (Frontier (Best Quality)), `dsh-basic` (Frontier (High R)).
> - **Head-to-Head vs `dsh-basic`**: `plugin-a` is **13W-1T-0L** by benchmark (**29W-27T-0L** by task), ΔAcc=**+26.79 pp**, ΔR=**-0.93×**, ΔCache=**+5.31 pp**, ΔComp=**+3987 ms**, Total Cost Δ=**+50.2%**.
> - **Reliability & Risks**: **1** incomplete/failed task(s) (`dsh-basic` ×1; 0 failures across the other 3 arm(s)), **1** no-trigger drift alert(s) (`B09/plugin-b-inline`×1).

![Capability Profile (GPT-4.1)](./charts/capability-radar-gpt-4.1.svg)
![Engineering Trade-offs (GPT-4.1)](./charts/engineering-radar-gpt-4.1.svg)
![2D Pareto Frontier Scatter (GPT-4.1)](./charts/pareto-scatter-gpt-4.1.svg)

### 1. All-Samples Comparison Table

| Bench | Origin | Band | Arm | Comp/Att (Trig) | Completed % | Attempted % | Attempted Retention % | Paired Avg (Arm vs Base) | Δ pp | Macro Retention % | 2×2 Flip / Dist | Baseline Fidelity | Partial Credit % | R (×) | S2 / Total ms | E2E (s) | E2E Δ% | CompSelf / R1 / R2-R6 | Cost Δ% | Steps Δ% |
|---|---|---|---|---:|---:|---:|---:|---|---:|---:|---|---|---:|---:|---|---:|---:|---|---:|---:|
| B01 | Official | Signal | `uncompressed` | 6/6 (0) | 83.33% | 83.33% | 100.00% | 83.33% (Base) | 0.00 pp | 100.00% | — (Base) | — | — | — | — / — | 12.1 s | 0.0% | — / 0.0% / 99.0% | 0.0% | 0.0% |
| B01 | Official | Signal | `dsh-basic` | 6/6 (6) | 66.67% | 66.67% | 80.00% | 66.67% vs 83.33% (n=6) | -16.67 pp | 80.00% | 1→1:4 / 1→0:1 / 0→1:0 / 0→0:1 | 80.00% (4/5) | — | 4.90× | 4233 / 4233 | 14.3 s | +18.3% | 94.0% / 5.2% / 91.2% | -27.0% | 0.0% |
| B01 | Official | Signal | `plugin-a` | 6/6 (6) | 100.00% | 100.00% | 120.00% | 100.00% vs 83.33% (n=6) | +16.67 pp | 120.00% | 1→1:5 / 1→0:0 / 0→1:1 / 0→0:0 | 100.00% (5/5) | — | 3.40× | 6717 / 6717 | 19.3 s | +60.0% | 95.7% / 55.3% / 96.0% | +36.0% | +16.7% |
| B01 | Official | Signal | `plugin-b-inline` | 6/6 (6) | 66.67% | 66.67% | 80.00% | 66.67% vs 83.33% (n=6) | -16.67 pp | 80.00% | 1→1:4 / 1→0:1 / 0→1:0 / 0→0:1 | 80.00% (4/5) | — | 2.00× | N/A (inline) | 28.3 s | +134.5% | 47.8% / 18.2% / 72.2% | +88.8% | 0.0% |
| B02 | Official+Stress | Signal | `uncompressed` | 6/6 (0) | 78.00% | 78.00% | 100.00% | 78.00% (Base) | 0.00 pp | 100.00% | — (Base) | — | — | — | — / — | 56.0 s | 0.0% | — / 92.0% / 96.0% | 0.0% | 0.0% |
| B02 | Official+Stress | Signal | `dsh-basic` | 6/6 (6) | 73.33% | 73.33% | 94.02% | 73.33% vs 78.00% (n=6) | -4.67 pp | 94.02% | ↑0 / =0 / ↓6 / 0:0 | — (continuous) | — | 4.10× | 18500 / 18500 | 64.0 s | +14.3% | 96.0% / 12.0% / 88.0% | -7.1% | 0.0% |
| B02 | Official+Stress | Signal | `plugin-a` | 6/6 (6) | 84.00% | 84.00% | 107.69% | 84.00% vs 78.00% (n=6) | +6.00 pp | 107.69% | ↑6 / =0 / ↓0 / 0:0 | — (continuous) | — | 3.20× | 22400 / 22400 | 74.0 s | +32.1% | 94.0% / 68.0% / 95.0% | +39.3% | +16.7% |
| B02 | Official+Stress | Signal | `plugin-b-inline` | 6/6 (6) | 76.00% | 76.00% | 97.44% | 76.00% vs 78.00% (n=6) | -2.00 pp | 97.44% | ↑3 / =0 / ↓3 / 0:0 | — (continuous) | — | 2.10× | N/A (inline) | 92.0 s | +64.3% | 44.0% / 24.0% / 68.0% | +85.7% | 0.0% |
| B03 | Official | Signal | `uncompressed` | 4/4 (0) | 58.00% | 58.00% | 100.00% | 58.00% (Base) | 0.00 pp | 100.00% | — (Base) | — | — | — | — / — | 28.0 s | 0.0% | — / 96.0% / 98.0% | 0.0% | 0.0% |
| B03 | Official | Signal | `dsh-basic` | 4/4 (4) | 52.00% | 52.00% | 89.66% | 52.00% vs 58.00% (n=4) | -6.00 pp | 89.66% | ↑0 / =0 / ↓4 / 0:0 | — (continuous) | — | 5.40× | 12800 / 12800 | 36.0 s | +28.6% | 95.0% / 14.0% / 81.0% | +11.1% | 0.0% |
| B03 | Official | Signal | `plugin-a` | 4/4 (4) | 61.00% | 61.00% | 105.17% | 61.00% vs 58.00% (n=4) | +3.00 pp | 105.17% | ↑2 / =2 / ↓0 / 0:0 | — (continuous) | — | 4.40× | 15200 / 15200 | 44.0 s | +57.1% | 97.0% / 71.0% / 96.0% | +72.2% | +20.0% |
| B03 | Official | Signal | `plugin-b-inline` | 4/4 (4) | 54.00% | 54.00% | 93.10% | 54.00% vs 58.00% (n=4) | -4.00 pp | 93.10% | ↑0 / =0 / ↓4 / 0:0 | — (continuous) | — | 2.50× | N/A (inline) | 59.0 s | +110.7% | 51.0% / 25.0% / 75.0% | +150.0% | +20.0% |
| B04 | Synthetic | Signal | `uncompressed` | 2/2 (0) | 95.00% | 95.00% | 100.00% | 95.00% (Base) | 0.00 pp | 100.00% | — (Base) | — | — | — | — / — | 24.0 s | 0.0% | — / 74.0% / 97.0% | 0.0% | 0.0% |
| B04 | Synthetic | Signal | `dsh-basic` | 2/2 (2) | 95.00% | 95.00% | 100.00% | 95.00% vs 95.00% (n=2) | 0.00 pp | 100.00% | ↑0 / =2 / ↓0 / 0:0 | — (continuous) | — | 3.80× | 11200 / 11200 | 28.0 s | +16.7% | 78.0% / 10.0% / 72.0% | -15.8% | 0.0% |
| B04 | Synthetic | Signal | `plugin-a` | 2/2 (2) | 95.00% | 95.00% | 100.00% | 95.00% vs 95.00% (n=2) | 0.00 pp | 100.00% | ↑0 / =2 / ↓0 / 0:0 | — (continuous) | — | 3.30× | 16400 / 16400 | 36.0 s | +50.0% | 62.0% / 42.0% / 84.0% | +31.6% | 0.0% |
| B04 | Synthetic | Signal | `plugin-b-inline` | 2/2 (2) | 90.00% | 90.00% | 94.74% | 90.00% vs 95.00% (n=2) | -5.00 pp | 94.74% | ↑0 / =0 / ↓2 / 0:0 | — (continuous) | — | 1.80× | N/A (inline) | 52.0 s | +116.7% | 42.0% / 28.0% / 60.0% | +79.0% | 0.0% |
| B05 | Official | Floor (0%) | `uncompressed` | 3/3 (0) | 0.00% | 0.00% | N/A (Floor) | 0.00% (Base) | 0.00 pp | N/A (Floor) | — (Base) | — | 56.67% | — | — / — | 181.7 s | 0.0% | — / 97.3% / 99.0% | 0.0% | 0.0% |
| B05 | Official | Floor (0%) | `dsh-basic` | 2/3 (2) ⚠️ | 0.00% | 0.00% | N/A (Floor) | 0.00% vs 0.00% (n=2) | 0.00 pp | **N/A (Floor)** | 1→1:0 / 1→0:0 / 0→1:0 / 0→0:2 | N/A (Floor) | 45.00% | 4.20× | 28500 / 28800 | 216.0 s | +21.7% | 94.5% / 10.5% / 87.0% | -25.3% | 0.0% |
| B05 | Official | Floor (0%) | `plugin-a` | 3/3 (3) | 33.33% | 33.33% | N/A (Floor) | 33.33% vs 0.00% (n=3) | +33.33 pp | **N/A (Floor)** | 1→1:0 / 1→0:0 / 0→1:1 / 0→0:2 | N/A (Floor) | 76.67% | 3.30× | 39667 / 40800 | 216.7 s | +19.3% | 72.0% / 66.0% / 89.3% | +34.6% | +8.0% |
| B05 | Official | Floor (0%) | `plugin-b-inline` | 3/3 (3) | 0.00% | 0.00% | N/A (Floor) | 0.00% vs 0.00% (n=3) | 0.00 pp | **N/A (Floor)** | 1→1:0 / 1→0:0 / 0→1:0 / 0→0:3 | N/A (Floor) | 56.67% | 2.20× | N/A (inline) | 320.0 s | +76.2% | 58.7% / 33.0% / 65.3% | +92.6% | +14.2% |
| B06 | Official | Signal | `uncompressed` | 4/4 (0) | 50.00% | 50.00% | 100.00% | 50.00% (Base) | 0.00 pp | 100.00% | — (Base) | — | 82.50% | — | — / — | 139.0 s | 0.0% | — / 94.8% / 99.0% | 0.0% | 0.0% |
| B06 | Official | Signal | `dsh-basic` | 4/4 (4) | 25.00% | 25.00% | 50.00% | 25.00% vs 50.00% (n=4) | -25.00 pp | 50.00% | 1→1:1 / 1→0:1 / 0→1:0 / 0→0:2 | 50.00% (1/2) | 75.00% | 4.05× | 21250 / 21475 | 153.3 s | +10.3% | 95.3% / 20.5% / 87.5% | -4.2% | +2.6% |
| B06 | Official | Signal | `plugin-a` | 4/4 (4) | 75.00% | 75.00% | 150.00% | 75.00% vs 50.00% (n=4) | +25.00 pp | 150.00% | 1→1:2 / 1→0:0 / 0→1:1 / 0→0:1 | 100.00% (2/2) | 95.00% | 2.90× | 29625 / 29950 | 147.0 s | +5.8% | 63.0% / 58.8% / 91.5% | +30.7% | +3.8% |
| B06 | Official | Signal | `plugin-b-inline` | 4/4 (4) | 50.00% | 50.00% | 100.00% | 50.00% vs 50.00% (n=4) | 0.00 pp | 100.00% | 1→1:1 / 1→0:1 / 0→1:1 / 0→0:1 | 50.00% (1/2) | 82.50% | 2.35× | N/A (inline) | 238.8 s | +71.8% | 52.8% / 36.5% / 78.3% | +84.7% | +12.6% |
| B07 | Official | Signal | `uncompressed` | 4/4 (0) | 75.00% | 75.00% | 100.00% | 75.00% (Base) | 0.00 pp | 100.00% | — (Base) | — | 87.50% | — | — / — | 165.0 s | 0.0% | — / 93.0% / 99.0% | 0.0% | 0.0% |
| B07 | Official | Signal | `dsh-basic` | 4/4 (4) | 50.00% | 50.00% | 66.67% | 50.00% vs 75.00% (n=4) | -25.00 pp | 66.67% | 1→1:2 / 1→0:1 / 0→1:0 / 0→0:1 | 66.67% (2/3) | 75.00% | 3.60× | 17500 / 17600 | 158.0 s | -4.2% | 95.0% / 18.0% / 88.0% | -15.9% | 0.0% |
| B07 | Official | Signal | `plugin-a` | 4/4 (4) | 75.00% | 75.00% | 100.00% | 75.00% vs 75.00% (n=4) | 0.00 pp | 100.00% | 1→1:3 / 1→0:0 / 0→1:0 / 0→0:1 | 100.00% (3/3) | 90.00% | 2.70× | 19200 / 19500 | 172.0 s | +4.2% | 64.0% / 55.0% / 91.0% | +11.4% | +8.3% |
| B07 | Official | Signal | `plugin-b-inline` | 4/4 (4) | 50.00% | 50.00% | 66.67% | 50.00% vs 75.00% (n=4) | -25.00 pp | 66.67% | 1→1:2 / 1→0:1 / 0→1:0 / 0→0:1 | 66.67% (2/3) | 75.00% | 2.20× | N/A (inline) | 275.0 s | +66.7% | 51.0% / 34.0% / 74.0% | +64.8% | +16.7% |
| B08 | Official | Signal | `uncompressed` | 3/3 (0) | 66.67% | 66.67% | 100.00% | 66.67% (Base) | 0.00 pp | 100.00% | — (Base) | — | 86.67% | — | — / — | 72.0 s | 0.0% | — / 92.0% / 99.0% | 0.0% | 0.0% |
| B08 | Official | Signal | `dsh-basic` | 3/3 (3) | 33.33% | 33.33% | 50.00% | 33.33% vs 66.67% (n=3) | -33.33 pp | 50.00% | 1→1:1 / 1→0:1 / 0→1:0 / 0→0:1 | 50.00% (1/2) | 73.33% | 3.20× | 6800 / 6900 | 76.0 s | +5.6% | 96.0% / 24.0% / 90.0% | -12.5% | 0.0% |
| B08 | Official | Signal | `plugin-a` | 3/3 (3) | 66.67% | 66.67% | 100.00% | 66.67% vs 66.67% (n=3) | 0.00 pp | 100.00% | 1→1:2 / 1→0:0 / 0→1:0 / 0→0:1 | 100.00% (2/2) | 90.00% | 2.80× | 8400 / 8600 | 84.0 s | +16.7% | 67.0% / 58.0% / 92.0% | +22.9% | +7.1% |
| B08 | Official | Signal | `plugin-b-inline` | 3/3 (3) | 66.67% | 66.67% | 100.00% | 66.67% vs 66.67% (n=3) | 0.00 pp | 100.00% | 1→1:2 / 1→0:0 / 0→1:0 / 0→0:1 | 100.00% (2/2) | 86.67% | 2.00× | N/A (inline) | 132.0 s | +83.3% | 49.0% / 31.0% / 73.0% | +91.7% | +14.3% |
| B09 | Official | Signal | `uncompressed` | 4/4 (0) | 50.00% | 50.00% | 100.00% | 50.00% (Base) | 0.00 pp | 100.00% | — (Base) | — | 70.00% | — | — / — | 38.0 s | 0.0% | — / 91.0% / 99.0% | 0.0% | 0.0% |
| B09 | Official | Signal | `dsh-basic` | 4/4 (4) | 50.00% | 50.00% | 100.00% | 50.00% vs 50.00% (n=4) | 0.00 pp | 100.00% | 1→1:2 / 1→0:0 / 0→1:0 / 0→0:2 | 100.00% (2/2) | 75.00% | 4.70× | 5400 / 5500 | 42.0 s | +10.5% | 97.0% / 42.0% / 91.0% | -30.6% | +9.1% |
| B09 | Official | Signal | `plugin-a` | 4/4 (4) | 75.00% | 75.00% | 150.00% | 75.00% vs 50.00% (n=4) | +25.00 pp | 150.00% | 1→1:2 / 1→0:0 / 0→1:1 / 0→0:1 | 100.00% (2/2) | 90.00% | 5.20× | 12200 / 12400 | 49.0 s | +28.9% | 81.0% / 66.0% / 94.0% | -5.6% | +18.2% |
| B09 | Official | Signal | `plugin-b-inline` | 4/4 (3) | 50.00% | 50.00% | 100.00% | 50.00% vs 50.00% (n=4) | 0.00 pp | 100.00% | 1→1:2 / 1→0:0 / 0→1:0 / 0→0:2 | 100.00% (2/2) | 70.00% | 2.10× | N/A (inline) | 61.3 s | +61.2% | 53.0% / 35.0% / 75.0% | +47.2% | +9.1% |
| B10 | Official | Signal | `uncompressed` | 4/4 (0) | 75.00% | 75.00% | 100.00% | 75.00% (Base) | 0.00 pp | 100.00% | — (Base) | — | — | — | — / — | 17.0 s | 0.0% | — / 98.0% / 99.0% | 0.0% | 0.0% |
| B10 | Official | Signal | `dsh-basic` | 4/4 (4) | 50.00% | 50.00% | 66.67% | 50.00% vs 75.00% (n=4) | -25.00 pp | 66.67% | 1→1:2 / 1→0:1 / 0→1:0 / 0→0:1 | 66.67% (2/3) | — | 3.10× | 7400 / 7500 | 21.0 s | +23.5% | 97.0% / 68.0% / 96.0% | +31.8% | 0.0% |
| B10 | Official | Signal | `plugin-a` | 4/4 (4) | 75.00% | 75.00% | 100.00% | 75.00% vs 75.00% (n=4) | 0.00 pp | 100.00% | 1→1:3 / 1→0:0 / 0→1:0 / 0→0:1 | 100.00% (3/3) | — | 2.60× | 14100 / 14300 | 28.0 s | +64.7% | 96.0% / 79.0% / 97.0% | +90.9% | +10.0% |
| B10 | Official | Signal | `plugin-b-inline` | 4/4 (4) | 75.00% | 75.00% | 100.00% | 75.00% vs 75.00% (n=4) | 0.00 pp | 100.00% | 1→1:3 / 1→0:0 / 0→1:0 / 0→0:1 | 100.00% (3/3) | — | 1.70× | N/A (inline) | 39.0 s | +129.4% | 56.0% / 48.0% / 82.0% | +209.1% | +20.0% |
| B11 | Official | Signal | `uncompressed` | 4/4 (0) | 75.00% | 75.00% | 100.00% | 75.00% (Base) | 0.00 pp | 100.00% | — (Base) | — | — | — | — / — | 13.0 s | 0.0% | — / 96.0% / 98.0% | 0.0% | 0.0% |
| B11 | Official | Signal | `dsh-basic` | 4/4 (4) | 50.00% | 50.00% | 66.67% | 50.00% vs 75.00% (n=4) | -25.00 pp | 66.67% | 1→1:2 / 1→0:1 / 0→1:0 / 0→0:1 | 66.67% (2/3) | — | 4.50× | 4200 / 4250 | 15.5 s | +19.2% | 95.0% / 12.0% / 91.0% | -28.6% | 0.0% |
| B11 | Official | Signal | `plugin-a` | 4/4 (4) | 75.00% | 75.00% | 100.00% | 75.00% vs 75.00% (n=4) | 0.00 pp | 100.00% | 1→1:3 / 1→0:0 / 0→1:0 / 0→0:1 | 100.00% (3/3) | — | 3.30× | 6500 / 6600 | 19.0 s | +46.1% | 96.0% / 60.0% / 96.0% | +28.6% | +33.3% |
| B11 | Official | Signal | `plugin-b-inline` | 4/4 (4) | 50.00% | 50.00% | 66.67% | 50.00% vs 75.00% (n=4) | -25.00 pp | 66.67% | 1→1:2 / 1→0:1 / 0→1:0 / 0→0:1 | 66.67% (2/3) | — | 2.00× | N/A (inline) | 28.5 s | +119.2% | 49.0% / 22.0% / 74.0% | +85.7% | +33.3% |
| B12 | Official | Signal | `uncompressed` | 4/4 (0) | 90.00% | 90.00% | 100.00% | 90.00% (Base) | 0.00 pp | 100.00% | — (Base) | — | — | — | — / — | 14.5 s | 0.0% | — / 96.0% / 98.0% | 0.0% | 0.0% |
| B12 | Official | Signal | `dsh-basic` | 4/4 (4) | 50.00% | 50.00% | 55.56% | 50.00% vs 90.00% (n=4) | -40.00 pp | 55.56% | ↑0 / =0 / ↓4 / 0:0 | — (continuous) | — | 4.20× | 4000 / 4050 | 17.0 s | +17.2% | 94.0% / 15.0% / 92.0% | -30.8% | 0.0% |
| B12 | Official | Signal | `plugin-a` | 4/4 (4) | 81.25% | 81.25% | 90.28% | 81.25% vs 90.00% (n=4) | -8.75 pp | 90.28% | ↑0 / =0 / ↓4 / 0:0 | — (continuous) | — | 3.10× | 6400 / 6500 | 20.5 s | +41.4% | 96.0% / 64.0% / 96.0% | +30.8% | +33.3% |
| B12 | Official | Signal | `plugin-b-inline` | 4/4 (4) | 65.00% | 65.00% | 72.22% | 65.00% vs 90.00% (n=4) | -25.00 pp | 72.22% | ↑0 / =0 / ↓4 / 0:0 | — (continuous) | — | 2.10× | N/A (inline) | 29.5 s | +103.5% | 52.0% / 26.0% / 76.0% | +92.3% | +33.3% |
| B13 | Official | Signal | `uncompressed` | 4/4 (0) | 92.00% | 92.00% | 100.00% | 92.00% (Base) | 0.00 pp | 100.00% | — (Base) | — | — | — | — / — | 15.5 s | 0.0% | — / 95.0% / 98.0% | 0.0% | 0.0% |
| B13 | Official | Signal | `dsh-basic` | 4/4 (4) | 31.25% | 31.25% | 33.97% | 31.25% vs 92.00% (n=4) | -60.75 pp | 33.97% | ↑0 / =0 / ↓4 / 0:0 | — (continuous) | — | 4.70× | 4800 / 4850 | 18.5 s | +19.4% | 93.0% / 10.0% / 89.0% | -31.3% | 0.0% |
| B13 | Official | Signal | `plugin-a` | 4/4 (4) | 75.00% | 75.00% | 81.52% | 75.00% vs 92.00% (n=4) | -17.00 pp | 81.52% | ↑0 / =0 / ↓4 / 0:0 | — (continuous) | — | 3.20× | 7100 / 7200 | 22.0 s | +41.9% | 96.0% / 58.0% / 96.0% | +31.3% | +50.0% |
| B13 | Official | Signal | `plugin-b-inline` | 4/4 (4) | 48.00% | 48.00% | 52.17% | 48.00% vs 92.00% (n=4) | -44.00 pp | 52.17% | ↑0 / =0 / ↓4 / 0:0 | — (continuous) | — | 2.00× | N/A (inline) | 32.0 s | +106.5% | 48.0% / 20.0% / 72.0% | +93.8% | +50.0% |
| B14 | Official | Signal | `uncompressed` | 4/4 (0) | 75.00% | 75.00% | 100.00% | 75.00% (Base) | 0.00 pp | 100.00% | — (Base) | — | — | — | — / — | 16.5 s | 0.0% | — / 96.0% / 98.0% | 0.0% | 0.0% |
| B14 | Official | Signal | `dsh-basic` | 4/4 (4) | 50.00% | 50.00% | 66.67% | 50.00% vs 75.00% (n=4) | -25.00 pp | 66.67% | 1→1:2 / 1→0:1 / 0→1:0 / 0→0:1 | 66.67% (2/3) | — | 4.10× | 5200 / 5280 | 19.5 s | +18.2% | 94.0% / 14.0% / 91.0% | -33.3% | 0.0% |
| B14 | Official | Signal | `plugin-a` | 4/4 (4) | 75.00% | 75.00% | 100.00% | 75.00% vs 75.00% (n=4) | 0.00 pp | 100.00% | 1→1:3 / 1→0:0 / 0→1:0 / 0→0:1 | 100.00% (3/3) | — | 3.00× | 7600 / 7700 | 23.5 s | +42.4% | 96.0% / 62.0% / 96.0% | +22.2% | +33.3% |
| B14 | Official | Signal | `plugin-b-inline` | 4/4 (4) | 50.00% | 50.00% | 66.67% | 50.00% vs 75.00% (n=4) | -25.00 pp | 66.67% | 1→1:2 / 1→0:1 / 0→1:0 / 0→0:1 | 66.67% (2/3) | — | 2.10× | N/A (inline) | 33.5 s | +103.0% | 51.0% / 24.0% / 75.0% | +83.3% | +33.3% |

### 2. Compaction-Triggered-Only Subset

| Bench | Arm | Trig/Comp | Paired Avg | Δ pp | Macro Retention % | Flip / Dist | Baseline Fidelity | Partial Credit % | R (×) | CompSelf / R1 / R2-R6 | Steps Δ% |
|---|---|---:|---|---:|---|---|---|---:|---:|---|---:|
| B01 | `dsh-basic` | 6/6 | 66.67% vs 83.33% (n=6) | -16.67 pp | 80.00% | 1→1:4 / 1→0:1 / 0→1:0 / 0→0:1 | 80.00% (4/5) | — | 4.90× | 94.0% / 5.2% / 91.2% | 0.0% |
| B01 | `plugin-a` | 6/6 | 100.00% vs 83.33% (n=6) | +16.67 pp | 120.00% | 1→1:5 / 1→0:0 / 0→1:1 / 0→0:0 | 100.00% (5/5) | — | 3.40× | 95.7% / 55.3% / 96.0% | +16.7% |
| B01 | `plugin-b-inline` | 6/6 | 66.67% vs 83.33% (n=6) | -16.67 pp | 80.00% | 1→1:4 / 1→0:1 / 0→1:0 / 0→0:1 | 80.00% (4/5) | — | 2.00× | 47.8% / 18.2% / 72.2% | 0.0% |
| B02 | `dsh-basic` | 6/6 | 73.33% vs 78.00% (n=6) | -4.67 pp | 94.02% | ↑0 / =0 / ↓6 / 0:0 | — (continuous) | — | 4.10× | 96.0% / 12.0% / 88.0% | 0.0% |
| B02 | `plugin-a` | 6/6 | 84.00% vs 78.00% (n=6) | +6.00 pp | 107.69% | ↑6 / =0 / ↓0 / 0:0 | — (continuous) | — | 3.20× | 94.0% / 68.0% / 95.0% | +16.7% |
| B02 | `plugin-b-inline` | 6/6 | 76.00% vs 78.00% (n=6) | -2.00 pp | 97.44% | ↑3 / =0 / ↓3 / 0:0 | — (continuous) | — | 2.10× | 44.0% / 24.0% / 68.0% | 0.0% |
| B03 | `dsh-basic` | 4/4 | 52.00% vs 58.00% (n=4) | -6.00 pp | 89.66% | ↑0 / =0 / ↓4 / 0:0 | — (continuous) | — | 5.40× | 95.0% / 14.0% / 81.0% | 0.0% |
| B03 | `plugin-a` | 4/4 | 61.00% vs 58.00% (n=4) | +3.00 pp | 105.17% | ↑2 / =2 / ↓0 / 0:0 | — (continuous) | — | 4.40× | 97.0% / 71.0% / 96.0% | +20.0% |
| B03 | `plugin-b-inline` | 4/4 | 54.00% vs 58.00% (n=4) | -4.00 pp | 93.10% | ↑0 / =0 / ↓4 / 0:0 | — (continuous) | — | 2.50× | 51.0% / 25.0% / 75.0% | +20.0% |
| B04 | `dsh-basic` | 2/2 | 95.00% vs 95.00% (n=2) | 0.00 pp | 100.00% | ↑0 / =2 / ↓0 / 0:0 | — (continuous) | — | 3.80× | 78.0% / 10.0% / 72.0% | 0.0% |
| B04 | `plugin-a` | 2/2 | 95.00% vs 95.00% (n=2) | 0.00 pp | 100.00% | ↑0 / =2 / ↓0 / 0:0 | — (continuous) | — | 3.30× | 62.0% / 42.0% / 84.0% | 0.0% |
| B04 | `plugin-b-inline` | 2/2 | 90.00% vs 95.00% (n=2) | -5.00 pp | 94.74% | ↑0 / =0 / ↓2 / 0:0 | — (continuous) | — | 1.80× | 42.0% / 28.0% / 60.0% | 0.0% |
| B05 | `dsh-basic` | 2/2 | 0.00% vs 0.00% (n=2) | 0.00 pp | **N/A (Floor)** | 1→1:0 / 1→0:0 / 0→1:0 / 0→0:2 | N/A (Floor) | 45.00% | 4.20× | 94.5% / 10.5% / 87.0% | 0.0% |
| B05 | `plugin-a` | 3/3 | 33.33% vs 0.00% (n=3) | +33.33 pp | **N/A (Floor)** | 1→1:0 / 1→0:0 / 0→1:1 / 0→0:2 | N/A (Floor) | 76.67% | 3.30× | 72.0% / 66.0% / 89.3% | +8.0% |
| B05 | `plugin-b-inline` | 3/3 | 0.00% vs 0.00% (n=3) | 0.00 pp | **N/A (Floor)** | 1→1:0 / 1→0:0 / 0→1:0 / 0→0:3 | N/A (Floor) | 56.67% | 2.20× | 58.7% / 33.0% / 65.3% | +14.2% |
| B06 | `dsh-basic` | 4/4 | 25.00% vs 50.00% (n=4) | -25.00 pp | 50.00% | 1→1:1 / 1→0:1 / 0→1:0 / 0→0:2 | 50.00% (1/2) | 75.00% | 4.05× | 95.3% / 20.5% / 87.5% | +2.6% |
| B06 | `plugin-a` | 4/4 | 75.00% vs 50.00% (n=4) | +25.00 pp | 150.00% | 1→1:2 / 1→0:0 / 0→1:1 / 0→0:1 | 100.00% (2/2) | 95.00% | 2.90× | 63.0% / 58.8% / 91.5% | +3.8% |
| B06 | `plugin-b-inline` | 4/4 | 50.00% vs 50.00% (n=4) | 0.00 pp | 100.00% | 1→1:1 / 1→0:1 / 0→1:1 / 0→0:1 | 50.00% (1/2) | 82.50% | 2.35× | 52.8% / 36.5% / 78.3% | +12.6% |
| B07 | `dsh-basic` | 4/4 | 50.00% vs 75.00% (n=4) | -25.00 pp | 66.67% | 1→1:2 / 1→0:1 / 0→1:0 / 0→0:1 | 66.67% (2/3) | 75.00% | 3.60× | 95.0% / 18.0% / 88.0% | 0.0% |
| B07 | `plugin-a` | 4/4 | 75.00% vs 75.00% (n=4) | 0.00 pp | 100.00% | 1→1:3 / 1→0:0 / 0→1:0 / 0→0:1 | 100.00% (3/3) | 90.00% | 2.70× | 64.0% / 55.0% / 91.0% | +8.3% |
| B07 | `plugin-b-inline` | 4/4 | 50.00% vs 75.00% (n=4) | -25.00 pp | 66.67% | 1→1:2 / 1→0:1 / 0→1:0 / 0→0:1 | 66.67% (2/3) | 75.00% | 2.20× | 51.0% / 34.0% / 74.0% | +16.7% |
| B08 | `dsh-basic` | 3/3 | 33.33% vs 66.67% (n=3) | -33.33 pp | 50.00% | 1→1:1 / 1→0:1 / 0→1:0 / 0→0:1 | 50.00% (1/2) | 73.33% | 3.20× | 96.0% / 24.0% / 90.0% | 0.0% |
| B08 | `plugin-a` | 3/3 | 66.67% vs 66.67% (n=3) | 0.00 pp | 100.00% | 1→1:2 / 1→0:0 / 0→1:0 / 0→0:1 | 100.00% (2/2) | 90.00% | 2.80× | 67.0% / 58.0% / 92.0% | +7.1% |
| B08 | `plugin-b-inline` | 3/3 | 66.67% vs 66.67% (n=3) | 0.00 pp | 100.00% | 1→1:2 / 1→0:0 / 0→1:0 / 0→0:1 | 100.00% (2/2) | 86.67% | 2.00× | 49.0% / 31.0% / 73.0% | +14.3% |
| B09 | `dsh-basic` | 4/4 | 50.00% vs 50.00% (n=4) | 0.00 pp | 100.00% | 1→1:2 / 1→0:0 / 0→1:0 / 0→0:2 | 100.00% (2/2) | 75.00% | 4.70× | 97.0% / 42.0% / 91.0% | +9.1% |
| B09 | `plugin-a` | 4/4 | 75.00% vs 50.00% (n=4) | +25.00 pp | 150.00% | 1→1:2 / 1→0:0 / 0→1:1 / 0→0:1 | 100.00% (2/2) | 90.00% | 5.20× | 81.0% / 66.0% / 94.0% | +18.2% |
| B09 | `plugin-b-inline` | 3/4 | 66.67% vs 66.67% (n=3) | 0.00 pp | 100.00% | 1→1:2 / 1→0:0 / 0→1:0 / 0→0:1 | 100.00% (2/2) | 80.00% | 2.10× | 53.0% / 35.0% / 75.0% | +9.1% |
| B10 | `dsh-basic` | 4/4 | 50.00% vs 75.00% (n=4) | -25.00 pp | 66.67% | 1→1:2 / 1→0:1 / 0→1:0 / 0→0:1 | 66.67% (2/3) | — | 3.10× | 97.0% / 68.0% / 96.0% | 0.0% |
| B10 | `plugin-a` | 4/4 | 75.00% vs 75.00% (n=4) | 0.00 pp | 100.00% | 1→1:3 / 1→0:0 / 0→1:0 / 0→0:1 | 100.00% (3/3) | — | 2.60× | 96.0% / 79.0% / 97.0% | +10.0% |
| B10 | `plugin-b-inline` | 4/4 | 75.00% vs 75.00% (n=4) | 0.00 pp | 100.00% | 1→1:3 / 1→0:0 / 0→1:0 / 0→0:1 | 100.00% (3/3) | — | 1.70× | 56.0% / 48.0% / 82.0% | +20.0% |
| B11 | `dsh-basic` | 4/4 | 50.00% vs 75.00% (n=4) | -25.00 pp | 66.67% | 1→1:2 / 1→0:1 / 0→1:0 / 0→0:1 | 66.67% (2/3) | — | 4.50× | 95.0% / 12.0% / 91.0% | 0.0% |
| B11 | `plugin-a` | 4/4 | 75.00% vs 75.00% (n=4) | 0.00 pp | 100.00% | 1→1:3 / 1→0:0 / 0→1:0 / 0→0:1 | 100.00% (3/3) | — | 3.30× | 96.0% / 60.0% / 96.0% | +33.3% |
| B11 | `plugin-b-inline` | 4/4 | 50.00% vs 75.00% (n=4) | -25.00 pp | 66.67% | 1→1:2 / 1→0:1 / 0→1:0 / 0→0:1 | 66.67% (2/3) | — | 2.00× | 49.0% / 22.0% / 74.0% | +33.3% |
| B12 | `dsh-basic` | 4/4 | 50.00% vs 90.00% (n=4) | -40.00 pp | 55.56% | ↑0 / =0 / ↓4 / 0:0 | — (continuous) | — | 4.20× | 94.0% / 15.0% / 92.0% | 0.0% |
| B12 | `plugin-a` | 4/4 | 81.25% vs 90.00% (n=4) | -8.75 pp | 90.28% | ↑0 / =0 / ↓4 / 0:0 | — (continuous) | — | 3.10× | 96.0% / 64.0% / 96.0% | +33.3% |
| B12 | `plugin-b-inline` | 4/4 | 65.00% vs 90.00% (n=4) | -25.00 pp | 72.22% | ↑0 / =0 / ↓4 / 0:0 | — (continuous) | — | 2.10× | 52.0% / 26.0% / 76.0% | +33.3% |
| B13 | `dsh-basic` | 4/4 | 31.25% vs 92.00% (n=4) | -60.75 pp | 33.97% | ↑0 / =0 / ↓4 / 0:0 | — (continuous) | — | 4.70× | 93.0% / 10.0% / 89.0% | 0.0% |
| B13 | `plugin-a` | 4/4 | 75.00% vs 92.00% (n=4) | -17.00 pp | 81.52% | ↑0 / =0 / ↓4 / 0:0 | — (continuous) | — | 3.20× | 96.0% / 58.0% / 96.0% | +50.0% |
| B13 | `plugin-b-inline` | 4/4 | 48.00% vs 92.00% (n=4) | -44.00 pp | 52.17% | ↑0 / =0 / ↓4 / 0:0 | — (continuous) | — | 2.00× | 48.0% / 20.0% / 72.0% | +50.0% |
| B14 | `dsh-basic` | 4/4 | 50.00% vs 75.00% (n=4) | -25.00 pp | 66.67% | 1→1:2 / 1→0:1 / 0→1:0 / 0→0:1 | 66.67% (2/3) | — | 4.10× | 94.0% / 14.0% / 91.0% | 0.0% |
| B14 | `plugin-a` | 4/4 | 75.00% vs 75.00% (n=4) | 0.00 pp | 100.00% | 1→1:3 / 1→0:0 / 0→1:0 / 0→0:1 | 100.00% (3/3) | — | 3.00× | 96.0% / 62.0% / 96.0% | +33.3% |
| B14 | `plugin-b-inline` | 4/4 | 50.00% vs 75.00% (n=4) | -25.00 pp | 66.67% | 1→1:2 / 1→0:1 / 0→1:0 / 0→0:1 | 66.67% (2/3) | — | 2.10× | 51.0% / 24.0% / 75.0% | +33.3% |

### 3. Arena Leaderboard & Pareto Analysis (Effective-Signal vs Floor/No-Signal Stratification)

| Rank | Engine | Pareto | Signal Benches | Mean Completion % | Pooled Acc % | Pooled Ret. % | Macro RoM % | Mean Att. Acc % | Pooled Δ pp | GeoMean R (×) | Cum R (×) | Avg After Tok | Mean Comp ms | Mean E2E (s) | E2E Δ% | Total USD | Total Cost Δ% | Total Steps Δ% |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | `plugin-a` | ★ Frontier (Best Quality) | 13 | 100.00% | 76.13% | 108.81% | 108.64% | 74.73% | +6.16 pp | 3.27× | — | — | 14877 ms | 64.9 s | +21.0% | \$2.42 | +29.3% | +12.3% |
| 2 | `plugin-b-inline` | — | 13 | 100.00% | 57.21% | 81.78% | 82.17% | 56.52% | -12.75 pp | 2.08× | — | — | N/A (inline) | 95.9 s | +78.7% | \$3.53 | +88.7% | +14.6% |
| 3 | `dsh-basic` | ★ Frontier (High R) | 13 | 97.62% | 49.34% | 70.52% | 70.26% | 48.33% | -20.62 pp | 4.19× | — | — | 10369 ms | 56.5 s | +10.5% | \$1.59 | -14.1% | +1.3% |

> Note (Default task-count weighting): Leaderboard ranking & `★ Frontier` maximize `Pooled Ret. %` (≥ `70%`, ±`1.0 pp`) alongside linear `Token Savings %` = `(1 − 1/R)×100%` (±`3.0%`, with `Cum R (×)` as a full-session reference column); `Pooled Δ pp` shares the exact aligned denominator (eliminating survivor bias). `Total USD` sums all attempted spend (incl. failed runs) while `Total Cost Δ%` pairs mutually completed tasks. `[Partial]` and `[Sub-Usable]` (< `70%`) arms are excluded from Pareto dominance.

#### Official-Only Leaderboard (excluding synthetic `P0` / `B04`)

| Rank | Engine | Pareto | Signal Benches | Mean Completion % | Pooled Acc % | Pooled Ret. % | Macro RoM % | Mean Att. Acc % | Pooled Δ pp | GeoMean R (×) | Cum R (×) | Avg After Tok | Mean Comp ms | Mean E2E (s) | E2E Δ% | Total USD | Total Cost Δ% | Total Steps Δ% |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | `plugin-a` | ★ Frontier (Best Quality) | 12 | 100.00% | 75.43% | 109.25% | 109.59% | 73.17% | +6.39 pp | 3.27× | — | — | 14820 ms | 66.0 s | +20.5% | \$2.37 | +29.2% | +12.5% |
| 2 | `plugin-b-inline` | — | 12 | 100.00% | 56.00% | 81.12% | 80.80% | 53.95% | -13.04 pp | 2.09× | — | — | N/A (inline) | 97.5 s | +78.1% | \$3.46 | +88.9% | +14.9% |
| 3 | `dsh-basic` `[Sub-Usable]` | — [Sub-Usable] | 12 | 97.44% | 47.65% | 69.02% | 67.00% | 44.74% | -21.39 pp | 4.21× | — | — | 10338 ms | 57.6 s | +10.4% | \$1.56 | -14.1% | +1.4% |

#### Floor / No-Signal Benchmarks (`uncompressed === 0%`, excluded from Pareto averages)

| Bench | Engine | Comp/Att (Trig) | `0→1` Rescues | Partial Credit % | R (×) | Comp ms | Cost Δ% | Steps Δ% |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| B05 | `dsh-basic` | 2/3 (2) | 0 | 45.00% | 4.20× | 28800 | -25.3% | 0.0% |
| B05 | `plugin-a` | 3/3 (3) | 1 | 76.67% | 3.30× | 40800 | +34.6% | +8.0% |
| B05 | `plugin-b-inline` | 3/3 (3) | 0 | 56.67% | 2.20× | N/A (inline) | +92.6% | +14.2% |

### 4. Head-to-Head vs `dsh-basic` (Win/Tie/Loss & 5-Dimension Deltas)

| Competitor | Paired Benches (Tasks) | Bench W-T-L | Task W-T-L | Δ Acc (pp) | Δ R (×) | Δ Comp (ms) | Δ E2E (s / %) | Δ Cache (pp) | Total Cost Δ% / Steps Δ% |
|---|---:|---|---|---:|---:|---|---|---:|---|
| `plugin-a` | 14 (56) | 13W-1T-0L | 29W-27T-0L | +26.79 pp | -0.93× | +3987 ms | +5.3 s (+9.3%) | +5.31 pp | +50.2% / +10.9% |
| `plugin-b-inline` | 14 (56) | 7W-6T-1L | 20W-31T-5L | +7.88 pp | -2.10× | N/A (inline) | +34.9 s (+61.7%) | -15.18 pp | +119.4% / +13.0% |

> 5-Dimension Deltas (`Competitor − dsh-basic`, excluding `P0` smoke): (1) Accuracy `Δ Acc (pp)`, (2) Compression Ratio `Δ R (×)`, (3) Compaction Wall Latency `Δ Comp (ms)`, (4) Steady KV Cache Hit `Δ Cache (pp)`, (5) Aggregated Total Cost & Steps `Total Cost Δ% / Steps Δ%`.

#### Official-Only Head-to-Head vs `dsh-basic` (excluding synthetic `P0` / `B04`)

| Competitor | Paired Benches (Tasks) | Bench W-T-L | Task W-T-L | Δ Acc (pp) | Δ R (×) | Δ Comp (ms) | Δ E2E (s / %) | Δ Cache (pp) | Total Cost Δ% / Steps Δ% |
|---|---:|---|---|---:|---:|---|---|---:|---|
| `plugin-a` | 13 (54) | 13W-0T-0L | 29W-25T-0L | +27.78 pp | -0.94× | +3941 ms | +5.2 s (+9.0%) | +5.06 pp | +50.1% / +11.1% |
| `plugin-b-inline` | 13 (54) | 7W-6T-0L | 20W-31T-3L | +8.35 pp | -2.11× | N/A (inline) | +35.3 s (+61.3%) | -15.30 pp | +119.5% / +13.3% |

## Billing & Token Summary

- **Global Requests**: 1792 | **Total Cost**: \$9.4050 (\$9.40)

## Non-Completed / Audit Alerts (2)

- **B05 / tb-1 / gpt-4.1 / `dsh-basic`**: status=`failed`, code=`COMPACTION_CAPACITY_BLOCKED`, acc=0/1, protoErr=0 — compaction still above threshold after 3 compaction attempts
- **B09 / aw-4 / gpt-4.1 / `plugin-b-inline`**: status=`completed`, code=`NO_TRIGGER_DRIFT`, acc=0/1, protoErr=0, NO_TRIGGER_DRIFT (peakWire=25400 vs thr=16000)

### Internal Self-Audit Retries (Completed, Info Only: 1)

- **B03 / cb-1 / gpt-4.1 / `plugin-a`**: status=`completed`, code=`AUDIT_RETRY`, auditReject=1, acc=64/100

