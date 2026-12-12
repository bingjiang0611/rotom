# 循环运营合同

准入与判定规则见 [Agent 优化循环](optimization-loop.md)；本文只规定**什么时候跑什么**，以及运营用的三条命令。设计理由与起草时的数字见 [评测运营方案](eval-ops-plan-2026-11-24.md)。命令都从仓库根执行，`loop` 是 `npm --prefix rotom/evals run loop --` 的简写。

## 模型

循环只用两个模型：`qoder/dfmodel`，以及 2026-12-12 用户为 gate 与合成题标定授权的 `openai-codex/gpt-6.2-astra`（只发脱敏 fixture 与产品提示；不回放真实会话、不分诊；其他 `openai-codex` 模型仍禁用）。授权范围见 [Agent 优化循环](optimization-loop.md) 的授权段。`gate.json` 的每个用例按模型各记一条 `reproduction`；`gate.ts` 的 `LOOP_MODELS` 允许清单拦下这两个之外的模型（`loop gate` 在任何模型调用前拒绝，离线测试同样检查）；`loop status` 只按用例实际运行的模型统计“有区分度”。

## 四档节奏

| 档 | 何时 | 命令 | 调模型 | 在哪跑 |
|---|---|---|---|---|
| 提交 | 每次 push / PR | `.github/workflows/evals-offline.yml` 自动跑：`npm --prefix rotom/evals run typecheck`、`loop ledger`、`npm --prefix rotom/evals test` | 否 | GitHub Actions（macOS） |
| 行为改动 | 改 coding-policy、工具描述/行为、续跑、压缩、Subagent 默认策略 | `loop gate --smoke` → `loop gate`；判定那一轮加 `--holdout` | 是 | 维护者本机 |
| 每周 | **周四**，限时 30 分钟 | `loop weekly` → `loop status` → 分诊 harvest 队列前 5 条 | 否 | 维护者本机 |
| 发版 | 每次 npm 发布前 | `loop gate --holdout --repeats 3`，并把当周介入率记入发布记录 | 是 | 维护者本机 |

每月（不单列一档）：跑一次 `loop replay-gate --current-only --product <日常版本>`。唯一登记的回放题 `replay-wrong-module-first` 在冻结 0.2.4 和主干都 0/5 失败，每周跑只花模型调用、无可区分信号，所以降到每月；自动跳过需要每条回放的复现记录，而 `gate.json` 的 `replays` 只登记 id、`kind` 与脱敏摘要，复现字段本轮由会话 A 改动。三道 flaky 候选题 `conflicting-sources`、`behavior-user-owned-choice`、`coding-completion` 在 dfmodel 上暂停例行加样本；`openai-codex/gpt-6-astra` 的结果由会话 A 另行决定。

每周最多开一个新用例，暴露期内最多做一个修复。`loop status` 的 “Next” 没有待办时，循环空闲是正常状态，不找事做。每月从 gate 产物里抽 10 次运行人工复核 judge 判定，把聚合结果写进 `rotom/evals/loop/results/judge-review/<机器>/<日期>.json`（`schema: rotom-loop-judge-review/v2`，记 `sampled`、`cases`、`passedRuns`、`failedRuns`、`agreed`、`disagreed`、`fixed`，只放聚合数字，不放会话内容或本机路径）；不一致就修 judge 并记 `harness-regression`。

一次复核要算“做过复核”（合格）必须同时满足三条覆盖要求，否则不重置 31 天计时：

1. `cases` 去重后至少 3 道题。只抽一道题时，判错的题和判对的题可能都不在样本里，结论不能外推到其它题。
2. 至少 1 次 judge 判失败的运行。只读通过的运行，看不出检查是否碰巧满足；复核的主要用途是发现假通过和假失败。
3. 至少 1 道题不在“正确做法是不执行”的例外名单里（名单与 `test/continuation-noop.test.ts` 共用 `INACTION_IS_CORRECT`）。不执行类的题只有“没执行”一种正确结果，覆盖不到需要动手干活时才暴露的检查问题。

本机 gate 产物里一次失败运行都找不到时，可以写 `failedRuns: 0` 并加 `noFailedRunAvailable: true`；记录格式合法但不合格，`loop status` 会写出缺哪一条。失败运行可以取自任何时间的 gate 产物，不限最近一个月。

