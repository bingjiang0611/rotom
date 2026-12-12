# Pi 1.10.0 对齐

## 范围与来源

- fork：`1.10.0-rotom.1`；产品版本不变，不是 npm 发布或本机安装切换。
- 三方合并 base：上游 `v1.9.1` / `85d8aa1104042064da11f68c1f77cbd931dbb769`（即 `1.9.1-rotom.1` 记录的 revision）。
- 目标：上游 main 上的 “Release v1.10.0” 提交 `23b38e60d3506a7fefc2b31db65e680f4d7a8350`（2026-12-11）。上游这次**没有打 `v1.10.0` tag**，所以用这一提交作来源；核对方式：npm 上 `@earendil-works/pi-coding-agent@1.10.0`（`latest`，2026-12-11 发布）的 `CHANGELOG.md`、`README.md`、`package.json`、`docs/codemode.md`、`docs/extensions.md` 与该提交同路径逐字节相同。若上游之后补打的 tag 指向别的提交，以 tag 为准重新核对。
- 除去不导入的内容，上游改了 135 个文件，fork 相对 1.9.1 改过 165 个；两边都改的 19 个：13 个自动合并，6 个文件有冲突。上游修改的已省略文件只有 `.github/workflows/ci.yml` 与 `p4-mac.yml`，省略清单不变。
- 模型目录换成官方 `@earendil-works/pi-ai@1.10.0` 的数据文件，从 `registry.npmjs.org` 下载后核对 SHA-512 SRI 与 SHA-1；45 个文件名不变，13 个内容有变。运行时外部依赖不变，runtime lock 只有八个 fork 归档变化。

## 上游主要变化

- **GPT-6.3 Astra**：加入 `openai` 与 `openai-codex` provider；它拒绝 `none`/`minimal` 推理强度，所以没有 thinking `off`。
- **Pending namespace（含破坏性变化）**：新增 `pi.registerPendingNamespace(namespace, ready)` / `pi.getPendingNamespaces()`。仍在连接的 MCP server 不再让所有 codemode 脚本等它启动：只有调用或查询它的那部分脚本等待，最多一分钟。随之 `codemode` 工具的 `reachesTools` 不再返回工具，靠它在 `tool_call` 里晚注册工具的扩展要改用 pending namespace。rotom 的扩展与 runtime 不使用 `reachesTools`，也不调用新 API（已检索 `rotom/extensions`、`rotom/runtime`、`packages/rotom-subagents`）。
- **llama.cpp 思考等级**：按 chat template 报告的等级提供 `/thinking` 选项，并以 `enable_thinking: true` 发送，服务端设 `reasoning = off` 时也能开启思考。
- **长对话渲染**：常规模式复用屏幕上方未变化的行，5 万行对话每帧约 57 ms → 8 ms；非 ASCII 文本（如西里尔字母）换行约快 8 倍。
- **不再自动播放 Radius 启动动画**：上游自己加了 `RADIUS_INTRO_ENABLED = false`，与 1.9.1 时 rotom 的处理一致。
- 修复：扩展在模型切换后读到的 system prompt `model` 分区仍是旧模型；缓存预热后 provider 返回的模型 ID 与配置不同时误报“切换了模型”；经 symlink 或 Windows 大小写差异到达的同一 `AGENTS.md` 被加两次（扩展发现与文件编辑队列同样去重）；Qwen Token Plan 有思考开关的模型把 `off` 变成 `low`。

## 冲突的解决方式

| 文件 | 处理 |
|---|---|
| `coding-agent/src/modes/interactive/interactive-mode.ts` | 保留 rotom 的 `time("interactive.ready")`，其后接上游的 `RADIUS_INTRO_ENABLED` 判断；1.9.1 时 rotom 为不自动播放加的分支随之由上游开关取代。 |
| `scripts/check-entry-graphs.mjs` | durable `./images/fit` 预算：上游从 100 调到 102，rotom 拆出的 `retry-patterns.ts` 再多 1 个文件，取 103，注释合并说明两处来源。durable 不是运行时包。 |
| `codemode/src/runtime/execution.ts` | `ExecutionOptions` 同时带上游的 `pendingNamespaces` / pending 执行器与 rotom 的 `directOnlyTools`，两者都传进 sandbox；确定性运行传 `pendingNamespaces` 与空 `directOnlyTools`。 |
| `codemode/src/runtime/vm.ts` | prelude 参数顺序：`data.pendingNamespaces` 之后是 `data.directOnlyTools ?? []`。 |
| `codemode/src/runtime/prelude-source.ts` | 签名 `(bridge, toolsJson, globalsJson, storeJson, pendingJson, directOnlyJson)`。direct-only 检查仍在 `guard()` 最前，先于精确匹配、大小写/标点回退、命名空间回退，也先于上游新加的 pending 等待，所以 `model-only` 工具即使名字落在 pending namespace 里也立即报 “cannot be called from a script”。 |
| `coding-agent/src/extensions/codemode/execute.ts` | 上游把工具调用改为经 `rows.start` 登记（pending 调用也走这里）。rotom 的单脚本嵌套调用上限（200 次）移进 `rows.start`，使经 pending namespace 的调用同样计数；`directOnlyTools` 的计算不变。 |

