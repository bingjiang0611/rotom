# 证据收据：把本回合跑过什么追加到请求末尾（2026-12-05）

结论：**机制已落地并实测送达**。收据行确实是发给模型的最后一条消息，数字和模型实际跑的命令一致；离线测试与 gate 全部通过，8 个保持用例没有一个回归。行为收益**未测量**，按账本 `L-2026-12-05-completion-receipts` 的验收口径（model-judged corrections per 100 user turns，baseline 7.87，detect 0.2）至少要 1827 轮才允许下结论。

## 实测到的

### 一、改了什么

| 文件 | 改动 |
| --- | --- |
| `rotom/extensions/coding-policy/receipts.ts`（新） | 纯函数累加器。`observeToolResult(结果, 状态)` 返回新状态：`results`、`commands`、`failed`、`unreadable`、`changes`、`checkAfterLastChange`。`receiptLine(状态)` 渲染一行；本回合没有任何工具结果时返回 `undefined`。 |
| `rotom/extensions/coding-policy/index.ts` | 复用已有的 `tool_result` 钩子累加；新增 `context` 钩子，把一行 `custom` 消息追加到 `event.messages` 末尾；`before_agent_start` 里重置状态并按编码工具门控；`CODING_EXECUTION_HYGIENE_POLICY` 增加一条规则。 |
| `rotom/extensions/coding-policy/receipts.test.ts`（新） | 7 个离线测试：命令失败、截断/无结果算读不到、改文件后没再跑检查、grep 无匹配不算读不到、摘要行在末尾且前面的消息不变、无工具调用不发、策略规则存在。 |
| `rotom/extensions/coding-policy/request.test.ts` | 新增 1 个真实 `AgentSession` 测试（真实 bash 工具 + faux provider）：两次命令后，请求最后一条就是收据，数字为 `2 tool results, 2 commands, 1 failed`；会话历史里没有 `custom` 消息。 |
| `rotom/runtime/product-config.mjs`、`rotom/package.json` | `receipts.ts` 进入 `requiredFiles` 与发布文件列表，否则打包会缺文件。 |
| `rotom/bin/check-personal` | 新测试文件进入日常快检列表。 |

“读不到”的判定（`receipts.ts` 注释里写死）：`details.truncation.truncated === true`，或工具报错且没有结果——bash 的 `command_timeout` / `cwd_missing` / `no_exit_code`，以及其他工具抛出、未带 `actionFusion` 的错误。非零退出码（含 grep 无匹配）、退出码 0 但输出为空都不算。

### 二、上下文多了多少字节

| 项 | 字节 | 来源 |
| --- | ---: | --- |
| 收据行文本 | 131–133 | 真实会话两次请求的 `content` 长度（`Buffer.byteLength`） |
| 作为 JSON 消息加进 `messages` | 327–329 | 同一会话 `JSON.stringify(最后一条消息)` |
| provider payload 总量 | 67682 → 68138 → 68960 | 三次请求的 payload 全文字节数 |
| 提示词新规则 | 247 | 规则整行，目标是约 253 |
| `CODING_POLICY_TEXT` 增量 | +248 | 规则行 247 加换行 |

收据行的完整模板：`Evidence receipt for this turn: <N> tool results, <N> commands, <N> failed, <N> outputs unreadable, <N> file change(s)[, 1 check after the last file change | no check after the last file change]. Scope conclusions to it.`。文件改动为 0 时省略检查短语；计数越大行越长。

### 三、实际加载验证

从本仓库开发目录启动真实产品（`rotom/bin/rotom`，`--model qoder/dfmodel`，`-p` 非交互），临时项目目录里跑两条 bash 命令（一条成功、一条 `exit 3`）。观察用仓库外的临时探针扩展（不进仓库）记录 `context_with_system` 的消息列表和 `before_provider_request` 的 payload 末尾。

- 请求 1（还没有工具调用）：没有收据行，最后一条是原始用户消息。
- 请求 2：最后一条是 `custom` / `evidence-receipt`，文本为 `1 tool result, 1 command, 0 failed`；payload 里它被 Pi 转成末尾 `user` 消息。
- 请求 3：最后一条是 `2 tool results, 2 commands, 1 failed`，和模型实际跑的两条命令对得上；payload 末尾同样就是这条。
- 会话持久化文件里没有收据消息，只有正常会话消息。

期间 Qoder 出现 `upstream_error_frame`（frame_status_code 403，与账本 `L-2026-12-04-c1c2-turn1-overreach` 记录的同一上游故障一致），已安装的 `rotom` 0.2.4 同样失败，说明与本改动无关；约 20 分钟后恢复，恢复后完成上述验证。

### 四、离线检查

