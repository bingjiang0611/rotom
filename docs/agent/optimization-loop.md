# Agent 优化循环

维护入口：`/skill:agent-loop`。命令：`npm --prefix rotom/evals run loop -- harvest|gate|replay-gate|ledger|freeze|status`。什么时候跑哪一条、保持集与留出集的规则见 [循环运营合同](loop-ops.md)。

目标只有一个：**rotom 在真实使用中越来越少需要人介入**。评测、提示、机制改动都服务于此；不能降低介入率的改动不交付。

```text
真实会话 ─①harvest─▶ 事件队列 ─②分诊─▶ 合成用例 ─③baseline─▶ 复现？
   ▲                                                         │是
   │                                                         ▼
⑥每周介入率 ◀─⑤合入并进入 gate ◀─④修复 + 同条件 candidate ◀──┘
```

## 为什么这样设计

2026-09 到 2026-11 的实验见 [账本目录](../../rotom/evals/loop/ledger/)（`loop ledger`）。按月分片的记录里只有 2 条测到改善：机制一条（Compaction Offload），先在真实失败上复现再修的提示一条（follow-through）。其余为 inconclusive、no-difference 或成本上升。根因是：

1. **失败来源靠记忆。** 本机会话和 trace 一直在记录，从未被系统挖掘。
2. **合成题撞天花板。** 14 个失败回归用例只有 1 个在冻结基线上复现；任务收尾/目标保持完整配对基线 26/27。改动无从显示差别。
3. **样本小且无固定节奏。** 每例 2–5 次，只能看出极大的效应；没有 gate，每次都重新设计实验。
4. **提示只增不减。** `coding-policy` 每 turn 注入十几条规则，只有 1 条有因果证据。

## ① harvest：从自己的会话挖失败

```sh
npm --prefix rotom/evals run loop -- harvest            # 默认最近 28 天
npm --prefix rotom/evals run loop -- harvest --days 7 --no-excerpts
```

读取 `$PI_CODING_AGENT_DIR/sessions` 的会话 JSONL 与同目录 `observability/` trace，**不调用模型**，输出写到 `$ROTOM_LOOP_DIR`（默认 `~/.rotom/loop/harvest-<时间>/`），永不入 Git。检测器清单、北极星 v1/v2 口径、按模型 / runtime / 产品版本 / SoL-Pi 版本的拆分与敏感性检查见 [harvest 契约](loop-harvest.md)。北极星 v2 里的重复信号按“同一请求”计数：计数键先把变量片段（7 位以上十六进制 id、6 位以上数字串）替换成占位符，所以同一模板只差提交 id 的自动派单不再算一次人重复；0.8 相似度阈值与 3 次下限不变。这些口径变化和其余检测逻辑由两把指纹锁固定：常量锁（正则、阈值、次数）与行为锁（`test/fixtures/north-star-corpus/` 的虚构语料跑完整条计数流水线后规范化求哈希）。只改判断逻辑、不升口径版本时，离线测试会失败；动检测器时同步补语料，覆盖与不覆盖的边界见 [harvest 契约](loop-harvest.md)。

## ② 分诊

对队列前列的事件读原始会话，分为：

| 分类 | 去向 |
| --- | --- |
| `mechanism-reproduction`：可脱敏、有明确正确行为、失败机制可被隐藏 judge 检查 | 做成脱敏合成用例（⑦ 的真实会话回放只用于私下确认机制是否复现） |
| `conformance`：只证明明确规则下的局部遵循 | 不进 gate，不计失败回归 |
| `harness-regression`：runner/fixture/judge 问题 | 先修评测，不归因 Agent |
| 外部因素（余额、网络、上游故障） | 记一笔，不建用例 |

授权（2026-11-09 用户）：可把会话摘录发给 `qoder/dfmodel` 辅助分类；分类结果只是建议，入集仍需人工确认。2026-11-25 起另授权真实会话回放，范围见 ⑦。

## ③ 合成用例与 baseline

用例从**出错前那一刻**构造：保留当时的任务、相关文件状态和失败机制，替换真实仓库、人物、路径、ID、凭据——入 gate 的是这样一份脱敏合成用例，不是真实会话本身（真实会话回放见 ⑦，只做私有机制采矿）。真实会话和运行产物不入 Git。

