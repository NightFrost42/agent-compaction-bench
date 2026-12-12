# Offline observations and optional live diagnostics

## 长会话指标 / Long sessions

先比较同题任务质量，再看压缩释放的空间和能继续工作的轮数。费用、缓存与资源单列，不参与排名。旧记录没有的新字段保留未知。仅能从代理流量推测的压缩没有可靠的代次边界，不进入这组续航统计。

| 指标 | 口径 |
| --- | --- |
| 瞬时倍率 | 宿主压缩前估算量 ÷ 压缩后估算量 |
| 回查调整倍率 | 压缩前估算量 ÷（压缩后估算量 + 本代追加的历史工具返回消息估算量）。重复回查重复计入。普通工作工具与新增对话不计入该分母。它衡量返回内容的负担，无法判断哪些内容语义重复或仍然可见 |
| 第 1、3、5、10 轮 | 按每代实际完成的普通轮计算，首个成功请求输入取实报，轮末占用取宿主估算，包含新工作。跨代工具循环、探针和纯回放片段不算完整轮 |
| 净空 | 受控窗口减去回复预留和轮末占用。另报距触发阈值的余量。负数表示已经越界 |
| 续航 | 两次可观察压缩间完成的普通轮数。零轮再压单列。每个会话最后一代尚未观察到下次压缩，仅报观察长度，不当作完整间隔 |
| 累计输入节省 | 同题双方均完成且用量完整，计入重试和此前尝试。账本不能核对时排除。未压缩臂超窗的题另看失败和触发覆盖 |
| 前缀保留 | 对比完整消息的角色、内容和工具关联，估算原样连续前缀。模型端是否实际复用只看供应商实报。以消息为单位的变化区间可能包含未改动的内部片段 |

主报告保留跨代的整体费用曲线。第 0 轮取候选首次压缩后首个可对齐的普通行动之前，包含双方从任务开始至该点已结算的请求和同题此前尝试。第 1、3、5、10 轮与结束点沿用同一批配对任务。末尾缺失时不宣称持续回本。费用取参照减候选，折扣差取候选减参照。取消读取折扣后的净节省等于原净节省减读取折扣差。此估算只改变已报告读取量的计价，不能模拟缓存失效后的实际请求或时延。

每成功任务费用按题库分别计算，二元验证取原判断，分项题取完整得分。分子包含同题失败、重试与已核对的放弃尝试，评委费用另列。缺题、未决、账本异常、定价不全或没有成功样本时，不报告单价。净节省已经包含缓存读取折扣，不能重复相加。

资源表是独立工作进程的观测，包含框架与宿主。挂载计时从适配器 mount 开始，结束 RSS 与任务临时目录在清理前采样，峰值 RSS 为工作进程生命周期峰值。临时目录统计普通文件逻辑大小的变化，排除符号链接和目录外的归档。系统读写次数不是字节量，Windows 下标为不可用。多个会话的独立峰值不能相加推断同时峰值。

## 离线轨迹回放 / Offline trace replay

```sh
node cli.mjs replay-trace --input redacted.json --dry-run
node cli.mjs replay-trace --input redacted.json --arms uncompressed,sliding-window,naive-summary --idle-ms 100 --out-dir review/trace --lang zh
```

By default replay uses uncompressed, dsh-basic and sliding-window. Supply a local runtime with `--host-modules` or select `--no-dsh` to omit the native baseline. Use only authorized, already redacted input. The `redacted` flag is an attestation by the supplier. The command does not redact the input. Existing `replay` still reads benchmark results. `diagnose` still reads body-free observations. This command re-executes compactors on supplied message blocks without grading answers.

| JSON field | Accepted data |
| --- | --- |
| `version` and `redacted` | Required values `1` and `true` |
| `window`, `reserve`, `thresholdRatio`, `retainRatio` | Optional, default 32768, 2048, 0.8, 0.1. Reserve and threshold must fit |
| `events` | Ordered array. Each event appends its `messages` array, then checks the adapter with `trigger` set to `pressure` (default), `manual` or `skip`. An empty array can check repeated pressure. A recorded `reopen: true` disposes and remounts the adapter before appending to the same in-memory session. This measures remount, not a complete application restart |
| Message | Use the block message schema in [the adapter guide](AGENTS.md). Roles are `system`, `user`, `assistant` or `toolResult`. Text blocks have `type` and `text`. Assistant calls have `type` set to `tool-call` with `id`, `name` and string `arguments`. A tool result needs `source` with `kind` set to `tool-result`, `callId` and `toolName`. Optional `isError` is Boolean |
| `responses` | Optional ordered array of nonempty fixed output strings. Each arm starts at the first response. A missing required response stops replay. Requests consume responses in order, so compare request shape and count before interpreting differences |

默认逐臂独立进程运行未压缩、`dsh-basic` 与滑窗。可用 `--host-modules` 指定本地宿主。无宿主时传 `--no-dsh` 只跑未压缩与滑窗。通过独立的 `--config` 选择受信任的本地算法或插件，无宿主时插件需支持 `standaloneHost`。不能从轨迹指定可执行模块，不支持代理模式。工作进程使用隔离的临时目录和精简环境，阻断常用联网及派生进程接口。它不提供恶意代码沙箱。不会执行轨迹中的工具或向供应商发送模型请求。

`--idle-ms` 可选 0 至 10000 毫秒，默认不等待，空闲指标缺省。报告按事件列出压力位置、压缩代次、工具组、变化区间、请求形状、重复请求、重新挂载和本地资源。输出仅含计数、枚举、配置数值、方案标识与整体输入摘要。原文、工具结果、固定回复和单条消息指纹不进入报告。请选用非敏感方案标识和新的输出目录。`--dry-run` 只校验输入与配置，不加载适配器。

The report is engineering evidence only. It cannot establish model quality, provider cache reuse, pricing or production latency. A local prefix estimate, fresh conversation growth and actual reported reads are separate measurements. In normal benchmark reports, instant ratios use before and after meter readings. Recall-adjusted ratios add all appended history-tool message estimates to the denominator. The last interval is right-censored. The zero-discount comparison reprices observed reads at the ordinary input rate while holding the request sequence fixed. Unknown inputs stay unknown.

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
