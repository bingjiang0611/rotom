# 后台压缩指标

在会话中用 `/trace` 查看本地文件位置和写入状态。在仓库根目录运行：

```bash
node scripts/compaction-metrics.mjs /path/to/observability/session.trace.jsonl
```

脚本只读一个文件，复用 dashboard 的读取上限（尾部 8 MiB、最多 5,000 条记录）。`partial: true`、`parseErrors > 0` 或写入有丢失时，只能解释读到的记录。旧版没有这些指标，观察到 0 条不代表没发生过。没有观测值时显示 `null`。

## 怎么读

- `checks`：每次前台压缩检查一行。`durationMs` 包含扩展检查、等待、应用或回退。`waitMs` 是前台开始取摘要后还需等待的时间；`leadMs` 是取用时摘要已就绪多久。比如 `leadMs: 800, waitMs: 0` 表示提前 800 毫秒就绪。未尝试取用时两项都为空。等待中失败或取消时，等待计到失败或取消，不包含后续同步重试。
- `tokensBefore` 是本次触发时的上下文大小。`estimatedTokensAfter` 是写入检查点后的投影估算，或成功卸载后的估算，不是下一次请求的实测用量。不要拿启动后台任务时的大小代替前台触发值。
- `observedOffloads` 只数本次检查后同分支新增的 SoL-Pi v1 卸载记录。最多回溯 64 个父节点；不确定时不计。重复检查同一记录不再累加。原始 trace 仍保留 Pi 取消这次压缩的 `aborted` 状态，脚本用 `offload_deferred=true` 将它单列为 `offload`。通用 dashboard 的取消数不是压缩故障数。
- `candidates`：每个结束的后台候选一行。`generationMs` 从启动计到摘要就绪；候选 span 的总时长还包括就绪后等待取用的时间。用 `checks[].candidateId` 关联 `candidates[].id`，不要按相邻行猜。候选可能在前台检查前就已失效。
- `outcome=applied` 表示已写入检查点。`model`、`thinking`、`stale`、`oversized`、`timeout`、`error`、`offload` 等表示未采用的原因。`not_committed` 表示选中但未提交。`unknown` 不计入确定丢弃数。
- `discardedReportedTokens` 只加总未采用候选在结束前收到的正数用量。Pi 在没有回执时也可能返回全零对象，因此零不算已报告。`discardedIncompleteUsage` 是没有请求记录或缺少回执的未采用候选数。即使 `usageComplete=true`，也只表示每个已启动请求都有正数报告，不代表已核对账单。不要再把这一项加到会话用量。

## 原始 trace

前台 `pi.session.compaction` 与后台 `pi.session.compaction.precompute` 都使用 `pi.compaction.*` 属性。起点记录 `tokens_before`；终点记录 `sequence`（有关联时）、前台的 `precompute_span_id`、`wait_ms`、`lead_ms`、`estimated_tokens_after` 或后台的 `generation_ms`、`outcome`、`request_starts`、`usage_reports`、`reported_tokens`、`usage_complete`。`sequence` 只在同一 runtime 内有意义。

后台起止记录在候选结束时一起写入，保留原始时间戳。正常退出会收尾，强制终止可能没有记录。后台请求不是额外的前台 `pi.ai.request`。不记录提示词、摘要、工具结果、HTTP 头或错误原文。`--no-session` 和 `ROTOM_OBSERVABILITY=0` 不写 trace。
