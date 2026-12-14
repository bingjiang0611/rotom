# Langfuse 导出（opt-in）

把本机已有的 rotom metadata trace 转发到 Langfuse，用来观察模型/工具耗时与 token 用量。**默认关闭**，只有三个环境变量同时存在时才上报：

```bash
LANGFUSE_PUBLIC_KEY=...        # 项目 public key（cuid 形式）
LANGFUSE_SECRET_KEY=sk-lf-...  # 项目 secret key
LANGFUSE_BASE_URL=https://us.cloud.langfuse.com   # 缺省 https://cloud.langfuse.com
```

- 缺任意一个 key → 完全不创建 exporter，无网络调用。
- `ROTOM_OBSERVABILITY=0` 同时关闭本地 trace 和 Langfuse 导出。
- 密钥只放本机（`~/.config/agent-config/local.md`），不提交仓库、不写进日志或技能文档。

## 发送范围

导出复用 `rotom/extensions/observability` 已经清洗过的属性，不新增采集点：

| 字段 | 来源 | 说明 |
|---|---|---|
| `pi.*` attributes | 本地 trace | 模型、provider、context 占用、工具名、耗时、状态、token 用量 |
| `langfuse.observation.type` | 由 span 名派生 | `pi.ai.request`→generation，`pi.tool.execute`→tool，`pi.agent.*`→agent |
| `langfuse.observation.model.name` / `usage_details` / `gen_ai.usage.*` | 由 `pi.ai.model`、`pi.usage.*` 派生 | Langfuse 只在生成类 observation 上展示模型与 token |
| `langfuse.session.id` / `langfuse.trace.name` | session id、根 span | 会话分组与 trace 名 |

不发送：prompt、模型回复、工具参数、工具结果、错误正文、stream 文本；以及所有 `*.path` / `*.root` 属性——它们含本机用户名和 checkout 路径。

## 传输与失败语义

- OTLP/HTTP JSON → `POST <base>/api/public/otel/v1/traces`，头 `Authorization: Bearer <secret>`、`langfuse-project-id: <public>`、`x-langfuse-ingestion-version: 4`。
- 每 256 个 span 或 5 秒批量发送一次，单请求 10 秒超时。
- 网络失败、5xx、401 都只计数（`/trace` 里的 `failed_requests`、`dropped`），不抛进会话、不重试已发批次、阻塞超过 4 个批次时丢弃新批次。
- 会话关闭时先让 recorder 结束所有 span，再 flush；仍未结束的 span 记为 dropped，不伪装成完整 span。
- `aborted` / `unknown` 用 OTLP status `0`（不算 error）；只有 `error` 是 `2`，避免 Langfuse 错误率被取消操作污染。

## 查看

- `/trace` 显示本地 trace 路径与记录数，以及 `Langfuse export <base>: spans=… dropped=… failed_requests=… healthy=…`。
- 本地文件仍是主要证据；Langfuse 只是同一份 metadata 的远端视图。

## 验证记录

- 单测：`node --test rotom/extensions/observability/langfuse-export.test.ts`（7 例，含关闭、属性白名单、无路径外泄、失败被动、未结束 span 丢弃、fanout、真实会话双写）。
- 真机：2026-12-14 用 US 项目把一份真实会话 trace（60 条记录 → 30 span）转发到 `us.cloud.langfuse.com`，HTTP 200，读回 `pi.ai.request` 为 GENERATION，`model=dfmodel`，usage 含 input/output/cache_read/cache_creation/reasoning，metadata 无 path 类属性。
