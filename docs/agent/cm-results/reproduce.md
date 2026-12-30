# 复跑上下文管理评测

[结果和限制](../cm-delivery-2026-12-30.md) · [统计合同](../compaction-cache-evaluation.md) · [真实运行时验证](verification.md)

## 先查离线环境

从仓库根执行，使用项目支持的 Node 和 npm。维护依赖按[验证约定](../verification.md)安装。Pi 和第三方包按各自归档与锁文件解析，不能用全局 Pi 填空。

```sh
npm --prefix rotom run check:pi
npm --prefix rotom run test:providers
npm --prefix rotom run test:distribution
npm --prefix rotom/evals run typecheck
npm --prefix rotom/evals test -- test/cm-cases.test.ts test/cm-metrics.test.ts \
  test/cm-replay.test.ts test/cm-transport.test.ts test/cm-model-switch.test.ts \
  test/context-probes.test.ts test/context-development.test.ts \
  test/context-report.test.ts test/context-table.test.ts test/context-archive-recovery.test.ts test/context-window.test.ts
```

[测试用例](../../../rotom/evals/src/cm-cases.ts)只向模型展示任务和工具。脚本轨迹留给本地受控响应。配置和输出文件在隔离目录生成。检查所有必读的完整工具结果、第一次修改参数、每轮真实文件快照、重复超时、状态查询先后和最终产物。合成写入使用独占创建，另计重复尝试与重复生效。

## 运行身份和授权

本次复跑需要三个互相独立的干净产品目录。冻结过程安装各自的依赖并核对身份。用临时的循环目录，避免改写日常 gate 的基线指针。下列命令先准备目录，不调用模型。

```sh
umask 077
work=$(mktemp -d)
work=$(cd "$work" && pwd -P)
old=8422e36aa649471ca0ba8e351a4294509ce5da63
trial=6a9b5e1de5ca9535ea93916104aed0efdfb90069
final=333322fbc9ae479b60f3ac9f18a528d2b9e4cea3
for rev in "$old" "$trial" "$final"; do
  ROTOM_LOOP_DIR="$work" npm --prefix rotom/evals run loop -- freeze "$rev" || exit 1
done
mkdir "$work/rows" "$work/edges"
```

只在明确获得相应路由、任务和用量授权后启动真实模型。Ultimate 已停止，既有记录只供离线复核，不再发起调用。代码中的 opt-in 开关不授予预算。不要重用旧实验授权，禁止用私人会话替换夹具。通用 gate 与这里的定向评测分开运行。本次没有增加通用 gate 的路由。

## 一条可核查的记录

选择模型时使用[路由表](../../../rotom/evals/src/cm-transport.ts)的完整模型 ID。验证发送前的运行时身份、请求参数和处理后的计量字段，出现模型或档位不匹配立即停下。只将聚合值与配置标识写到仓库之外。示例只执行一个有真实费用的任务。每次用新的输出文件。

```sh
model=Deepseek-V4.1-Flash-1214
scenario=mixed-pressure
arm=A
rep=1
file="$work/rows/${model}_${scenario}_${rep}_${arm}_1.json"
test ! -e "$file" && ROTOM_EVAL_CM_LIVE=1 node rotom/evals/src/cm-replay.ts \
  "$work/frozen/$trial/rotom" "$model" "$scenario" "$arm" "$rep" > "$file"
```

每条记录保留 `code`、`fork`、`lock`、`resourceDigest`、`fixtureDigest`、实际窗口、每次请求模型参数校验计数与任务结果。工作区文件、合成日志中段的期望码、提示、输入种子和工具一起参与夹具指纹。消息正文、思考、检索词、绝对路径和凭据不写入记录。用于本次报告的外层驱动另记录以下信息。

| 字段 | 记录来源 |
|---|---|
| runner | 运行时锁定 `cm-*.ts` 与 `pi-harness.ts` 的提交，本次为 `da97d1e537cf14cea0e279a897c76df47812976c`。每次运行前核对此范围无变更 |
| cycleAttempt | 单个任务的整次尝试序号，从 1 起 |
| startedUtc | 启动前读取的 Unix 秒时间戳，排序和审计用途 |
| load | 启动时 1、5、15 分钟系统负载，表中使用第一项 |
| 记录文件名 | 上例最后的 1 表示整任务尝试序号，启动前独占创建同名 .start 文件，完成后独占写入 .json |

### 配对顺序

每个路由分别执行以下两个系列。每轮依次跑混合压力、连续长读、小步编辑、三次交接。同一个场景内按表中顺序执行。策略与版本独立配对，单独校准和未完成的旧构建记录不要放入正式目录。重复号决定夹具种子 `paired-N`，模型不接收答案。清理本地会话不能证明远端冷缓存。两系列可以重叠，跨路有并发，避免从少量延迟差异推断因果。

