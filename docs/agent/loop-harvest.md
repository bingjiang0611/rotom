# harvest 契约

[Agent 优化循环](optimization-loop.md) 第 ① 步的细节：检测器、指标口径与全部拆分。命令与输出位置只在上层文档写一次。

## 哪些文件被读、哪些被跳过

不管检测器怎么写，读取 `$PI_CODING_AGENT_DIR/sessions`（默认 `~/.pi/agent/sessions`）的会话 JSONL 与同目录 `observability/` trace，**不调用模型**。输出写到 `$ROTOM_LOOP_DIR`（默认 `~/.rotom/loop/harvest-<时间>/`），目录 `0700`、文件 `0600`，拒绝 symlink 输出；永不入 Git。跳过的条目按原因计数并写进 `report.md`（`symlink`、`artifact-store`（`observability/`、`observation-pack/`、含 `subagent` 的子树）、`deep-directory`（深度 > 4 的子树）、`outside-window`、`no-user-turns`、`not-a-session`），这样单个 `skipped` 数字可以被审计而不是被信任。`artifact-store` 与 `deep-directory` 计的是目录，其余计文件。只按会话文件 mtime 过滤时间窗。

| 类别 | 检测 | 含义 |
| --- | --- | --- |
| 介入 | `user_correction` | 用户在助手回复后纠正（中英强短语，宁漏勿滥） |
| 介入 | `user_repeat` | 最近三条内重复同一请求（字符 bigram ≥ 0.8；provider 错误或中断后的重发除外）；窗口内同一请求出现 ≥3 次且前一次回答正常收尾时记为常规重发（`detail.routine`），不计入介入数。“同一请求”按占位符归一化后的文本计数：7 位以上且至少含一个数字的十六进制串、6 位以上纯数字串先替换成占位符，所以“同一模板、只差提交 id”的自动派单算同一条请求（2026-12-08 起；0.8 阈值、3 次下限与“正常收尾”条件均未变） |
| 介入 | `bare_continue` | 助手正常结束后用户只回“继续/continue” |
| 介入 | `user_interrupt` | 助手消息 `stopReason: aborted` |
| 失败 | `tool_error_streak` | 同一动作（工具 + 相同命令/路径）在没有同动作成功的情况下第 2 次报错 |
| 失败 | `edit_retry_without_read` | 文件写入本身失败后，未重新 read 同一路径就再改；Action Fusion 的 `[then_run:failed]` 表示改动已写入、后续命令失败，不算写入失败 |
| 失败 | `provider_error` / `length_stop` | `stopReason` 为 `error` / `length`；一次连续重试算一条，`detail.attempts` 记录尝试次数。`provider_error` 另记 `provider`/`model`、`category`（trace 的 `pi.ai.error.category`，否则按错误消息归类为 connect / 429 / 5xx / timeout / `qoder:<code>` / other）、`categorySource`，以及 `final`（这次重试运行最后是否以成功的助手消息结束）。`final: true` 表示被后续成功回答吸收，`final: false` 才是用户真正看到的失败——字段名叫 `final` 但含义是“恢复了”，`report.md` 用 recovered / user-visible 两种取值呈现，避免读反；按 provider × 类别 × 结果汇总 |
| 失败 | `goal_pause` | Goal 暂停且原因不是用户暂停、会话恢复或 `agent_interruption`（后者是上游错误的后果，由对应事件记录） |
| 失败 | `compaction_failed` | trace 中压缩 span 以 error 结束 |

**北极星指标**：每 100 个用户 turn 的介入次数（同一 turn 多个信号只计一次，中断单独计）。`report.md` 同时给出两个口径与 95% 泊松区间（周样本小时只有区间能说明“尖峰”是否超出噪声）、按权重排序的分诊队列，以及下面这些拆分；`incidents.jsonl` 的 `entryId` 可直接定位到会话分叉点。

- **v1**：所有介入。
- **v2**：纠正 + 重复 + 单独回“继续” + `quality` 中断。中断分三类：`self-retract`（还在等第一个字节且 < 2 s，多半是人自己改主意）、`quality`（Agent 已在执行工具、输出文字或发起工具调用，或等待/思考 ≥ 10 s）、`other`（其余，含没有下一条 turn 的中断）。v2 是“产品让它多做/做错”的那部分，v1 保留为完整背景，两者都要报。

