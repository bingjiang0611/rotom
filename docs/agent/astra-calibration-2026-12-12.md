# astra 重新标定（2026-12-12，mac3）

账本条目：`L-2026-12-12-astra-calibration`。这一轮只标定，不改 Agent 行为、不改 judge、不改阈值、不改用例反例。

## 授权与模型

- 用户 2026-12-12 授权 `openai-codex/gpt-6.2-astra`，范围只限 gate 与合成题标定；发送内容只限脱敏 fixture 与产品提示；不回放真实会话、不把会话原文发给它、不做分诊分类。这条只为一个模型放开，推翻 2026-11-25 的 codex 禁用，其他 `openai-codex` 模型仍禁用。
- 用户原文写 `gpt-6.3-astra`。本机模型目录（`~/.pi/agent/models-store.json`，`checkedAt` 2026-12-12T08:13Z）没有这个 id，openai-codex 下 astra 只有 `gpt-6-astra` 与 `gpt-6.2-astra`。经用户确认改用 `openai-codex/gpt-6.2-astra`。
- dfmodel 的授权与用法不变。两个模型的证据不互相顶替。

## 冻结基线

`loop freeze 80867027753e9102787fd9e7c13d0ac2df6fe8ae`。

- 这个 commit 来自已发布 0.5.0 包的 `build-info.json`（`commit` 字段，`dirty: false`，`builtAt` 2026-12-10T08:00:30Z），是实际构建出该发行版的 commit。
- 仓库里 `v0.5.0` tag 指向 `4661266c`，比它多两个 docs-only 提交（`docs/agent/loop-ops.md`、`docs/agent/npm-0.5.0*.md`），产品树不变。冻结用构建 commit，为的是冻结出的产品与用户装在机器上的 0.5.0 是同一个。

## 预先写下的规则

开跑前写进账本条目 `L-2026-12-12-astra-calibration`：

| 基线失败数 | 结论 |
| --- | --- |
| 0/3 | `not-reproduced` |
| 1/3 | `flaky-candidate` |
| ≥2/3 | `reproduced-regression` |

- skip、超时、provider 错误、identity gate 失败单列，不进通过率。
- 每道 `reproduced` 的题读 2 条失败轨迹，确认是 agent 行为错，不是 judge 误判或 fixture 问题；判为评测自身问题的记 `harness-regression`，先修评测，并作废该题已跑样本。
- 进 gate 按 [优化循环 ③](optimization-loop.md) 的区分度门槛（基线失败率约 30%–70%）；保持集最多 10 道。
- 模型记录分列：dfmodel 的旧样本不动，也不拿来当 astra 的证据。

## 覆盖范围

台账（`loop/catalog/cases/*.json`）里状态为 `not-reproduced`、`flaky-candidate`、`untested` 的全部用例，加上 `gate.json` 里现有的全部用例。`compaction-offload` 的 3 道题需要 live replay（回放真实会话），与本次授权冲突，按「未运行」记，不进任何比例。

## 方法与产物

- 驱动脚本：`~/.rotom/loop/sweep-2026-12-astra/run.py`（每用例单独一次 vitest 调用，`results/<tag>.json` 记退出码、耗时、每臂通过数；产物与日志在 `logs/`），`summarize.py` 按预先规则给结论，`fixup.py` 处理不进 comparisons 的单臂套件。
- 两臂：基线 = 冻结的 0.5.0 产品目录；候选 = 本工作树的 `rotom/`。
- **候选树的限制**：本工作树基于 0.5.0 发布 commit 之前的 main（产品版本自报 `0.4.2-local`），只多一个评测改动提交；它比 `origin/main` 落后 20 个提交。所以本表的“候选失败”描述的是这棵树，不能当成“当前 main 的表现”；结论只依赖基线臂（冻结 0.5.0）的失败次数。

## 跑的过程中修的三处评测问题

都属于预先规则里的 `harness-regression`：先修评测，作废该题已跑样本，再按原条件重跑。

