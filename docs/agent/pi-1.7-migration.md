# Pi 1.7.0 对齐

## 范围与来源

- fork：`1.7.0-rotom.1`；产品版本不变，不是 npm 发布或本机安装切换。
- 三方合并 base：上游 `v1.5.2` / `b4afdddf44e059c67ccf5097e5317d913521b470`。
- 目标：上游 `v1.7.0` / `fb0fe823539f6d04850f6e34748c01f01f212e1f`（2026-11-27 发布，跨 `v1.6.0`、`v1.6.1`）。
- 除去不导入的目录后，上游改了 981 个文件，fork 相对 1.5.2 改过 164 个；两边都改的有 46 个：34 个自动合并，12 个文件 18 处需人工解冲突（8 个源码、1 个测试、2 个文档、1 个 schema JSON）。此计数是文件级三方合并结果，不是逐行安全审计。
- 模型目录来自官方 `@earendil-works/pi-ai@1.7.0` 的 44 个数据文件（文件名与 1.5.2 相同，35 个内容有变），下载后核对 registry SHA-512 SRI 与 SHA-1，再更新 `FORK.json` 中的逐文件摘要。
- 运行时仍是八包。外部运行时依赖变化：`openai` 7.19.0 → 7.59.0，`@google/genai` 2.21.0 → 3.6.1，`undici` 8.12.3 → 8.12.4，新增 `@aws-sdk/credential-provider-node` 3.972.82；runtime lock 从 120 个包变为 123 个。

## 不导入的上游内容

与 1.5.2 相同：`apps/`、`.github/`、`.pi/`、`.husky/`、`AGENTS.md`、`.npmrc` 及 chord 的两份存储夹具。本次上游新增 `.github/workflows/p2-mac-nightly.yml`、`remove-labels-on-close.yml`，删除 `remove-inprogress-on-close.yml`；清单见 `FORK.json` 的 `omittedMaintenanceFiles` 与 `omittedDirectories`。

## 与上游不同的默认值