## 新增回归

`coding-agent/test/suite/agent-session-codemode.test.ts`：“stops a script whose calls through a pending namespace pass the nested-call limit”。注册一个永不就绪的 pending namespace `lab`，脚本调用 `tools.lab.echo` 201 次，断言返回错误且含 “Stopped after 200 nested tool calls in one script.”。变异检查：临时去掉 `rows.start` 中的上限判断后，该用例因脚本挂到超时而失败；恢复后通过（套件 33/33）。

## 工具面 footprint

默认工具面与完整工具面的工具元数据和 1.9.1 相同：默认 29 个工具，规范化 schema 33,956 / guideline 13,102，deterministic gate PASS；`ROTOM_DEFERRED_TOOLS=0` 完整面 50,889 / 15,018，仍是 1.9.0 时记录的 +285 既有漂移（gate REGRESSION，未处理、未并入合同）。system prompt 16,812 bytes，与 1.9.1 相同。均为静态 bytes，不是 provider token、成本或延迟收益。

## 验证与边界

环境：Linux x64 云端容器，Node 24.22.3 / npm 11.19.1。所有测试在 `env -i` 下运行，没有真实模型调用。`build:pi` 以 `nobody` 用户在工作树副本里执行，产物拷回后在原树上 `check:pi` 通过。

| 检查 | 结果 |
|---|---|
| `npm run build:pi`（`nobody`） | 通过；锁定安装 + 上游 offline build，8 批定向回归 1257 通过 / 3 跳过 / 0 失败 |
| `npm run check:pi` | 通过 |
| 安装后的 runtime | `rotom --version --verbose` 报 `Pi fork 1.10.0-rotom.1`；installed dist 中可找到 `directOnlyTools` 的传递与检查、`rows.start` 中的嵌套调用上限、改写后的 codemode 指引与此前的 rotom 改动 |
| fork 全量 suite | agent 101、mcp 206、telemetry 52、codemode 314 全过；schema 8744 / 9 预期失败 / 2 跳过；tui 退出码 0；ai 2197 通过 / 1 失败、coding-agent 3513 通过 / 6 失败，失败项与 1.9.0、1.9.1 相同（threads 默认值、root 下的 chmod 用例、离线 OpenRouter） |
| fork 根 `tsc --noEmit` 与 `check:*` | 20 个既有错误不变（rotom 自有测试文件）；pinned/runtime deps、ts-imports、entry-graphs 通过；biome 无新问题 |
| `test:distribution`、`verify-pi-runtime` + `context-footprint` 测试 | 39/39、53/53 |
| `check-personal` | Node 测试段 745 通过 / 3 跳过 / 1 失败（既有的 macOS-only helper 用例）；Provider 离线矩阵 PASS、Goal 99/99、Background 14/14 |
| `audit-public.py --root .` | PASS；14,015 个文件，0 findings。上游新增的 `packages/env` 平台目录示例（`daemon/src/paths.rs`、`docs/platform-paths.json`、`test/paths.test.ts`）以占位用户 `ada` 写出各平台 home 路径，共 51 处被识别为个人 home 路径；三个文件与上游提交同路径逐字节相同，按精确路径 + 行 SHA-256 写入 `scripts/pi-public-examples.json`，没有放宽规则 |
| 审计器回归 `test_audit_public`、`test_audit_history` | 通过 |

未做：真实 Provider/付费调用（含 GPT-6.3 Astra、llama.cpp、Qwen）、真实 MCP server 的 pending 连接、真实 TUI（长对话渲染速度）、macOS 与 Windows、`npm run pack:release`、`npm publish`、替换存活安装。