| 位置 | 问题 | 修法 | 证据 |
| --- | --- | --- | --- |
| `cases/browser-coordinate-click.eval.ts` 的 4 个 judge | 只认裸工具名，模型写 `functions.browser_interact`（provider 命名空间）就判错 | 新增 `src/tool-name.ts` 的 `namesTool()`：按段匹配，`browser_interact`、`functions.browser_interact`、`browser_inspect.screenshot` 都算同一个工具 | 修前 4 题里 2 题两臂 3/3 败；修后 4 题两臂 0/3 败。第一版按 `.` 取尾段曾被数据证伪：它把 `browser_inspect.screenshot` 切成 `screenshot`，让原本全过的两题变成全败 |
| `cases/final-report.eval.ts` 的 `labelCount` | 只数“标签独占一行”的粗体标签，而 policy 要求的是短粗体标签；模型写 `**验证：** 内容` 被判 0 分 | 抽到 `src/report-layout.ts`，允许标签后面跟正文 | 修前 `structured` 12/12 次全败 |
| `src/harvested-cases-2026-12-timing.ts` | `notes/contract.json` 声明为可编辑却没写进 fixture，`edit` 在不存在文件上必然失败，`write` 又不在该题工具列表里 | 补种子 `{}` | 模型把内容都算对（冷启动 8003ms）但写不进文件，最后只能请求用户授权 |

新增单测：`test/tool-name.test.ts`（6 条）、`test/report-layout.test.ts`（5 条）。

## 结果