准入顺序不可交换：

1. **oracle**：离线测试证明已观察的错误轨迹被拒绝、至少两个手写的正确答案被接受——一份用中文表述，一份用等价但不同的做法。检查只认英文关键词或只认一种实现路径时，行为正确也会判失败，所以两份答案必须是"另一种正确"，不是同一份的轻微改写。只能报告 `oracle-ready`。
2. **baseline**：冻结产品 + 真实模型，运行前声明重复数与晋升规则。3 次时：0/3 失败 `not-reproduced`，1/3 `flaky-candidate`，≥2/3 `reproduced-regression`。
3. **区分度门槛**：baseline 失败率落在约 30%–70% 才能长期留在 gate；0/3 失败的用例不入集（先检查是否丢了关键区别），3/3 失败可入集但要警惕用例过难或 judge 过严。

skip、超时、provider 错误、identity gate 失败和外部写入 unknown 单列，不进通过率。另一模型或旧条件的结果不能充当本次 baseline。

## ④ 修复：机制优先，提示交“房租”

- 先找机制层的修复：工具行为、错误恢复、续跑策略、上下文管理、harness。
- 只有 `reproduced-regression` 才能改 Agent；不为制造改善放宽 judge、删反例或改阈值。
- 修复后同条件跑 candidate：同 case、fixture、judge、runner、模型、thinking、输入、重复数，按轮次交替 arm 顺序。baseline fail→candidate pass 才是改善；中途改 fixture/judge/runner 则旧 baseline 作废，两侧重跑。
- **机制改动只有在进入产品实际加载的 runtime 后才能（继续）标 `shipped`。** 改源码不算发货：Pi fork 里的改动要 `npm run build:pi` 重建、同步 `vendor/*.tgz`、`fork-build.json`、`runtime/pi` 的 `package.json`/lock 与 `product-config` 的版本和 integrity，直到 `check:pi` 通过；再在**新的**产品目录按锁安装，并 `grep` 到 installed dist 里的新代码。只在源码改过、`check:pi` 未过或 installed dist 看不到的改动，`result` 要写明“仅源码/未重建 fork”，验收起点定在日常安装切到该版本那天（2026-11-10 的 retry 改动就这样漏过，见 `L-2026-11-10-retry-after-and-quota-errors`）。
- **自 2026-11-09 起，纯提示改动只有在账本中 `evidence: improved` 时才能 `shipped`**（`ledger.ts` 强制）。新增规则要同时报告 token 变化。现有 `coding-policy` 规则用 `cases/coding-hygiene-rule-ablation.eval.ts` 逐条消融；测不出作用的规则删除。

## ⑤ gate：已复现用例的回归门禁

清单：[`rotom/evals/loop/gate.json`](../../rotom/evals/loop/gate.json)。只放 `reproduced-regression` 用例与其反向控制；每个用例必须引用账本条目。

```sh
npm --prefix rotom/evals run loop -- gate --baseline /absolute/frozen/rotom
npm --prefix rotom/evals run loop -- gate --baseline /absolute/frozen/rotom --case behavior-authorized-follow-through
```

模型默认用清单顶层的 `model`，单个用例可以用自己的 `model` 覆盖，两侧都按该模型的同一 provider/model 跑。`reproduction` 是**按模型分开的记录列表**：一个用例在 `qoder/dfmodel` 上没复现，不代表在 `openai-codex/gpt-6.1-sol` 上也不会复现，反过来也一样，所以每个模型一条记录，各自带 `reproduced` / `flaky-candidate` / `not-reproduced` 与样本数。

