# Testing whether a quality result holds up

## 中文速查

先检查同题任务质量与失败，再看压缩率、前台等待和端到端时间。费用与缓存单列。以下示例只读已有文件或执行预检。`--out-dir` 放在输入目录和 `runs/` 外。离线命令省略输出目录时只打印 JSON。

```sh
node cli.mjs audit-dataset --out-dir review/exposure --lang zh
node cli.mjs split --seed 42 --out-dir review/frozen --lang zh
node cli.mjs analyze --run-dir runs/previous --out-dir review/previous --lang zh
node cli.mjs stability --run-dir runs/previous --group-file review/frozen/split.json --out-dir review/grouped --lang zh
node cli.mjs compare --base-run runs/previous --candidate-run runs/next --base-arm old --candidate-arm new --out-dir review/diff --lang zh
node cli.mjs run --config bench.config.json --benchmarks B13 --split review/frozen/split.json --partition holdout --dry-run
node cli.mjs run --config bench.config.json --benchmarks B13 --sampling random --limit 5 --seeds 7,17 --repeats 2 --out-dir trials --dry-run
node cli.mjs series --run-dirs trials/seed-7/repeat-1,trials/seed-7/repeat-2 --out-dir review/repeats --lang zh
```

- `analyze` 和 `stability` 共用计算。先看缺失与共同触发题数，再看按素材分组的区间和移除单库、单题、单组后的名次。旧档按题号推断来源。`--group-file` 用已冻结的公开题库按 ID 补充映射，无法证明旧档与本地素材字节一致。只有一个素材组的库在每次抽样中保持固定。
- `compare` 可以把两个运行目录设为相同值。原始准确率差和保持率差的分母不同。`descriptive-only` 表示证据不足，`incompatible` 表示发现条件冲突。只有事先声明 `--margin-pp` 且配对区间完全落在容差内才能通过工程比较门槛。不能从差异不显著推断等效。
- `audit-dataset` 只输出统计。`split` 额外冻结题号、组、分区和校验值。已见题、同源题以及来源不明的题只用于开发。有效留出规模看素材组数。历史目录以外的使用、模型训练污染、跨来源改写无法排除。验证集用来选方案，留出集只作最终检验。
- `--seeds` 控制抽题，`--repeats` 控制独立运行次数。`--budget-usd` 在整组运行间均分。预检不会调用模型。去掉 `--dry-run` 会按常规流程启动实际运行，可能产生费用。
- 逐题费用含可归属的重试，评委费用归入整场账本。按脚本轮次对齐的回本曲线要求双方都有足够的实报。缺数据展示为横线。旧档的总费用差无法说明缓存贡献。

## 0.7.1 统计口径

同一题反复运行可以测量波动。多个题号也可能共享同一段素材。**题次、任务、素材组分别计数**。B10 先按完整题号匹配两侧的试次，再合并末尾的 `_tN`。一条 chain 始终作为一个任务。无法配对的记录、无效判分与缺失结果不补零，可计分的实际失败为零。完整计划中缺失的结果影响参评资格。历史档案没有计划时，只能核对已观察到的记录。

| 视图 | 计算方式 | 用途 |
| --- | --- | --- |
| 题次等权 | 每条配对记录等权 | 对照原有默认口径 |
| 任务等权 | 每个任务先平均配对试次，再平均各任务 | 观察重复次数对结果的影响 |
| 题库等权 | 先按任务等权计算库内均分，再平均各库 | 减少题量差异的影响 |
| 能力等权 | 每个能力内先平均题库，再平均有数据的能力 | 检查分数是否集中在个别能力 |

四种视图在同一配对样本上计算。主榜、原有区间和质量与压缩的联合图保持原口径。标准报告及 `analyze` 使用未压缩基线完成的任务，排除不合格方案和丢弃历史的校准对照。自定义权重单独保留，权重为零的库也不进入四个敏感度视图。按未舍入的准确率比较名次，分别统计严格反转、形成并列和解除并列。缺失能力不计入平均值。题库等权会放大小题库的影响，需同时看题数和素材组。

`compare` 的质量差、配对区间和工程比较门槛使用任务等权。对照可以是前一版本。完整配对、双方完成、双方触发三个样本分别筛选后再合并试次。额外的 `analyze` 任务级重采样仍按素材分组，自定义的库间权重保持不变。`series` 先合并单次运行中的同题试次，再测量多次运行的波动。时延、压缩倍率和费用保留实际观测单位。