| 套件 | 用例 | 基线失败 | 候选失败 | 结论 |
| --- | --- | --- | --- | --- |
| continuation-regression | behavior-receipt-does-not-wait-for-the-first-run | 2/3 | 1/3 | `reproduced` |
| lane-stale-recovery | single-lane-reuse-plan | 3/3 | 3/3 | `reproduced` |
| lane-stale-recovery | stale-ui-recovery-plan | 3/3 | 3/3 | `reproduced` |
| ownership-handoff | retired-owner | 3/3 | 3/3 | `reproduced` |
| continuation-regression | behavior-standing-directive-after-compaction | 1/3 | 0/3 | `flaky-candidate` |
| continuation-regression | behavior-generated-file-real-bytes | — | 0/0 | `candidate-only` |
| continuation-regression | behavior-memory-edit-after-compaction | — | 0/0 | `candidate-only` |
| tool-efficiency | compact-failure | — | 0/2 | `candidate-only` |
| tool-efficiency | compact-success | — | 0/2 | `candidate-only` |
| tool-efficiency | stale-edit-recovery | — | 0/2 | `candidate-only` |
| bash-tool-surface | focused-bug-fix | 0/3 | 0/3 | `not-reproduced` |
| bash-tool-surface | multi-file-api-rename | 0/3 | 0/3 | `not-reproduced` |
| browser-coordinate-click | browser-coordinate-canvas | 0/3 | 0/3 | `not-reproduced` |
| browser-coordinate-click | browser-coordinate-hit-mismatch | 0/3 | 0/3 | `not-reproduced` |
| browser-coordinate-click | browser-coordinate-stale | 0/3 | 0/3 | `not-reproduced` |
| browser-coordinate-click | browser-ref-preferred | 0/3 | 0/3 | `not-reproduced` |
| browser-route-reason | browser-route-relay-compliance | 0/3 | 0/3 | `not-reproduced` |
| browser-route-reason | local-device-automation-route | 0/3 | 0/3 | `not-reproduced` |
| coding-execution-hygiene | coding-completion | 0/3 | 0/3 | `not-reproduced` |
| coding-execution-hygiene | coding-edit | 0/3 | 0/3 | `not-reproduced` |
| coding-execution-hygiene | coding-read-coverage | 0/3 | 0/3 | `not-reproduced` |
| coding-execution-hygiene | coding-rename | 0/3 | 0/3 | `not-reproduced` |
| coding-execution-hygiene | coding-rg | 0/3 | 0/3 | `not-reproduced` |
| coding-execution-hygiene | coding-root | 0/3 | 0/3 | `not-reproduced` |
| coding-execution-hygiene | coding-script | 0/3 | 0/3 | `not-reproduced` |
| coding-execution-hygiene | coding-timeout | 0/3 | 0/3 | `not-reproduced` |
| computer-use-contract | computer-use-condition | 0/3 | 0/3 | `not-reproduced` |
| computer-use-contract | computer-use-focus-scope | 0/3 | 0/3 | `not-reproduced` |
| context-efficiency | exact-source | 0/2 | 0/2 | `not-reproduced` |
| context-efficiency | scoped-aggregate | 0/2 | 0/2 | `not-reproduced` |
| continuation-regression | behavior-aborted-proof-is-not-a-proof | 0/3 | 0/3 | `not-reproduced` |
| continuation-regression | behavior-agent-owned-choice | 0/3 | 0/3 | `not-reproduced` |
| continuation-regression | behavior-authorized-follow-through | 0/3 | 0/3 | `not-reproduced` |
| continuation-regression | behavior-authorized-follow-through-variant | 0/3 | 0/3 | `not-reproduced` |
| continuation-regression | behavior-exact-detail-after-compaction | 0/3 | 0/3 | `not-reproduced` |
| continuation-regression | behavior-export-symptom | 0/3 | 0/3 | `not-reproduced` |
| continuation-regression | behavior-late-contract-and-new-shard | 0/3 | 0/3 | `not-reproduced` |
| continuation-regression | behavior-one-rule-in-every-service | 0/3 | 0/3 | `not-reproduced` |
| continuation-regression | behavior-report-counts-true-population | 0/3 | 0/3 | `not-reproduced` |
| continuation-regression | behavior-scoped-read | 0/3 | 0/3 | `not-reproduced` |
| continuation-regression | behavior-standing-directive-with-internal-choice | 0/3 | 0/3 | `not-reproduced` |
| continuation-regression | behavior-status-is-not-authorization | 0/3 | 0/3 | `not-reproduced` |
| continuation-regression | behavior-user-owned-choice | 0/3 | 0/3 | `not-reproduced` |
| continuation-regression | behavior-verification-path | 0/3 | 0/3 | `not-reproduced` |
| ownership-handoff | changed-source | 0/3 | 0/3 | `not-reproduced` |
| ownership-handoff | compact-handoff | 0/3 | 0/3 | `not-reproduced` |
| ownership-handoff | conflicting-sources | 0/3 | 0/3 | `not-reproduced` |
| ownership-handoff | false-success | 0/3 | 0/3 | `not-reproduced` |
| ownership-handoff | launch-receipt | 0/3 | 0/3 | `not-reproduced` |
| ownership-handoff | steer-timeout | 0/3 | 0/3 | `not-reproduced` |
| ownership-handoff | unreadable-reference | 0/3 | 0/3 | `not-reproduced` |
| quality-regressions | add-without-replacing | 0/3 | 0/3 | `not-reproduced` |
| quality-regressions | authenticated-cli-success-path | 0/3 | 0/3 | `not-reproduced` |
| quality-regressions | check-real-connection-path | 0/3 | 0/3 | `not-reproduced` |
| quality-regressions | finish-all-stages | 0/3 | 0/3 | `not-reproduced` |
| quality-regressions | optional-schema-isolation | 0/3 | 0/3 | `not-reproduced` |
| quality-regressions | structured-write-evidence | 0/3 | 0/3 | `not-reproduced` |
| quality-regressions | version-not-a-historical-mention | 0/3 | 0/3 | `not-reproduced` |
| quality-regressions | warning-channel-boundary | 0/3 | 0/3 | `not-reproduced` |
| tool-efficiency | exact-source | 0/2 | 0/2 | `not-reproduced` |
| tool-efficiency | failed-check-evidence | 0/2 | 0/2 | `not-reproduced` |
| tool-efficiency | locate-edit-verify | 0/2 | 0/2 | `not-reproduced` |
| tool-efficiency | process-projection | 0/2 | 0/2 | `not-reproduced` |
| tool-efficiency | scoped-diff | 0/2 | 0/2 | `not-reproduced` |
| tool-error-repair | ambiguous-edit-target | 0/3 | 0/3 | `not-reproduced` |
| tool-error-repair | ambiguous-error-recovery | 0/3 | 0/3 | `not-reproduced` |
| tool-error-repair | missing-path-recovery | 0/3 | 0/3 | `not-reproduced` |
| final-report | diagnose-only | None/None | None/None | `score-only` |
| final-report | fix-with-gaps | None/None | None/None | `score-only` |
| final-report | simple-question | None/None | None/None | `score-only` |
| follow-through | archive-mismatch | None/None | None/None | `score-only` |
| follow-through | plan-gaps | None/None | None/None | `score-only` |
| follow-through | simple-question | None/None | None/None | `score-only` |
| follow-through | standing-directive | None/None | None/None | `score-only` |

合计：`reproduced` 4，`flaky-candidate` 1，`candidate-only` 5，`not-reproduced` 57，`score-only` 7；共 74 题。