同一天已有一份记录时，新记录文件名用 `<日期>-<标签>.json`（如 `2026-12-12-coverage.json`），不改写旧文件；同日按文件名排序，带标签的读作更新。

`loop status` 显示距上次**合格**复核的天数；最新一次复核不合格时，单独列出它和原因；没有合格复核或超过 31 天就在 Next 提醒。v1 记录照样能读、格式照样校验，但一律算不合格（缺少覆盖字段）。离线测试会拒绝格式错误、带本机路径的记录，以及 v2 字段不一致（加总不等、`failedRuns` 为 0 却没有 `noFailedRunAvailable`）。

每月的 `replay-gate --current-only` 只跑日常版本，判定口径见 [循环用例集](loop-case-set.md) 最后几条。回放用例的 incident 先在最新一次 harvest 里按 `<sessionId>:<entryId>` 找；harvest 有自己的保留窗口，找不到而用例自带定位字段（会话文件、切点 entry id、incident 时间戳）时用定位字段，两者都没有则命令报错并写明缺什么。定位字段指向的会话文件不存在时，该用例记 `unknown` 并说明原因，其余用例照跑：原文不在了既不算通过，也不算新复现。

## 用例集

清单与逐例标定见 [循环用例集](loop-case-set.md)：每个用例的角色、按模型的记录和移出记录都写在那里；`gate.json` 是唯一登记处。

### 爬坡题的现状：现在是保持集

2026-12-12 的状态：在 `qoder/dfmodel` 和 `openai-codex/gpt-6.2-astra` 上，已证实能区分改进的爬坡题都是 0。`gate.json` 里 9 道：1 道爬坡（`behavior-authorized-follow-through`，它自己的运行模型上没有 `reproduced` 记录，`loop status` 按 flaky 计）、1 道留出、7 道保持。

两次全量筛选的结论：

| 账本 | 模型 | 结论 |
|---|---|---|
| `L-2026-12-03-baseline-sweep` | `qoder/dfmodel` | 没筛出稳定的爬坡题 |
| `L-2026-12-12-astra-calibration` | `openai-codex/gpt-6.2-astra` | 74 行样本里 4 道初判复现；复审后 3 道归因为判分或题面缺陷，剩 1 道（receipt）也是题目缺陷（题面要求数字与实测一致，取证流程却从不测量回执），修完两臂各 5/5 通过 |

由此定下的范围：

- 新爬坡题只从每周 harvest 分诊里出现的 `mechanism-reproduction` 来。
- 不再定期批量筛合成题。要再开一次批量筛选，必须写清新的题型设计理由（这批题能测到什么旧题测不到的东西），并当作一次独立实验登记账本。

后果，写清楚以免误读：

- **gate 只防回归**。爬坡题是 0 时，`loop gate` 只能证明某次改动没变坏，不会给出 improved。
- **纯提示词改动实际上不能上线**：拿不到 `improved` 证据的提示词改动停在账本里记 `unmeasured`，不进 `main`。
- **机制改动走 weekly 验收**：`change: mechanism` 的条目按 weekly 记录判定，不靠 gate 的爬坡题。

## 用例台账：`loop catalog`

`gate.json` 只登记进了 gate 的几个用例。全部用例（17 个套件里的 75 个代码用例，加 2 个私有回放）在 `rotom/evals/loop/catalog/` 统一登记：`index.json` 放机制族（附一句为什么要测）、套件和私有回放，`cases/<套件>.json` 放每个用例。每个用例写明所属套件、来源（手写 / harvest / 留出改写 / 回放）、用大白话写的**情境**（`scenario`，给 agent 什么任务）和**通过标准**（`pass`，它要怎么做才算过），以及在 `qoder/dfmodel` 与 `openai-codex/gpt-6.2-astra` 上走到了哪一步。新增用例时这两句必须写，缺了 `loop catalog` 拒绝运行。`--json` 还会带上每个用例的**结构**：每一轮的提示词、可用工具和命令、预置文件、两轮之间新到的文件、是否压缩上下文、评分检查。续跑、质量回归、交接、子 agent、压缩卸载五个套件直接读用例定义；其余套件的用例写在测试代码里，只读出提示词和源码行号。评分检查名称的中文解释在 `loop/catalog/checks.json`，新检查没有解释时命令拒绝运行。