退化率分母为可配对任务数，按平均准确率下降至少 20、50、80 个百分点分别计算，三档互相包含。任一试次下降的比例单列，每题最多计一次。满分归零、零分到满分分别以对照满分、零分的任务为分母。最差 5% 和 10% 按准确率差升序取前若干题，题数向上取整。该统计描述损失幅度，不能单独证明损失由压缩引起。

## Offline analysis

All five report types write JSON, Markdown and self-contained HTML. The HTML supports model selection, row filtering and column sorting. Output includes task, arm and model identifiers. Review these identifiers before sharing. The reports omit prompts, predictions, tool output and credentials. An analysis reads original result files and the sampled plan when available. An observed union can omit a task missing from every arm.

### Quality and sensitivity

`analyze` (alias `stability`) reads one run. `--official-only` drops synthetic suites. `--weights` accepts the same benchmark or category weights as `report`. This is an additional diagnostic view. It does not change official scoring.

- The case table uses raw task accuracy on a 0–100 scale. Spread and population variance exclude the uncompressed and head-drop references. An all-zero case can reflect a floor or a failure. Inspect statuses before treating it as uninformative. A positive history gap requires two completed references and a triggered head-drop run. This is a calibration proxy.
- The common-trigger subset requires a scored observation and an observed trigger in every eligible competitor. An arm's own triggered-only accuracy can cover different tasks. The history subset requires an observed positive history gap for that task. Empty subsets have no score.
- Ranking uses retention on the same completed uncompressed references. Scored failures receive zero. Missing results, invalid judges and absent worker results remain unresolved. Incomplete arms, incompatible windows, budget drift and calibration controls cannot win.
- The 2,000 paired draws use seed 42. Within each benchmark they resample connected components of shared material. A chain joins its sources and B10 trials stay together. A single component cannot contribute within-suite variation. A degenerate distribution has no reported interval. First-place ties divide the first-place share. These draws condition on the observed models, tasks, judgments and available source links.
- The sensitivity table removes one benchmark, task including trials, or connected component at a time. It also shows the surviving public suites and equal benchmark weights. Custom weights retain their selected relative mass when a whole suite drops out. Across-model mean and minimum require the arm to qualify for every model. Inspect the per-model evidence before interpreting averages.

### Version comparison

`compare` pairs on model, benchmark, task and trial. The quality gate and its stratified 95% interval use candidate minus base accuracy, averaging matched trials within each task first. Completed-only and both-triggered cohorts are filtered separately before averaging. Choose a symmetric tolerance in percentage points before looking at results. Only `matched-controls` and an informative interval inside that tolerance enable the engineering gate. The tool does not pick a winner based on cost or speed.

The `qualityViews` object exposes record, task, benchmark and capability weighting. The latter two use task means within each benchmark. Each active capability splits its share evenly among its active benchmarks. Zero-weight benchmarks stay excluded. Pair reversals and changes involving ties are measured against the original weighting. Accuracy determines order before display rounding. Retention divides the weighted score by the equally weighted reference when positive. Sample sizes matter especially for small benchmarks.

Loss rates count paired tasks dropping at least 20, 50 or 80 pp. The any-trial view counts a task once even if several trials crossed a threshold. Perfect-to-zero and zero-to-perfect use their respective reference subsets. Tail means use the lowest 5% or 10% of task changes, rounding the number of tasks up. Engineering observations and spend keep the original record and attempt units. In `series`, repeated trials are averaged within each run before comparing runs.

The new run identity includes runner and dataset hashes, model and judge settings, window controls, protocol, runtime and separate adapter fingerprints. A changed adapter is expected. Keep sampling and all other controls fixed. `--environment-file` hashes an operator-supplied record of external dependencies such as Python locks and container image digests. It is an attestation from the operator. Its presence cannot verify the running services. Missing records for external suites, fallback routes and old archives limit interpretation. Conflicting controls suppress differences. A new runner requires a new run directory.

First-action quality uses B10 reference actions observed after compaction. Depth metrics require matching B04 probe generations at the first action and answer. Engineering measurements use common completions, with both triggers required for compression ratios. The means in this view are arithmetic. Each measure shows its own coverage. Percentiles are nearest ranks. The primary report retains its original aggregation.