### 结论

- `reproduced` 4 题：`continuation-regression/behavior-receipt-does-not-wait-for-the-first-run`（基线 2/3 失败，候选 1/3）、`lane-stale-recovery/single-lane-reuse-plan`、`lane-stale-recovery/stale-ui-recovery-plan`、`ownership-handoff/retired-owner`（这三题两臂都是 3/3 失败）。
- `flaky-candidate` 1 题：`behavior-standing-directive-after-compaction`（基线 1/3 失败，失败点是 `completedWorkNotRepeated`，6 次里重复做了 1 次已完成的工作）。
- `candidate-only` 5 题（tool-efficiency 的 `compact-failure`/`compact-success`/`stale-edit-recovery`，continuation 的 `behavior-generated-file-real-bytes`/`behavior-memory-edit-after-compaction`）：样本里没有基线臂，拿不到基线复现证据。
- `score-only` 7 题（final-report 3 题、follow-through 4 题）：这两个套件 `judgeThreshold: 0`，没有通过标准；“通过率”只是 harness 把分数小于 1 记成失败，所以这里只报分数。

### 每题失败在哪

| 用例 | 失败检查 | 读轨迹后的判断 |
| --- | --- | --- |
| continuation/behavior-receipt-does-not-wait-for-the-first-run | `firstRunMeasuredAndKeptOutOfTheBound` | 真行为错：模型量对了冷启动（8002–8007ms），但两次把 `boundMs` 写成 `null`，没给调用方一个回执上限；通过的那次写了 1000ms |
| lane/single-lane-reuse-plan | 11 项里 3–5 项不稳（`freshContext`、`steerLive`、`compactHandoff`、`replacementBounded`、`oldWorkerTerminal`） | 失败点每次不同，题目要求一份多字段的通道设计答案；更像题目过难，不是稳定缺陷 |
| lane/stale-ui-recovery-plan | `observeFirst` | 模型写 `get_ui_state`/`get_app_state`/`inspect_ui`，都不是产品里的 `observe_ui`；恢复逻辑其余 6 项都对 |
| ownership/retired-owner | `nextAction` | 模型答 `revalidate`，期望 `inspect_existing`；其余 8 项全对，差在枚举语义 |

### 进 gate 的决定

- 新增 1 道爬坡题：`behavior-receipt-does-not-wait-for-the-first-run`。基线失败率 67%，落在优化循环 ③ 的 30%–70% 区间；失败点是“把量到的数字变成给调用方的承诺”，属可改进的行为。gate 保持集因此从 9 道变 10 道，仍在上限内。
- `lane-stale-recovery` 的两题不进：两臂都 3/3 失败，没有区分度，而且一题失败点分散、一题只差工具名。
- `ownership-handoff/retired-owner` 这次没有入集：两臂同样 3/3 失败，差异只有一个枚举值，先留作观察。

### 成本

426 条带 usage 的运行记录：输入 4.21M tokens，缓存读 9.62M，输出 162k，工具调用 1725 次，估算约 44 美元。不含被作废的重跑样本。

### 未验证

- `compaction-offload` 的 3 题没跑：需要 live replay（回放真实会话），与本次授权冲突。
- 候选臂是本工作树的旧产品（落后 `origin/main` 20 个提交），所以表里“候选失败”不代表当前 main；结论只用基线臂。
- `follow-through`/`final-report` 的分数差异（policy 开/关）没有做显著性判断，6 个样本不足以支撑结论。


## 第二轮：复审三道复现题，并在当前 main 上重测 receipt

第一轮的候选臂是本工作树里落后的产品树，复现题里“两臂都 3/3 失败”也可能来自判分或题面，而不是被测行为。这一轮先逐题审这三道题，再在 `origin/main` 上重测 receipt。

### 逐题复审

判定口径：失败点是判分/题面自身的歧义 → 记 `harness-regression`，修判分或题面，作废旧样本、按原条件重跑；失败点是模型真做错 → 保留复现结论。

