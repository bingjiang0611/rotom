# 后台压缩指标

在会话中用 `/trace` 查看本地文件位置和写入状态。在仓库根目录运行：

```bash
node scripts/compaction-metrics.mjs /path/to/observability/session.trace.jsonl
```

脚本只读一个文件，复用 dashboard 的读取上限（尾部 8 MiB、最多 5,000 条记录）。`partial: true`、`parseErrors > 0` 或写入有丢失时，只能解释读到的记录。旧版没有这些指标，观察到 0 条不代表没发生过。没有观测值时显示 `null`。

## 怎么读

- `checks`：每次前台压缩检查一行。`durationMs` 包含扩展检查、等待、应用或回退。`waitMs` 是前台开始取摘要后还需等待的时间；`leadMs` 是取用时摘要已就绪多久。比如 `leadMs: 800, waitMs: 0` 表示提前 800 毫秒就绪。未尝试取用时两项都为空。等待中失败或取消时，等待计到失败或取消，不包含后续同步重试。
- `tokensBefore` 是本次触发时的上下文大小。`estimatedTokensAfter` 是写入检查点后的投影估算，或成功卸载后的估算，不是下一次请求的实测用量。不要拿启动后台任务时的大小代替前台触发值。
- `checks[].outcome` 区分 `deferred`（卸载后推迟）、`compacted`（检查点已提交）、`cancelled` 和 `failed`。新 Pi 直接报告推迟，原始 span 的 `status` 为 `ok`。脚本保留 `status=offload` 供旧读者识别。只有已提交的检查点才关联下一轮的 `preceding_sequence`。
- `observedOffloads` 统计读到的不同卸载记录。新事件使用会话及卸载记录 ID 的联合摘要去重，不保存原始记录 ID。同一卸载即使重载后再次推迟，也只计一次。旧 Pi 仍把推迟报告为取消，旧适配路径仅回溯本次检查内最多 64 个父节点。旧 trace 的 `offload_deferred=true` 按每次已识别的卸载计数，其余缺少明确终态的记录保留原 `status`，`outcome` 为 `null`。
- `candidates`：每个结束的后台候选一行。`generationMs` 从启动计到摘要就绪；候选 span 的总时长还包括就绪后等待取用的时间。用 `checks[].candidateId` 关联 `candidates[].id`，不要按相邻行猜。候选可能在前台检查前就已失效。
- `outcome=applied` 表示已写入检查点。`model`、`thinking`、`stale`、`oversized`、`timeout`、`error`、`offload` 等表示未采用的原因。`not_committed` 表示选中但未提交。`unknown` 不计入确定丢弃数。
- `discardedReportedTokens` 只加总未采用候选在结束前收到的正数用量。Pi 在没有回执时也可能返回全零对象，因此零不算已报告。`discardedIncompleteUsage` 是没有请求记录或缺少回执的未采用候选数。即使 `usageComplete=true`，也只表示每个已启动请求都有正数报告，不代表已核对账单。不要再把这一项加到会话用量。

## 原始 trace

前台 `pi.session.compaction` 与后台 `pi.session.compaction.precompute` 都使用 `pi.compaction.*` 属性。起点记录 `tokens_before`；终点记录 `sequence`（有关联时）、前台的 `precompute_span_id`、`wait_ms`、`lead_ms`、`estimated_tokens_after` 或后台的 `generation_ms`、`outcome`、`request_starts`、`usage_reports`、`reported_tokens`、`usage_complete`。`sequence` 只在同一 runtime 内有意义。

后台起止记录在候选结束时一起写入，保留原始时间戳。正常退出会收尾，强制终止可能没有记录。后台请求不是额外的前台 `pi.ai.request`。不记录提示词、摘要、工具结果、HTTP 头或错误原文。`--no-session` 和 `ROTOM_OBSERVABILITY=0` 不写 trace。

## 首 token 等待

主请求的 `pi.ai.stream.time_to_first_token_ms` 从请求开始计到首个非空增量，`first_token_kind` 区分 `thinking`、`text` 和 `toolcall`。首段可见正文另记 `time_to_first_text_ms`。纯工具轮可以没有正文。旧的 `time_to_first_content_ms` 仍可在块开始时触发，不能代替首 token 计时。

内置摘要有计时时，`pi.compaction.history.*` 和 `pi.compaction.turn_prefix.*` 分别记录对应请求最后一次尝试的 `first_token_ms`、`first_token_kind` 和 `first_visible_text_ms`。旧 `first_thinking_ms` 和 `first_text_ms` 继续表示块开始。未经采用的候选、失败尝试或未收到流增量时，不能从缺失字段推断零延迟。完整配对评测需要[逐请求收集用量与首个增量](compaction-cache-evaluation.md)。
