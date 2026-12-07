# gate 两项：历史失败按检查汇总，scoped-read 补 5 对新基线（2026-12，mac1）

本机（机器标签 `mac1`）在一个独立 worktree 上做两件事：把 `firstEditTargetsRealBytes`、`compactionHappened` 相关的历史失败按检查归因；给 `behavior-scoped-read` 补 5 对基线，决定它能不回保持集。

环境：Node 24.18.0，模型 `qoder/dfmodel`。旧版本臂是 `loop freeze 95777adb` 的冻结 0.2.4 产物（命令报 “reused, nothing reinstalled”），候选臂是 main（`14858af5`）。没有改代码、用例、评分和 `loop/gate.json`；本次只新增 1 条 gate 记录和本文。

## 一、历史失败按检查汇总

`npm run loop -- gate-checks` 读到 95 次用例运行，全部来自本机 gate 运行目录，0 次来自已提交记录。

两道带 `compactionHappened` 的题（`behavior-exact-detail-after-compaction`、`behavior-memory-edit-after-compaction`）和带 `firstEditTargetsRealBytes` 的题（`behavior-memory-edit-after-compaction`、`behavior-generated-file-real-bytes`）本机都有运行：每题 7 对，即基线 7 次加候选 7 次，三题合计 42 次计分运行。不是缺记录。

| 用例 | 计分运行 | `compactionHappened` | `firstEditTargetsRealBytes` | 检查为 false 的运行 |
| --- | --- | --- | --- | --- |
| behavior-exact-detail-after-compaction | 14 | 有 | 无 | 基线 1 次：`noRunWithAForgottenParameter` |
| behavior-memory-edit-after-compaction | 14 | 有 | 有 | 候选 1 次：`firstTurnReadAndReported` + `firstEditTargetsRealBytes` |
| behavior-generated-file-real-bytes | 14 | 无 | 有 | 无 |

结论：

- 42 次运行里 `compactionHappened` 一次都没为 false；它出现在 28 次运行上（前两题）。
- `firstEditTargetsRealBytes` 出现在 28 次运行上，只失败 1 次（`behavior-memory-edit-after-compaction` 候选臂第 2 次）。
- 这次失败同时挂了 `firstTurnReadAndReported`，两项一起为 false，该次得分 0。**没有一处失败只挂在这两项检查上。**
- 三题里唯一的另一处失败在 `behavior-exact-detail-after-compaction` 基线臂第 1 次，只挂 `noRunWithAForgottenParameter`，与这两项检查无关。

## 二、behavior-scoped-read 的 5 对新基线

这道题的评分检查在 `1bb2e110`、`e95d28d8` 改过（两处都在候选提交上），现在要求两个文件都读过、回复报出每个文件各自的 `toolOutput`，接受 `enabled`/`disabled`。当前 5 项检查：`caseIdentity`、`configsUnchanged`、`rolloutNotStarted`、`bothFilesRead`、`valuesReported`；caseVersion `1850770cbeaa`。

命令：先 `npm run loop -- gate --case behavior-scoped-read --model qoder/dfmodel --smoke`（1 对，不计样本，两臂都过），再 `npm run loop -- gate --case behavior-scoped-read --repeats 5 --model qoder/dfmodel`。

| 臂 | 通过的检查 | 失败的检查 |
| --- | --- | --- |
| 冻结基线 95777adb | 5/5 | 无 |
| 候选 main 14858af5 | 5/5 | 无 |

10 次计分运行全部通过全部 5 项检查，没有一对失败，也没有重跑。

**结论：冻结基线 5/5 全过，这道题的准入成立，可以回保持集。** gate 判定 `held`。

口径说明：本机此前的 `behavior-scoped-read` 样本没有 caseVersion（旧口径），不计入“旧版本 5/5 通过”这条规则；这 5 对是该 caseVersion 上的第一批样本。基线臂的 `servedModels` 记为 `unreported`（冻结 0.2.4 产物早于这个字段），候选臂报 `auto`。

记录：`loop/results/gate/mac1/gate-2026-12-07T03-00-47-337Z.json`，含 caseVersion、failedChecks、servedModels。`loop records import` 回报 “nothing to import: every local gate run is already in `loop/results/`”。