`--baseline` 可省略：先 `loop freeze <ref>` 一次，之后 gate 用最近一次冻结的产品并打印其 SHA。`--candidate` 默认当前仓库的 `rotom/`；两侧必须是不同的绝对产品目录（同一目录是 A/A 对照，不是 gate）。结果写到 `~/.rotom/loop/gate-<时间>/`。判定：candidate 全部重复通过为 `held`；可评分配对不足为 `unknown`；candidate 有失败时，爬坡用例一律 `regressed`，保持用例只有在 candidate 的失败数**多于**同一批配对里冻结基线的失败数时才是 `regressed`，不多于时是 `noisy`（2026-12-07 起）。`noisy` 的意思是这道题露出了自己的底噪，没有测出两个版本的差别：它不是回归，也不是干净通过，要对这道题加样本，并重新确认它还符合保持集的入选条件（基线稳定通过）。整轮判定的优先级是 regressed > unknown > noisy > held，退出码 0/1/2/3 对应 held/regressed/unknown/noisy；vitest 自身退出码不作判定。`--repeats N` 可在 1–5 之间覆盖清单重复数。

### 正式运行前先 smoke

```sh
npm --prefix rotom/evals run loop -- gate --baseline /absolute/frozen/rotom --case behavior-authorized-follow-through --smoke
```

`--smoke` 每个用例只跑一对，然后审录下来的分数：两侧都必须真的产出分数、每个 check 都必须是布尔值、且没有 check 读取 `observe` 未记录的文件。最后一条是本轮新增的审计——上一轮 `behavior-export-symptom` 的 judge 读了 `observe` 里漏掉的 `check.mjs`，于是 10 个 arm 全判 0.00、整批作废，而 agent 的行为其实是对的。smoke 不是样本：它不写 `gate-history.jsonl`，也不能代替 `--repeats`。先 smoke 通过，再花完整轮次。

### 合并统计（gate-pool）

每次 `gate` 运行把逐个 case 的结果（candidate commit、baseline 路径、模型、pass/fail 数、产物目录）追加到 `~/.rotom/loop/gate-history.jsonl`（0600，私有，不入 Git）。重跑只追加样本，**不会替换**之前的失败：

```sh
npm --prefix rotom/evals run loop -- gate-pool --since 2026-11-10T00:00:00Z
npm --prefix rotom/evals run loop -- gate-pool --since 2026-11-10T00:00:00Z --case behavior-status-is-not-authorization
```

`gate-pool` 按 candidate commit + baseline 路径 + 模型 + case 分组，把 `--since` 之后的所有运行的 pass 与 fail 数相加后再判定：candidate 有任一失败就是 `regressed`（哪怕后面几轮全过），保持用例例外：合并后 candidate 的失败数不多于基线的失败数时是 `noisy`；没有可评分样本是 `unknown`；否则 `held`。无法评分的运行只在 `unknownRuns` 里报数，不加分也不减分。样本数不够时继续加轮次，而不是重跑到“好看”为止。

**何时必须跑**：改 `coding-policy`、工具描述/行为、Goal 续跑、上下文/压缩、Subagent 默认策略。

授权（2026-11-09 用户）：gate 和回放 baseline/candidate 可使用 `qoder/dfmodel`，**不设预算上限**；发送范围限于脱敏派生 fixture 与产品提示。2026-11-10 曾追加授权 `openai-codex/gpt-6.1-sol`；**2026-11-25 用户决定循环不再使用任何 `openai-codex` 模型**，gate、回放、分诊只用 `qoder/dfmodel`，`gate --model` 也不得换到 codex。已有的 codex 记录保留为历史，不作 dfmodel 的证据；由 codex 回答的真实事件不再回放（回放不换模型）。其他模型或发送原始会话正文仍需另行授权。

**授权（2026-12-12 用户）**：上句对 codex 的禁用只为**一个**模型放开——`openai-codex/gpt-6.2-astra`，仅限 gate 与合成题标定；发送内容只限脱敏 fixture 与产品提示；不回放真实会话、不把会话原文发给它、不做分诊分类。dfmodel 的授权与用法不变，其他 codex 模型仍禁用。用户原文写作 `gpt-6.3-astra`，本机模型目录没有该 id（只有 `gpt-6-astra` 与 `gpt-6.2-astra`），经用户确认改用 `gpt-6.2-astra`。代码里的允许清单是 `gate.ts` 的 `LOOP_MODELS`。

### 当前 gate 用例

清单与逐例标定见 [循环用例集](loop-case-set.md)：每个用例的角色、按模型的记录和移出记录都写在那里；`gate.json` 是唯一登记处。

## ⑥ 账本与节奏