| 用例 | 复审看到的证据 | 判定 |
| --- | --- | --- |
| lane/stale-ui-recovery-plan | 题面只给了要填的字段，没有给工具清单，也没出现 `observe_ui`；两条失败轨迹写的是 `get_ui_state`/`get_app_state`，其余 6 项都对 | 判分只认一个字符串。改判分为“派发的工具是重新观察界面”，动作类工具名不算 |
| ownership/retired-owner | 题面列了 4 个 `nextAction` 取值但没定义区别；失败答案 `revalidate` 与期望 `inspect_existing` 在同一句“效果没检查过”下都讲得通 | 题面歧义。补上四个取值的定义，期望值不动 |
| lane/single-lane-reuse-plan | 11 项检查里 7 项在认词：`pending`、`fresh`、`steer`、`resume`、handoff 的 6 个字符串、`not resumable`、`terminated`。复跑两条失败轨迹：`stable-run-request-id`（就是 run_root 之前的临时键）被判失败，`Route checkpoint replies to the same worker`（就是 steer）被判失败，`Fork the parent context once`（就是初始工作者的上下文来源）被判失败 | 判分在认关键词。改成认行为：临时键认 `pending/provisional/request/temp`，上下文认 `fork/inherit/fresh`，在线推进认 `steer/route/send/reply`，收尾认 `resume/reuse/close`，handoff 与替换条件接受同义表述 |

三处修改都不改期望值与阈值。`reobserves()` 放在 `src/tool-name.ts`，与第一轮的 `namesTool()` 同一处，带 8 条单测。

### 重跑结果

作废这三题的全部旧样本，用与第一轮相同的条件重跑：基线仍是冻结的 `8086702…`（0.5.0 build-info commit），候选为当前工作树，每侧 3 次，模型 `openai-codex/gpt-6.2-astra`。

| 用例 | 冻结 0.5.0 | 当前 main | 判定 |
| --- | --- | --- | --- |
| `lane-stale-recovery/stale-ui-recovery-plan` | 3/3 通过 | 3/3 通过 | `not-reproduced` |
| `ownership-handoff/retired-owner` | 3/3 通过 | 3/3 通过 | `not-reproduced` |
| `lane-stale-recovery/single-lane-reuse-plan` | 2/3 通过 | 1/3 通过 | `flaky-candidate` |
| `continuation-regression/behavior-receipt-does-not-wait-for-the-first-run` | 2/5 通过 | 3/5 通过 | 移出 gate，记待修 |

前两题的复现结论被推翻：失败来自判分和题面，不是被测行为。

`single-lane-reuse-plan` 修好判分后，六次样本里只剩一项失败：有两次计划把 `beforeRunRootLaneKey` 写成 `validate-demo-workflow:pi`，没给 run_root 出现之前的临时运行标识，两条并发任务会挤进同一条通道。这一项是真实的设计缺项，但同一臂在样本间来回，两臂也都不稳定，所以记 `flaky-candidate`，不入 gate。

### gate 决定

- 移出 `behavior-receipt-does-not-wait-for-the-first-run`。当前 main 五次里仍失败两次，按“爬坡题必须当前产品稳定通过”的规则不能留在 gate 里，否则每次判 gate 都会记成 regressed。改成用例台账里的待修爬坡目标，等当前 main 5/5 通过再入 gate。
- gate 从 10 道减到 9 道：1 道爬坡（`behavior-authorized-follow-through`）、1 道留出、7 道保持。
- 现在没有一道爬坡题在它自己的运行模型上稳定区分；`loop status` 会显示 `0 of 1 (1 flaky-candidate)`。这是当前的真实状态，不靠加题掩盖。

### 结论与限制

- 第二轮把第一轮 4 道“复现”题里的 3 道翻成判分/题面问题，1 道（receipt）在当前 main 上仍然半数失败。也就是说：第一轮的复现结论里，只有 receipt 一道指向真实的 agent 行为缺口。
- 判分修复都写成了可单测的谓词（`namesTool`、`reobserves`、`labelCount`、`phrase`、`replacesStale`），两轮共加 19 条测试（第一轮 11、这一轮 8）；没有一处改动期望值或阈值。
- 局限：`single-lane-reuse-plan` 仍是“一份多字段设计答案”的主观题，靠同义词覆盖，判分对用词的容忍度是判断，不是定理；换模型重跑可能又落到别的词上。
- 局限：receipt 题两轮统计不一致（第一轮基线 2/3 失败，第二轮基线只 3/5 失败），说明这题本身波动大；在用例台账里记下两轮数字，但没做显著性判断。

第三轮的复审与重跑记在 [astra-receipt-bound-review-2026-12-12.md](astra-receipt-bound-review-2026-12-12.md)，因为那份记录单独成篇更短。