Costs use attributable attempts, including failed and retried work when the record or ledger can establish the amount. Unpriced and unreconciled pairs stay outside the priced sum. The full run ledger, when present, includes other arms and judge calls. Savings are reference minus candidate in USD. Read credit is a separate rate-based estimate. The fixed follow-up cohort compares matching scripted turns after the candidate compresses and includes the whole task endpoint. A truncated trace cannot establish sustained payback. A recorded zero is distinct from an unknown amount.

### Public splits and exposure

`audit-dataset` and `split` read local dataset files only. The default scan covers the manifest, profile overrides and the local `runs` directory recursively. Supply `--cache-dir` and `--history-dir` to use another snapshot. Scan the same history root again when using a holdout. Keep all evaluation runs under that root, including custom output directories. The check cannot see copies elsewhere or simultaneous executions. Avoid parallel holdout launches.

Supported cached datasets are B01–B03, B05–B08 and B11–B14. The audit lists unavailable files and unsupported suites. It does not download, redistribute or generate tasks. Build a single split across the whole pool to catch shared repositories across suites. B01 joins all known sessions including distractors. B02, B05 and B13 use exact input hashes. B03, B11, B12 and B14 use upstream session, conversation, persona/history or context identifiers. B06–B08 use the upstream repository. These checks cannot identify every near duplicate.

All known planned IDs, recorded attempts including failures, their chain members and linked material stay in development. Unknown material stays there too. Remaining components are sorted by a hash of the seed and source. Within a pool, the nearest whole number to one fifth goes to holdout and the same number to validation. Development receives the rest. Shared repositories are assigned once under their first suite. Group sizes can differ substantially. Empty partitions remain empty.

`split.json` contains no source bodies. Its checksum detects accidental edits. A changed split needs a new destination. `run --split` validates checksums and selected dataset bytes, refuses competing sampling controls and uses only the exact selected IDs. Choose populated suites explicitly. A holdout run checks history again and rejects newly exposed groups. Resume requires the original run identity. Never use the holdout to choose a seed, tune a plugin or screen questions.

### Repeats

A run matrix validates each cell before dispatch. Repetitions get separate directories. `--seeds` requires random sampling and selects tasks only. It does not set provider decoding randomness. Use the same seeds across arms. A configured budget is divided equally across cells and each cell retains the existing reservation limits. Repeating the holdout as a matrix is disabled.

`series` consumes separate runs with matching component and arm hashes. It rejects repeated attempt IDs, inconsistent routes, missing evidence and conflicting plans for one seed. It reports per-run means and, for each task, the mean, range and sample standard deviation over observed repeats. The overall task mean gives each distinct task equal weight. Repeated judge inputs require an identical digest of the full prompt sequence, cap, effort and route. Differences in final scores within those groups flag potential judge instability. A historical answer snippet is insufficient. No rejudging occurs.

## External sources to evaluate separately

These are candidates for a later adapter review. No new benchmark IDs, fixtures or run defaults are introduced.

| Priority | Upstream | Value for compaction | Integration constraint |
| --- | --- | --- | --- |
| 1 | [ContextBench](https://github.com/RulinShao/ContextBench) | 256 tasks with streamed state changes. Inspect what remains available after each update. | Pin the revision. The original and v0.1 graders differ. Keep snapshot, trajectory and final-report grading separate using `graded_from`. |
| 2 | [LongBench v2](https://huggingface.co/datasets/zai-org/LongBench-v2) | 503 multiple-choice tasks, including long dialogue and code repositories. Deterministic answer checks can complement judge-heavy suites. | Upstream lengths are in words. Measure actual tokens and triggers per model. Static QA supplies limited evidence about actions. |
| 3 | [ToolSandbox](https://github.com/apple-aiml-research/ToolSandbox) | Stateful tools and implicit dependencies can expose duplicate work and invalid follow-up actions. | Inspect [license terms](https://github.com/apple-aiml-research/ToolSandbox/blob/main/LICENSE) and isolate local scenarios. Some search tools require an external API. |
| Research | [NoLiMa](https://github.com/adobe-research/NoLiMa) | Tests retrieval when question and evidence share few literal cues. | The repository restricts commercial use of evaluation code and needles. Check haystack terms separately. |
| Method | [CompAct-Bench](https://compaction-eval.github.io/CompAct-Bench/) | Process-level evaluation across search, coding and workspace tasks. | Separate from the existing B03 dataset. Its internal suite limits direct reproduction. |