**口径版本**：北极星 v2 的计算口径改过三次——2026-12-04 起只有附件路径的消息不再算重复，2026-12-08 起重复计数忽略提交 id，2026-12-12 起 fork 复制来的用户消息不再累加重复计数键。因此 harvest 的 `summary.json`、周报与 `loop/results/weekly` 记录都带 `metricVersion`（当前 `v2.3`；更早口径为 `v2.0`、`v2.1`、`v2.2`），已提交的历史记录不回写。只有口径相同且已知的两周数据才能直接比较；缺字段按“未知口径”，跨口径或未知时一律拒绝合并比较并打印原因（`loop status` 就跨机/跨周比较处）。改任何检测器常量或判断逻辑都必须升版本：`metric-version.ts` 钉住常量指纹与行为指纹，任一把不匹配都会让离线测试失败。

周与周之间模型构成变化大，所以除周表外还按模型、runtime、产品版本和 SoL-Pi 版本分别给 v2 每百 turn 与区间：

- **模型**：分母用**每个模型的 turn 数**（不是会话的主模型）。
- **runtime**：读 trace 的 `pi.session.runtime` span 的 `pi.runtime.version`（Pi fork 版本）；没有 trace 的会话记 `unknown`，不归给某个版本。
- **产品版本**：同一个 span 的 `rotom.product.version`，与 fork 版本分开列——依赖和机制改动是按产品版本发出去的，两者合在一个标签里就分不出来。没有该属性记 `unknown`。
- **SoL-Pi 版本**：只从会话自己记录过的 `sol-pi-<版本>.tgz` 归档路径读；当前产品不逐会话写这个值，所以多数会话是 `unknown`，不按“它当时可能加载过哪个版本”推断。
- **敏感性**：把 v2 事件最多的那个会话剔除后重算每模型比率。只有包含它才成立的比率描述的是一次对话，不是一个模型。模型表与产品版本表各有一列“去掉本行最大会话后”的比率：模型行只减掉该模型自己在这条会话里的 turn 与 v2 事件，产品版本行减掉整条会话；行内没有 v2 事件时写 `same (no v2 events)`，并在后面标出被去掉的会话 id。
- **任务规模**：每模型附每会话 turn 数中位数与每 turn 工具调用数中位数（会话归给回答 turn 最多的模型），用来判断“难任务是否专挑某个模型”，避免把任务难度读成模型质量。


`user_interrupt` 另记 `activity`（`waiting-first-byte` / `streaming-text` / `streaming-thinking` / `streaming-tool-call` / `tool-executing` 及工具名）、`elapsedMs` 与 `nextUser`（下一条用户消息的类别），并在结构上区分来源：助手被中断后若第一个非控制 entry 是注入的 goal 合同或压缩标记，记 `injected` / `compaction` 并从介入计数里排除（`interruptExcluded`）；若是系统消息只记 `system` 作来源标签，不改变计数；其余算 `human`；中断后没有下一条 turn 记 `no-following-turn`，仍计入。`tool_error_streak` 同时记工具名与错误类别（timeout / command-failed / not-found / ambiguous-match / stale / other），所以“哪个工具在什么错误上重复”可以直接读出来。模型占比按 turn 计，逐周列出领先的 provider/model。会话自身时间戳缺失或早于 2000 年时回退到会话文件 mtime，并在 Provenance 一节写明有多少条来自回退，不生成 1970 周。

局限：`/skill:<name>` 展开的模板文本与 `/goal resume` 重新投递的 goal 合同都会被剥掉，只比较用户真正输入的部分（被剥掉的消息仍计为用户 turn）；其他经 `sendUserMessage` 注入的 user 消息仍无法与人工输入区分；关键词检测是候选排序，不是结论；单人数据有偏。同一段对话被 fork 到多个会话文件时，用户 turn 与事件按 entryId 只计一次。不把 harvest 数值写成产品质量结论，只比较同一来源的周趋势。

## 指纹锁：口径由两把锁固定

`metric-version.ts` 钉两个指纹，任一不匹配，`test/loop-metric-version.test.ts` 或 `test/loop-detector-behavior.test.ts` 就失败：

