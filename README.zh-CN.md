# `agent-compaction-bench`

面向 AI Agent 上下文压缩插件与算法的开源、模型无关、插件无关自动化横评基准平台（支持 `P0` + `B01–B11`），内置多臂子进程物理隔离、可插拔 `adapters/` 适配层、OpenAI 兼容 wire 代理观测，以及防失真的 **Metrics v2** 与帕累托前沿（Pareto Frontier）排行榜报告。

[English Documentation (README.md)](./README.md)

---

## 3 步极速上手（`doctor` → `init` → `run --profile smoke`）

按你的被测目标二选一，3 条命令即可跑出第一份对比结果：

```bash
# 第 1 步：一键体检 Node.js、API Key、DSH 宿主、数据集、Docker 与 Python 环境
node cli.mjs doctor

# 第 2 步 A（测 DSH 插件）：一键生成 bench.config.json（默认含 uncompressed + dsh-basic + 你的插件）
node cli.mjs init --type dsh-plugin --entry .

# 第 2 步 B（测无 DSH 纯算法）：一键生成 bench.config.json + 带完整注释的 my-compactor.mjs
node cli.mjs init --type generic-fn --no-dsh

# 第 3 步：零下载跑通内置 P0 冒烟校准
node cli.mjs run --config bench.config.json --profile smoke
```

> 如果只想先验证仓库自身代码链路（零 API Key、零网络、零 DSH）：
> 直接运行 `npm run check && npm test`

---

## 架构概览与可插拔 `adapters/`

每个评测臂（arm）严格运行在**独立子进程**、独立会话、独立 `scratch/` 与 `archive/` 目录、独立 `DSH_HOME` 与独立本地 loopback wire 代理端口中，严禁任意两个压缩插件同进程共存（触发 `PLUGIN_COEXISTENCE_FORBIDDEN` 硬拦截）。

```
cli.mjs / scheduler.mjs（受控并发、429 降速、文件锁防并发写穿账本）
   └── 独立 worker 子进程 (P0, B01–B11)
         └── lib/session-runner.mjs（独立 wire 代理 + KV 缓存 / Token 采集）
               └── adapters/
                     ├── uncompressed.mjs   （裸跑基线，无需 DSH）
                     ├── dsh-basic.mjs      （DSH 原生 BasicCompactionEngine + ToolResultPruner）
                     ├── dsh-plugin.mjs     （任意本地目录/npm 包 DSH 插件 + 阈值对齐校验）
                     └── generic-fn.mjs     （任意独立 JS 压缩算法，完全脱离 DSH）
```

---

## 离线自检（零 API Key / 零网络 / 零 DSH）

在消耗任何 API 额度前，可先零依赖跑通全部语法、`doctor`/`init` 助手、隔离适配器、Metrics v2 断言与 `B01–B11` 全套测试：

```bash
npm run check            # 遍历检查全部 .mjs 文件语法
npm test                 # 运行全量离线单测与集成测试
npm run test:full-suite  # 运行 B01-B11 清单、自定义算法活链路 mock、4 臂报告与只读回放集成测试
```

---

## 上手分层：Core（1 分钟开跑）vs Extensions（扩展环境）

### 1. Core（1 分钟开跑，纯 Node.js + API，无需 Docker / Python）

**包含题库（`--profile core`）**：`P0`（合成冒烟校准）、`B01`（LongMemEval）、`B02`（Complex-IF）、`B03`（Compact-Bench）、`B04`（多阶段代码审计）、`B11`（BrowseComp-Plus）。

- **前置依赖**：仅需 Node.js `>= 20.0.0` 与任意 OpenAI 兼容 API Key。
- **默认测试臂（`uncompressed`, `dsh-basic`, `sliding-window`）**：[`config.example.json`](./config.example.json) 与 [`config.arena.example.json`](./config.arena.example.json) 均默认包含 `uncompressed` 与 `dsh-basic`，确保每个竞品都同时对比裸跑上限与 DSH 原生基线。
- **DSH 宿主模块探测（运行 `dsh-basic` / `dsh-plugin` 时使用）**：自动探测本机默认安装的 DeepSeek Harness；若装在自定义路径，可通过 `--host-modules <node_modules目录>` 或环境变量 `DSH_HOST_MODULES` / `DSH_TEST_NODE_MODULES` 指定。
- **纯算法无 DSH 模式（`--no-dsh`）**：如本机未装 DeepSeek Harness (`dsh`) 且只测 `generic-fn` 独立算法，传入 `--no-dsh` 即可（默认 `arms` 为 `uncompressed,sliding-window`，报告也会跳过 `vs dsh-basic` 对照表）。

