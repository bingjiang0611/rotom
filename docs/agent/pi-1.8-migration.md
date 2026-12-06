# Pi 1.8.0 对齐

## 范围与来源

- fork：`1.8.0-rotom.1`；产品版本不变，不是 npm 发布或本机安装切换。
- 三方合并 base：上游 `v1.7.0` / `fb0fe823539f6d04850f6e34748c01f01f212e1f`（即 1.7.0-rotom.1 记录的 revision）。
- 目标：上游 `v1.8.0` / `867444aa64f64a5dd69efe74a620530fa5fd37ea`（2026-12-03 发布）。
- 除去不导入的目录与文件后，上游改了 866 个文件，fork 相对 1.7.0 改过 165 个；两边都改的有 31 个：24 个自动合并，6 个文件 7 处冲突，另有 1 个上游删除、fork 修改过的测试。此计数是文件级三方合并结果，不是逐行安全审计。
- 模型目录来自官方 `@earendil-works/pi-ai@1.8.0` 的 44 个数据文件（文件名与 1.7.0 相同，27 个内容有变），从 `registry.npmjs.org` 下载后核对 SHA-512 SRI 与 SHA-1，再更新 `FORK.json` 的逐文件摘要。
- 运行时仍是八包。外部运行时依赖变化：`cross-spawn` 7.0.6 → 7.1.2（由 npm 放在 `pi-coding-agent` 与 `pi-mcp` 之下，不再提升到顶层），`minimatch` 11.0.3 → 11.0.9；runtime lock 从 123 项变为 124 项。

## 不导入的上游内容

与 1.7.0 相同：`apps/`、`.github/`、`.pi/`、`.husky/`、`AGENTS.md`、`.npmrc` 及 chord 的两份存储夹具。本次上游只修改了其中的 `.github/APPROVED_CONTRIBUTORS`、`.github/workflows/env-daemons.yml` 与 `AGENTS.md`，没有新增需要登记的维护文件；`FORK.json` 的省略清单不变。

## 与上游不同之处