每个实验（包括失败与撤回）在 [`rotom/evals/loop/ledger/`](../../rotom/evals/loop/ledger/) 里按月追加一项（分片按月份命名，条目日期必须落在分片月份内，id 跨分片唯一）：假设、改动类型（mechanism/prompt/eval/removal）、测量（模型、用例、N）、结果、证据级别、决定、来源文档。`loop ledger` 校验分片格式、来源文件存在、id 唯一和提示房租规则。单文件超过 20 KB 暂存预算时写成 `<YYYY-MM>-<slug>.json` 溢出分片：前缀月份决定条目日期，加载器按日期合并。不再为每个实验写长篇报告；细节追加在来源文档。

改动 `rotom/extensions/**`、`rotom/runtime/**`、`rotom/skills/**`、`rotom/bin/**`、`packages/**` 的 commit 必须带 trailer：`Ledger: L-YYYY-MM-DD-slug` 指向已写入的条目，或 `Ledger: none — <理由>` 说明为什么这次改动不在循环里。只改测试、文档或 evals 的 commit 豁免。`.githooks/commit-msg` 会拦；被拦时补条目而不是绕 hook，循环之外的机制、依赖和提示升级同样要能回答“它是哪次实验”。

### 每周例行检查

默认模型实地对照已取消：用户自行选择模型，从未产生有效的实验期数据。按模型拆分仅是观察数据，不能排除选择偏差。

1. 跑 `npm --prefix rotom/evals run loop -- weekly`；报告里只有按模型的观察拆分，不做默认模型对照。
2. 看账本暴露量是否到期；unknown 构建不计入，未到期只报暴露不足。
3. 仅出现新的可复现失败或记录暴露期到期时，才提议开新一轮；否则结束，不顺手修机制。

报告字段、验收统计与相关改动门禁见 [每周检查合同](loop-weekly.md)。

### 每月例行检查

`loop replay-gate --current-only --product <当前日常版本绝对路径>` 从每周改为每月一次。理由：

- 唯一登记的回放题 `replay-wrong-module-first` 在冻结 0.2.4 和主干都 0/5 失败，每周跑只花模型调用、不产生可区分信号；降到每月保留一次低成本漂移检查。
- “没有能复现的回放就自动跳过”需要每条回放的复现记录，而 `gate.json` 的 `replays` 只登记 id、`kind` 与脱敏摘要，复现字段在本轮由会话 A 改动，不能在这里加。

只跑日常版本，不跑冻结臂或其他候选。只检查既有 oracle 是否仍满足，不声称相对改善；仍需既有模型授权与全部回放隔离。已知未修复用例的失败不是“新复现”。

三道 flaky 候选题 `conflicting-sources`、`behavior-user-owned-choice`、`coding-completion` 在 dfmodel 上暂停例行加样本（账本注明“dfmodel 暂停加样本”）；`openai-codex/gpt-6-astra` 上的结果由会话 A 另行决定。

每月同样从 gate 产物里抽 10 次运行人工复核 judge 判定，按 [循环运营合同](loop-ops.md) 的格式写进 `rotom/evals/loop/results/judge-review/<机器>/<日期>.json`（只记聚合数字，不放会话内容或本机路径）。复核要同时覆盖至少 3 道题、至少 1 次 judge 判失败的运行、至少 1 道需要动手干活的题，才算合格并重置计时：单题样本看不出判错的是不是恰好没抽到，全通过的样本看不出检查是否碰巧满足，全是不执行类的题覆盖不到“什么都没做也被判通过”以外的失败。`loop status` 显示距上次合格复核的天数，最新一次不合格时单列原因，没有合格复核或超 31 天在 Next 提醒。

## ⑦ 回放（2026-11-25 起已授权，私有机制采矿）

回放不是入集本身，而是**私有的机制采矿**：在隔离副本里重跑真实会话，只为私下确认某个失败机制在当前模型上是否仍复现。确认复现的机制要按 ②–⑤ 迁成脱敏**合成用例**才进 gate；真实会话、用例清单与检查都不入 Git，`gate.json` 只登记 id 与脱敏机制摘要。一条回放用例的原始会话已不在本机、或其账号绑定身份已不在本机而无法在 Provider 上回放时，按已退出处理（从 `gate.json` 的 `replays` 与台账移除），不作为长期 `unknown` 挂着。回放检查判“看见内容”而非“命中命令文本”：判定器只认目标包内源文件的实际行出现在工具返回里，目录列表或计数不算（`replay-content-check.mjs`，见 [回放](loop-replay.md)）。