先设置 API Key：

```bash
# macOS / Linux (Bash/Zsh)
export OPENAI_API_KEY="sk-..."
```

```powershell
# Windows (PowerShell)
$env:OPENAI_API_KEY="sk-..."
```

先用内置零下载 `P0` 冒烟确认链路正常，再跑 Core 套件：

```bash
# 0. 零下载快速冒烟测试（加 --no-dsh 无需本机安装 DSH；去掉 --no-dsh 则默认带上 dsh-basic）
node cli.mjs run \
  --base-url https://api.openai.com/v1 \
  --api-key-env OPENAI_API_KEY \
  --model gpt-4.1 \
  --profile smoke \
  --no-dsh

# 1. 离线查看题库状态、上游地址与 License
node cli.mjs prepare --list

# 2. 下载 Core 轻量级公开数据集到被 git 忽略的 .cache/ 目录
node cli.mjs prepare --benchmarks B01,B02,B03,B11

# 3. 使用默认配置跑 Core 套件（默认含 uncompressed, dsh-basic, sliding-window）
node cli.mjs run \
  --base-url https://api.openai.com/v1 \
  --api-key-env OPENAI_API_KEY \
  --model gpt-4.1 \
  --profile core \
  --reasoning-effort high \
  --concurrency 2
```

> **无单价 / 本地推理接口（纯 Token 模式）**：省略 `--price-input` / `--price-output` 时，将自动跳过美元计费，同时完整采集 token 消耗、KV 缓存命中率曲线（`CompSelf%` / `R1%` / `R2-R6%`）与压缩倍率 `R`。若模型不支持 `reasoning_effort`，可传 `--reasoning-effort none`（wire 代理遇到 HTTP 400 不支持也会自动剥离并重试）。

### 2. Extensions（可选扩展 — 需 Docker / Python）

- **Docker 真实编码套件（`B05–B08`）**：
  - `B05` Terminal-Bench、`B06` SWE-bench Verified、`B07` Multi-SWE-bench (Mini)、`B08` SWE-bench Pro。
  - 需本机 Docker 守护进程，可通过以下命令拉取数据集与精选镜像：
    ```bash
    node cli.mjs prepare --benchmarks B05,B06,B07,B08 --pull-docker
    ```
- **Python Agent 沙盒环境（`B09–B10`）**：
  - **`B09` AppWorld**：
    ```bash
    python -m venv .cache/venvs/appworld
    .cache/venvs/appworld/bin/pip install appworld
    .cache/venvs/appworld/bin/appworld download data --root .cache/datasets/b09_appworld
    export APPWORLD_PYTHON="$(pwd)/.cache/venvs/appworld/bin/python"
    export APPWORLD_ROOT="$(pwd)/.cache/datasets/b09_appworld"
    # Windows PowerShell 示例: $env:APPWORLD_PYTHON="...\Scripts\python.exe"; $env:APPWORLD_ROOT="...\b09_appworld"
    ```
  - **`B10` tau2-bench**：
    ```bash
    python -m venv .cache/venvs/tau2
    .cache/venvs/tau2/bin/pip install git+https://github.com/sierra-research/tau2-bench.git
    git clone https://github.com/sierra-research/tau2-bench .cache/datasets/tau2-bench
    export TAU2_PYTHON="$(pwd)/.cache/venvs/tau2/bin/python"
    export TAU2_DATA_DIR="$(pwd)/.cache/datasets/tau2-bench/data"
    ```
  - 配好后运行 `node cli.mjs doctor`，确认 `B09` / `B10` 变为 `[OK]`。

### 复用已有本地数据集与 Python 虚拟环境（`--cache-dir`）

本仓库**严禁将任何第三方版权数据集提交进 Git**（`.cache/` 与 `.venv*/` 已列入 `.gitignore`）。如本机已有下载好的数据集或 Python venv，可通过 `--cache-dir` 直接复用：

```bash
node cli.mjs prepare --benchmarks B01,B02,B03,B11 --cache-dir /path/to/shared-cache
node cli.mjs run --config config.example.json --cache-dir /path/to/shared-cache
```

---

## 将本评测库挂载到你的插件/算法仓库

`agent-compaction-bench` 作为独立外部评测台设计，**无需把任何评测源码拷贝进你的插件或算法仓库**，推荐三种挂载方式：