- `cacheWarming` 与 Anthropic message threads 两处默认值沿用 [1.5.2 的理由](pi-1.5-migration.md#与上游不同的两处默认值)，本次上游没有改动相关文件。
- **`pi.appendUsage` 两种写法并存**。fork 自 `1.3.0-rotom.2` 起提供位置参数 `appendUsage(kind, provider, model, usage, note)`；上游 1.8.0 独立加入了同名 API，但参数是记录 `appendUsage({ kind, provider, model, usage, note })`。会话里写入的 `usage` 条目格式两边相同。合并采用上游的记录式签名与文档，并在 loader 里保留位置参数写法（`types.ts` 中标为 deprecated 的重载）：vendored `sol-pi-0.1.1-rotom.7` 的 Evidence-Preserving Reducer 仍按旧签名调用，若不保留，它会把 `kind` 字符串当作记录传入，写出缺字段的 usage 条目。改 SoL-Pi 调用方需要重新打 vendored 归档，不在本次范围。`agent-session-runtime.test.ts` 的原有用例保留位置参数写法以覆盖兼容路径，上游新增的 `agent-session-extension-usage.test.ts` 覆盖记录式写法。
- 上游把 `copilot-request-size-overflow.test.ts` 改名为 `request-size-overflow.test.ts`（并加入 OpenCode Go 的 48 MiB 用例）。rotom 在旧文件里加的 Qoder `http_413` 压缩恢复用例移到新文件末尾，断言不变。
- `ai/test/model-cost-tiers.test.ts` 中上游新增的 “bundled pricing tiers” 用例写死了 `gemini-2.5-pro` 的分段价格。上游测试跑在构建时现生成的目录上，而发布的 `pi-ai@1.8.0` 目录里该模型已没有长提示分段价格，OpenRouter 也删除了它。fork 改为从内置目录里为每个 provider 取第一个单分段模型，并用它自己的价格断言阈值两侧的计费，测试目的不变，不随目录调价失效。

## 主要行为变化（来自上游）

- **MCP `2026-07-28`**：仍先发 `initialize`，现有 server 行为不变；拒绝 `initialize` 的 server 改用无状态版本，并通过 `subscriptions/listen` 跟踪工具列表变化。`mcp.json` 可写 `"protocol": "2026-07-28"` 强制使用，另发布了 `mcp.json` 的 JSON schema。
- **`SessionManager.open(path)` 不传 `sessionDir`**（breaking）：`/new`、`/fork`、`/clone` 建在该 cwd 的默认会话目录，不再建在被打开文件所在的文件夹；`usesDefaultSessionDir()` 改为表示是否给了自定义目录，新增 `getCustomSessionDir()`。rotom 自有调用点 `rotom/extensions/context-layers/live.mjs` 与 `rotom/extensions/third-party/fixtures/workflow-parent.mjs` 在 open 之后只继续追加同一文件，不调用这三个命令，不受影响。vendored `pi-subagents` 的 `fork-context.ts` 显式传入父会话的 `getSessionDir()`，分支文件仍写在原目录；在 1.8 里这会被视为自定义目录，只影响子会话恢复提示是否带 `--session-dir`。
- **Windows Git Bash 的命令传递**（breaking）：`getShellConfig()` 对 `bash.exe`（WSL 启动器除外）返回 `commandTransport: "env"`，命令放进 `SHELL_COMMAND_ENV_VAR` 指定的环境变量。rotom 自有代码只有 fork 内的 bash 工具使用它，见下文冲突处理；产品主要运行在 macOS，未在 Windows 上验证。
- **OpenRouter 图像 API 改名**（breaking）：原 chat-completions 图像 API 改叫 `openrouter-chat-images`，`openrouter-images` 改指 `POST /images`；1.7.0 存下的模型在加载时迁移。rotom 自有代码没有引用。
- **重试与压缩分类**：Google `MALFORMED_RESPONSE`、Bedrock `Throttling error:` 前缀、网关 `upstream SSE stream failed` 加入可重试；OpenCode Go 请求体超限改为触发压缩而不是重试。
- 同一 tick 到达空闲会话的两个 `prompt()`，第二个排入第一次运行；终端没有 SIGHUP 就消失时按 SIGHUP 流程清理并以 129 退出；换 cwd 恢复的会话不再被当成自定义会话目录；每个已加载 skill 不再常驻整份 `SKILL.md`。
- 依赖安全升级：`cross-spawn` 7.1.2（Windows `cmd.exe` 命令注入），`minimatch` 11.0.9（长通配模式慢编译与缓存增长）。
- 多个 provider 的修复（OpenRouter/Bifrost 的 Claude thinking 签名、Gemini URL-safe 签名、Groq 可选参数、DeepSeek 提示更新、Codex WebSocket 历史重发）及 TUI 输入修复（`modifyOtherKeys`/Kitty 下的大写与符号、预填光标、undo）按上游原样保留。

## 冲突的解决方式

| 文件 | 处理 |
|---|---|
| `ai/src/utils/retry.ts` | rotom 已把错误分类表拆到 `retry-patterns.ts`；保留拆分后的导入，把上游新增的三条模式（`^throttling error:`、`upstream.?sse.?stream.?failed`、`provider stopped with: malformed_response`）按原位置与注释加进 `retry-patterns.ts`。 |
| `core/extensions/types.ts`、`core/extensions/loader.ts`、`core/agent-session.ts` | 采用上游的 `UsageRecord` 与记录式 `appendUsage`；loader 另接受位置参数，见上一节。 |
| `core/tools/bash.ts` | 采用上游的 `argv`/`stdin`/`env` 三种传递方式；环境仍先经 rotom 的 `commandEnvironment()` 剔除内部变量，再加上 `SHELL_COMMAND_ENV_VAR`。 |
| `modes/interactive/interactive-mode.ts` | rotom 的 `authenticationCopy` 导入与上游新增的 `resolveTreeNavigationTarget` 导入并存；登录后的模型选择逻辑自动合并，rotom 的 `selectionGuidance` 与上游 llama.cpp 的 `selectionStatus` 都保留。 |
| `test/suite/regressions/copilot-request-size-overflow.test.ts` | 上游删除（改名），rotom 用例移入 `request-size-overflow.test.ts`。 |

合并后另有两处测试跟进：`test/model-selector.test.ts` 中上游新增的 `/model <term>` 用例按 rotom picker 的 `onSelect(model, thinkingLevel)` 补上第二个参数；`test/rotom-product.test.ts` 的假 `SessionManager` 补上 `getCustomSessionDir()` 与 `getSessionDir()`（上游恢复命令改用它们）。

## 验证与边界

环境：Linux x64 云端容器，Node 24.22.3 / npm 11.19.1；构建另用 Node 22.23.5 / npm 10.9.9 做了一次对照。只使用本地 fixtures、faux provider 与隔离 HOME，没有发起真实模型请求。构建、测试与安装以非 root 用户在工作树副本里执行，产物再拷回；拷回后在原树上 `check:pi` 通过。

| 检查 | 结果 |
|---|---|
| `npm run build:pi`（非 root，隔离 HOME/cache） | 通过；锁定安装 + 上游 offline build，8 批定向回归 1262 通过 / 3 跳过 / 0 失败。Node 22 与 Node 24 各构建一次，八个归档字节相同 |
| runtime lock | Node 22 自带的 npm 10.9.9 在 `npm install --package-lock-only` 时丢掉了 `pi-ai` 下嵌套的 `agent-base@9.0.0`，生成的 lock 无法 `npm ci`；npm 11.19.1（Node 24，仓库要求的版本）生成的 lock 正确，提交的是后者。构建器未改 |
| `npm run check:pi` | 通过；源码与构建器摘要匹配，八个归档、runtime lock 与 product-config 同步 |
| 安装后的 runtime | `npm ci` 按锁安装 124 个包；第三方按 vendor README 的参数（`--omit=optional --legacy-peer-deps`）安装；`rotom --version --verbose` 报 `Pi fork 1.8.0-rotom.1`；installed dist 中可找到 `appendUsage` 的位置参数分支、`launcherArgCount`、`SHELL_COMMAND_ENV_VAR`、`getCustomSessionDir`、`supportsMessageThreads`，以及 `pi-ai` 新增的 SSE 重试模式与 rotom 的 Qoder 413 溢出模式 |
| fork 各运行时包的全量 suite（非 root，`env -i`） | agent 101、mcp 199、telemetry 52 全部通过；codemode 243 通过 / 3 跳过；schema 8744 通过 / 9 预期失败 / 2 跳过；tui 以 `npm test` 退出码 0；ai 2147 通过 / 895 跳过 / 1 失败；coding-agent 3496 通过 / 53 跳过 / 1 失败。ai 的失败是 `anthropic-message-threads` 中按上游默认开启 threads 断言的一项，与 rotom 的 opt-in 默认值冲突，合并前的提交上同样失败；coding-agent 的失败是需要访问 OpenRouter 的 `model-catalog-protocol`，离线环境下失败，合并前就存在 |
| fork 根 `tsc --noEmit` | 20 个错误，全部在 rotom 自有测试文件（`agent/test/error-message-tool-calls.test.ts`、`ai/test/retry-limits.test.ts`、`coding-agent/test/footer-width.test.ts`）；合并前的提交上错误完全相同，未在本次处理。源码部分由 offline build 的 `tsc` 覆盖并通过 |
| `rotom/bin/check-personal` | 退出码 0。Node 测试段 643 项：640 通过 / 3 跳过；Provider 离线矩阵 10 项 PASS；Goal 99/99；默认工具面 footprint 的 deterministic gate PASS。首次运行有 3 项失败，原因都在本次或环境：`THIRD_PARTY_NOTICES.md` 的 Pi 版本未更新（已改）、容器缺 `sqlite3` 使 TCC 探测返回 `probe-unavailable`、`packages/rotom-subagents` 未安装开发依赖；补齐后重跑通过 |
| `ROTOM_DEFERRED_TOOLS=0` 完整工具面 footprint | deterministic gate PASS（1.7 时记录的 83 bytes 既有漂移已不存在） |
| `verify-pi-runtime.test.mjs`、`npm run test:distribution` | 41/41、39/39 |
| `python3 scripts/audit-public.py --root .` | PASS；13,554 个文件，0 findings。新增 4 行上游公开示例：`chord/docs/benchmarks.md` 中上游维护者的 Node 路径，以及 `env` 包两处 Rust 测试与一处 TS 测试里用来验证“远程网关不接受明文 http”的 RFC 1918 示例地址。每行都与 `v1.8.0` 同路径逐字节核对后，按精确路径 + 行 SHA-256 写入 `scripts/pi-public-examples.json` |
| 审计器回归 `test_audit*.py` | 21/21 |

未做：真实 Provider/付费调用、真实 Chrome、桌面 TUI 验收、macOS 上的构建与测试、Windows Git Bash、只支持 MCP `2026-07-28` 的真实 server、`npm run pack:release`、`npm publish`、替换存活安装。`cross-spawn`/`minimatch` 升级后的真实子进程与 glob 行为，以及 vendored 第三方包（pi-subagents、pi-goal、sol-pi、pi-computer-use）在新会话目录语义下的行为，只有离线证据。

文件大小门禁：本次提交含 224 个超过 20,000 bytes 的 fork 文件（上游合并结果），另有 rotom 自有的 `scripts/pi-public-examples.json`（21,516 bytes，合并前 20,653，本次登记 4 行上游示例）。用户明确批准仅本次同步一次性豁免，与 1.4、1.5、1.7 同步相同；不修改门禁规则，不豁免构建、行为测试或公开审计。