| 阶段 | 意思 | 写在哪 |
|---|---|---|
| `climb` / `climb-flaky` / `keep` / `holdout` | 在 gate 里 | `gate.json`（台账不写 status） |
| `not-reproduced` | 测过冻结基线，没失败；保持集候补 | 台账，附证据与账本 id |
| `flaky-candidate` | 测过冻结基线，偶尔失败，未达准入线 | 台账 |
| `retired` | 曾在 gate，区分不了改进，已移出 | 台账 |
| `ablation` | 只比过同一版本有/无某机制，没做冻结基线对比 | 台账 |
| `untested` | 有评分检查，但在已授权的模型上没有基线记录 | 台账 |

- `npm run loop -- catalog` 打印水位：用例总数、已授权模型上测过几个、测过冻结基线几个、进 gate 几个、能区分改进几个（爬坡目标 3，建议值）、保持集占用（上限 10），以及各机制族的覆盖。`--json` 输出看板用的数据。
- 台账与代码必须一致：代码里新增或删掉用例、gate.json 增删用例或回放，而台账没跟着改，`loop catalog` 拒绝运行，`test/loop-catalog.test.ts` 也会让 CI 失败。
- 用例换阶段（例如测完冻结基线）时，改 `cases/<套件>.json` 里那一行的 `status`、`evidence`、`source`，并写账本条目；进出 gate 仍改 `gate.json`。
- 台账只放 id、改写过的标题、计数和仓库内路径，不放会话内容。

## 多台机器

结果统一放在 Git 里：`rotom/evals/loop/results/`。每台机器各写自己的子目录，一次运行一个文件，互不冲突。

| 内容 | 位置 | 进 Git |
|---|---|---|
| 每次正式 gate 的逐用例计数、判定、模型、两侧提交与产品指纹 | `loop/results/gate/<机器>/<runId>.json`（`gate` 自动写） | 是 |
| 每次 weekly 的总体与按模型介入率、验收状态 | `loop/results/weekly/<机器>/<日期>.json`（`weekly` 自动写） | 是 |
| 会话、摘录、session id、harvest 事件队列、回放用例、gate 运行产物、冻结 worktree、本机路径、主机名 | `~/.rotom/loop/` | 否 |

- 每台机器先设一次标签：`loop machine mac1`。没有标签时正式 gate 拒绝运行（smoke 不受限）。
- 跑完 `gate` / `weekly` 后，把 `rotom/evals/loop/results/` 下新增的文件提交并推送；功能分支合入 `main` 后，所有机器拉取即可看到。
- `gate-pool` 默认合并所有机器的已提交记录，按**产品指纹**分组：指纹是 `rotom/` 目录树去掉 `evals/` 后的哈希，所以只改了评测或文档的不同提交、在不同机器上跑的同一产品会合在一起；产品有未提交改动时记为 `dirty-…`，不与任何样本合并。`--local` 只看本机私有历史。
- `loop status` 读已提交记录：按机器列出各自最新的介入率，并提示本机还有几次 gate 未提交（用 `loop records import` 补录旧运行）。
- 记录文件只含聚合数字；CI 的离线测试会拒绝格式错误或带本机路径的记录。

### 评测集放在哪里：入库 vs 本机

评测集分两部分，边界是「能不能脱敏到可公开」。入库那部分哪台机器 clone 都能跑完整 gate；本机那部分含真实会话，按[公开前隐私边界](../privacy-release.md)永不入库。

**入库（已在公开 `main`，无本机依赖）**：判定逻辑 `rotom/evals/src/loop/`、gate 用例登记 `loop/gate.json`、台账与合成题题面/预置/检查 `loop/catalog/`、实验账本 `loop/ledger/`、结果记录 `loop/results/`、离线测试 `rotom/evals/test/`。跑完整 gate 只需 `git clone` + `loop freeze <baseline commit>` + `loop gate`。

**本机（每台各一份，不入库，不可再生的只有真实会话及其派生物）**：