两处选择沿用 [1.5.2 的理由](pi-1.5-migration.md#与上游不同的两处默认值)，不是合并遗漏：`cacheWarming` 保持 `"streaming"`（上游 `"idle"`），Anthropic message threads 保持 opt-in（上游对 `api.anthropic.com` 默认开启）。`docs/settings.md`、`docs/models-configuration.md`、`models.schema.json` 与 `compat-schema.ts` 的说明继续写 rotom 的默认值。

## 主要行为变化（来自上游）

- **安装遥测删除**（1.7.0 breaking）：`/api/report-install` 上报、`enableInstallTelemetry` 设置及其 `SettingsManager` 访问器、`PI_TELEMETRY` 环境变量都不存在了。`rotom/extensions`、`rotom/runtime`、`rotom/bin`、`packages/rotom-subagents` 没有引用它们。`build-pi-fork.mjs` 的隔离环境仍设置 `PI_TELEMETRY=0`，现在无作用，保留不动。`@earendil-works/pi-telemetry` 包（OpenTelemetry 封装）与此无关，仍是运行时包。
- **终端会话恢复（OSC 7577）与 `--agent-dir`**（1.7.0）：只在终端设置 `OSC7577_TOKEN` 时生效；Pi 会把该 token 从它启动的所有子进程环境里去掉。恢复命令的程序名取 `APP_NAME`，rotom 产品下为 `rotom`。rotom 侧的处理见下一节。
- **通知设置拆分**（1.6.1 breaking）：`showCacheMissNotices` 换成 `notices.cacheMisses`、`notices.cacheWarming`、`notices.compactionCosts`、`notices.reasoningDrops`；旧值在读取时迁移到四项。`getShowCacheMissNotices()` / `setShowCacheMissNotices()` 已删除，rotom 自有代码没有调用。
- **`render()` 返回 `readonly string[]`**（1.6.0 breaking）：`Container` 在子组件未变时返回同一个缓存数组，原地修改渲染结果的扩展必须先复制。fork 内 `rotom-header.ts` 的一处返回类型已改；`packages/rotom-subagents` 的 TUI 调用点只读取或展开结果，未发现原地修改。第三方 vendored 扩展只有离线证据。
- RPC 模式先订阅会话事件再绑定扩展，`session_start` 处理器发出的事件能到达客户端。
- `!!` 命令的输出不再计入上下文估算，不会提前触发压缩（#12513）。
- print/JSON/RPC 模式把无效的 `models.json` 作为 warning 放进 `diagnostics`（#12522）；`--models` 的匹配诊断不再直接打印，改为随 diagnostics 返回（#11264）。
- 重试分类新增多种瞬时错误措辞（`admission ceiling`、Cloudflare 525、裸 socket 错误码、Anthropic `api_error` 等）；Codex WebSocket 连接寿命上限可重试。
- 工具调用在已中止时跳过准备与钩子（#9986）；`read` 不再把 signal 交给文件流（#11956）。
- bash 工具在完整输出无法落盘时报告原因（`fullOutputError` / `full_output_error`），不再给出不存在的路径。
- 多个 provider 的默认模型更新，GitHub Copilot 的 prompt cache 在切换思考档位时保留。这些按上游原样保留。

## OSC 7577 恢复命令与 launcher 参数

上游把 `--extension`、`--skill`、`--tools`、`--system-prompt` 等限制/资源类 flag 原样写进恢复命令，防止终端恢复出权限更大的会话。rotom 的 `launch-runtime.mjs` 在用户参数前注入产品自己的 `--extension` / `--skill`；不处理的话恢复命令会带上这些路径，而终端执行的是 `rotom …`，launcher 会再注入一遍。

- fork：`MainOptions.launcherArgCount` 声明前导的 launcher 参数个数，`userResumeFlags()` 只从其后的用户参数里取恢复 flag；计数不是 `0..args.length` 的整数时抛错。不走环境变量，子 Pi 进程不会继承到它。
- launcher：`runPi()` 把产品资源参数与 herdr 扩展参数的个数传给 `runtime.main()`。包管理子命令的路径不注入参数，计数为 0。
- 回归：fork 的 `test/rotom-resume-flags.test.ts`（4 项），以及 `verify-pi-runtime.test.mjs` 断言 launcher 传入的计数恰好切出用户参数。
- 未验证：在真实支持 OSC 7577 的终端里重启后恢复 rotom 会话。恢复命令的 `rotom` 需要终端侧的信任规则，见上游 `docs/terminal-setup.md`。

## 冲突的解决方式

| 文件 | 处理 |
|---|---|
| `agent/src/agent-loop.ts` | 采用上游把中止检查提前到工具准备之前（#9986）；该结果继续带 rotom 的 `aborted` 错误码。 |
| `ai/src/api/anthropic-messages.ts`、`providers/compat-schema.ts`、`schemas/models.schema.json`、`docs/models-configuration.md` | 保留 rotom 的 message threads opt-in 默认值与说明。 |
| `ai/src/utils/retry.ts`、`ai/test/retry.test.ts` | rotom 的 Qoder 传输失败模式与上游新增的 Anthropic `api_error` 模式并存；两边的测试都保留。 |
| `coding-agent/docs/settings.md` | 采用上游的四个 `notices.*` 行；`cacheWarming` 默认值写 `"streaming"`。 |
| `core/tools/bash.ts` | rotom 的错误码、`compact`、空闲进程提示与内部环境变量剔除保留；采用上游的 `fullOutputError`，compact 模式的截断说明继续用实际生效的字节上限。 |
| `core/tools/read.ts` | 采用上游写法（流不带 signal）；rotom 在 `01b087c` 对同一问题的修法（先 `throwIfAborted()`）被它取代。 |
| `main.ts` | rotom 的交互启动路径保留（先刷新不可用的默认模型，`no-match` 交给 header 报告）；非交互路径改用上游的 `resolveModelScopeWithDiagnostics`，诊断不再直接打印。`startupModelScope` 与上游的 `programResume*` 选项并存。 |
| `modes/interactive/interactive-mode.ts` | 删除已不存在的 telemetry 导入；rotom 的 timings、产品版本检查与上游的路径工具导入并存。 |

合并后另有两处跟进：`rotom-header.ts` 的返回类型（见上），以及 `test/rpc-startup-ui.test.ts` 的夹具补上 `subscribe`（上游改为先订阅再绑定）。

## 构建器改动

`build-pi-fork.mjs` 的隔离 npm 环境此前只透传代理变量。本次所在的云端容器由代理重签 TLS，没有代理 CA 时 `npm ci` 以 `SELF_SIGNED_CERT_IN_CHAIN` 失败，所以把 `NODE_EXTRA_CA_CERTS` 加入透传名单；它只增加信任根，不带入凭据。`build-pi-fork.test.mjs` 同步断言。

## 验证与边界

环境：Linux x64 云端容器，Node 24.22.3 / npm 11.19.1。只使用本地 fixtures、faux provider 与隔离 HOME；没有发起真实模型请求。构建与 fork 测试以非 root 用户在工作树副本里执行（`git status` 与原树逐行一致），产物再拷回。

| 检查 | 结果 |
|---|---|
| `npm run build:pi`（非 root 用户，隔离 HOME/cache） | 通过；锁定安装 + 上游 offline build，8 批定向回归 1246 通过 / 3 跳过 / 0 失败。Node 22 与 Node 24 各构建一次，八个归档字节相同 |
| `npm run check:pi` | 通过；源码与构建器摘要匹配，八个归档、runtime lock 与 product-config 同步 |
| 安装后的 runtime | `npm ci` 按锁安装 123 个包；`rotom --version --verbose` 报 `Pi fork 1.7.0-rotom.1`；installed dist 中可找到 `launcherArgCount` 与 `supportsMessageThreads … ?? false`，找不到 `report-install` |
| fork 各运行时包的全量 suite（非 root） | agent 101、mcp 142、telemetry 52 全部通过；codemode 231 通过 / 3 跳过；schema 8744 通过 / 2 跳过；tui 以 `npm test` 退出码 0；coding-agent 3420 通过 / 53 跳过 / 9 失败。9 个失败中 8 个是 model selector 用例被容器注入的云凭据环境变量污染（真实 catalog 模型混入列表），清空环境后单独重跑 20/20 通过；第 9 个 `model-catalog-protocol` 需要访问 OpenRouter，离线环境下失败，该测试在合并前就存在 |
| `rotom/bin/check-personal` 的 Node 测试段 | 598 项：594 通过 / 3 跳过 / 1 失败。失败的是 `distribution.test.mjs` 的 notices 断言：`THIRD_PARTY_NOTICES.md` 写 Computer Use `0.5.1-rotom.10`，`product-config.mjs` 是 `rotom.12`；合并前的提交上同样不一致，未在本次处理。脚本因此提前退出，后三段单独执行（下三行） |
| Provider 离线矩阵 `check-providers.mjs` | 退出码 0，10 项状态均为 PASS |
| Goal 源码测试（对已安装 Pi） | 99/99 |
| 上下文 footprint | 默认工具面 PASS（工具 26 个，guideline 9,689 bytes，与冻结合同一致）。`ROTOM_DEFERRED_TOOLS=0` 报 REGRESSION：规范化后 schema 比冻结合同多 83 bytes；在合并前的提交上用同一命令测得相同差值，属既有漂移，未在本次处理。两个提交之间逐工具对比，只有 codemode 描述里的 checkout 路径长度不同。owned-process-groups-v2 工具面未测：手工搭的 store 缺少 launcher 写入的 marker |
| `npm run test:distribution` | 39 项：38 通过 / 1 失败，即上面那条既有的 notices 断言 |
| `build-pi-fork.test.mjs`、`verify-pi-runtime.test.mjs`、`context-footprint.test.mjs` | 2/2、41/41、11/11 |
| `python3 scripts/audit-public.py --root .` | PASS；12,442 个文件，0 findings。新增 2 行上游公开示例（`docs/terminal-setup.md` 的占位 home 路径，及其在 coding-agent 归档与安装目录里的同一行；`chord/docs/admission/design.md` 的一处路径），每行都与 `v1.7.0` 同路径逐字节核对后按精确路径 + 行 SHA-256 写入 `scripts/pi-public-examples.json`；`openai`、`undici` 记录随依赖升级，旧版本移入 `historicalPackages` |
| 审计器回归 `test_audit*.py` | 21/21 |

未做：真实 Provider/付费调用、真实 Chrome、桌面 TUI 验收、macOS 上的构建与测试、支持 OSC 7577 的真实终端、`npm publish`、替换存活安装。四个 `notices.*` 设置在真实会话里的显示、`openai` 与 `@google/genai` 大版本升级后的真实请求、`render()` 只读约定对第三方 vendored 包（pi-subagents、pi-goal、sol-pi、pi-computer-use）的影响，只有离线证据。

文件大小门禁：本次提交含 247 个超过 20,000 bytes 的上游文件，另有两个 rotom 自有文件：`rotom/runtime/verify-pi-runtime.test.mjs`（53,486 bytes，合并前已是 53,076，本次加一条断言）和 `scripts/pi-public-examples.json`（20,653 bytes，合并前 19,451，本次登记两行上游示例和两个依赖的旧版本后越过上限）。用户明确批准仅本次同步一次性豁免，与 1.4、1.5 同步相同；不修改门禁规则，不豁免构建、行为测试或公开审计。
