<div align="center">

# agent-compaction-bench

**中立、模型无关、子进程严格隔离的 AI Agent 上下文压缩评测台。**

把各家插件与压缩算法放在同一套真实代理任务（`P0` + `B01–B14`）上跑出反失真 **Metrics v2** 帕累托榜单、KV 缓存恢复曲线与中英双语离线交互报告。

[简体中文](README.zh-CN.md) · [English](README.md)

[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520-339933?style=flat-square&logo=node.js&logoColor=white)](package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-22A06B?style=flat-square)](LICENSE)
[![Languages](https://img.shields.io/badge/docs-%E4%B8%AD%E6%96%87%20%7C%20English-0F766E?style=flat-square)](README.md)

子进程隔离 · Metrics v2 · 2 维 ε-帕累托前沿 · KV 缓存恢复 · 中英双语离线报告

[效果预览](#首屏直出报告效果图b01b14--gpt-41-脱敏示例) · [存储与费用预估](#磁盘空间与-api-费用提前说明storage--api-cost-guide) · [极速上手](#3-步极速上手doctor--init--run---profile-smoke) · [适配契约](#适配契约dsh-plugin-与脱离-dsh-的-generic-fn) · [横评与权重](#多方横评自定义题量--bench-limits与权重回放--weights) · [公正与 AI 声明](#公正公平声明与-ai-协助声明) · [更新日志](CHANGELOG.md)

</div>

---

## 公正公平声明与 AI 协助声明

- **公正公平声明**：`agent-compaction-bench` 保持中立、模型无关与插件无关的开源立场。所有参评方案均在独立隔离的子进程、对齐的触发/保留预算、统一题集、同题配对分母与公开可审计的判分脚本及 `results/*.jsonl` 原始记录下公平横向评测，不存在任何预设偏向或暗箱改分。
- **AI 协助开发声明**：本仓库的代码实现、测试脚本、裁判 Prompt 与 LLM-as-a-Judge 评分规则均在 AI 协助下编写与维护。**AI 产物及自动裁判难免存在疏漏、盲区或边界误判。**
- **问题反馈与 Issue 渠道**：如果您在评测或复核中发现任何**判分错误**、误杀/放水、口径偏差或公平性隐患，欢迎携带题库/题号、对应的 `results/*.jsonl` 片段与复现说明前往 [GitHub Issues](https://github.com/NightFrost42/agent-compaction-bench/issues) 提交反馈，我们将核实并公开修复。

---

## 为什么需要 `agent-compaction-bench`？

| 传统自测常见坑 | `agent-compaction-bench` 如何彻底解决 |
|---|---|
| **同进程插件状态污染** | 每个评估臂强制独立 **worker 子进程**、`DSH_HOME`、`scratch/` 与本地 wire 代理端口（同进程共存直接报 `PLUGIN_COEXISTENCE_FORBIDDEN`）。 |
| **压缩阈值未对齐导致误测** | 开跑前执行 `computeAlignedBudget` 与 `assertThresholdAlignment`（5% 容差），拦截 `window == headroom` 零预算崩溃，并自动告警 `NO_TRIGGER_DRIFT`。 |
| **2 题小样本 `200%` 倒挂总榜 & 代理隐藏耗时** | 主榜采用全非 `P0` 任务加权 `Pooled Ret. %`、`Macro RoM %` 与 **2 维 ε-帕累托前沿**；同标尺计算压缩倍率 `R`；全臂统一引入 `E2E Wall` 端到端耗时、诚实标注 `N/A (inline)` 与全套总美元 `Total Cost Δ%`。 |
| **上游 502 / 限流导致半途中断** | 底层传输重试 + 调度器 FIFO 队列尾 **`--job-retries`** 自动重试，仅重试上游瞬态故障，绝不放过插件崩溃或 `BUDGET_HARD_STOP`。 |

---

## 首屏直出报告效果图（`B01–B14` · `GPT-4.1` 脱敏示例）

> 以下图表与数据由 **`npm run sample-report`** 调用真实统计与绘图引擎直接生成（零网络零费用可本地一键复现）。
> 完整报告样例：[**中文完整版 `report.md`**](./examples/sample-report/zh/report.md) · [**离线交互式 `report.html`**](./examples/sample-report/zh/report.html) · [**机器可读 `summary.json`**](./examples/sample-report/zh/summary.json)

![能力维度画像 (GPT-4.1)](./examples/sample-report/zh/charts/capability-radar-gpt-4.1.svg)
![五维工程权衡 (GPT-4.1)](./examples/sample-report/zh/charts/engineering-radar-gpt-4.1.svg)

<details open>
<summary><strong>报告片段预览 — 竞技场总榜与相对 <code>dsh-basic</code> 五维对比</strong></summary>

#### Arena Leaderboard & Pareto Analysis

| 排名 | 压缩方案 | 帕累托 | 有效题库 | 平均完成率 % | 任务池化均分 % | 任务池化保持 % | 等题库比值 % | 加权几何 R (×) | 平均压缩耗时 | 平均端到端 (s) | 端到端 Δ% | 总费用 (USD) | 总费用 Δ% | 总步数 Δ% |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | `plugin-a` | ★ Frontier (质量领先) | 13 | 100.00% | 76.13% | 108.81% | 108.64% | 3.27× | 13344 ms | 64.9 s | +21.0% | \$2.42 | +29.3% | +12.3% |
| 2 | `plugin-b-inline` | — | 13 | 100.00% | 57.21% | 81.78% | 82.17% | 2.08× | N/A (inline) | 95.9 s | +78.7% | \$3.53 | +88.7% | +14.6% |
| 3 | `dsh-basic` | ★ Frontier (高压缩) | 13 | 97.62% | 49.34% | 70.52% | 70.26% | 4.19× | 9549 ms | 56.5 s | +10.5% | \$1.53 | -18.0% | +1.3% |

#### 相对 `dsh-basic` 五维直面对比（Win/Tie/Loss）

| 竞品方案 | 配对题库 (任务) | 题库 胜-平-负 | 单题 胜-平-负 | 准确率差值 | 压缩率差值 | 压缩耗时差 | 端到端耗时差 (s / %) | 缓存命中差值 | 总费用差 / 步数差 |
|---|---:|---|---|---:|---:|---|---|---:|---|
| `plugin-a` | 14 (56) | 13W-1T-0L | 29W-27T-0L | +26.79 pp | -0.93× | +4284 ms | +5.3 s (+9.3%) | +5.31 pp | +50.2% / +10.9% |
| `plugin-b-inline` | 14 (56) | 7W-6T-1L | 20W-31T-5L | +7.88 pp | -2.10× | N/A (inline) | +34.9 s (+61.7%) | -15.05 pp | +119.4% / +13.0% |

</details>

---

## 报告可视化亮点

用 `node cli.mjs analyze --run-dir <历史运行目录> --out-dir <归档外目录> --lang zh` 可离线检查逐题区分度、素材复用和排名变化。
用 `compare` 核对两个版本的同题差异，`audit-dataset` 检查已有公开素材的曝光范围。详见[留出集与复跑说明](GENERALIZATION.md)。默认题库、赛道和主榜不变。

用 [`paper` 混编卷](GENERALIZATION.md) 在现有公开题库间按能力、题库和素材分层选题。固定卷用于同题回归，滚动卷按轮次换题，可排除固定卷的同源素材。每题沿用原判分，完整配对后另列能力等权的混编榜。

用 `audit-source --list` 查看锁定文件。按[外部题库说明](GENERALIZATION.md)核对原件并用 `prepare-source` 建立本地索引。B15（ContextBench v0.1 操作流）和 B16（LongBench v2 四选一）可以显式选入混编卷。报告单列触发、超窗和判分证据。默认套件保持原题单，适配成绩仅供本环境对照。

新运行在质量报告中并列展示回查调整倍率、每代第 1、3、5、10 轮净空、两次压缩之间的完整轮数。缓存读取折扣、每成功任务费用和工作进程资源单列。使用 `node cli.mjs replay-trace --input redacted.json --no-dsh --out-dir review/trace --lang zh` 在本机重放获准使用的脱敏轨迹。参见[轨迹格式和统计口径](DIAGNOSTICS.md)。

0.7.1 新增题次、任务、题库和能力四种等权视图，标出排名翻转、并列变化及下降至少 20、50、80 个百分点的任务占比。`compare` 先按试次配对，再按任务平均。费用仍累计所有可归属的尝试。

### 从报告首页开始

离线打开 `report.html`，先看质量保持率、原有得分损失和严重退化，再看压缩倍率、等待时间与单列费用。点击最弱题库可定位明细。切换模型和题库范围会加载对应统计，隐藏方案保留原始名次。在 `compare` 生成的 `comparison.html` 中选择题库和“退化”，可查看具体题次。详见[首页和版本图的统计口径](GENERALIZATION.md#reading-the-overview-and-version-plots)。

### 如何解读新增诊断

先核对任务质量和覆盖，再看压缩率与耗时。费用单列。Markdown、HTML 和 `summary.json` 给出同题准确率差、样本量、整场输入节省、快照覆盖、前台压缩与端到端 P50/P95。按任务统计的质量差以未压缩基线完成的题为参照，按题库分层做 2,000 次配对重采样，固定种子 42。链式任务保持整链，B10 同题试次成组。此区间不随自定义主榜权重改变，也不代表跨模型或跨次运行的波动。无可用变异时不报区间。

- **覆盖**　明确失败记零。缺行、预算中断、评委结果无效和损坏记录单独标记，残缺方案不列名次。无计划的历史输入只能用已见任务并集推断覆盖。`--seed` 控制抽题，不能保证模型输出确定。
- **压缩代次**　到达 1、3、5、10 次仅表示已完成任务有足够快照。B04 只对首个行动到作答都处于同一代的探针计分。原文证据区分首步可见、工具回查、答对但未验证、答错。可见内容可能来自保留原文。通用工具命中计数仍属启发式。
- **用量与时间**　`usageTimeline` 按请求发出时的压缩代次和实际对话轮合并多步工具调用。`cacheSegments` 逐代给出压后累计费用，恢复参照为上一代最后一个普通对话轮的正缓存读取率。未知用量不补零。恢复到同等读取率不能证明重用了同一前缀。Markdown 和 JSON 另列请求账本、重试与计价缺口。快照耗时、探针前等待、端到端相互可能重叠，不可相加。
- **费用**　配置美元预算时必须提供模型和评委的输入与输出单价，免费项显式填 0。每次发出请求前按最高适用输入价和输出上限预留费用，重试另算。已知费用、缺报估算和在途预留合计不得高于预算的 97.5%。进程中断或用量缺报后，预估占用单列在 `uncertainUsd`。实际分词、价格或绕过跑分库的请求仍可能导致超支。全局账本含评委调用。主榜费用差只比较双方完成且计量可用的同题。

### 可选诊断

- `--benchmarks B04 --depth-probes` 在实际压缩第 1、3、5、10 次后复问现有第一阶段原题。此模式下所有提问回合均不写回持续历史。到达次数和有效测量单列。额外探针会消耗 Token，也可能影响缓存，只可在相同模式内比较。
- `--no-recall` 隐藏并禁用插件注册的历史工具，保留任务工具。B10 使用上游已有参考动作核对首步。工具消息完整性检查观察跑分库实际可见的历史。
- `node cli.mjs diagnose --input observations.json` 离线读取无正文观测，汇总 JSON 输出到终端，不加载插件或调用模型。[输入字段与统计边界](DIAGNOSTICS.md)
- `harness.json` 分列父进程 CPU、峰值内存、预检、准备、队列、调度、执行、计费和报告耗时。每题另存 Worker CPU 和峰值内存，含进程内加载的插件。

#### 直接比较两个方案

在离线 HTML 的「对照方案」里选择参照。默认质量差相对榜首，费用相对 `uncompressed`。JSON 对应 `comparisons[modelId]`，官方子榜另见 `comparisonsOfficialOnly`。

- **质量**　候选方案共用 2,000 次分层配对抽样，种子 42，按主榜有效权重计算保持率差和 95% 区间。残缺、窗口不兼容、预算漂移的方案不参与。只用未压缩基线完成的同题，基线分母为零的抽样跳过。并列第一平分份额，第一名份额仅描述当前题集的重采样结果。胜平负仍按题计数。
- **空间与等待**　双方完成的同题比较整场输入加输出 Token。每个任务分列前台、探针前、前台入口外可观测的压缩请求、被重试请求、评委及端到端耗时，报告 P50/P95 与样本数。每类内部合并重叠时段。入口外请求只覆盖经跑分库发出的部分，完整预热的排队、取消和复用需要宿主或插件遥测。
- **净节省**　按配置单价算参照费用减候选费用，正值表示省钱。分别列出含明确失败和双方完成的同题，纳入可核对的重跑及没有写出结果的早期调用，评委另计。账本不符或有未计价尝试时跳过该对。读取折扣差用普通输入价估算，不能证明同一前缀命中。
- **回本**　`turnLandmarks` 对齐候选首次压缩后第 1、3、5、10 个普通对话轮的相同脚本步骤，跨压缩代次，从任务开始累计。每行锁定可到达最远展示列的同一批任务，另列各轮覆盖。首次为正和持续为正分开，后者检查所有共同观测轮次及任务结束，后续不全时留空。旧记录缺少逐轮数据时只展示可核对的整场费用。

整场输入加输出 Token 包含有完整计量的重跑。旧版整场输入列仅取用于评分的那次尝试。无账本回放依赖现有记录，不能排除没有留下结果的请求。HTML 和 Markdown 的异常列表仅保留标识、错误码及诊断计数。原始结果和 `summary.json` 可能含任务正文，分享前请核查。

### 图表

- **静态浅色 SVG 雷达图（`charts/*.svg`）**：适合直接贴进 GitHub README 或论文，画布居中配合 `<tspan>` 两行折行彻底告别边缘裁切；当有效能力维度 `< 3`（如 `--profile smoke`）时自动降级为清晰分组横向条形图。
- **单文件离线交互式 `report.html`** *（零服务、零外部 CDN，浏览器双击即用）*：
  - 鼠标悬浮任意节点或图例，高亮对应方案并弹出实测原值、归一化分值及相对 `uncompressed` / `dsh-basic` 差值浮层；
  - 支持多模型标签、**对比臂勾选过滤**、**`全部题库` / `仅公开官方题 (剔除 P0/B04)`** 实时重算重绘、以及右上角 **`中文 / EN` 一键无刷新切换**；
  - 将插件内部正常的已完成自检重试（`AUDIT_RETRY`）拆入独立信息区，与真正未完成/协议错误/`NO_TRIGGER_DRIFT` 清晰区隔。

---

## 磁盘空间与 API 费用提前说明（Storage & API Cost Guide）

正式开跑前随时加 **`--dry-run`** 零下载、零花钱查看目标磁盘剩余空间、缺少哪些数据集/镜像，以及按你配置的单价精准测算区间（下表按 **3 个评测臂 × 1 个模型**、50%–75% KV 缓存命中估算）：

| 档位 | 包含题库 | Job 数 (3 臂) | 预计新增磁盘 | 前置软件要求 | 经验 Token (In / Out) | 参考费用 (轻量 `$0.25/$1` vs 旗舰 `$2.5/$10`) |
|---|---|---:|---:|---|---|---|
| `smoke` | `P0` | 3 | `0 MB` | Node `>= 20` | `0.56M / 0.01M` | `$0.07–$0.09` / `$0.68–$0.94` |
| `core` *(默认)* | `P0, B01–B04, B11–B14` | 276 | `~70 MB` | Node `>= 20` | `29.27M / 0.91M` | `$4.11–$5.49` / `$41.14–$54.86` |
| `roleplay` | `B01, B11, B12` | 138 | `~43 MB` | Node `>= 20` | `10.97M / 0.28M` | `$1.47–$1.99` / `$14.75–$19.89` |
| `long-100k` | `B01–B04, B06–B07, B09–B14` *(全 6 维 100K 同尺度)* | 129 | `~13.8 GB` | Node + Docker + Python `>= 3.10` | `42.85M / 1.17M` | `$5.85–$7.86` / `$58.54–$78.62` |
| `long-100k` *(纯 Node)* | `--benchmarks B01,B02,B03,B04,B11,B12,B13,B14` | 108 | `~70 MB` | Node `>= 20` | `23.78M / 0.81M` | `$3.41–$4.53` / `$34.11–$45.26` |
| `quick` | 10 个抽样题库 | 78 | `~4.6 GB` | Node + Docker + Python `>= 3.10` | `11.54M / 0.35M` | `$1.61–$2.15` / `$16.10–$21.51` |
| `full` | `P0, B01–B14` | 333 | `~24.1 GB` | Node + Docker + Python `>= 3.10` + Git | `49.01M / 1.88M` | `$7.24–$9.54` / `$72.44–$95.41` |

```bash
# 零下载、零费用查看完整存储空间与 API 费用预检（支持 --lang zh/en）
node cli.mjs run --config bench.config.json --profile core --dry-run --lang zh

# 自动下载缺失题库 / 拉取或构建 Docker 镜像 / 配置 B09·B10 Python venv（-y 跳过确认直接开跑）
node cli.mjs run --config bench.config.json --profile b01-b14 -y

# 禁用自动准备（若缺少题库或镜像直接报错并给出可复制的 prepare 命令）
node cli.mjs run --config bench.config.json --profile core --no-auto-prepare

# 国内加速镜像环境变量（HuggingFace / PyPI / GitHub）
HF_ENDPOINT=https://hf-mirror.com PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple node cli.mjs prepare --profile full --pull-docker
```

---

## 3 步极速上手（`doctor` → `init` → `run --profile smoke`）

按你的场景二选一（測 **DSH 插件** 或測 **脱离 DSH 的独立算法**）：

```bash
# 第 1 步：一键体检 Node.js、API Key、DSH 环境、数据集与 Docker/Python
node cli.mjs doctor

# 第 2 步 A（DSH 插件）：自动生成 bench.config.json（默认含 uncompressed + dsh-basic + 你的插件）
node cli.mjs init --type dsh-plugin --entry .

# 第 2 步 B（脱离 DSH 的纯算法）：一键生成 bench.config.json + 带完整注释的 my-compactor.mjs
node cli.mjs init --type generic-fn --no-dsh

# 第 3 步：零下载跑通内置 P0 冒烟校准
node cli.mjs run --config bench.config.json --profile smoke
```

> 如果只想先验证仓库自身代码链路（零 API Key、零网络、零 DSH）：
> 直接运行 `npm run check && npm test`

---

## 架构概览与可插拔 `adapters/`

```text
cli.mjs / scheduler.mjs（受控并发 1–4、429 降速、队列尾 --job-retries、文件锁账本）
   └── 独立 worker 子进程 (P0, B01–B10)
         └── lib/session-runner.mjs（独立 wire 代理 + 端到端耗时 / KV 缓存采集）
               └── adapters/
                     ├── uncompressed.mjs   （裸跑基线，无需 DSH）
                     ├── dsh-basic.mjs      （DSH 原生 BasicCompactionEngine + ToolResultPruner）
                     ├── dsh-plugin.mjs     （任意本地目录/npm 包 DSH 插件 + 阈值对齐校验）
                     └── generic-fn.mjs     （任意独立 JS 压缩算法，完全脱离 DSH）
```

---

## 离线自检（零 API Key / 零网络 / 零 DSH）

```bash
npm run check            # 检查全部 .mjs 语法 + 开源仓库洁净度扫描（含示例报告 HTML/SVG）
npm test                 # 运行全量离线单测与集成测试
npm run test:full-suite  # 运行 B01-B14 清单、自定义算法活链路 mock、4 臂报告与只读回放集成测试
npm run sample-report    # 一键重新生成 examples/sample-report/{en,zh} 脱敏演示报告
```

---

## 上手分层：Core（1 分钟开跑）vs Extensions（扩展环境）

### 1. Core（1 分钟开跑，纯 Node.js + API，无需 Docker / Python）

**包含题库（`--profile core`）**：`P0`（合成冒烟校准）、`B01`（LongMemEval）、`B02`（Complex-IF）、`B03`（Compact-Bench）、`B04`（多阶段代码审计）、`B11`（LoCoMo）、`B12`（Ornn8 中文陪伴记忆）、`B13`（OpenAI MRCR）、`B14`（MemoryAgentBench）。长对话/陪伴专项：`--profile roleplay`（`B01, B11, B12`）。

- **前置依赖**：仅需 Node.js `>= 20.0.0` 与任意 OpenAI 兼容 API Key。
- **默认测试臂（`uncompressed`, `dsh-basic`, `sliding-window`）与内置 `naive-summary`**：[`config.example.json`](./config.example.json) 与 [`config.arena.example.json`](./config.arena.example.json) 默认包含 `uncompressed` 与 `dsh-basic`；也可通过 `--arms uncompressed,naive-summary,dsh-basic,...` 启用脱离 DSH 的 `~5×` 朴素单轮摘要帕累托基线（无裁剪与召回工具）。
- **DSH 宿主模块探测**：自动探测本机 DeepSeek Harness；自定义安装目录可传 `--host-modules <node_modules目录>` 或设置 `DSH_HOST_MODULES` / `DSH_TEST_NODE_MODULES`。
- **纯算法无 DSH 模式（`--no-dsh`）**：传入 `--no-dsh` 后默认仅跑 `uncompressed,sliding-window` 且跳过 `vs dsh-basic` 对照表。

```bash
# 设置 API Key
export OPENAI_API_KEY="sk-..."                        # macOS / Linux
# $env:OPENAI_API_KEY="sk-..."                        # Windows PowerShell

# 0. 零下载快速冒烟测试（--no-dsh 无需本机安装 DSH；去掉则对比 dsh-basic）
node cli.mjs run --base-url https://api.openai.com/v1 --api-key-env OPENAI_API_KEY --model gpt-4.1 --profile smoke --no-dsh

# 1. 查看题库与协议 -> 下载 Core 数据集到被 git 忽略的 .cache/
node cli.mjs prepare --list
node cli.mjs prepare --benchmarks B01,B02,B03

# 2. 跑 Core 套件（带上游故障队尾自动重试 --job-retries 2）
node cli.mjs run \
  --base-url https://api.openai.com/v1 \
  --api-key-env OPENAI_API_KEY \
  --model gpt-4.1 \
  --profile core \
  --reasoning-effort high \
  --concurrency 2 \
  --job-retries 2
```

> **无单价 / 本地推理接口**：省略 `--price-input` / `--price-output` 自动按纯 Token 模式记录 KV 缓存命中曲线、端到端耗时与压缩倍率 `R`。若模型不支持 `reasoning_effort`，传 `--reasoning-effort none`。

### 2. Extensions（可选扩展 — Docker / Python）

- **Docker 真实编码套件（`B05–B08`）**：
  ```bash
  node cli.mjs prepare --benchmarks B05,B06,B07,B08 --pull-docker
  ```
- **Python Agent 环境（`B09` AppWorld / `B10` tau2-bench）**：
  ```bash
  # B09 AppWorld
  python -m venv .cache/venvs/appworld
  .cache/venvs/appworld/bin/pip install appworld
  .cache/venvs/appworld/bin/appworld download data --root .cache/datasets/b09_appworld
  export APPWORLD_PYTHON="$(pwd)/.cache/venvs/appworld/bin/python"
  export APPWORLD_ROOT="$(pwd)/.cache/datasets/b09_appworld"

  # B10 tau2-bench
  python -m venv .cache/venvs/tau2
  .cache/venvs/tau2/bin/pip install git+https://github.com/sierra-research/tau2-bench.git
  git clone https://github.com/sierra-research/tau2-bench .cache/datasets/tau2-bench
  export TAU2_PYTHON="$(pwd)/.cache/venvs/tau2/bin/python"
  export TAU2_DATA_DIR="$(pwd)/.cache/datasets/tau2-bench/data"
  ```
  运行 `node cli.mjs doctor` 确认两项显示 `[OK]`。支持 `--cache-dir /path/to/shared-cache` 复用已有缓存。

### 按任务读取大题库

B01、B06、B07 和 B13 的受支持 JSON 文件在执行 `prepare` 时会生成同目录的 `*.acb-index.json`，已有缓存也可补建。索引仅保存题号、字节范围和 SHA-256 等校验信息。抽题时核对源文件哈希，独立子进程只读取并校验所选题目和链式子题，发现内容变化会停止。索引缺失或损坏时，抽题阶段可在内存构建。`prepare --list` 和 `run --dry-run` 均不写缓存。其他格式仍沿用原有读取方式。

---

## 把评测台挂载进你自己的插件 / 算法仓库（零入侵）

无需把本仓库代码拷入你的项目，三种常见接法任选其一：

1. **同级目录或 `npm link`（全局 `acb` 命令）**：
   ```bash
   npm link                                       # 在 agent-compaction-bench/ 内执行一次
   cd ../my-compaction-plugin
   acb init --type dsh-plugin --entry .
   acb run --model gpt-4.1 --profile smoke --arms uncompressed,dsh-basic,dsh-plugin:.
   ```
2. **作为 `devDependency` + 写入 `package.json` 脚本**：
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
3. **Git Submodule（适合论文与 CI 固定版本复现）**：
   ```bash
   git submodule add <agent-compaction-bench-repo-url> benchmarks/harness
   node benchmarks/harness/cli.mjs run --config ./bench.config.json --profile core
   ```

> **相对路径规则**：`--config` 配置文件中的相对 `entry` 一律相对**配置文件所在目录**解析；CLI 简写（如 `--arms dsh-plugin:.`）相对当前工作目录解析。

---

## 适配契约：`dsh-plugin` 与脱离 DSH 的 `generic-fn`

### 评测 DSH 插件（`dsh-plugin`）

自动探测 `exports['./engine']` → `exports['./dsh']` → `exports['.']` → `main` → `lib/engine-entry.js` / `lib/index.js` / `dist/index.js` / `index.js`。兼容 `apply(ctx, config)` 注册 `ctx.provide('compaction', engine)`（参见 [`adapters/examples/minimal-dsh-plugin.mjs`](./adapters/examples/minimal-dsh-plugin.mjs)），也兼容 `ctx.tools.register(...)` / wire 拦截型插件（`"wireIntercept": true`，无 DSH 宿主测试加 `"standaloneHost": true`）。

### 评测独立算法（`generic-fn`，完全脱离 DSH）

导出 `compact({ messages, thresholdTokens, retainTokens, tools, trigger, signal, estimateTokens, config }) => { messages, extraTools? }`（参考 [`adapters/examples/sliding-window.mjs`](./adapters/examples/sliding-window.mjs)）。传入的 `messages` 为**分块结构**（务必保留前置 `system` 并保持 `assistant(tool-call)` 与后续 `toolResult` 成对）：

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

---

## 多方横评、自定义题量（`--bench-limits`）与权重回放（`--weights`）

使用 [`config.arena.example.json`](./config.arena.example.json) 在完全相同的 `taskIds` 与随机种子下同时对比多版本/多插件，并自由按题库设定抽样数量（优先级：**`benchLimits[benchId]` > `--limit` > `quickLimits[benchId]` > 完整题库**）：

```bash
node cli.mjs run \
  --config my-arena.json \
  --profile b01-b10 \
  --sampling random --seed 2026 --limit 4 \
  --bench-limits B01:8,B02:6,B06:6 \
  --job-retries 2 \
  --budget-usd 50
```

### 离线只读回放与零费用切换业务权重（绝不改动源 `results/`）

```bash
# 回放整个 run 目录（若存在 resolved-config.json，默认过滤历史残臂避免污染排行榜）
node cli.mjs report --run-dir runs/run-2026-11-30T12-00-00Z --out-dir runs/replay-out

# 零费用离线切换业务权重与中文重出榜单（无需重跑 API；报告/HTML 强制透明披露 custom 权重及各库占比）
node cli.mjs report \
  --run-dir runs/run-2026-11-30T12-00-00Z \
  --out-dir runs/replay-custom-weights \
  --weights coding:30,memory:20,precision:15,instruction:15,fidelity:10,policy:10 \
  --lang zh

# 常用控制开关（run / report / replay 均支持）：
#   --weights <csv>        按题库 ID (B01:2,B06:3) 或 6 大能力类 (memory,precision,instruction,fidelity,coding,policy) 配权，不可混用
#   --lang <en|zh>         report.md / charts/*.svg / report.html 初始语言（HTML 仍支持右上角实时切换）
#   --official-only        全局剔除合成题库（P0 / B04）
#   --no-charts            跳过生成 charts/*.svg 与 report.html
#   --include-extra-arms   纳入 results/ 中未在 resolved-config.json 声明的历史臂
```

- **紧凑赛道（`core` / `full`）vs. 100K 同尺度长窗赛道（`--profile long-100k` / `--window-scale 100k`）**：默认 `core` / `full` 偏向 `<= 40K` 紧凑硬窗高压测试；若某个压缩方案因固定注入开销或异步压缩机制在紧凑硬窗下超过 50% 非 `P0` 任务触发严格硬窗拒收，报告会自动标记 **`[不适配紧凑硬窗]`（`[Window-Incompatible]`）** 并排除其紧凑窗帕累托支配（保留原始数据）。此时可使用 `--profile long-100k`（统一按 `contextWindow=100000` / 触发 `80K` / 保留 `10%` 尾即约 `8.4K–9.2K` 覆盖全 6 大能力维度：`B01/B04/B13` 超长原生题与 `B02/B03/B06/B07/B09/B10/B11/B12/B14` 多任务 `chain:` 连续班次；如暂不测 Docker/Python，可直接加 `--benchmarks B01,B02,B03,B04,B11,B12,B13,B14` 跑纯 Node 4 维子集）或传入 `--window-scale 100k` 统一放大任意套件窗口。其中 `B06/B07/B09/B10` 连续班次为每个子任务现启独立干净容器/沙箱并复用同一对话流（`B10` 全程零人工假日志，同时统计总通过率与 `postCompactionTicketAcc` 压后工单准确率）。
- **断点续跑**　复用含结果或账本的目录必须显式传 `--resume`。题集、已识别数据文件、模型、窗口、评分代码和原有方案指纹须匹配，允许追加新方案。默认跳过完成和确定性失败，自动补跑瞬态故障及预算中断。加 `--retry-failed` 可重跑同一实验的确定性失败。更换插件或窗口请用新目录。旧版无指纹结果可以只读回放。

---

## 产物目录与关键指标速读

```text
runs/run-2026-12-01T12-00-00Z/
├── report.md               # Markdown 主报告（含 3 行确定性速览、静态 SVG 与 4 大报表节）
├── report.html             # 单文件离线交互式报告（零外链 CDN，双击打开）
├── charts/                 # 静态浅色风格 SVG 雷达图
├── summary.json            # Metrics v2、weighting 权重声明与图表索引 JSON
├── resolved-config.json    # 本次配置快照
├── billing-events.jsonl    # 文件锁保护的追加式 Token / 费用流水账本
├── budget-inflight.json    # 启用美元预算时的在途预留
├── harness.json            # 最近一次运行的资源与调度统计
├── results/                # 按题库分文件的去重 JSONL 原始记录
└── scratch/                # 各臂隔离的 DSH_HOME / archive / 诊断日志
```

- **总榜排序与帕累托前沿**：以全非 `P0` 任务加权 `Pooled Ret. %`（自定义权重时显示为 `自定义加权保持 %`）为质量主轴，搭配 `Macro RoM %` 与 `加权几何 R`，基于 2 维 ε-帕累托死区（`±1.0%` 质量 / `±0.15×` 压缩率）评出 `★ Frontier`，残缺覆盖臂标 `[Partial]` 不占榜。
- **缓存与耗时真相**：`CompSelf / R1 / R2-R6` 分别对应压缩自命中、压缩后首轮恢复与稳态多轮缓存命中；`平均端到端 (s)` / `端到端 Δ%` 对所有方案（含 `N/A (inline)` 的请求拦截代理）一视同仁计入真实总耗时。

---

## 上游基准数据集与开源协议

> **压力改造透明披露**：`P0` 与 `B04` 为本仓库内置合成基准；`B02`（`Complex-IF`）额外叠加了长审核日志上下文填充与 4 条程序化格式校验；其余 `B01, B03, B05–B14` 均保持官方公开题库原貌（`Official`）。

| ID | 基准名称 | 层级 | 来源分类 | 上游来源与补充说明 | License |
|---|---|---|---|---|---|
| `P0` | Smoke Calibration | 0 (Core) | 内置合成 | 内置自包含协议校准与规则覆盖测试 | MIT |
| `B01` | LongMemEval | 1 (Core) | 官方原题 | [xiaowu0162/longmemeval-cleaned](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned) | MIT |
| `B02` | ComplexIF / Multi-IF | 1 (Core) | 官方+压力 | [Tongyi-CCAI/Complex-IF](https://huggingface.co/datasets/Tongyi-CCAI/Complex-IF) *（+ 长日志上下文填充 & 4 条格式校验）* | Apache-2.0 |
| `B03` | Compact-Bench | 1 (Core) | 官方原题 | [caijanfeng/compact-bench](https://huggingface.co/datasets/caijanfeng/compact-bench) | Apache-2.0 |
| `B04` | CompactionBench (多阶段审计) | 1 (Core) | 内置合成 | 内置多阶段工作区代码审计任务 | MIT |
| `B05` | Terminal-Bench | 2 (Ext) | 官方原题 | [harbor-framework/terminal-bench](https://github.com/harbor-framework/terminal-bench) | Apache-2.0 |
| `B06` | SWE-bench Verified | 2 (Ext) | 官方原题 | [princeton-nlp/SWE-bench_Verified](https://huggingface.co/datasets/princeton-nlp/SWE-bench_Verified) | MIT |
| `B07` | Multi-SWE-bench (Mini) | 2 (Ext) | 官方原题 | [ByteDance-Seed/Multi-SWE-bench_mini](https://huggingface.co/datasets/ByteDance-Seed/Multi-SWE-bench_mini) | Apache-2.0 |
| `B08` | SWE-bench Pro | 2 (Ext) | 官方原题 | [ScaleAI/SWE-bench_Pro](https://huggingface.co/datasets/ScaleAI/SWE-bench_Pro) | Apache-2.0 |
| `B09` | AppWorld | 3 (Ext) | 官方原题 | [stonybrooknlp/appworld](https://github.com/stonybrooknlp/appworld) | Apache-2.0 |
| `B10` | tau2-bench | 3 (Ext) | 官方原题 | [sierra-research/tau2-bench](https://github.com/sierra-research/tau2-bench) | MIT |
| `B11` | LoCoMo | 1 (Core) | 官方原题 | [snap-research/locomo](https://github.com/snap-research/locomo) *（超长多会话对话记忆 + cat-5 对抗拒答）* | CC-BY-NC-4.0 |
| `B12` | Ornn8 Companion Memory | 1 (Core) | 官方原题 | [Ornn8/chat-memory-benchmark](https://github.com/Ornn8/chat-memory-benchmark) *（公开 `natural-timegrid` 开发集）* | MIT |
| `B13` | OpenAI MRCR | 1 (Core) | 官方原题 | [openai/mrcr](https://huggingface.co/datasets/openai/mrcr) *（2/4/8 针精确指代召回，100% 确定性判分）* | MIT |
| `B14` | MemoryAgentBench | 1 (Core) | 官方原题 | [ai-hyz/MemoryAgentBench](https://huggingface.co/datasets/ai-hyz/MemoryAgentBench) *（冲突消解与高精度事件检索）* | Apache-2.0 |

## 更新日志与开源协议

- 版本变更记录：[`CHANGELOG.md`](./CHANGELOG.md)
- 开源协议：MIT — 详见 [`LICENSE`](./LICENSE)。

---

感谢 [LINUX DO](https://linux.do/) 提供技术交流与开源分享的社区空间。