### 方式 1：兄弟目录直调 / 全局 `npm link`（`acb` 命令）

把 `agent-compaction-bench` 放在你的项目旁边（或做一次 `npm link` 暴露 `acb` 命令）：

```bash
# 在 agent-compaction-bench 目录下执行一次即可
npm link
```

随后直接在你的插件仓库根目录（例如 `my-compaction-plugin/`）运行：

```bash
# 一键生成针对当前目录的 bench.config.json
acb init --type dsh-plugin --entry .

# 直接挂载当前目录测 P0 冒烟（`.` 会自动解析为目录名 `my-compaction-plugin`）
acb run --model gpt-4.1 --profile smoke --arms uncompressed,dsh-basic,dsh-plugin:.

# 或者不装全局命令，直接用相对路径调用 cli.mjs：
node ../agent-compaction-bench/cli.mjs run --config ./bench.config.json --profile core
```

### 方式 2：作为 `devDependencies` + 写入 `package.json` 脚本

在你的插件或算法仓库的 `package.json` 中引入 `agent-compaction-bench`（Git 地址、npm 包或本地 `"file:../agent-compaction-bench"`），在仓库根目录只放一份轻量的 `bench.config.json`（里面 `"entry": "."`），并把 `.cache/` 与 `runs/` 加入 `.gitignore`：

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

### 方式 3：Git Submodule（适合 CI / 论文附录固定版本复现）

```bash
git submodule add <agent-compaction-bench-repo-url> benchmarks/harness
node benchmarks/harness/cli.mjs run --config ./bench.config.json --profile core
```

### 相对路径解析约定

- 在 `--config <file>` 配置文件中，相对 `entry`（如 `"."`、`"./src/compactor.mjs"`、`"../worktrees/my-plugin-v1"`）一律按**配置文件所在目录**解析，臂名称取你声明的 `id`。
- 在命令行简写中（如 `--arms dsh-plugin:.` 或 `--arms generic-fn:./compactor.mjs`），相对路径按当前工作目录解析，并自动以解析后的目录名或文件名作为臂 `id`。

---

## 评测你自己的 DSH 插件（`dsh-plugin`）

通过 `adapters/dsh-plugin.mjs`，你可以直接把任意本地插件目录（或不同 Git worktree 版本）、`.js`/`.mjs` 入口文件或 npm 包挂载到评测台，与 `uncompressed`、`dsh-basic` 在完全隔离的子进程（独立 `DSH_HOME`、`archiveDir`、wire 代理端口）和强制阈值对齐校验（`assertThresholdAlignment`）下公平对比。

- **入口自动探测顺序**：`exports['./engine']` → `exports['./dsh']` → `exports['.']` → `main` → 常见入口文件（`lib/engine-entry.js`、`lib/index.js`、`dist/index.js`、`index.js`），也可在配置中用 `subpath` / `exportName` 显式指定。
- **兼容插件形态**：标准 `apply(ctx, config)` 注册 `ctx.provide('compaction', engine)` 的服务型插件（最小示例见 [`adapters/examples/minimal-dsh-plugin.mjs`](./adapters/examples/minimal-dsh-plugin.mjs)），**或**通过 `ctx.tools.register(...)` / wire 拦截实现压缩的插件（可在 `config` 中配置 `"wireIntercept": true`；若插件完全不依赖 DSH 宿主包，可再设 `"standaloneHost": true`）。

### 方式 A：CLI 一行命令直接开测

```bash
node cli.mjs run \
  --model gpt-4.1 \
  --profile smoke \
  --arms uncompressed,dsh-basic,dsh-plugin:../my-dsh-plugin
```

（若 DSH 安装在非默认目录，加传 `--host-modules /path/to/dsh/node_modules` 即可。）

### 方式 B：用配置文件传插件参数、指定子入口或多版本同场 A/B

可通过 `node cli.mjs init --type dsh-plugin --entry ../my-dsh-plugin` 一键生成，或手动保存为 `my-plugin.json`：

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

运行评测：

```bash
node cli.mjs run --config my-plugin.json --profile core
```

---

## 脱离 DSH 评测自定义压缩算法（`generic-fn`）

