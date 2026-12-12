# Testing whether a quality result holds up

## Reading the overview and version plots

```sh
node cli.mjs report --run-dir <run> --out-dir review/overview --lang zh
node cli.mjs compare --base-run <base> --candidate-run <candidate> --base-arm <old> --candidate-arm <new> --out-dir review/versions --lang zh
```

输出目录应与输入归档分开。若两个方案来自同一轮，两个运行目录可以相同。只有预先确定质量容差时才传 `--margin-pp`。

- **任务质量**。保持率沿用对应榜单口径。混编卷只有完整配对后才展示能力等权名次。原有得分损失率为各任务中基线比候选高出的分数之和除以基线总分，先合并同题试次，其他任务上的增益不抵扣。基线总分为零时留空。下降至少 20 个百分点的比例以配对任务数为分母。最弱题库取各库中候选相对未压缩基线准确率差的最小值，显示任务数。下降题库列出准确率降低的题库数与配对题库总数。
- **样本和不确定性**。按题库归并同源材料和串联任务。分组信息不足时标注“含推断”。素材组数只说明覆盖范围。主榜前两名的保持率差区间沿用主榜配对重采样，覆盖表的准确率差按题次等权，版本图按任务等权并重采样同源素材组。三个区间回答不同问题。权重变化后的名次范围也不同于置信区间。隐藏方案不重算名次。
- **时间和成本**。平均续航包含零轮再压缩，排除末代截断。每满分任务费用为所有已计价任务费用除以满分任务数，包括失败、重试和可核对的放弃成本。缺题、未决、无法定价或无满分任务时不报该单价。压缩请求费用只在全部任务账本可核对、阶段可识别时列出。含失败净省和双方完成净省各自标出配对覆盖，评委费用另计。计价依赖配置和已有用量，缓存缺报不能证明未命中。
- **版本回归**。候选减对照，先配对试次再计算同题平均分。整体行黑线为 95% 区间，阴影为预设容差。各题库条形图只表示点估计。点选题库可叠加题次结果和文字筛选。图中的任务数可能小于明细中的题次数。条件不兼容时保留明细并隐藏差值图，条件未核实时只作描述。

The overview in `report.md` and `report.html` uses `summary.json` → `comparisons[model].decision`. A public-only subset, when present, has its own `comparisonsOfficialOnly` entry. The main ranking and static charts retain their original definitions. An active mixed paper uses its separate capability-balanced board only when fully paired. The reference loss rate divides the sum of positive baseline-minus-arm differences by the sum of baseline scores after averaging matched trials. It stays undefined for a zero denominator. The weakest source has the lowest mean accuracy change versus uncompressed. The range of ranks across weighting methods measures sensitivity to weighting.

Source group counts include connected chain components and flag inferred identities. They describe coverage. The top-pair interval uses leaderboard retention, the coverage table uses record-weighted accuracy relative to uncompressed, and the regression plot uses equal task weights with shared sources resampled together. Only the overall regression row has a confidence interval. Each source bar is a point estimate. Select it to inspect the trial records. An incompatible comparison omits the plot. Missing controls limit interpretation to description.

Mean turns include immediate recompactions and omit the unfinished final interval. Spend per perfect task includes attributable failures and retries, excludes judges and requires complete pricing and results. Compression-only spend requires phase attribution and reconciled task ledgers. Both scored and mutually completed savings disclose their own denominators. An unavailable field remains unknown even if every visible arm lacks it.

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

## 0.8.0 混编卷

同一份卷可以容纳多个公开题库。每道题仍由所属题库的 worker 执行和判分。出卷只选原有任务 ID，保留题库已有的适配规则。固定卷用于同题回归，滚动卷用于检查换题后结论是否稳定。两者都需要先保存上面的 `split.json`。