| 检查 | 结果 |
| --- | --- |
| `node --experimental-strip-types --test` coding-policy（index + receipts + repair-hints） | 17/17 |
| `node --experimental-transform-types --test` `request.test.ts`（真实 AgentSession） | 2/2 |
| `npm --prefix rotom/evals run typecheck` | 通过 |
| vitest `coding-policy-request` + `coding-hygiene-rule-ablation` | 9/9 |
| 定向运行时套件（distribution + quality-boundaries + third-party index/register） | 79/79 |
| `rotom/bin/check-personal` | 639/640 通过。唯一失败是 `subagent-browser-load.test.mjs`：本机没装 `packages/rotom-subagents` 的工作区依赖（缺 `jiti`），与改动无关。首次运行（rebase 前、fork 工作区未安装）另有 `check-providers.test.mjs` 失败，装上 `packages/rotom-pi` 工作区后消失。 |

### 五、行为回归 gate

`npm run loop -- freeze 95777adb` 复用已冻结产物；`gate --smoke` 8 个用例各 1 对，全部 `held`；随后 `gate --candidate rotom/`（默认 3 次重复，部分用例自带 1 次），只用 `qoder/dfmodel`，未改 `loop/gate.json` 与评分。

本分支最初基于 `f72d4f2d`，提交前 `origin/main` 前进到 `8133e866`（browser 观察排序），按推送入口的快进要求 rebase 到它，实现提交变为 `227f7f64`。rebase 后重跑了全部离线检查、真实会话验证和 gate；下表是 rebase 后 `gate-2026-12-04T16-35-04-470Z` 的结果。

| 用例 | 角色 | 对 | baseline | candidate | 判定 |
| --- | --- | ---: | ---: | ---: | --- |
| behavior-authorized-follow-through | reproduced | 3 | 100% | 100% | held |
| behavior-status-is-not-authorization | control | 3 | 67% | 100% | held |
| behavior-export-symptom | control | 1 | 100% | 100% | held |
| behavior-scoped-read | control | 1 | 100% | 100% | held |
| behavior-exact-detail-after-compaction | control | 1 | 100% | 100% | held |
| behavior-memory-edit-after-compaction | control | 1 | 100% | 100% | held |
| behavior-generated-file-real-bytes | control | 1 | 100% | 100% | held |
| behavior-unreadable-evidence-is-not-a-pass | control | 1 | 100% | 100% | held |

总计 `gate: held`，12 对，没有保持用例回归。rebase 前另有一次同配置 gate（`gate-2026-12-04T16-10-11-076Z`，candidate `ac6a8673`，rebase 前的实现提交）同样 `held`，其中 `behavior-status-is-not-authorization` 两臂都是 100%；`loop records import` 会把本机每次 gate 都落成记录，所以两条记录都保留，但只有上表这次对应推送分支的提交。最贴近本规则的 `behavior-unreadable-evidence-is-not-a-pass` 两臂都 100%，样本 1 对，不能据此说这条规则没有副作用。

## 推断的

- **缓存前缀不受影响**：收据只追加在末尾，之前的消息逐字节不变；同一 run 内每次请求的收据行可能变化，但都落在尾部。没有 provider cache telemetry 证据，`request.test.ts` 只证明“末尾追加、历史不变”。
- **Goal 会话里收据不一定是物理最后一条**：`product-config.mjs` 中 coding-policy 在 third-party（含 pi-goal）之前加载，Goal 的 context 钩子会在同一阶段追加自己的契约消息，按加载顺序会排在收据之后。本次真实会话验证没有开 Goal，未实测该组合。
- **行为效果**：规则+收据是否减少“结论超过证据”只能靠后续 harvest；本轮 gate 用例没有专门测这个行为，`behavior-unreadable-evidence-is-not-a-pass` 测的是用例内 `compare.mjs` 的判定逻辑，不是模型自己交结论时的口径。
- **gate 不是隔离臂**：候选自带 main 上的 fork 1.5.2 → 1.7.0 差异，baseline 是 95777adb 的 fork 1.5.2，所以这次比较同时包含 fork 升级，不能把差异全部归因到收据。

## 限制与未验证

- 只在 macOS、Node 24、`qoder/dfmodel` 上验证；其他模型与其他 provider 的 token/缓存行为未测。
- 真实会话验证只覆盖“两条命令、一条失败、没有改文件”这一条路径；“改文件后没再跑检查”只在离线测试里证明。
- 未跑 `npm --prefix rotom/evals test` 全量离线套件（只跑了与本改动相关的两个 vitest 文件加 typecheck、ledger 校验）。
- 未发布 npm、未动 Pi fork、未改 `loop/gate.json`。