# Qoder 的上游错误帧和令牌过期（2026-12-04）

结论先说：本机 trace 里带状态的错误帧 **100% 是 legacy 信封里的 403**（87 条，0 条 5xx），它们原先被当成可重试的 `upstream_error_frame`：重试预算被永久性拒绝吃掉，用户只看到 `Qoder: upstream_error_frame`，没有任何可操作提示。已做最小修复：401/403 归为 `Qoder: http_<status>`（Pi 不重试），并补登录提示。本轮没有调用其他模型（`qoder/dfmodel` 未参与判定，只做本地统计），没有外部写入，没有动凭据。

## 实测到的

### 一、两类事件的计数

**`qoder:upstream_error_frame`**（本机最新 harvest，窗口 2026-11-06 → 2026-12-04，174 个会话，885 个 Qoder 轮次）：

| 维度 | 计数 |
| --- | ---: |
| 事件（按连续失败归并成一次运行） | 28 |
| 发生在输出内容之前 | 28 |
| 发生在输出内容之后 | 0 |
| 重试过（连续失败 ≥ 2 次） | 22 |
| 连续失败 4 次（预算用尽） | 18 |
| 重试后成功（后续有可用回答） | 2 |
| 用户可见（没有恢复） | 26 |

单次尝试就结束的 6 条逐条看过：3 条是用户在退避期间打断（下一条助手消息是 aborted），1 条是用户改发新消息顶掉重试，2 条是下一条尝试成功。也就是说：**没有出现「可重试的错误帧却没重试」的情况**，重试分类本身是工作的。

**帧状态**（本机 218 个 trace 文件，只读 allowlisted metadata）：

| 帧状态 | 条数 |
| --- | ---: |
| 403（legacy 信封） | 87 |
| 5xx / 其他 | 0 |

87 条里有 85 条正文没命中任何分类关键词，2 条命中 `model`。状态码是唯一可靠的信号，正文不可用（也不该用）。

**「authentication token has expired」**（全量本机会话文本）：

| 出现位置 | 条数 |
| --- | ---: |
| 另一个 provider 的助手错误消息 | 7 |
| Qoder 的助手错误消息 | 0 |
| Qoder 会话里的模型输出（thinking、工具参数、正文引用） | 13 |

也就是说：这句话在本机**不是** Qoder 的错误路径。Qoder 的错误在进入会话前就被消毒成 `Qoder: <code>`，正文不会到用户面前。这也正是问题所在——消毒之后，403 的语义丢了。

### 二、按合同该不该重试、能不能自动刷新

- 合同（`docs/agent/contracts/runtime-resources.md` 第 10 条）把推理前的目录刷新失败、传输失败（`request_failed` / `stream_failed` / `truncated_tool_call`）和 `invalid_tool_arguments` 交给 Pi 的有界重试预算，理由是这些消息以 error 结束、工具调用从未执行。**401/403 不属于这一类**：它不是传输失败，重试不会让它变成 200。
- 实测结果印证了这一点：22 次重试里只有 2 次恢复（7%），18 次把 4 次尝试全花光。这 87 条 403 是纯损失。
- 自动刷新：按合同浏览器凭据由 Pi 原生串行刷新，且「刷新结果 unknown 不重放」；CLI 凭据只读、不自动迁移。**服务端在流里拒绝的令牌不能靠刷新解决**，也不应在收到错误后临时发起刷新（那等于对 unknown 结果重放）。所以正确做法是先给用户明确提示，本轮就是这么做的。

### 三、改了什么

| 文件 | 改动 |
| --- | --- |
| `rotom/extensions/qoder/provider.mjs` | 诊断里出现 401/403 时记为 `rejectedStatus`；流异常若是 `upstream_error_frame`，改抛 `QoderError('http_<status>')`；这类状态不再提前发布终态 metadata，由最终错误统一发布（category=http, http_status=403） |
| `rotom/extensions/qoder/session-policy.mjs` | 新增 `http_401` / `http_403` 提示：本次不自动重试、不自动刷新凭据，用同一账号重新登录后开启新会话 |
| `rotom/extensions/qoder/catalog-refresh.test.mjs` | 三条离线回归：直达帧 403 → 不可重试、旧信封 403 → 不可重试且保留帧诊断、503 仍走可重试的 `upstream_error_frame` |
| `rotom/extensions/qoder/framing-identity.test.mjs` | 401/403 两条提示都会发出，且是 warning |