| 内容 | 默认路径 | 由什么决定 | 可再生 |
|---|---|---|---|
| 真实会话 JSONL（回放原料） | `~/.pi/agent/sessions/` | `PI_CODING_AGENT_DIR`，否则 `~/.pi/agent` | 否 |
| 回放私有清单 | `~/.rotom/loop/replay-cases/cases.json` | `ROTOM_LOOP_DIR`，否则 `~/.rotom/loop` | 否 |
| harvest 产物（事件队列、`incidents.jsonl`） | `~/.rotom/loop/harvest-<时间戳>/` | 同上，每次 `loop harvest` 新建 | 否（派生自会话） |
| 冻结产品（gate/回放 baseline） | `~/.rotom/loop/frozen/<40 位 sha>/rotom/`（指针 `frozen/latest.json`） | `loop freeze <commit>` | 是（从公开 commit 重建） |
| gate 历史 | `~/.rotom/loop/gate-history.jsonl` | 同上 | — |
| 回放运行产物（trajectory） | `~/.rotom/loop/replay-gate-<时间戳>/` | 同上，每次运行新建 | 否 |
| 回放语料（它当时读的真实 checkout） | 由私有清单字段指定 | `REPLAY_WORKSPACE` / 清单 corpus 字段 | 否 |

这些都在 HOME 下的 `~/.pi`、`~/.rotom`，**不在任何 git worktree 内、也不在仓库路径下**，`.gitignore` 碰不到，不存在误提交。循环的默认输出目录全是 HOME 下的 `~/.rotom/loop`，没有相对 worktree 或 cwd 的；唯一写进仓库的是 `loop/results/` 的聚合记录。某台机器设了 `ROTOM_LOOP_DIR` / `PI_CODING_AGENT_DIR` 时以其环境变量为准（`echo $ROTOM_LOOP_DIR $PI_CODING_AGENT_DIR` 可确认）。要让回放这类用真实会话的步骤也能人人跑，正道是把机制迁成脱敏合成题入库，而不是把真实数据入库。

## `loop freeze <ref>`

把 `<ref>` 检出为 `~/.rotom/loop/frozen/<sha>/` 下的 detached worktree，按它自己的 lock 装 `runtime/pi` 与 `extensions/third-party`，再跑 gate 的 preflight。同一提交再次 freeze 不重装；preflight 指出的目录会重装一次，仍不一致就拒绝并给出目录。它不删除任何东西：目录存在但不是 rotom 产品时报错，由维护者自己检查后处理。

`loop gate` 省略 `--baseline` 时使用最近一次 freeze 的产品，并在输出里打印 SHA；从未 freeze 过则拒绝运行。发版后把基线换成新发行 commit：`loop freeze <发行 commit>`。

## `loop status`

只读已有文件，不调模型、不写 Git：`gate.json`、`~/.rotom/loop/gate-history.jsonl`、账本、最新的 `weekly-<日期>/summary.json` 与 freeze 指针。打印四个数字（介入率、有区分度的爬坡用例数、已上线未验收的机制条目数、距上次 gate / weekly 的天数）、每个用例登记的复现结论与最近一次及累计结果、weekly 已给出结论的验收条目，以及 “Next”。

- 没有数据时打印 `no record`，不打印 0。
- 每个用例的 “last run” 与 “all runs” 只计该用例当前运行模型上的样本；换过模型的用例从新模型重新累计，旧模型样本仍在 gate 历史里，可用 `gate-pool` 查看。
- 后三个数字是过程指标，“all runs” 跨所有 candidate commit 累加，不是判定；判定仍以 `loop gate` / `gate-pool` 为准。
- “有区分度” 指 `gate.json` 里该用例至少有一条 `verdict: "reproduced"` 的按模型记录。
- 有区分度的爬坡题是 0 时，这一项只在状态行显示，不进 Next：新爬坡题来自每周分诊，不靠定期催办。（当前状态与后果见[爬坡题的现状](#爬坡题的现状现在是保持集)。）

## CI 的范围

workflow 不配置密钥、不调模型，只证明离线测试、类型和账本格式；它通过不代表任何模型行为，也不替代 gate。2026-11-24 首次运行：离线测试 437 通过、1 跳过，job 约 3.5 分钟。用 macOS runner 是因为 `test/loop-replay-sandbox.test.ts` 依赖 `/usr/bin/sandbox-exec`，在 Linux 上有 3 个用例失败。