```sh
node cli.mjs paper --split review/frozen/split.json --partition development --board fixed --size 25 --seed 42 --out-dir review/fixed --lang zh
node cli.mjs paper --split review/frozen/split.json --partition development --board rolling --round 1 --size 25 --seed 42 --exclude-paper review/fixed/paper.json --out-dir review/round-1 --lang zh
node cli.mjs paper --split review/frozen/split.json --partition validation --board rolling --round 1 --size 12 --seed 42 --out-dir review/validation-1 --lang zh
node cli.mjs run --config bench.config.json --paper review/fixed/paper.json --split review/frozen/split.json --profile full --dry-run
node cli.mjs run --config bench.config.json --paper review/fixed/paper.json --split review/frozen/split.json --profile long-100k --dry-run
```

1. 尽量对所有本地公开题库一起做 `split`，然后在 `paper` 步骤用 `--categories memory,precision` 或 `--benchmarks B11,B12,B13,B14` 限定范围。这样才能沿用跨库同源关系。出卷命令只读缓存，省略输出目录或加 `--dry-run` 时仅打印 JSON。输出目录下的 `paper.json` 固定选题，`paper.md` 和 `paper.html` 用于审阅。换卷须另选目录。
2. 先去掉来源不明的任务。共享同一组素材的多个题库只分配一个位置，优先补给独立素材较少的库。各能力均分题数，同一能力内再由所属题库均分。供给不足时将剩余名额分给还有余量的库。全卷每组只出一道。总量不足会列明缺口，执行时拒绝缺题卷。覆盖表里的 0 表示未测。
3. 题库内交替选取不同难度和长度档。仅识别 B06 的上游修复耗时档与 B07 的原始难度档，其余为 `unknown`。长度使用题库内候选输入序列化后的 UTF-8 字节数，按相对三分位分档，同长度同档。编程题只看题面，长对话看已有历史，无法推算实际工具链、模型 token 数或压缩触发次数。
4. 每轮使用相同的分区、范围、排除卷、题数和种子，只递增 `--round`。每库先轮完可用素材组，再轮换组内题号。`visit` 表示按此规则推算的第几次入选。题库较小时，后续轮次仍可能重复原题。固定卷与滚动卷各自抽样。要求素材互斥时使用 `--exclude-paper`，它会排除同一分区内固定卷的全部同源题，可能减少能力覆盖。
5. `exposure` 标明分区冻结时已见原题、仅见同源素材或未记录曝光。最后一类仅对当时扫描范围有效。开发卷允许已见素材。调参使用验证集，最终留出检验只允许固定卷，禁用滚动与批量复跑。出卷和运行时都检查留出素材的历史曝光。使用自定义历史目录时保持 `--history-dir` 一致。
6. 执行时 `--paper` 决定题库和题号，`--profile` 决定窗口条件。预检会显示卷号、分区和各能力入选数。不要再传选题参数。由 `init` 生成的默认配置可以直接用。配置内的显式题库清单、任务、限额或非 curated 抽样会触发冲突。只有在移除 `--dry-run` 后才会实际执行，可能产生费用。

**读榜时先看卷号和覆盖。** `summary.json` 的 `comparisons[model].paperBoard` 先合并同题配对试次，再对题库内任务取均分、能力内题库等权、卷内有题的能力等权。按未舍入的任务准确率排名，同时列出同权未压缩基线与保持率。有效失败计零，缺失、无效判分和未完成的基线会影响参评。没有覆盖完整试卷的合格配对时暂停混编排名。`qualityViews.byBenchmark` 和 `byCategory` 保留分库与分能力明细。自定义权重继续用于原主榜，若排除题库导致混编配对不完整则不给整卷名次。压缩、延迟和账本沿用原有口径。

使用 `report --run-dir` 或 `analyze --run-dir` 保留卷号和抽样计划。只有原始结果行时无法认证卷号。`compare` 对不同试卷标记 `incompatible`，`series` 拒绝混合不同卷。换轮后请在每份卷内单独做同题对照。相同卷号仍需核对模型、推理力度、窗口、预算和其他条件。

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

