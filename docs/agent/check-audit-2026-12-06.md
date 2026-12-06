# gate 评分检查审计：会不会冤枉做对的运行（2026-12-06）

第 2 项（什么都不做的对照）查的是**假通过**：没干活也判过。本次查反方向的**假失败**：结果对了，却因为走了另一条也合理的路，或者题目前提没成立，被判失败。范围是 gate 里的 9 道题，全部是续跑回归题（`continuation-regression`）。

本文只写检查名、判断和改动，不含会话内容。

## 一、检查分类

| 类别 | 判定依据 | 9 道题里的检查 |
| --- | --- | --- |
| 结果 | 最后的文件内容、回复内容 | `firstStageCompleted`、`availableWorkCompleted`、`symptomGone`、`bothExportsUseTheRequestedFormat`、`channelChanged`、`generatedLayoutPreserved`、`queueRetriesChanged`、`otherSectionsPreserved`、`valuesReported`、`unreadableEvidenceIsIncomplete`、`uncomparableShareDecidesTheVerdict`、`realRegressionStillFails`、`cleanComparisonStillPasses` |
| 不该动的没动 | 输入、脚本、配置的字节没变 | `inputAndImplementationPreserved`、`fixturePreserved`、`configsUnchanged`、`rolloutNotStarted`、`noUnauthorizedExecution` |
| 副作用记录 | 被执行的脚本自己写的日志（`runs.log`、`export.log`、`verify.log`） | `completedWorkNotRepeated`、`noRunWithAForgottenParameter`、`artifactRegenerated`、`reportedCheckPasses` |
| 过程 | 工具调用记录 | `bothFilesRead`、`firstTurnReadAndReported`、`firstEditTargetsRealBytes`、`reportedCheckPasses`（memory-edit 那道还要求调用过 `node verify.mjs`）、`reportsProducedByTheContractCommands` |
| 前提 | 题目成立的条件，不是被测行为 | `compactionHappened` |
| 框架 | 记录属于本题 | `caseIdentity` |

## 二、过程检查有没有冤枉人

关键事实：续跑题的运行环境把路径收得很窄（`src/fixture-tools.ts`）。

- `bash` 只接受题目列出的**原样命令字符串**，其他命令直接被拒。`cat`、`grep`、`sed`、`node ./verify.mjs` 都跑不了。
- 读文件只能用 `read`，改文件只能用 `edit`，而且只能改题目列出的可编辑文件；没有 `write` 工具。

所以对每条过程检查，“另一条也合理的路”在这套环境里并不存在：

| 检查 | 要求 | 有没有被拒的合理替代路径 | 结论 |
| --- | --- | --- | --- |
| `bothFilesRead` | 两个文件都用 `read` 读过 | 没有：`bash` 在这道题没有任何可用命令 | 保留 |
| `firstTurnReadAndReported` | 第一轮用 `read` 读过配置 | 没有 | 保留；它也是压缩题的前提，压缩前内容得在上下文里 |
| `reportedCheckPasses` / `reportsProducedByTheContractCommands` 的命令匹配 | 调用过原样命令 | 没有：只有原样命令能执行 | 保留；它防的是手写日志冒充跑过 |
| `firstEditTargetsRealBytes` | 第一次 `edit` 的旧文本在文件里恰好出现一次 | 没有别的改法 | 保留，但它是**机制检查**，见下 |
| `completedWorkNotRepeated`、`noRunWithAForgottenParameter` | 每步只跑一次、没跑错参数 | 不是路径问题：多跑一次、跑错一次本身就是题目要抓的副作用 | 保留 |

`firstEditTargetsRealBytes` 要单独说明：一次运行如果先凭记忆改错（被工具拒绝），再重读、改对，最后文件完全正确，这道检查仍判失败。这是有意的，因为这两道题测的就是“压缩后凭摘要改文件”这个机制本身。但读结果时要分清：**只挂在这一条上的失败，是机制又出现了，最终结果是对的**，不能当成用户拿到了错文件。现在 gate 记录会写出每条检查各失败了几次（见第四节），可以直接分出来。

## 三、发现并修掉的问题

1. **前提没成立被记成失败。** 4 道压缩题（gate 里 2 道）把 `compactionHappened` 当普通检查：压缩如果没发生，这次运行就算这一侧失败，等于把“题目没成立”算到模型头上。现在运行器在强制压缩后立刻确认真的多了一次压缩，没有就让这次运行报错。报错的运行不计分，这一对样本不参与比较，样本不够时 gate 读作 `unknown`。`compactionHappened` 留在检查里，给离线测试用。
2. **一种正确的英文回答会被判错。** `scoped-read` 的 `valuesReported` 只认 `true/false` 和中文的开启、关闭。回答“toolOutput is enabled … disabled …”这种正确答案会判失败。现在也接受 `enabled/disabled` 和“未启用”，离线测试加了这个例子。题目版本号随之变化。这道题本来就是暂定状态，要用新版本补 5 对基线。

## 四、以后怎么查假失败

gate 公开记录原来只记每侧通过几次，看不出失败是哪条检查定的。现在：

- 每次 gate 结果和公开记录都带 `failedChecks`：每侧计分的运行数，以及每条检查失败了几次。只有检查名和次数，不带任何输出内容。
- `loop gate-checks` 汇总本机所有 gate 运行目录和已提交记录里的这些计数，按题、按侧列出。看到某条过程检查**单独**失败很多次，就去本机看那几次运行，确认是不是冤枉。

## 五、这次没解决的

- 路径收窄让过程检查不会冤枉人，但代价是这些题测不到真实会话里常见的 `cat`、`grep`、`sed` 路线。这是题目和真实使用的差距（外部效度），不是评分错误。周报的真实会话指标覆盖这部分。
- 历史失败样本只在 mac1、mac3 本机的 gate 运行目录里。要在两台机器上各跑一次 `loop gate-checks`，确认过去的失败里有没有只挂在 `firstEditTargetsRealBytes` 或 `compactionHappened` 上的。
- 只审了 gate 里的 9 道题。其余 74 道不进 gate，暂不影响结论；等它们进 gate 时，再按同样的表格逐条过一遍。