- **常量锁** `NORTH_STAR_METRIC_FINGERPRINT`：检测器读到的正则源码、0.8 相似度阈值、3 次下限、2 s 自撤回与 10 s 质量边界。
- **行为锁** `NORTH_STAR_BEHAVIOR_FINGERPRINT`：`test/fixtures/north-star-corpus/` 的虚构语料跑完 `analyzeSession → 常规重发标记 → 每周北极星计数`，把每个事件的事件类型、`entryId`、判定细节，与每会话、每周的 v1 / v2 计数规范化后求哈希。语料全部虚构，不取自任何真实会话，也不含时间戳或路径。

两把锁不匹配时的顺序固定：加一条 `METRIC_VERSION_HISTORY`、升 `NORTH_STAR_METRIC_VERSION`、重新钉指纹。只改检测逻辑、常量不变时，只有行为锁会响。

行为锁覆盖：每类检测器的入选与排除；计数规则（同一 turn 只计一次、中断单独计、v1 与 v2 各自的入选范围、fork 只计一次、被剥掉的 `/skill` 模板与 goal 合同仍算用户 turn）；2026-12-04、2026-12-08 与 2026-12-12 三次口径变化。

行为锁不覆盖：语料没写到的分支（**新增检测分支必须同时加语料，否则拦不住**）；文件系统读取（时间窗、mtime 回退、跳过条目计数）；`--classify` 的模型判定与 `user_correction_model`；`report.md` 渲染与各维度拆分。新增或改名一个语料用例同样会改变指纹：这不是口径变化，但也要重新钉。

## 工具使用与结果大小（`tool-use.jsonl`）

回答事件检测器答不了的两个问题：常驻工具组在多少会话里真的被调用；超过源头上限的工具结果文本有多少、集中在哪个工具。每个会话一行，只有工具名与计数，不含参数、路径或结果正文；`summary.json` 的 `toolUse` 与报告的 “Tool use and result sizes” 节是汇总。来由与待定的后续实验见账本 `L-2026-12-07-harvest-tool-use`。

- **按组使用**：组名沿用产品 footprint 分组（`runtime/context-footprint.mjs`，有测试锁定一致），另加 Goal、Recall 和两个按需组；不在任何组的工具列为 `other: <工具名>`。一个组在一个会话里被调用过就计一次，分母是至少调用过一次工具的会话。这里只看得到“被调用”，看不到“已加载”：加载了却没人调用的组不会出现在表里。
- **超过上限的结果**：上限是 8 KiB，与 `bash({ compact: true })` 同一界限，是可解释的字节上限，不是 token 估算。按工具记录结果数、结果文本 UTF-8 字节（会话里存下来的、工具自身截断之后的文本）、超过上限的结果数与超出的字节。
- **按重发次数加权**：一条结果在被压缩前会随之后每次请求重发，所以另给加权字节——结果之下、下一次压缩之前的每条助手消息算一次，分支上的请求都算。fork 文件里拷贝来的前缀不重复计数，但 fork 之后新增的请求计入。
- **扣掉 Observation Pack 已经做的**：产品默认开启的 Observation Pack 会把成功的、纯文本的、超过 10 KiB 的结果完整发送两次，之后在请求里换成约 1.5 KiB 的占位符；会话里存的仍是原文，所以“按存储计”的加权值会高估。报告因此并列两个加权占比：按存储计，以及套用这条规则之后的。**源头上限还能去掉的上界是后者**。失败的结果、8–10 KiB 之间的结果和带图片的结果不被替换，表里另列超限结果中失败的条数与被替换的条数。阈值与次数照抄 SoL-Pi 包的 `THRESHOLD_BYTES` / `FULL_SENDS`，有测试锁定。

局限：会话不记录 Observation Pack 当时是否开启，这里按默认开启套用（用户自带 `sol-pi.json` 关掉它的会话会被低估）；压缩会保留最近一段原文，这里按压缩处截断（偏低）；Compaction Offload 换成指针后不再重发原文，这里仍按原文计（偏高）；缓存命中时重发字节的单价远低于新输入。数值是字节，不是 provider token 或成本，只用来判断先看哪个工具、是否值得开配对实验，不能写成节省量。