### Mixed papers

The commands in the 0.8.0 section above freeze a fixed regression paper and reproducible rolling papers. Run `split` across all cached public sources first. Then restrict `paper` with `--categories` or `--benchmarks`. A paper lists existing task IDs and keeps each source's native worker, grader and adaptations. It contains no question or answer text. Use `--out-dir` for JSON, Markdown and HTML. A dry run prints JSON only.

Each material group is assigned once, favoring sources with fewer available groups. Seats are shared equally across covered capabilities, then across sources within each capability, up to capacity. A short paper reports its deficit and cannot run. Source-local strata interleave upstream difficulty labels from B06 and B07 with input length tertiles. Missing labels stay unknown. Length uses UTF-8 bytes of serialized input fields, including shared context where available. It cannot predict runtime tool traffic, tokens or compaction.

For a rolling series, keep the pool, filters, exclusions, seed and size unchanged. Advance `--round` from 1. Each source cycles through its material before revisiting groups, then rotates task variants. The visit counter describes scheduled selections. Use `--exclude-paper` to remove all material from a fixed paper in the same split and partition. Check for lost capabilities. Exposure refers to the frozen scan. Only fixed papers may use holdout, and repeat series are blocked for that partition.

Pass both `--paper` and `--split` to `run`. A profile still supplies window settings. Additional sampling controls conflict. The CLI checks source bytes, partition, group membership and holdout history. The paper checksum is part of resume, comparison and series controls. Use `report --run-dir` to retain that identity.

Each model's `comparisons[model].paperBoard` ranks eligible arms by accuracy on the full paired paper. Average paired trials, then tasks within source, sources within capability and covered capabilities equally. A scored failure is zero. Incomplete pair coverage suppresses the mixed rank. The usual leaderboard, optional weights, plots and cost accounting keep their existing definitions. Compare within each paper and window separately.

### Public splits and exposure

`audit-dataset` and `split` read local dataset files only. The default scan covers the manifest, profile overrides and the local `runs` directory recursively. Supply `--cache-dir` and `--history-dir` to use another snapshot. Scan the same history root again when using a holdout. Keep all evaluation runs under that root, including custom output directories. The check cannot see copies elsewhere or simultaneous executions. Avoid parallel holdout launches.

Supported cached datasets are B01–B03, B05–B08 and B11–B14. The audit lists unavailable files and unsupported suites. It does not download, redistribute or generate tasks. Build a single split across the whole pool to catch shared repositories across suites. B01 joins all known sessions including distractors. B02, B05 and B13 use exact input hashes. B03, B11, B12 and B14 use upstream session, conversation, persona/history or context identifiers. B06–B08 use the upstream repository. These checks cannot identify every near duplicate.

All known planned IDs, recorded attempts including failures, their chain members and linked material stay in development. Unknown material stays there too. Remaining components are sorted by a hash of the seed and source. Within a pool, the nearest whole number to one fifth goes to holdout and the same number to validation. Development receives the rest. Shared repositories are assigned once under their first suite. Group sizes can differ substantially. Empty partitions remain empty.

`split.json` contains no source bodies. Its checksum detects accidental edits. A changed split needs a new destination. `run --split` validates checksums and selected dataset bytes, refuses competing sampling controls and uses only the exact selected IDs. Choose populated suites explicitly. A holdout run checks history again and rejects newly exposed groups. Resume requires the original run identity. Never use the holdout to choose a seed, tune a plugin or screen questions.

### Repeats

A run matrix validates each cell before dispatch. Repetitions get separate directories. `--seeds` requires random sampling and selects tasks only. It does not set provider decoding randomness. Use the same seeds across arms. A configured budget is divided equally across cells and each cell retains the existing reservation limits. Repeating the holdout as a matrix is disabled.