只需编写一个导出 `compact`（或用 `exportName` 指定导出名）的 ESM 模块（可用 `node cli.mjs init --type generic-fn --no-dsh` 一键生成 `my-compactor.mjs` 模板）：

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
  // 返回压缩后的 messages（注意保持 assistant(tool-call) / toolResult 配对完整）
  // 如需向模型暴露历史回查等新工具，可返回 extraTools: [{ name, description, parameters, execute }]
  return { messages: compactedMessages, extraTools: [] };
}
```

### 输入 `messages` 的数据结构示例（必看）

传入 `compact()` 的 `messages` 是**块结构会话消息**（注意不是纯 OpenAI 字符串 / `role: "tool"` / `tool_calls` 扁平格式）：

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

> 切勿把 `assistant`（含 `tool-call` 块）和紧随其后的 `toolResult` 拆散（不能在裁剪后把 `toolResult` 孤立留在开头），且务必保留开头的 `system` 消息。

### 方式 A：纯算法无 DSH 模式（加 `--no-dsh`）

本机完全无需安装 DSH：

```bash
node cli.mjs run \
  --model gpt-4.1 \
  --profile smoke \
  --no-dsh \
  --arms uncompressed,generic-fn:./my-compactor.mjs
```

### 方式 B：直接与 `dsh-basic` 正面对比

不加 `--no-dsh` 并把 `dsh-basic` 放进 `--arms`，报告第 4 节会自动输出你的算法相对 `dsh-basic` 的 Bench/Task 胜负平（W-T-L）及五维差值：

```bash
node cli.mjs run \
  --model gpt-4.1 \
  --profile core \
  --arms uncompressed,dsh-basic,generic-fn:./my-compactor.mjs
```

### 方式 C：在配置文件里做超参对比 / 多版本打榜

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

内置参考实现见 [`adapters/examples/sliding-window.mjs`](./adapters/examples/sliding-window.mjs)。

---

## 多方横评（N-way Arena）：同题号同种子公平打榜

使用 [`config.arena.example.json`](./config.arena.example.json) 可在完全相同的题目集合与随机种子下，同时挂载 `uncompressed`、`dsh-basic`、多版本/多 worktree 插件（`plugin-a@v1`、`plugin-a@v2`、`plugin-a-memory`）、wire 拦截类插件（`plugin-b-wire`）以及脱离 DSH 的 `sliding-window`：

```bash
cp config.arena.example.json my-arena.json
# 按需把 my-arena.json 里各插件的 `entry` 改成你本机实际目录或包名
node cli.mjs run --config my-arena.json --profile core --sampling random --seed 2026 --limit 5
```

也可通过 `--arms` 从 Arena 配置中按 `id` 筛选部分竞品对比：

```bash
node cli.mjs run --config my-arena.json --arms uncompressed,dsh-basic,plugin-a@v2,plugin-b-wire,sliding-window
```

### 阈值对齐防误测校验

在发起任何 LLM 请求前，`dsh-basic`、`dsh-plugin` 与 `generic-fn` 都会统一计算对齐预算（`computeAlignedBudget`）并执行 `assertThresholdAlignment` 校验，确保各家插件的实际触发阈值与基线对齐（偏差 <= 5%），直接拦截 `window == headroom` 导致的预算归零误测。

---

## 运行 `B01–B11` 全量基准测试（`--profile b01-b11` / `--profile full`）

内置两档全量配置：
- `--profile b01-b11`：完整运行 `B01–B11` 全部 11 个基准题库。
- `--profile full`：`P0` 冒烟校准 + `B01–B11`（全部 12 个题库）。

```bash
# 1. 下载 B01-B11 数据集并拉取 Docker 题库镜像（需 Docker；B09/B10 需按前文配置 Python venv）
node cli.mjs prepare --benchmarks B01,B02,B03,B05,B06,B07,B08,B11 --pull-docker

# 2. 启动 B01-B11 全量评测（可搭配 --sampling random --limit N 控制预算与抽样题数）
node cli.mjs run \
  --config my-arena.json \
  --profile b01-b11 \
  --concurrency 2 \
  --budget-usd 50

