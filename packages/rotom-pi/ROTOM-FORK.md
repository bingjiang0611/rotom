# rotom Pi fork

本目录是 rotom 仓内维护的 Pi 源码，不是 sibling checkout、Git submodule 或已安装 node_modules 的副本。来源、上游 revision、fork 版本及明确省略的维护文件见 `FORK.json`；保留上游 MIT `LICENSE` 与 package identity。此目录的上游 README/CHANGELOG 描述上游工具，rotom 的实际产品合同以仓库根指南为准。

- 当前基线：Pi 1.12.0，fork `1.12.0-rotom.1`。
- `1.12.0-rotom.1`：从 `v1.10.0` 三方合并 `v1.12.0`，含 1.11.0。保留 Rotom 的工具诊断、批量读取、编辑预览、Qoder 计量和后台压缩。文件工具按原样处理 `@` 和 Unicode 空格，Action Fusion 使用实际编辑路径。见 `docs/agent/pi-1.12-migration.md`。
- `1.10.0-rotom.1`：以上游 `v1.9.1` 为 base 三方合并 1.10.0。上游没有打 `v1.10.0` tag，来源是 main 上的 “Release v1.10.0” 提交 `23b38e60`，其 coding-agent 的 package.json、README、CHANGELOG 与文档与 npm 发布的 `@earendil-works/pi-coding-agent@1.10.0` 逐字节相同。上游新增 codemode 的 pending namespace（`pi.registerPendingNamespace()`，`reachesTools` 不再返回工具）、GPT-6.3 Astra、llama.cpp 按 chat template 的思考档位、长对话渲染约 7 倍提速，并自己取消了启动时的 Radius 动画。fork 让 direct-only 列表排在 pending namespace 之后传入、拒绝仍先于名称回退，嵌套调用上限也计入经 pending namespace 的调用。见 `docs/agent/pi-1.10-migration.md`。
- `1.9.1-rotom.1`：以上游 `v1.9.0` 为 base 三方合并 `v1.9.1`。上游在 system prompt 新增随模型切换更新的 `model` 分区，加入 Radius 会员，修复长对话重绘变慢与 MCP stdio 关闭时挂起。上游首次启动会自动播放一次 Pi → Radius 全屏 logo 动画，rotom 不自动播放（`/radius` 仍可手动播放）。见 `docs/agent/pi-1.9-migration.md`。
- `1.9.0-rotom.1`：以上游 `v1.8.0` 为 base 三方合并 `v1.9.0`。上游新增 Google AI Ultra 订阅登录、Codemode `api()` 查询与 `codemode` system prompt 分区（描述缩短，`codemode.inlineBudget` 默认 0），以及模型 `label`/`rank`。fork 让 direct-only 拒绝先于上游新加的大小写/命名空间回退，模型列表保持名称优先并加上上游的 label，`retry-patterns.ts` 收入上游的 Google AI Ultra 额度模式。见 `docs/agent/pi-1.9-migration.md`。
- `1.8.0-rotom.1`：以上游 `v1.7.0` 为 base 三方合并 `v1.8.0`。上游新增无状态 MCP `2026-07-28`、`mcp.json` schema 与记录式 `pi.appendUsage({ kind, provider, model, usage, note })`；Windows Git Bash 改用环境变量传命令（`SHELL_COMMAND_ENV_VAR`），`SessionManager.open(path)` 不传 `sessionDir` 时新会话落在 cwd 的默认目录。fork 在 loader 里保留 1.3–1.7 的位置参数写法，供仍按旧签名调用的 vendored SoL-Pi 使用。见 `docs/agent/pi-1.8-migration.md`。
- `1.7.0-rotom.1`：以上游 `v1.5.2` 为 base 三方合并 `v1.7.0`（跨 1.6.0、1.6.1）。上游删除了安装遥测上报，新增终端会话恢复（OSC 7577）与 `--agent-dir`；`showCacheMissNotices` 拆成四个 `notices.*` 设置，扩展组件的 `render()` 改为返回 `readonly string[]`。rotom 增加 `MainOptions.launcherArgCount`：launcher 注入的 `--extension`/`--skill` 不进入恢复命令。`cacheWarming` 与 message threads 的两处默认值继续与上游不同。见 `docs/agent/pi-1.7-migration.md`。
- `1.5.2-rotom.1`：以上游 `v1.4.0` 为 base 三方合并 `v1.5.2`。运行时从七包变为八包（新增 `pi-schema`，工具参数校验不再经过 TypeBox）。两处默认值与上游不同：`cacheWarming` 保持 `"streaming"`（上游 1.5.1 改为 `"idle"`），Anthropic message threads 需在 `models.json` 用 `compat.supportsMessageThreads: true` 显式开启（上游对 `api.anthropic.com` 默认开启）。上游新增的 `apps/`（p2、p3）不导入。见 `docs/agent/pi-1.5-migration.md`。
- `1.4.0-rotom.4`：压缩/分支摘要序列化的工具结果改为保留开头与结尾（各约一半的 2000 字符预算），工具调用参数也按 2000 字符同样截断。见 `docs/agent/pi-1.4-migration.md`。
- `1.4.0-rotom.3`：429 遵守 `Retry-After` / `retry-after-ms` 并沿用 agent 级最大延迟；额度、余额与 402 失败不再重试，最终错误附一条可操作提示。见 `docs/agent/pi-fork.md` 与账本 `L-2026-11-10-retry-after-and-quota-errors`。
- `1.4.0-rotom.2`：内置压缩、split-turn 前缀与分支摘要把扩展消息标为 `[Extension message (<customType>)]`，不再序列化成 `[User]`；摘要提示要求保留用户关于范围、自主推进和交付方式的长期指令，直到用户撤销或工作完成。见 `docs/agent/pi-1.4-migration.md`。
- `1.4.0-rotom.1`：以上游 `v1.3.0` 为 base 三方合并 `v1.4.0`；保留压缩计时/usage、思考档位、并发 split-turn 摘要及 sibling 取消、文件列表去重、连接恢复与 Codemode direct-only 边界。产品层用原生 `defaultActive` 和 additive tree 恢复维持按需工具合同。见 `docs/agent/pi-1.4-migration.md`。
- `1.3.0-rotom.4`：bash 额外剔除内部 `ROTOM_PRODUCT_VERSION`；公开 `PI_COMPUTER_USE_HEADLESS` 配置保持继承，避免 shell 子程序的 Computer Use 意外恢复前台模式。环境回归 4/4。
- `1.3.0-rotom.3`：包含 `06697a9` 的 RPC settlement 修复（扩展延期续跑完成后才发布一次公开 `agent_settled`，保留最终取消状态），以及设计审查 #2 的 bash 内部环境变量剔除（默认与显式 spawn-hook env 均清理，宿主 env 不变）。
- 上游来源：`1.3.0-rotom.1` 由 `1.1.0-rotom.2` 以上游 `v1.1.0` 为 base 三方合并 `v1.3.0` 得到。OSC 7501 程序状态的 `app` 固定为 Pi 兼容身份 `pi`。上游功能代码全部保留，包括分类器模型/API、虚拟模型路由与内置 MCP；rotom 不自带分类器调用或虚拟模型。
- `1.3.0-rotom.2`：中止后的轮次在本地以 aborted 助手消息收尾，不再携带已中止的 signal 请求 provider；扩展 API 增加 `pi.appendUsage`，把扩展自行发起的模型请求写入原生 `usage` 条目。见 `docs/agent/pi-1.3-migration.md`。
- 保留差异：原生 `/model` 与 `/scoped-models` 统一优先显示名称并保留 ID/provider；支持 picker-local thinking 草稿、确认/取消及能力限制；带定向回归。
- 原始会话 fixture 不带入；大型压缩测试改为合成数据。未导入上游 Git 历史、个人状态、安装目录、CI 发布配置或 agent 指令。其余源码与开发 workspace 保留；上游已删除实验性 client/protocol/server，`chord` 仍在 workspace 中但不再是运行时依赖。
- `packages/ai/src/providers/data/` 来自经过 SRI 校验的官方 `@earendil-works/pi-ai@1.12.0` 发行包 `dist/providers/data`，是固定的公开模型目录输入。查询发布状态与下载时直接使用 `registry.npmjs.org`；本机默认镜像可能滞后。原样导入，不过滤分类器或 TypeSafe 条目。`FORK.json` 记录来源及导入摘要。普通构建不联网刷新模型，不代表目录中的每个模型都由 rotom 启用。
- 构建入口：在仓库 `rotom/` 下执行 `npm run build:pi`。隔离 HOME/cache，按本目录 lockfile 安装，执行上游 offline build 和定向测试，生成八个运行时归档及 `runtime/pi/package-lock.json`。
- 八个运行时包（`pi-telemetry`、`pi-schema`、`pi-ai`、`pi-tui`、`pi-agent-core`、`pi-codemode`、`pi-mcp`、`pi-coding-agent`；1.3 起不含 `chord`，1.5 起含 `pi-schema`）保留上游名称，归档使用 `FORK.json` 的 `forkVersion`，含 `rotomFork` 来源摘要。上游源 package.json/lock 保持构建版本；不伪造这些源码属于已发布的 fork npm 包。
- 修改源码后必须重建；`npm run pack:release` 校验源码摘要，拒绝陈旧归档。fork 版本升级需先修改 `FORK.json`，再同步 product config、构建归档和 runtime lock。
- 发行安装携带独立 Pi runtime；不从这里直接运行存活产品会话，因此后续构建不会删除正在使用的 lazy chunks。显式 `ROTOM_PI` 仍是维护覆盖，不是日常配置。

上游同步：选择明确 revision，在此目录审阅/合并源码差异，更新来源记录和目录数据摘要，再执行上述构建及 rotom runtime/distribution gate。不要复制上游 `.git` 或运行其 publish/release 脚本；不自动发布或推送。