`series` consumes separate runs with matching component and arm hashes. It rejects repeated attempt IDs, inconsistent routes, missing evidence and conflicting plans for one seed. It reports per-run means and, for each task, the mean, range and sample standard deviation over observed repeats. The overall task mean gives each distinct task equal weight. Repeated judge inputs require an identical digest of the full prompt sequence, cap, effort and route. Differences in final scores within those groups flag potential judge instability. A historical answer snippet is insufficient. No rejudging occurs.

## 外部题库接入审计 / External source review

`audit-source` 单独核对公开原件。`--list` 列出锁定的版本、文件名、下载链接、字节数与 SHA-256。将原件按清单的相对路径放到各自目录即可。命令本身只读本地文件，不安装依赖、下载题目或请求模型。源文件有缺失、版本不一致或校验失败时停止。审计结果不能传给 `run --paper`。

```sh
node cli.mjs audit-source --list
node cli.mjs audit-source --source contextbench --source-dir inputs/contextbench --out-dir review/contextbench --lang zh
node cli.mjs audit-source --source longbench-v2 --source-dir inputs/longbench-v2 --out-dir review/longbench-v2 --lang zh
```

每个来源使用单独的输出目录，生成 `source-audit.json`、`source-audit.md` 和 `source-audit.html`。JSON 只含任务编号、标签、计数、摘要指纹和来源信息。没有题面、操作正文、选项或答案。省略 `--out-dir` 或添加 `--dry-run` 时只打印 JSON。