# 3. 离线验证 B01-B11 全量调度清单、自定义算法运行与 4 臂报告链路
npm run test:full-suite
```

---

## 产物目录与报告速读

每次运行都会在 `runs/run-<timestamp>/`（已加入 `.gitignore`）生成一套完整可审计产物：

```text
runs/run-2026-11-30T12-00-00Z/
├── report.md               # 可读性最好的 Markdown 总报告（优先看这个）
├── summary.json            # 机器可读的 Metrics v2 与排行榜全量 JSON
├── resolved-config.json    # 本次实际使用的臂、抽样 taskIds 与模型参数快照
├── billing-events.jsonl    # 文件锁保护的追加式 Token/费用流水账本
├── results/                # 按题库分文件的原始单题结果（B01.jsonl ...）
└── scratch/                # 各臂严格隔离的 DSH_HOME / archive / 诊断日志
```

### 30 秒看懂 `report.md`

1. **优先看第 3 节 `Arena Leaderboard & Pareto Analysis`（总榜与帕累托前沿）**：
   - `Mean Macro %` 与 `Mean Δ pp` 看相对裸跑的综合保真水平；`Mean R (×)` 看平均压缩倍率；`★ Frontier` 标记的是在「质量、压缩率、完成率」三维不被任何对手全面碾压的帕累托最优方案。
2. **接着看第 4 节 `Head-to-Head vs dsh-basic`（只要未传 `--no-dsh` 必出）**：
   - 看你的插件/算法相对 DSH 原生基线的 `Bench W-T-L`（按题库胜-平-负）、`Task W-T-L`（按单题胜-平-负），以及五维差值：`Δ Acc (pp)`、`Δ R (×)`、`Δ Comp (ms)`、`Δ Cache (pp)`、`Δ Cost / Steps (%)`。
3. **关键指标一句人话解释**：
   - **`CompSelf / R1 / R2-R6`**：分别是「压缩总结请求自己」的 KV 缓存命中率、「压缩刚结束第一轮恢复」的命中率（最体现前缀设计好坏），以及「压缩后第 2–6 轮」的稳态命中率。
   - **`Floor (0%)`**：连裸跑基线都得 `0%` 的难题（分母为 0 无法算百分比保持率），因此不参与 `Mean Macro %` 均值，而单独在下方列出 `0→1` 逆袭救活数。
   - **`[Low-Base]` (`<15%`)**：裸跑基线虽大于 0 但低于 `15%` 的低分母题库（例如 10% 涨到 20% 会显示 200% 虚高），因此在排行榜 `Mean Macro %` 与 `Mean Attempted Retention %` 中同步剔除，仅保留在绝对差值 `Mean Δ pp` 中。

### 离线只读回放（不改动源结果目录）

```bash
node cli.mjs report --results-dir path/to/results --out-dir runs/replay-out
```

---

## 上游基准数据集与开源协议

| ID | 基准名称 | 层级 | 上游来源 | License |
|---|---|---|---|---|
| `P0` | Smoke Calibration | 0 (Core) | 内置自包含生成器 | MIT |
| `B01` | LongMemEval | 1 (Core) | [xiaowu0162/longmemeval-cleaned](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned) | MIT |
| `B02` | ComplexIF / Multi-IF | 1 (Core) | [Tongyi-CCAI/Complex-IF](https://huggingface.co/datasets/Tongyi-CCAI/Complex-IF) | Apache-2.0 |
| `B03` | Compact-Bench | 1 (Core) | [caijanfeng/compact-bench](https://huggingface.co/datasets/caijanfeng/compact-bench) | Apache-2.0 |
| `B04` | CompactionBench (多阶段代码审计) | 1 (Core) | 内置多阶段代码审计生成器 | MIT |
| `B05` | Terminal-Bench | 2 (Ext) | [harbor-framework/terminal-bench](https://github.com/harbor-framework/terminal-bench) | Apache-2.0 |
| `B06` | SWE-bench Verified | 2 (Ext) | [princeton-nlp/SWE-bench_Verified](https://huggingface.co/datasets/princeton-nlp/SWE-bench_Verified) | MIT |
| `B07` | Multi-SWE-bench (Mini) | 2 (Ext) | [ByteDance-Seed/Multi-SWE-bench_mini](https://huggingface.co/datasets/ByteDance-Seed/Multi-SWE-bench_mini) | Apache-2.0 |
| `B08` | SWE-bench Pro | 2 (Ext) | [ScaleAI/SWE-bench_Pro](https://huggingface.co/datasets/ScaleAI/SWE-bench_Pro) | Apache-2.0 |
| `B09` | AppWorld | 3 (Ext) | [stonybrooknlp/appworld](https://github.com/stonybrooknlp/appworld) | Apache-2.0 |
| `B10` | tau2-bench | 3 (Ext) | [sierra-research/tau2-bench](https://github.com/sierra-research/tau2-bench) | MIT |
| `B11` | BrowseComp-Plus | 3 (Core) | [Tevatron/browsecomp-plus](https://huggingface.co/datasets/Tevatron/browsecomp-plus) | MIT |

## 开源协议

MIT — 详见 [`LICENSE`](./LICENSE)。
