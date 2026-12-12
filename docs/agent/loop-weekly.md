# 每周检查合同

固定步骤见 [优化循环 §⑥](optimization-loop.md#⑥-账本与节奏)。本节保留报告字段与验收统计细节。

节奏（四档总表见 [循环运营合同](loop-ops.md)）：

- **每周四**：`loop weekly`，随后 `loop status` 看四个运营数字与待办。它自己跑 28 天 harvest，写 `~/.rotom/loop/weekly-<YYYY-MM-DD>/`（`report.md` + `summary.json`，0700/0600，不入 Git）。三段内容：
  1. North Star v2 总计、按模型、按产品版本（每行带 95% Poisson 区间和去掉最大一次会话后的敏感度列）；按模型的拆分只是观察数据：每段会话归给回答 turn 最多的模型，各模型承担的任务不同，**不能排除选择偏差**；周报与 `loop/results/weekly` 记录都带 `metricVersion`（北极星口径：`v2.0` 原版、`v2.1` 自 2026-12-04、`v2.2` 自 2026-12-08）。只有口径相同且已知的记录能放在一起比较；缺字段视为未知口径，跨口径或未知时 `loop status` 拒绝跨机/跨周比较并打印原因；
  2. 每条 `decision=shipped` + `evidence=unmeasured` 的记录：用它自己的 `acceptance` 只看验收起点之后的数据，给 `improved / no-change / worse / insufficient-exposure / no-metric`；没声明指标报 `no-metric`，不猜。暴露量 = 基线速率预测出 10 个事件的 turn 数，预先登记且由 `loop ledger` 校验；没到量只报 `insufficient-exposure`。到量后用单侧精确泊松检验（alpha 0.05），`no-change` 只表示没显出差异，并给出还差多少天。机制记录还登记“首个包含该修复的提交”（`acceptance.firstCommit`）：只有会话自己记录的 build commit 是该提交或其后代（`git merge-base --is-ancestor`）时才计入 turn；没有 build commit 的会话一律 unknown，另报条数。release 标签是从会话文本里匹配出来的，不再参与验收。`loop versions` 用同一份 harvest 打印产品版本时间线（谁切换的未知）；
  3. 按 provider 的“用户可见失败/100 turns”，以版本切换时刻分为 before/after 两段；失败归到其会话所在的段。
  4. 加 `--classify` 时多一段“模型判定纠正 / 100 轮”：qoder/dfmodel 判出的置信度 ≥0.7 的纠正，和关键词纠正并排显示，**不进北极星 v2**。只判私有缓存里还没有的消息，每周约 600 条。**每次运行默认最多新调 800 次模型**（`--classify-limit N` 可改，`all` 表示不限）。截断时报告会明写“Truncated: judged X of Y candidates; no rate is reported this week”，只报计数、不报比例。“X 没判到”（`--classify-limit` 截断或 `unknown`）时同样只报计数、不报比例；前一轮回复没正常结束的消息不判，所以这一列是下限。**新机器或私有缓存为空时，先单独跑一次不限量补判**（`loop weekly --classify --classify-limit all`，或不写 `--weekly` 的 `loop harvest --classify --classify-limit all`），把缓存补满再按周跑；否则默认上限会把每周都变成“只有计数”。启用依据是 2026-12-01 的 mac3 留出集（召回 86.7%、准确率 92.9%，准确率 95% 区间下界 68.5%，见 [留出集记录](classifier-holdout-mac3-2026-12-01.md)）。至少并行 4 周后，再由用户决定要不要定义包含它的 v3 口径。

  报告里有一段“提供方报告的模型”：按请求的模型和提供方说实际回答的模型统计回复数。同一个请求模型在窗口里对应了不止一个报告模型时会加粗提示，这时不能把跨周的变化直接算成 rotom 的效果，要先按报告模型拆开。只有包含 qoder `responseModel` 记录的版本才有这段数据；更早的版本全是 `unreported`。**2026-12-06 mac3 实测：qoder 对 `dfmodel` 的回复报的是 `auto`**（路由名，三次一致，见[记录](label-agreement-mac3-2026-12-06.md)），所以这一列只能发现路由名变化，看不出 `auto` 背后换了模型；它不能证明“没换模型”。周记录（`loop/results/weekly`）里同样存这几列，只有模型名和次数。
  验收指标可以用 `user_correction_model`（模型判定的纠正）。这类事件只有 `loop weekly --classify` 判完全部候选时才存在，否则一律记 `insufficient-exposure`，不把“没判”读成“零纠正”。验收记录可写 `detect`（要检出的相对变化，0.05–0.9）：最少轮数改为单侧泊松检验、α=0.05、80% 把握检出这个变化所需的轮数（不低于十个事件的下限），同样由 `loop ledger` 校验，事先登记、事后不可改。例如基线 7.87/100 轮、`detect: 0.2` 要 1,827 轮。

  验收分母与基线同口径：单 provider 记录只计该 provider 回答的 turn；provider 错误只计未恢复的事件。到量后并列三项单侧精确泊松检验：原计数、去掉事件最多会话的事件和 turn、发生事件的会话数 / 暴露会话数（与同口径历史会话基线比）。三项不一致或缺一项记 `uncertain`，不宣称改善或变差。额度重试另看每个错误的可见 assistant 尝试数与上限 1，不把缺少观测当成零次。

  版本切换时间写在 `rotom/evals/loop/weekly.json`。看完报告再决定要不要深度分诊某条记录；不因为新数字改判定规则。
- **暴露期内**：每周只跑一次 `weekly`，只做一个聚焦修复。暴露期没走完的记录只报 `insufficient-exposure`，不构成开大轮的理由。**大轮只在两种情况下开**：出现新的可复现失败，或某条记录的暴露期走完。
- **每次相关改动**：`gate`。改 coding-policy、工具描述或续跑/停止逻辑之前先跑 `loop replay-gate --product <候选产品>`：只要有一条用例在候选上仍然失败，这次改动就不该进下一轮。用例与检查只存本机 `~/.rotom/loop/replay-cases/`（0700/0600，不入 Git），`gate.json` 的 `replays` 只登记 id、`kind: "replay"` 与脱敏摘要；产品没启动或没跑完记 `unknown`，不算通过。
- **每次发版**：`gate` + 记录当周介入率；Terminal-Bench `release-smoke` 接入 Linux 容器后加入发版检查（见 `rotom/evals/README.md`）。
