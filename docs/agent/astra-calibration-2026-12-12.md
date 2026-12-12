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

台账（`loop/catalog/cases/*.json`）里状态为 `not-reproduced`、`flaky-candidate`、`untested` 的全部用例，加上 `gate.json` 里现有的全部用例。

## 结果

（跑完后补表：逐用例两臂失败数、结论、失败的检查；以及按结论分类的题名清单。）