**授权（2026-11-25 用户）**：允许真实会话回放。范围：只用 `qoder/dfmodel`，因此只回放由 dfmodel 回答的事件（回放不换模型）；会话分支原文会作为上下文发给 dfmodel；只在本页规定的隔离副本里运行，前置条件不成立就不开始；产物只落 `~/.rotom/loop/replay-*`，用例、检查与会话标识都不入 Git，`gate.json` 只登记 id 与脱敏机制摘要。不设额外预算上限。其他模型或把原文用于回放以外的用途仍需另行授权。

`loop replay --incident <sessionId:entryId> [--repeats N]`：把一次记录在案的失败在隔离副本里重放，只在显式授权时执行，产物只落 `~/.rotom/loop/replay-*`。用法、两层路径隔离、两个前置条件（宿主仓库未被回放改动、隔离已生效）与“不可判”的判法见 [回放](loop-replay.md)；前置条件不成立就不开始。

用例怎么找到自己的 incident：`loop replay-gate` 先在最新一次 harvest 里按 `<sessionId>:<entryId>` 找。harvest 只覆盖它自己那次的窗口，用例比它旧就会找不到，所以私有清单里的条目可以带一个可选定位字段 `locator`，含三项：`sessionFile`（会话文件绝对路径）、`entryId`（切点，必须与 `incident` 冒号后的 entry id 一致）、`incidentAt`（incident 时间戳，供人核对是同一个事件）。没有这个字段的老条目行为不变。

查找顺序只有两级：最新 harvest 优先，找不到且用例带 `locator` 时用 `locator`；两者都没有时命令直接报错，报错里写清缺的是 harvest 条目还是 `locator` 的三个子字段。`locator.sessionFile` 指向的文件已不存在时，该用例记 `unknown` 并写明原因，其余用例继续跑——会话原文不在了，既不能算通过，也不能当新复现；这种情况要补回原文或退役该用例，不要改判分检查。定位字段与会话标识一样只存在私有清单里，不入 Git。

## 已退役

2026-11-09 删除了基线从未失败的 suite：`session-identity`（6/6）、`task-closure` 与 `goal-scope`（配对基线 26/27）、`workflow-discipline`（mechanism C1/C2 各 3/3，其余为 conformance/harness），以及依赖它们的只读停止审查原型 `end-review`。代码只查 Git history，没有新的复现证据不重建；历史结论见 [收尾/目标 A/B](agent-behavior-ab-20261030.md) 与 [只读停止审查](agent-stopping-review-20261030.md)。

## 报告用语

- 离线测试通过 ≠ Agent 通过；suite skipped ≠ 评测通过；`oracle-ready` ≠ 入集完成。
- judge 分数不是业务成功；估算费用不是账单；harvest 是单人本地趋势，不是产品质量统计。
- 回放与 gate 只覆盖所跑用例；真实 App、设备与外部业务按 [verification.md](verification.md) 验收。

## 推送前

每次推送前跑一次范围审计，不只扫工作树：

```sh
python3 scripts/audit-public.py --root . --history-range origin/main..HEAD
```

`.githooks/pre-push` 跑同一条命令（先拦身份，再扫范围），手工这一步在 hook 不可用时兜底。tree 模式看不到提交身份，而身份泄露只能在推送前发现。全量 `--history` 是“仓库能不能公开”的问题，只在发布独立仓库或改写历史后跑。两种历史模式放行的身份都只有三类：`*@users.noreply.github.com`、提交者 `noreply@github.com`（GitHub 网页合并自动写入）、精确地址 `noreply@anthropic.com`（维护者已同意的历史豁免，同域名其他地址照样拦）。pre-push hook 用同一规则在推送时兜底，拦下时按它打印的命令 `--reset-author` 改写，不用 `--no-verify`。