- [ContextBench v0.1](https://huggingface.co/datasets/context-language-model/ContextBench/tree/de5f575587888c341de301a28d3311ba7ad4770d) 使用 `data/` 下四份 Parquet。此项需要提供 `node:zlib.zstdDecompressSync` 的 Node 运行时。逐条验证操作索引和数量，跳过答案列。各题型内检查相同首段、相同完整流以及跨种子共用的操作正文。按题型和种子分组只是保守的来源线索。累计输入超过可用量或完整窗口无法证明压缩实际触发。正式判分还需要[对应版本的宿主验证器和逐轮快照](https://github.com/RulinShao/ContextBench/tree/a92c98c037bc2fff678cad10015baccc3858cc49)。
- [LongBench v2](https://huggingface.co/datasets/zai-org/LongBench-v2/tree/2b48e494f2c7a2f0af81aae178e05c7e1dde0fe9) 使用原始 `data.json`。按记录读取并核对四选一结构，分别统计上下文原样去重和空白归一化去重。实际模型 token 数、文档局部重叠与压缩后行动能力仍需另外核实。

Run `audit-source --list` to obtain the pinned public file URLs and hashes. Supply each snapshot locally with its original relative filenames. Use a separate output directory per source. The offline review verifies all files before decoding, exports metadata and digests only, and adds no runnable benchmarks or scores. ContextBench Parquet requires a Node runtime with native Zstandard decompression. Its pressure counters compare cumulative upstream input with the usable and total windows. Actual triggers and official scores need host evidence. The LongBench v2 scan counts identical contexts before and after whitespace normalization. It cannot detect all shared excerpts.

### 可选执行与混编 / Optional execution and mixed papers

审计和运行分开。`prepare-source` 从 `<cache>/<source>` 只读锁定原件，在 `<cache>/datasets` 写入可复算的元数据索引。文件和索引都需要通过 SHA-256 校验。已有索引不一致时保留原文件并停止。B15、B16 仅在显式选题或选卷时运行，默认 `full` 和 `long-100k` 以及自动下载范围保持不变。下面的示例只预检开发卷。

```sh
node cli.mjs prepare-source --source contextbench --cache-dir inputs
node cli.mjs prepare-source --source longbench-v2 --cache-dir inputs
node cli.mjs split --cache-dir inputs --benchmarks B15,B16 --out-dir review/split
node cli.mjs paper --cache-dir inputs --split review/split/split.json --partition development --size 16 --out-dir review/fixed
node cli.mjs paper --cache-dir inputs --split review/split/split.json --partition development --size 16 --board rolling --round 1 --exclude-paper review/fixed/paper.json --out-dir review/rolling
node cli.mjs run --cache-dir inputs --paper review/fixed/paper.json --split review/split/split.json --no-dsh --model offline-plan --dry-run
```

**数据隔离**　B15 以同题型同种子、相同首段正文或相同完整流的传递闭包为组。其余位置的短公共指令可能跨组，在 `audit-source` 披露。B16 按空白归一化后的整篇文档分组，同时选择 B14 时还比较 B14 原文。局部引用、近义改写和未登记的外部曝光仍可能重叠。正式比较请固定同一个 split 和历史目录。单独传 `--sampling custom --tasks` 或 `--sampling random --limit` 只用于探索，不提供留出隔离。

**分层与权重**　先分配能力，再分配来源。B15 归入 fidelity，按上游题型、级别和累计操作 token 分层，分界是 30720 和 32768。B16 归入 precision，沿用上游难度与长度标签，记录领域。每卷每组最多一题。轮换卷可排除固定卷整组。默认统计仍按题数加权，跨来源还要看各来源单列结果。长文选择正确不能单独证明任务连续性。

**B15 环境**　将[验证器仓库](https://github.com/RulinShao/ContextBench/tree/a92c98c037bc2fff678cad10015baccc3858cc49)检出到 `inputs/verifier`，使用提交 `a92c98c037bc2fff678cad10015baccc3858cc49`。将[词表](https://openaipublic.blob.core.windows.net/encodings/o200k_base.tiktoken)保存为 `inputs/o200k_base.tiktoken`。在受信任的独立 Python 环境中安装 `tiktoken`（离线回归使用 0.14.0），用 `ACB_CONTEXTBENCH_PYTHON` 指向解释器，默认 `python`。仅审计、建索引或生成卷无需 Python。预检会校验上游 Python 源码、四份指令模板及词表，记录版本，禁止分词器联网和近似降级。

**B15 执行**　按原始顺序逐条投递，用上游 reply 协议处理推进、提前提交及重试。上限是操作数加 8 个回合。宿主记录最终聊天请求中的 messages 和该轮回答后的上下文，调用上游 `harbor_rewards(mode="harness")`，要求已关闭清单、快照来源、准确复算和预算校验。每步保存操作序号、压缩代次和 token 计数。正文快照在独立临时目录，判分后清理，结果只存证据摘要，无法据此重判。自定义插件必须受信任，进程隔离不提供恶意代码沙箱。适配使用聊天接口，不能宣称 Harbor 官方认证。上游窗口 32768、预留 2048。`--window-scale 100k` 为适配对照。超出可用量的请求在发送前拦截，拒发内容不参加判分。超窗或推进耗尽计失败零分，保留 `verifierReward` 供诊断。验证器无效时列为未决。

压缩前后分别记录可见消息数、仍以原文存在的操作数和当前操作是否完整可见。线上请求另记独立的 `sentFrames`。原文消失时，摘要仍可能保留语义，不能仅凭计数判定遗忘。自选或随机抽样也按完整索引回溯同源组，在报告里按组重采样。验证与记录开销计入端到端耗时。

**B16 执行**　`--document-mode replay`（默认）将原文按 8192 个 UTF-16 码元分段，避开代理对，不加虚构问答。按压力触发回放压缩，最后呈现原题与原顺序四个选项。`--document-mode native` 将全文和题目整段直送，关闭主动回放和工具。两者同样检查实际发出前的请求估算量，无静默截头尾。native 描述投递方式，窗口由工况和模型配置共同决定。默认工况 32768，可叠加 `--window-scale 100k`。B16 回复预留最多 2048。按唯一字母精确判分，接受括号、简单英文答案前缀和加粗，冲突、空白或夹带解释的回答计零。两套题均无额外模型评委。

**结果解释**　`summary.json` 的 `comparisons[modelId].externalCoverage`、Markdown 和 HTML 区分完成、失败、未决、触发、未触发、未知和超窗。只看触发子集时各臂分母可能不同。B15 以 o200k 复算快照，B16 使用请求估算，供应商用量另看账本。预检的 B15 假设完整历史线性增长，每轮增加 32 输出 token 和每次 1024 固定开销。B16 按每 3 字节一个 token、512 固定开销和 16 输出估算。实际压缩、工具、缓存、重试和提前中止会改变费用。

Use the local cache layout above and add `B15,B16` explicitly when freezing a split. Indexing and paper construction need no model or Python. B15 execution requires the pinned verifier under `verifier/`, the verified vocabulary and a trusted Python with tiktoken. It grades private host snapshots and reports early stops separately. B16 scores one unambiguous option with no judge. Choose chunked replay or direct whole-document delivery. Both are ACB adaptations. Compare within one protocol, model, budget and split. Set `ACB_EXTERNAL_TEST_CACHE` to a prepared root and run `node --test test/external-sources.test.mjs` for the optional loopback regression on original development IDs. The responder returns constants. Its numbers cannot establish model quality, provider usage, cache hits or latency.

### ToolSandbox 接入评估 / ToolSandbox feasibility

[上游执行说明](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/README.md)支持人工用户和模型模拟用户，搜索工具另需 RapidAPI。[场景生成](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/scenarios/__init__.py)包含同一场景的工具增强变体。[上游判分](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/tool_sandbox/common/evaluation.py)综合里程碑与禁区命中，命中禁区会清零。它适合观察状态变更、重复写入和隐式前置条件。只放聊天记录会丢失数据库状态与依赖证据。

本轮只做接入评估。建议保留独立 Python 环境和上游状态判分，限制到能离线重置的本地工具，同一基础场景及其增强变体共用素材组。固定起始数据库、时间和用户侧策略，每臂独立重置，用户模拟费用单列。先验证状态复现与网络隔离，再考虑进入独立诊断。未引入题目或依赖。[许可](https://github.com/apple-aiml-research/ToolSandbox/blob/c8571d7854316d2e1c5f288e59fe1e34e53f6dd1/LICENSE)要求完整原样再分发时保留通知、许可和免责声明，并限制使用名称背书。

### Source selection rationale

| Priority | Upstream | Value for compaction | Integration constraint |
| --- | --- | --- | --- |
| 1 | [ContextBench](https://github.com/RulinShao/ContextBench) | 256 tasks with streamed state changes. Inspect what remains available after each update. | Use the v0.1 host verifier and snapshot recorder. Trajectories or final reports alone are insufficient for v0.1. |
| 2 | [LongBench v2](https://huggingface.co/datasets/zai-org/LongBench-v2) | 503 multiple-choice tasks, including long dialogue and code repositories. Deterministic answer checks can complement judge-heavy suites. | Upstream lengths are in words. Measure actual tokens and triggers per model. Static QA supplies limited evidence about actions. |
| 3 | [ToolSandbox](https://github.com/apple-aiml-research/ToolSandbox) | Stateful tools and implicit dependencies can expose duplicate work and invalid follow-up actions. | Inspect [license terms](https://github.com/apple-aiml-research/ToolSandbox/blob/main/LICENSE) and isolate local scenarios. Some search tools require an external API. |
| Research | [NoLiMa](https://github.com/adobe-research/NoLiMa) | Tests retrieval when question and evidence share few literal cues. | The repository restricts commercial use of evaluation code and needles. Check haystack terms separately. |
| Method | [CompAct-Bench](https://compaction-eval.github.io/CompAct-Bench/) | Process-level evaluation across search, coding and workspace tasks. | Separate from the existing B03 dataset. Its internal suite limits direct reproduction. |