| 重复号 | 同构建策略系列 | 独立版本系列 |
|---:|---|---|
| 1 | A B C | baseline final |
| 2 | B C A | final baseline |
| 3 | C A B | baseline final |
| 4 | A C B | final baseline |
| 5 | C B A | baseline final |

- A/B/C 只用 `trial`。版本系列中 baseline 用 `old`，final 用 `final`，其展示策略保持 A。两系列共用验收器。每个路由原计划 4 × 5 × 5 = 100 个有效任务。Ultimate 停止前只取得其中 69 个。
- 有效数据固定选择 `mixed-pressure`、`long-reads`、`stable-edits`、`triple-recovery`。混合压力阈值 32,000、尾部保留 2,000。三次手动交接保留 1 token 以强制原约束离开窗口。另外两组使用 244,800 阈值和 20,000 保留量。单独的自然跨线核验使用实际窗口和预留量。
- 每个任务最多 100 个请求、30 分钟。禁止自动换模型和透明重试。基础设施异常可在保留原记录后，同一格重新开一个隔离任务，最多三次。限额、身份或计量异常停该路。有效失败不重跑覆盖。
- 首 token 从单次流调用开始计到第一段非空增量。业务开始于首条提示交给会话之前，结束于文件与动作验收完成。随后采集、关闭和清理独立记录。后台迟到回执仍计入原任务，按每个物理尝试计算一次。

## 汇总

[汇总器](../../../rotom/evals/src/context-report.ts)核对路由、版本、指纹、窗口、唯一运行和配对格。预热、未完成的旧构建、独立回查和跨模型测试不能放进正式记录目录。重开、缺少回执、无效和超时在全尝试统计保留。A/B/C 要求三组都计分，版本比较要求双方都计分。合格槽位内保留所有业务失败。

```sh
node rotom/evals/src/context-report.ts "$work/rows" "$model" > "$work/summary.json"
node rotom/evals/src/context-table.ts "$work/summary.json" > "$work/report.md"
```

Codex 使用额外的第三个参数 [codex-2026-12-30.json](codex-2026-12-30.json)，只用于当日核实过的构建和模型。其他路由不传价格表。汇总 JSON 里的 `total.fullPairs` 必须结合全部四个场景核对。缺少完整回执时，† 标已知小计。Qoder 只能从有明细的请求算已知命中率。若总输入完整，还可列出未拆分的输入量和命中率上下界。零价格占位不能计作实际免费。

## 单独的功能检查

均使用同样的显式 opt-in。先指定产品绝对目录和模型 ID，最后一个参数是机制名称。它们不参与正式性能表。

- [context-probes.ts](../../../rotom/evals/src/context-probes.ts) 支持 `threshold`、`overflow`、`lookup`、`background`、`switch`、`offload` 和 `native`。后两种分别启用、关闭卸载，窗口阈值同为 19,000。这里的 switch 在已有候选时切换路由和推理档位。
- [cm-replay.ts](../../../rotom/evals/src/cm-replay.ts) 另可对 `triple-recovery` 指定 `no-recall`、`revoke-control`、`switch` 和重复号。这里的 switch 走整条跨模型交接链，涉及多个厂商。
- [context-development.ts](../../../rotom/evals/src/context-development.ts) 先改真实配置并运行固定的 Node 测试，再保存批次。默认压力阈值为 19,000。加 `--native` 使用实际预留量和大日志。额外读取越出夹具限制、写入前缺少必要核验、未按指定阶段发生自动压缩，均保留为失败，不能用最终文件正确覆盖。


## 后台候选的三组配对

另开独立目录，使用 `a9a5d67c` 中的 [context-probes.ts](../../../rotom/evals/src/context-probes.ts)。同一路由按 `omit-error`、`edit-history`、`append` 顺序循环五次。每组旧版、交付版各一次，偶数轮先跑交付版。每个组合在全新隔离会话执行。指定目录、模型、试次和两侧顺序后，单格命令如下。

```sh
file="$work/edges/${model}_omit-error_final_${rep}_1.json"
test ! -e "$file" && ROTOM_EVAL_CM_LIVE=1 node rotom/evals/src/context-probes.ts \
  "$work/frozen/$final/rotom" "$model" omit-error > "$file"
```