离线验证：`node --test --test-concurrency=1 rotom/extensions/qoder/*.test.mjs` → 286 通过、0 失败。控制组：把 `provider.mjs` 恢复到改动前，三条新用例里 2 条失败（503 那条照常通过），说明用例能区分新旧行为。

### 四、兼容性影响

- 失败码变了：只有 401/403 这一子集从 `qoder:upstream_error_frame` 变成 `qoder:http_401` / `qoder:http_403`。5xx、无状态码的帧、正文错误、配额、截断、参数未解析的分类全部不变。
- harvest 与周报：这一子集会计到 `provider_error where code=qoder:http_403`，不再计入 `qoder:upstream_error_frame`。历史窗口的数字不受影响（只影响改动之后的会话）。
- observability：这类错误不再写 `pi.ai.qoder.error_code=upstream_error_frame`，改为 `pi.ai.error.category=http` 与 `pi.ai.error.http_status=403`；帧本身的诊断（`legacy_error` + `frame_status_code=403`）照旧发出。
- 没有改 Pi fork，所以不需要 `npm run build:pi` / `check:pi`。
- 没有改凭据、没有新增刷新路径、没有新增工具。

### 五、验收指标（预登记）

| 项 | 值 |
| --- | --- |
| 指标 | 用户可见的 `qoder:upstream_error_frame` / 100 Qoder 轮 |
| 基线 | 26 / 885 = 2.94 / 100 轮（受影响会话 21/174 = 12.1%） |
| minimumTurns | 341（`ceil(1000 / 2.937853)`，`ledger.ts` 的暴露规则） |
| 方向 | 更低 |
| 台账 | `L-2026-12-04-qoder-auth-frame-rejected`，`firstCommit cf5f8d27` |

**这个指标有一半是定义性的**：403 子集按定义搬到了新码上，所以 `upstream_error_frame` 一定会掉。它只能证明「这类失败不再按可重试帧记账」，不能证明「少花了重试」。要证明后者需要 `Qoder: http_403` 出现后紧跟一次可用回答的比例，以及尝试次数分布——这两个今天都不在 weekly 里。报告如实记下这一点。

## 推断的

- **403 的语义**：合同和本地证据都只能说明「上游以 403 拒绝了这次请求」，至于是令牌过期、账号/组织权限、还是某个模型的授权被收回，本机没有可用的正文证据。所以提示文案写的是「凭据或账号权限不被接受」，并列了先重登再查账号/组织两条路径，没有断言一定是令牌过期。
- **87 条 403 是否覆盖全部帧事件**：trace 只覆盖开了 observability 的会话，harvest 里 28 条帧事件对应 trace 未必一一对应。结论「本机记录的帧状态全是 403」只在这个范围内成立；5xx 帧在这一窗口没有出现，不代表不会出现（用例里 503 保留可重试就是为此）。
- **收益估计**：18 次「4 连败」里有 18 次至少浪费了 3 次重试；按 Pi 的指数退避，每次损失几秒到几十秒的等待。具体秒数没有测，报告不写数。
- **为什么规则放在 provider 而不是 transport**：`rotom/extensions/qoder/transport.mjs` 已超过 pre-commit 的 20,000 字节预算（41 KB），任何提交都会被 `scripts/check-staged-file-size.mjs` 拦下，除非先把它拆成两个文件。拆那个解析器是一个独立的、风险更高的改动；而 provider 层本来就在检查 `upstream_error_frame` 诊断并据状态发布终态错误，两条帧路径（直达帧与 legacy 信封）也都在这里汇合。所以把「401/403 是最终失败」这条规则放在这里，一处覆盖两条路径。这是受约束的选择，不是最优解；transport 的拆分仍然待办。

## 需要用户决定的事

1. 要不要把 `transport.mjs` 拆成「请求分发」和「帧解析」两个文件？不拆的话，以后任何帧层的修复都只能绕到 provider 层，或者被 pre-commit 拦下。
2. 401/403 的提示文案现在是「同一账号重新登录 + 开启新会话」。如果 403 更常见的原因是组织/模型授权，文案应该先引导查账号与组织；需要你给出实际语义。
3. 是否要把 `Qoder: http_403` 之后「下一条是否恢复」纳入 weekly？现在 weekly 只有 provider 错误总数，看不出重试是否值得。