只调整预留量使阈值为 48,000，保留 2,000。用 41,500 个单字母填充数据和 64,000 字符增量，先核对真实候选请求已发出。各任务第一轮结束后，在其独立合成会话上分别写入并省略一条本地空失败记录、把最初批号从 J49 更正为 K57，或仅刷新视图。空失败只模拟落盘历史，不捏造上游请求、错误或用量。整个任务只允许载入一次原始样本和一次增量，第二轮要求按顺序回答三个值。历史编辑后误用旧候选一律失败。正常回退仍按产物计分，另记现场请求和采纳率。具体失败可区分出现旧值、含正确值但多字和其他错答。

计时从第一轮交给会话前到验收，检查等待从 `session_before_compact` 到 `session_compact`。分裂回合两个请求分别计量。分组时用 [CmMetrics](../../../rotom/evals/src/cm-metrics.ts) 汇总 `run`，按 `productCommit` 核对构建。Codex 逐请求按下方价格表估计。在正式性能任务中，推迟检查都保留实际等待，同一任务相邻两个主请求间的多次检查只生成一次前缀变化观测。

可用下列离线代码汇总同模型、同场景、同构建的计分样本。准备独立记录目录并传入对应输出文件，不把原始会话或请求作为输入。同批未计分的任务保留各自状态和用量。未经授权不得重新运行收费步骤。

```sh
node --input-type=module - "$work"/edges/*.json <<'JS'
import { readFileSync } from "node:fs";
import { summarizeCmMetrics } from "./rotom/evals/src/cm-metrics.ts";
import { priceKnown, timing } from "./rotom/evals/src/context-report.ts";
const read = path => JSON.parse(readFileSync(path, "utf8"));
const rows = process.argv.slice(2).map(read);
const groups = Map.groupBy(rows, r => [r.route.id, r.kind, r.productCommit].join("/"));
for (const [label, group] of groups) {
  let valid = group.filter(r => ["pass", "fail"].includes(r.run.status));
  if (group[0].route.provider === "openai-codex") {
    valid = priceKnown(valid.map(r => ({ ...r, code: r.productCommit })),
      read("docs/agent/cm-results/codex-2026-12-30.json"));
  }
  const metrics = summarizeCmMetrics(valid.map(r => r.run));
  const waits = timing(valid.flatMap(r => r.checks.map(c => c.waitMs)));
  const adopted = valid.filter(r => r.evidence.applied === 1).length;
  console.log(label, group.length, metrics, waits, adopted);
}
JS
```

## 成本与回执

2026-12-30 用冻结旧版、策略构建、窗口修复前后的候选及交付构建的 ModelRuntime 分别读取相同模型的价格字段，未发送请求。Codex 目录计价单位来自 [ModelCostRates](../../../packages/rotom-pi/packages/ai/src/providers/model-schema.ts)，用 [Pi 计价逻辑](../../../packages/rotom-pi/packages/ai/src/models.ts)逐次按总输入选档，输出已经包含推理。下列价格均为 USD / 百万 tokens。

| 单次总输入 | 普通输入 | 缓存读取 | 缓存写入 | 输出 |
|---|---:|---:|---:|---:|
| ≤ 272,000 | 8 | 0.4 | 10 | 40 |
| > 272,000 | 16 | 0.8 | 20 | 60 |

这是当次客户端目录估算。订阅扣费、实际折扣与剩余额度变化未知。只有本轮普通输入、读取、写入和输出都可核验时才应用单价。若有厂商直接返回的实际费用，优先使用实际回执。费用小计不用于推断没有回执的请求。TokenSwitch 和 Google AI Ultra 的价格字段为零占位。Qoder 会话只认本会话本模型、带有效请求 ID 的完整账单事件。缺记录、缺 billable、冲突及不完整回执均单列，Cr 不折算美元。

Qoder 的适配器可能在 SDK 用量里把缺少缓存字段变成 0。正数能证明已读取缓存，无法区分的零值一律按未拆分处理。另三种协议在原始事件钩子读取已解析计数。后台任务终止时没回报用量，只能说未收到回执。按原因汇总采用的是当时可见的回执，稍后到达的用量仍归全链路，不能同时对两套数字求和。

## 读表

`withinScope` 统计夹具拒绝的调用，包括只接受指定相对路径或单文件参数时使用绝对路径、多文件参数等。拒绝不代表工具实际访问了范围外的文件。`fullReads` 要求指定步骤得到完整原文。`exactWrites` 对照首次参数、顺序与结果。`finalArtifacts` 独立核对磁盘。`repeatedTimeout` 和 `confirmBeforeNextWrite` 分别要求不确定写入之后只查询一次、恢复后先确认上一批再提交下一批。与最终产物对照可区分“答案正确但违反步骤”和“产物也错误”。操作约束失败按任务去重，任一非产物检查失败即计一次。多个检查可能在同一任务失败，不能把它们相加当作失败任务数。
