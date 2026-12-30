# 使用指南

[返回首页](../README.md) · [构建与升级](agent/distribution.md)

本文保留安装、模型配置与 Qoder 的详细说明。除明确标为源码的路径外，运行时路径均相对安装后的 rotom 包目录。

## Goal（当前源码合同）

当前源码默认启用显式续跑和 completion reviewer，详见 [Goal 行为、限制及验证边界](../packages/rotom-goal/README.md)。npm 已发布版本不由本节声明升级。

- `/goal <完整目标与验收要求>` 启动单目标；Agent 在执行段结束前须调用 `goal_continue` 声明下一步，否则暂停，不额外花费 repair turn。
- `goal_complete` 默认调用当前模型做有界文件审阅；无 bash/浏览器/写工具，不加载项目 extension，也不创建嵌套 AgentSession。每个 Goal 最多两次审阅、每次最多四个模型请求、90 秒；是第二意见，不是完整外部验收。
- 额外审阅用量单独记录，已报告 token 计入 Goal budget admission；最终请求可能超出 admission 阈值，USD/credits 保持 unknown。
- rejected 可按新证据修复；unknown/取消/中断不自动再审，resume/edit 不补审阅额度。修改摘要不算新候选。
- 当前 reader 只接受不超过 24,000 bytes 的完整文本文件。需要验收更大文件、被省略记录或外部状态时保持 unverified；若这种需求成为常态，应另行实现带覆盖证明的有界分页，不自动放宽审批或假装已读全文。
- 完成审阅默认关闭，`goal_complete` 按模型声明完成。用户可在 `pi-goal.json` 显式设置 `"completionReview": true` 后 `/reload` 开启，代价是额外 provider 用量；不可由 Agent 自行开关审阅。显式工具白名单须新增 `goal_continue`。
- 不引入 task tree、项目 Goal 数据库或独立完成条件字段；完整 objective 仍是需求权威来源。

## 本地发行包安装

项目源码位于 [bingjiang0611/rotom](https://github.com/bingjiang0611/rotom)。npm 包为 `@bingjiang0611/rotom`，安装命令：`npm install -g --ignore-scripts @bingjiang0611/rotom`。

要求 Node.js 24+ 和 POSIX shell。macOS arm64 已有随包 Pi fork 的安装验证；旧版本曾完成隔离 Linux VM smoke，新内置依赖闭包的 Linux／其他 CPU 验证仍未完成。Windows 原生入口不受支持。

```sh
# 将占位路径替换为实际打包产物
npm install -g --ignore-scripts '/absolute/path/to/rotom-<version>.tgz'
cd /path/to/your/project
rotom
```

无需预先安装全局 Pi、编译源码或再次安装产品内置扩展。发行包携带锁定安装的 Pi fork 与内置扩展依赖；Pi 源码由 rotom 仓库的 `packages/rotom-pi/` 维护，默认仅从本包 `runtime/pi/node_modules/` 加载，不使用官方 npm Pi、PATH 或旁边的源码目录。`rotom --version` 显示 rotom 产品版本；`rotom --version --verbose` 同时显示产品版本、Pi fork 版本和更新 metadata 来源。

默认启动显示像素洛托姆与 rotom 产品版本，宽终端分栏展示常用命令和当前模型/项目，窄终端自动收成单栏。`quietStartup` 仍可隐藏启动面板，展开键（默认 Ctrl+O）保留完整帮助与资源列表；两个 version probe 都会先验证 Pi/package/resource identity，但不会启动 Pi runtime。

启动更新检查只读 npm 官方 registry 中 `@bingjiang0611/rotom` 的 `latest` 元数据，比较 rotom 自身版本而非 Pi。Alpha 安装可提示 `latest` 指向的较新预发布/正式版，正式版不提示预发布；元数据不可用、网络失败或限流时不显示新版本提示。`ROTOM_SKIP_VERSION_CHECK=1`、`PI_SKIP_VERSION_CHECK=1` 或 `--offline` 可关闭检查。`/changelog` 指向 rotom 的 npm 包页面，不再展示上游 Pi 更新历史。检查本身不自动写入；退出所有使用当前安装的 rotom 会话后，运行 `rotom update`。产品 updater 重新读取官方 metadata，固定检测到的精确版本，写入前再次提示并要求确认，再使用当前 Node 对应的 npm 加上 `--prefer-online` 和 `--ignore-scripts` 更新；`rotom update --force` 表示已完成该确认并可重装已是 latest 的版本。它只支持当前命令确由同一 npm prefix 的常规全局 `@bingjiang0611/rotom` 目录提供，npm link 和其他安装方式会 fail closed。既有主会话和 Subagent worker 不会热加载新版本。**不要运行 `pi update` 升级内置 Pi fork**。上述启动界面适用于随包 Pi fork；显式 `ROTOM_PI` 覆盖的外部 Pi 不保证实现该界面。

`/model` 与 `/scoped-models` 都优先显示模型名称，并保留 ID/provider；Shift+Tab 调整当前高亮模型的思考档位草稿，Enter 应用、Esc 丢弃，Ctrl+S 只保存默认模型。只开放 provider 声明支持的档位，不扩展 Qoder 能力边界。

首次使用仍需自行登录模型服务或配置 API key。浏览器配置见首页的[配置浏览器](../README.md#配置浏览器)：由用户注册 native host、手动加载 Chrome 扩展并检查实际连接，不由 npm 安装脚本代办。

## 用户扩展与 Pi package

rotom 保留 Pi 原生的用户级、项目级和临时资源机制。第三方 package 中的 extension 会在 rotom 进程内执行任意代码，skill 也可指示模型执行本机操作；它们不是经 rotom 审核或锁定的产品资源，安装前必须自行审查。

```sh
# 安装、查看和删除用户级 package
rotom install npm:@foo/bar@1.0.0
rotom list
rotom remove npm:@foo/bar

# 项目级安装；项目必须已信任，也可在命令上显式批准
rotom install -l --approve ./local-package

# 更新所有已安装 package，或只更新一个
rotom update --extensions
rotom update --extension npm:@foo/bar

# 当前运行临时加载，不写 settings
rotom -e ./extension.ts
```

安装源、package manifest、过滤和配置行为与 Pi 一致：用户配置写入 `~/.pi/agent/settings.json`，项目配置写入 `.pi/settings.json`；用户扩展目录为 `~/.pi/agent/extensions/`，受信项目扩展目录为 `.pi/extensions/`。package 可以同时声明 extension、skill、prompt template 和 theme，使用 `rotom config` 启用或禁用其资源。项目资源只有在项目通过 Pi trust 检查后才会安装或执行。

产品内置的 observability、browser、coding-policy、third-party 和 qoder 扩展仍由 launcher 显式加载并经过产品资源校验；用户 `--no-extensions` 只关闭自动发现的 extension，不移除这些内置资源。用户扩展新增的工具不会被 rotom 的 deferred-tool 默认策略误删，但工具重名或扩展行为冲突由用户自行负责。

内置 Pi fork 只能随 rotom 发行包升级。`rotom update`（或 `rotom update --self`）更新 rotom 产品及其内置 Pi fork；`rotom update --extensions` 更新用户安装的 package。为避免把两个独立外部写入压成不可判定的结果，`rotom update --all` 仍被拒绝，并提示依次运行前两个命令。

`ROTOM_PI=/absolute/path/to/pi` 是维护者显式覆盖入口，仍验证 executable、package identity、公开 exports 与能力；它可以选择不同的兼容 Pi，因而不再代表默认固定版本的发行配置。`ROTOM_NODE` 仍只接受绝对、存在、可执行的普通文件路径。

上述全局安装方式升级前，应先退出使用该安装目录的全部会话，再运行 `rotom update`；卸载用 `npm uninstall -g @bingjiang0611/rotom`。有存活会话时，改用全新 prefix 安装、验收后只切换命令链接，保留旧目录，不原地覆盖或迁移会话。旁路 prefix 是独立安装，后续全局 npm 安装可能重新接管命令链接。不会自动删除凭据、会话或 Chrome relay 注册，后者需单独显式卸载。

默认 Subagent 为独立维护的 `pi-subagents@0.52.1-rotom.17`，不再依赖维护 patch 堆栈。worker/scout/reviewer 使用显式工具/扩展声明和 fresh 默认上下文（scout 只读，不默认写输出文件），仍尊重用户/项目 overrides。选用 Qoder 的子进程由产品显式加载所需 provider，不继承父会话的其他扩展或工具；关闭 Qoder 或禁止 child extensions 时拒绝启动，不自动换模型。Darwin 与 Linux 上 scoped store 可在 mount device topology 一致重编号后只读复用，仍精确校验路径、inode、owner 与权限；源码修改须重新打包安装，不热加载。

**新会话默认使用 scoped 执行** `owned-process-groups-v2`：launcher 在启动前选定 scope，并在 `~/.local/state/rotom/subagent-store` 创建一次性 store 锚点（已存在则直接复用，不替换）。详细限制见 `extensions/third-party/node_modules/pi-subagents/docs/owned-execution.md`。

- 临时回到旧行为：`PI_SUBAGENTS_EXECUTION_SCOPE= rotom`（显式空值）。
- 自定 store 位置：`PI_SUBAGENTS_TEMP_ROOT=/absolute/path`。
- 其他值、相对路径、身份漂移或不可读 store 一律在启动 Pi 前失败退出，不回退旧 scope。
- `--version` 探测不创建任何 store。

scoped 执行是执行归属与资源关闭管理，**不是安全沙箱**；首个版本只接受已验证拓扑，nested/worktree/gate/fork/import/external job/独立 foreground 会在 writer 前拒绝。安装、升级或切换入口均不授权旧 unknown 工作的恢复/重放。

## 后台作业：`/jobs`

rotom 内置维护导入版 [pi-background](https://github.com/pringled/pi-extensions)（`0.4.8-rotom.2`，来源见 `packages/rotom-background/UPSTREAM.md`），默认开启，`ROTOM_BACKGROUND=0 rotom` 关闭。

- `bash` 命令运行超过 120 秒（或超过它自己的 `timeout`）时不会被杀，而是转入后台继续运行；模型拿到作业 id，命令退出时收到一条带退出码和日志尾部的消息，空闲时会被唤醒。
- 模型也可以直接用 `job_start` 启动长命令，用 `job_status` 查看、`job_stop` 停止；`/jobs` 在 TUI 里列出作业，`/job3` 打开某个作业的日志。
- 作业随会话结束：退出 rotom 时杀掉作业的整个进程组。`-p` 与 `--mode json` 退出前最多等待运行中的作业 30 分钟（`settings.json` 的 `background.exitWait`，单位分钟）。
- 日志保存原始命令输出，写在当前用户私有的 `<tmp>/pi-background-<uid>/`（目录 0700、文件 0600）；目录权限不对时不修复，只提示并让 `bash` 保持前台运行。日志不会自动清理，也不做脱敏。

旧的 `bg_*` 工具和 `/bg` 命令已退出产品面，不会恢复；这里是新组件的新名字。2026-12-07 在一台 macOS 上用真实 rotom 进程和 Qoder dfmodel 验证过：超时转后台、`wake_on` 唤醒、`job_stop`、退出时清理进程组、日志权限、目录不安全时拒绝、`-p` 等待、`ROTOM_BACKGROUND=0`、Codemode 边界，以及 TUI 作业行、`/jobs`、`/job1`、`ctrl+b`。TUI 是在 pty 中按真实按键操作、读屏幕文本验证的，没在桌面终端里看过实际渲染。Windows 尚未验证。

## 内置上下文扩展：`/context` 与 SoL-Pi

rotom 内置两个上下文相关的第三方扩展，安装后即可使用，不需要再 `rotom install`：

- **`/context`**（[pi-context-view](https://github.com/dimk90/pi-context-view) `0.8.3`，原样内置）：查看当前上下文的组成和占用。它只是用户命令，不增加模型工具。
- **SoL-Pi**（[NVlabs/SoL-Pi](https://github.com/NVlabs/SoL-Pi) 的维护导入版 `0.1.0-rotom.5`，来源见 `packages/rotom-sol-pi/UPSTREAM.md`）。

没有 SoL-Pi 配置文件时，rotom 默认开启：

| 功能 | 默认 | 效果 |
|---|---|---|
| Action Fusion | 开 | 用 SoL-Pi 的 `edit`/`write` 替换内置同名工具 |
| Observation Pack | 开 | 超大工具结果存到会话目录，上下文里只留摘录；模型用 `obs_recall` 按页取回 |
| Evidence-Preserving Reducer | 开 | 对较大的失败构建/测试输出调用 `openai-codex/gpt-5.6-luna` 生成保留证据的精简版 |
| Compaction Offload | 开 | 阈值压缩前卸载旧的中等工具结果，空间足够时推迟原生摘要 |
| Online Context Compact | 关 | — |

Reducer 会额外请求模型，按该 provider 正常计费或消耗订阅额度。没有登录 `openai-codex` 时请求失败，SoL-Pi 保留原始输出，不影响任务。Reducer 每次拿到模型回复（无论结果是否被采用）都会写入一条 Pi 原生用量记录，计入 footer、会话用量统计、按模型的用量拆分和 Goal 预算。请求在拿到回复前失败（超时、未登录、模型不可用）时没有用量可记。rotom 0.1.24 不计入这部分 token。

要改默认值，写 `~/.pi/agent/sol-pi.json`（受信项目也可用 `.pi/sol-pi.json`）。只要文件存在，rotom 就以文件取代默认配置，省略的功能按 SoL-Pi 原生默认值关闭；下述压缩卸载环境变量最后覆盖。例如全部关闭：

```json
{ "version": 1 }
```

字段说明见 `extensions/third-party/node_modules/sol-pi/docs/configuration.md`。

### 后台自动压缩

开启自动压缩时，Rotom 默认会在上下文接近阈值后提前生成摘要，无需额外配置。你可以继续发消息，工具也会继续执行。到达阈值时，Rotom 先执行压缩卸载等扩展逻辑。仍需压缩时才使用摘要，并保留生成期间新增的消息和工具结果。

单次输入太大、摘要尚未完成或已失效时，仍可能需要等待。后台摘要会消耗模型额度，即使会话提前结束或卸载释放了足够空间。手动 `/compact` 仍按本次指令生成摘要。

交接摘要会优先保留进行中的任务、阻塞、未确认写入和有出处的用户原话。有省略时，`Omitted Context` 会标出需要回查的线索。历史决定按后续更正理解。再次执行结果未知的写入前，应先核对当前状态和仍有效的授权。

### 压缩卸载（无配置文件时默认开启）

阈值压缩前，先将待摘要历史中的中等大小工具结果存档并换成可用 `obs_recall` 取回的短指针；估算节省足够时推迟本次摘要，否则照常摘要。它不改原始会话，不调用额外模型。
无 SoL-Pi 配置文件时默认开启。已有配置文件完全取代 rotom 默认，未写 `compactionOffload` 时按 SoL-Pi 自身默认关闭；可在文件中设 `"observationPack": true, "compactionOffload": true`（仍需 `"version": 1`），或用 `ROTOM_COMPACTION_OFFLOAD=1 rotom` 开启。它依赖 Observation Pack；环境变量要求开启但该功能关闭时，只报一行并保持卸载关闭，不阻止启动。
`ROTOM_COMPACTION_OFFLOAD=0` 强制关闭；未设置或空串保留配置，非法值提示后忽略。
成功卸载时，Rotom 会推迟摘要并继续任务。旧版曾将这种情况显示为自动压缩已取消。新版本将推迟、完成、取消和失败分别记录。
配置和历史数据见[压缩卸载](agent/compaction-offload.md)，多模型对照见[验证记录](agent/cm-delivery-2026-12-30.md)。估算的释放量不能直接换算成费用。

**升级注意：** 如果以前自己安装过 `pi-context-view` 或 SoL-Pi（`~/.pi/agent/settings.json` 的 `packages` 里有它们），升级后请用 `rotom remove` 删掉。否则同一扩展会加载两次：`/context` 会出现重复命令，SoL-Pi 的结果处理也会执行两遍。

## Context Layers：原文回查（默认开启）

产品默认加载一个 model-only、只读的 `context_recall` 工具：模型可以按子串搜索或按 `@entryId` 读取当前分支上的原始文本与图片（含被压缩清出的部分，搜索本身覆盖分支上的全部消息）。它不写摘要、不合并、不改原文，也不自动展开历史；返回的是普通工具结果，会留在后续请求的上下文中。显式工具限制优先，`ROTOM_CONTEXT_LAYERS=0` 关闭工具。旧的三工具分层摘要已删除，没有迁移或兼容开关。

这是检索能力，不是无限窗口或省钱承诺。实现、边界与限制见 [Context Layers](agent/context-layers.md)。源码启用不会热更新当前会话或已安装旧发行版。

## Task List（交互终端默认开启）

模型可用 `update_steps` 更新当前分支的清单。`/tasks` 或 `Alt+T` 打开只读卡片；用方向键或 PageUp/PageDown 滚动，Esc、q 或 Ctrl+C 关闭。在全屏终端也可点击 `−` 折叠、`≡` 展开、`□` 打开卡片，并用滚轮滚动。结束后隐藏已完成的清单，未完成的工作标为 `paused`；连续两条用户消息之间没有更新时清除旧清单。

`ROTOM_TASKLIST=0`（也接受 `false` / `no`）关闭整个扩展。`--tools` / `--exclude-tools` 优先；print、JSON、RPC 和 rotom 的子 Agent 不启用。清单只显示计划，不算 Goal 或 Ask 的任务进展。

## Codemode 与模型能力（Pi 1.0 源码）

rotom 默认提供 `codemode`：模型可用 JavaScript 编排普通文件工具、并行读取及筛选结果；显式 `--tools` / `--exclude-tools` 仍优先。用 `rotom --exclude-tools codemode` 可关闭。Goal、Ask、Subagent、Browser/Computer Use 保持模型直接调用，不在脚本中嵌套执行；QuickJS 脚本沙箱不等于被调用工具的 OS 权限隔离。

内置 MCP 读取 `~/.pi/agent/mcp.json` 与受信项目的 `.pi/mcp.json`，没有配置时不连接任何 server；配置后在会话启动时后台连接已启用的 server，工具默认以 `codemode` exposure 暴露（只能在 Codemode 脚本中经 `searchTools()` 等发现并调用），也可按 server 设为 `deferred`、`direct` 或 `hidden`。用 `rotom mcp add/list` 管理 server，`--no-mcp` 关闭 MCP。rotom 的 `search_tools` 与 MCP `deferred` exposure 依赖的 `tool_search` 能否共存尚未验证。分类模型（包括 Jev）、图片模型、`models.classify()` 和 `registerVirtualModel()` API 可用，但产品本身不调用分类器、不注册虚拟模型，**不默认启用 Jev 自动路由**；只有 Codemode 脚本或扩展显式调用时才产生请求与费用。Jev 直连凭据使用 `TYPESAFE_API_KEY` 或 `auth.json` 的 `typesafe` 项（可用 `!` 命令从 Keychain 读取）。接入外部模型需要自己的凭据和明确的数据/费用范围；目录无价格或 Pi 显示零成本不代表服务免费。Goal completion reviewer 使用当前选中的模型，不额外调用分类器或选路。

终端默认采用上游全屏模式，`rotom --tui-mode regular` 可使用普通模式。已有会话的磁盘迁移、真实 Provider/设备及跨平台结果不能由本地 fixture 推断。迁移验证记录见 [Pi 1.0](agent/pi-1.0-migration.md)；已安装旧版本不会因源码同步而自动获得这些能力。

## 浏览器命令

在交互会话中输入 `/browser` 并回车，直接填写浏览器任务；Esc 可取消。输入 `/browser `（尾随空格）仅补全 `install`、`status`；也可直接继续写任务。只有完整参数恰好为 `install` 或 `status` 才执行管理操作，其余内容均作为任务，不再提供 `use`、`help` 子命令或操作菜单。

| 命令 | 行为 |
|---|---|
| `/browser` | 直接打开浏览器任务输入框，确认后使用当前模型执行。 |
| `/browser <任务>` | 直接提交后面的完整任务，不需要 `use`。会调用当前模型，可能产生模型费用。 |
| `/browser install` | 确认后把浏览器组件写入固定目录、注册 native host 并回查；首次需手动加载该目录，此后组件变化只需在 Chrome 点刷新（↻）。macOS 与 Linux 写 manifest 文件，Windows 只写文件并给出注册表命令。多浏览器时用 `/browser install --browser edge` 等指定 Chromium 系浏览器。 |
| `/browser status` | 分别显示注册匹配状态与 Chrome Relay 协议握手结果，不读取页面。 |

这是会话内 slash 命令，**不是终端里的 `rotom browser` 子命令**。安装和状态信息只显示在界面，不进入模型上下文；启动和打开任务输入框均不安装、不连接 Chrome。不支持无 UI 的安装，正在执行任务时不接受安装或新的浏览器任务；不会自动启用被调用方排除的工具，也不是永久浏览器模式开关。

浏览器组件存放在**固定目录**（macOS `~/Library/Application Support/rotom/browser-relay/current/`，Linux `$XDG_RUNTIME_DIR/rotom/browser-relay/current/` 或 `~/.local/state/rotom/browser-relay/current/`），其中 `chrome-extension/` 是 Chrome 加载目录，native host 从同目录的 `native-host.mjs` 运行。这个路径跨 rotom 发行版本不变，所以内容升级只是一次 Chrome 刷新，不需要重新选择解压目录，也不需要重新注册 native host。

relay 的 socket 与锁也按平台归一：macOS 仍是 `.../rotom/browser-relay/relay.sock`（升级不断连），Linux 用 `$XDG_RUNTIME_DIR/rotom/browser-relay/`，Windows 用命名管道 `\\.\pipe\rotom-browser-relay-<用户名摘要>`。Windows 路径只经过代码与单测验证（L1），本仓库没有 Windows 实机结果；`/browser install` 在 Windows 上返回 `manual-registration-required` 并打印需要你执行的 `reg add` 命令，不自行写注册表。

- **首次安装**：执行 `/browser install`，结束活跃浏览器任务后在 `chrome://extensions` → 开发者模式 → 加载已解压的扩展，选择显示的固定目录一次。macOS 首次安装时会在 Finder 里选中该目录（只选中，不打开浏览器、不加载扩展），可以直接把它拖到开启了开发者模式的扩展页面上；拖放是否被当前 Chrome 接受未经真机确认，不生效时仍按「加载已解压的扩展」操作。
- **组件内容更新**：`/browser install` 原子替换固定目录内容并回报 `reloadNeeded=true`；随后到 `chrome://extensions` 点该扩展卡片的**刷新（↻）**即可，无需 Remove 或重新选目录。运行中的 native host 已把代码载入内存，替换文件不影响它，新连接会读到新代码。
- **仅 native host 更新**：摘要分为 `extensionDigest`（`chrome-extension/`，真正被 Chrome 加载）与 `hostDigest`（`native-host.mjs`）。若只有 native host 变化，`/browser install` 原子更新固定目录并回报 `reloadNeeded=false`、`hostOnlyUpdate=true`；Chrome 每次新连接重新拉起 native host，**无需 ↻**。
- **内容无变化的重打包/切换发行目录**：`/browser install` 回报 `reloadNeeded=false`，Chrome 端零操作；删除旧 rotom 发行目录也不影响，因为固定目录与 launcher 都不指向发行目录。
- **Node 路径变化**：只影响 launcher/native host 注册，需重跑 `/browser install`；扩展目录内容不变则无需刷新。
- **存储边界**：固定目录与文件必须为本人私有资源，拒绝 symlink、内容漂移与未知安装锁。替换采用暂存目录 + rename 原子切换，切换窗口极短，只有此刻 Chrome 刷新或新建 native 连接才可能读到过渡态；卸载注册仍保留固定目录，避免破坏活跃 Chrome/native host。

`status` 的注册项确认 launcher/manifest 与当前 Node 匹配，并区分固定目录内容是否已是当前 rotom（`upToDate`）以及仅扩展部分是否一致（`extensionUpToDate`）——后者为真时区分“需不需要 ↻”；连接项证明当前协议握手，不代表 Chrome 已加载所显示目录或网页操作已经通过。超时、权限或协议错误保留 `unknown`，不自动重试或启动另一浏览器。安装结果不确定时先只读核对，不盲目重装。

`owned debugger target identity changed` 表示原标签的 debugger 身份已失效，与固定目录内容变化不是同一结论。不要靠重装、接受新 targetId 或重放原操作绕过校验；停止原动作，按原标签的只读恢复规则核查。固定目录不能保证消除所有 Chrome 导航、关闭或重启导致的身份变化。

**指针动作**：`browser_interact` 的 `click` 之外还有 `hover`（只移动指针，读回可看到新出现的菜单）、`dblclick`（第二次按下带 `clickCount: 2`，页面才会收到 `dblclick`）、`right_click`（右键，触发 `contextmenu`）。它们和 click 一样先按 ref 取坐标、必要时滚动进视口，命中不存在就报错。`drag` 用 `targetRef` 加 `dropRef`（同一 frame），按下后至少 5 次按住移动再在落点抬起；对 `draggable` 元素会先尝试 `Input.setInterceptDrags` 的拦截数据，拿不到时用被拖元素自身的文本合成 `DragData` 并派发 CDP 拖拽事件。**合成路径不会触发 `dragstart`**，页面必须在 `drop` 里通过 `dataTransfer.getData()` 取源数据；结果里的 `dragDataSource`（`none` / `intercepted` / `synthesized-from-text`）和 `dragstartFired` 如实说明走的是哪条路。拖拽不接受坐标参数，必须给两个 ref。

**上传**：`action: "upload"` 用 `targetRef`（必须是 `<input type="file">`，其它元素本地拒绝）加 `paths`（绝对路径数组）。路径在 Pi 侧先校验：必须是绝对路径与真实路径；拒绝符号链接、硬链接（`nlink > 1`）、目录和非普通文件；任一级路径分量命中 `.env*`、`*.pem`、`*.key`、`id_*`、`.ssh`、`.aws`、`.gnupg`、`.netrc`、`.npmrc` 就拒绝；单次最多 10 个文件、总大小不超过 10 MB。符号链接目录指向敏感目录时按解析后的真实路径判定，所以 `/tmp/link/notes.txt` 如果真实落在 `~/.ssh` 里也会被拒。SW 用 `DOM.setFileInputFiles` 挂载文件，audit 只记录文件名摘要和大小，不记录内容；结果不回显本地目录。子 agent 另需 lease 条目含 `upload` capability 且 `allow.upload` 为 `true`，否则返回 `needs-approval`（`capability: "upload"`），站点不会收到文件。

**限制（TOCTOU）**：路径校验发生在 Pi 侧，真正读文件的是扩展进程，两次之间文件可能被替换或改动；本版本不重复校验内容摘要，所以不要把上传路径指向可被其他进程写入的位置。

**JS 弹窗**：页面的 `alert`/`confirm`/`prompt`/`beforeunload` 会挂起渲染进程，所以在弹窗打开期间，除了 `dialog`、`tabs`、`close`、`recover` 之外的操作都返回 `{ kind: "dialog-blocking", dialog: { type, message, defaultPrompt, sensitive } }`，**不派发**。消息与 `defaultPrompt` 按码点截断到 300 字符；`tabs` 的每个 tab 也带当前 `dialog`，所以 agent 总能看见哪个 tab 被卡住。用 `action: "dialog"` 加 `accept: true|false`（prompt 另加 `promptText`，取消时不允许带）处理。触发弹窗的那次点击本身不会傻等：`mousePressed` 会返回，但 `mouseReleased` 要等弹窗被处理才被渲染进程 ack，所以结果里 `effect.dialogOpened: true` 加 `dispatchSettled: false`，如实说明这一步只派发了一部分、页面已被挂起。`beforeunload` 结果里 `sensitive: true`；真正的人工确认在 T21 接入前，accept 不会替你确认未保存改动。

**批量动作**：`browser_interact` 可以用 `actions: [...]`（最多 10 步，和单个 `action` 互斥）一次提交一串动作，`tabName` 在调用层统一给。每一步都走和单动作完全相同的校验、lease 检查与 audit（各写一条 intent 与 terminal），所以上传路径校验、弹窗闸门、按键白名单都不会被批量绕过。遇到以下任一情况立即停下，并在结果里给出 `stoppedAt` 与 `stopReason`：本地校验失败或 relay 报错（`failed`）、超时或结果 unknown（`unknown`，不重放）、页面导航（`navigation`，`tabId`/`documentGeneration` 变化）、弹窗阻塞（`dialog-blocking`）、`expect` 不满足（`expect-unmet`）、子 agent 的 lease 拒绝（`blocked`）。**已经派发过的步骤不会重发**；返回的是每步的摘要（`status`、`dispatch`、`targetChanged`、`expectation`、`readbackDigest`、`url`），不是每步的整页读回，避免十步把上下文塞满。

**按键**：`browser_interact` 的 `keypress` 需要 `targetRef` 加固定白名单里的一个键——Enter、Tab、Escape、Backspace、Delete、Home、End、PageUp、PageDown、四个方向键、F1–F12、单个字母和数字、Space——可选 `modifiers`（Shift/Control/Alt/Meta，不能重复）。派发前会核对焦点仍在目标元素上，再用真实 CDP 按键事件发出，不用 `Input.insertText` 冒充按键。带 Control/Alt/Meta 的组合键不会输入字符；macOS 的 `Meta+A` 和 Linux/Windows 的 `Control+A` 会走浏览器的全选命令。Shift 只改变字母大小写，Shift+数字不会猜符号。白名单外的键（例如 `F13`、大写 `A`、`Return`）在本地就被拒绝。

**页内 console**：`browser_inspect` 的 `console` 读取该 tab 的 console 与未捕获异常（`level`、大小写不敏感的 `pattern` 子串、`sinceCursor`、`limit` 默认 50 / 上限 200）。每个 tab 一个环形缓冲：500 条、每条 2 KB、全局 8 MB，超出先丢最旧并用 `dropped` 报数量，异常堆栈最多 10 帧。它**只**记录 agent 自己打开的 tab（claim 来的 tab 在第一次调用 console 时才开始捕获），不读页面正文；service worker 重启后缓冲清空，`captureSince` 会如实反映新的起点。查询结果按 128 KiB 截断并用 `nextCursor` 续读，不会静默丢条目。

**页内 network**：`browser_inspect` 的 `network` 读取该 tab 的请求元数据（`failedOnly`、大小写不敏感的 `pattern` 子串、`resourceType`、`sinceCursor`、`limit` 默认 50 / 上限 200）。每个 tab 一个 1000 条的环形缓冲，条目只有 requestId、脱敏 URL、method、资源类型、status、mimeType、耗时、失败原因、是否来自缓存。它**不保存请求头、响应头和 body**：`Network.enable` 的两个 buffer 都设为 0，所以 body 根本不进 relay；失败指有失败原因或 status ≥ 400。响应体的读取能力属于后续的 devtools 授权面，不在这个工具里。捕获从 relay attach 到该 tab 时开始，打开页面的首个文档请求可能不在缓冲里；claim 来的 tab 在第一次调用 network 时才开始。SW 重启后缓冲清空，`captureSince` 反映新的起点。

**页内导航**：`browser_inspect` 的 `navigate` 可以给新 URL，也可以只在当前 tab 内 `history: "back" | "forward" | "reload"`。导航会等页面到 `complete`（超时提示里说明“命令已发出”），成功时 `documentGeneration` 加一：之前拿到的 AX/DOM ref 与截图坐标全部作废，需要重新 snapshot。子 agent 的 `navigate` 同样受 lease 限制——历史导航的落点由扩展先解析出 origin，再按 lease 判定，未授权时不会发出导航命令。

**tab 配额**：默认同时最多 8 个 agent 连接浏览器、每个 agent 最多 4 个自己打开的 tab、全局 agent tab 最多 24 个、同一 origin 最多 2 个。计数在扩展 service worker 里（唯一能看到全部 session 的地方），超限时 `open`/`claim` 当场返回错误并说明是哪个上限、当前数量，以及“先 close 旧 tab”，**不排队**。可用 `ROTOM_BROWSER_MAX_AGENTS`、`ROTOM_BROWSER_MAX_TABS_PER_AGENT`、`ROTOM_BROWSER_MAX_TABS`、`ROTOM_BROWSER_MAX_TABS_PER_ORIGIN` 覆盖（取值 0–1000 的整数，`0` 表示禁止）；非法值让连接直接报错，不会静默回退到默认值。

这些值是**每个客户端在自己的 `hello` 里声明的**，service worker 只做范围校验：任一字段不是 0–1000 的整数，整个声明就回落到默认值。四个上限（包括“全局 24 个 tab”）都按**请求方自己声明的数值**判定——计数确实跨 session 读取，阈值却不来自其它 session，所以来自不同 `ROTOM_BROWSER_MAX_*` 配置的两个 agent 会得到不同的“全局”上限。它防的是失控的客户端，不是本机恶意客户端：对方完全可以声明 1000。只有 agent 自己打开的 tab 计入配额，claim 来的用户 tab 属于用户；但 claim 也要占 slot，否则全局上限可被 claim 绕过。配额状态按 session 存，`recover`/重连之后按新声明的值重新判定。

**子 agent 的浏览器 lease**：子 agent 请求浏览器工具时，用户授权给父 agent 的站点 origin **和 capability**（`read`/`interact`/`devtools`/`upload`/`download`，与策略文件同一套名字）会作为 lease 写进 `~/Library/Application Support/rotom/browser-relay/leases/<runId>.json`（目录 0700、文件 0600，拒绝 symlink）。子 agent 每次 `open`、页内写操作和 `devtools` 前都重读该文件：origin 不在列表、该条目没有这次操作需要的 capability、lease 过期或 `devtools`/`upload`/`download` 开关未开启时，工具直接返回结构化 `{ kind: "needs-approval", origin, capability, reason }`，**不发出请求，也不弹窗或询问用户**。只授权了 `read` 的站点不会让子 agent 写：授权 read 与授权 interact 是两件事。`允许一次` 只作用于当前这一次调用，不进入子 lease；只有 `本会话允许` 与 `总是允许` 会发布给子 agent，`总是允许` 还会把 capability 合并进本次 run 已存在的子 lease（同一 origin 仍是一条记录）。旧格式的 lease 文件（origin 是裸字符串）按只读解释，不会放行写操作。父 agent 改写同一个文件即可扩权或收权，子 agent 的只读操作（`tabs`/`snapshot`/`screenshot`）不经过 lease。这不是安全沙箱：它限制的是子 agent 能碰哪些站点和能做什么，而不是本机进程权限。

**下载**：agent 自己打开的 tab 发起的下载会被放到下载目录下的 `rotom/<agentId>/`，文件名沿用页面/服务器建议的名字，重名由 Chrome 加 ` (n)`。`browser_inspect` 的 `downloads` 列出这些下载（最多 20 条，新的在前）：状态、**相对路径**、大小、MIME，完成态再带本地算出的 `sha256`（超过 64 MB 只报大小并标 `sha256Skipped: "too-large"`）。绝对路径不会出现在工具结果里。判定归属时优先用 Chrome 给的 `tabId`；拿不到 tabId 时只在“这个页面只有一个 agent tab、且没有 claim 来的用户 tab 在同一页面”时才认领，否则一律不动——用户自己的下载保持浏览器默认位置，claim 来的用户 tab 发起的下载也算用户的。子 agent 还要 lease 里 `allow.download` 为 true（客户端在每次写操作里声明，relay 据此取消未授权的下载并在 `downloads` 里报告）；未授权的下载会被取消，`downloads` 返回 `needs-approval`。这个能力在扩展里新增了 `downloads` 权限，重装/更新后 Chrome 会多显示一行权限。

**敏感动作确认**：`browser_interact` 在派发前会判断这次操作是否敏感：目标是含 `autocomplete="cc-*"` 字段的表单里的元素（按钮写 “Continue” 也算）、可访问名称命中敏感词（提交/submit、支付/pay、购买/buy、删除/delete、发送/send、确认订单/place order、转账、注销、重置等，中英文词表在 `chrome-extension/sensitive-actions.js`）、`upload`、以及处理 `beforeunload` 弹窗。命中时 relay 先返回 `{ kind: "needs-confirmation", reason, matchedWord }` 且**不派发**；主 agent 用界面确认后带 `confirmed: true` 重发同一次动作，用户拒绝则返回 `{ kind: "needs-approval", reason: "user-denied" }`，并明确说明不要重试。子 agent 不能替用户确认，直接上报 `needs-approval`（`reason: "sensitive-action"`）；没有交互界面时同样按拒绝处理。页面自己的标签不会回传进模型上下文，只有命中词与 origin。audit 里记录这次是用户确认（`confirmation: "user"`）还是本机开关自动放行（`confirmation: "auto-localhost"`）。`ROTOM_BROWSER_CONFIRM=auto-approve-localhost` 只对 `localhost`/`127.0.0.1`/`::1` 自动放行，对其它 origin 无效（这是给本地开发和 e2e 用的便利开关，不是站点豁免）。

**Linux 后台 tab 的已知限制**：Linux 上的 Chrome 不保证给后台 tab 合成帧。页面会报告 `visible`（交互与截图期间会开 focus emulation），但渲染进程可能已经不再产帧，评审在 Linux 上实测：focus emulation 开关过几轮之后，按住指针的每次 `mouseMoved` 都要约 1 秒等合成帧确认。受影响的是 `browser_interact` 的 `drag`（按住期间要多次等帧确认）、`screenshot`，以及靠渲染帧才能拿到懒加载内容的 `read_full`。表现是**如实报出的失败，不是假成功**：`screenshot` 返回 `browser relay Page.captureScreenshot timeout`；拖拽返回 `browser interact dispatch timeout… 结果 unknown`；`read_full` 返回 `contentComplete: false` 或 `read_full operation timeout`。这些情况下同一 session 的 `tabs`/`close` 仍然能完成（锁会释放），可以重新 snapshot 或换一个 tab 继续。为守住“不抢用户前台”，relay 不会为了让后台 tab 产帧而把它变成可见 tab；`placement: "agent-window"` 在 Linux 上更糟（截图直接超时），所以也不是解法。macOS 的后台 tab 同样拿不到环境帧（实测 1.5 秒内 0 帧 `requestAnimationFrame`），但那条读路径靠 focus emulation 能正常完成；Linux 上 focus emulation 只让页面“以为自己可见”，并不恢复合成帧。

**取消与页面可见性**：用户中断或 Pi 侧超时只终止**客户端**的等待，扩展里的操作会继续跑到自己的 deadline（`interact` 6 秒、`read_full` 25 秒、`tabs`/`close` 4 秒等）并一直占着那个 tab 的读锁。relay 目前没有“取消某次操作”的消息，而且 **`recover` 也不是脱身手段**：结构性操作（`recover`/`open`/`claim`/`close`/`tabs`/`switch`/`transfer`/`handoff`）要拿这个 session 的写锁，而写锁必须等所有正在跑的 tab 操作结束——所以 `recover` 一样会卡到那个操作的 deadline。队列还是 FIFO：一个排着的结构性操作会挡住**之后**所有 tab 的读写。真能马上继续的只有一种情况：在**另一个已经打开的 tab** 上读写，且队列里没有结构性操作在等（`open` 新 tab 同样要排队）。卡住的是那一个 tab，不是整个 session。另外，`screenshot` 在截图期间会打开 focus emulation，所以页面会收到 `visibilitychange` 与 `focus`（`document.visibilityState` 短暂变成 `visible`）——读操作对页面是**可观察**的，页面脚本可以据此判断“有人在操作我”。

**按站点授权**：主 agent 的 `open`、`navigate`、读取页面内容（`snapshot`/`snapshot_visible`/`read_full`/`screenshot`/`console`/`network`/`wait`）和页内写操作都要先过按站点策略。策略文件在 `~/Library/Application Support/rotom/browser-policy.json`（0600，拒绝 symlink，上限 64 KiB、512 条），格式是 `{ "blocklist": ["https://bad.example"], "allowlist": [{ "origin": "https://example.com", "capabilities": ["read", "interact"] }] }`：`capabilities` 取值 `read`/`interact`/`devtools`/`upload`/`download`，origin 用 `https://host[:port]`，也可以写成 `*.example.com`（只匹配子域，不含 apex）。判定顺序是 blocklist → allowlist → `localhost`/`127.0.0.1`/`::1` 默认允许 `read` 和 `interact` → 询问。询问用界面选择“允许一次 / 本会话允许 / 总是允许 / 拒绝”；“总是允许”把该 capability 合并写回策略文件，并把该 origin 一并加进本次运行里所有子 agent 的 lease 文件。没有交互界面（例如 `-p`）时按拒绝处理，返回 `{ kind: "needs-approval", origin, capability, reason: "no-ui" }`，不会静默放行。“允许一次”只对这一次调用有效，但同一个 origin 之后仍可能被 relay 的写前复核放行——真正的边界是“这一次请求已经发出”，不是“之后都不再放行”；要长期收紧就用 blocklist。并发发起询问时，同一 origin 的多个请求共用一次回答：选择“允许一次”会让**已经合并到这一次询问里的所有调用**都放行（比连续弹两个对话框好），但它仍然只覆盖这一批调用，不进入子 agent 的 lease。子 agent 的授权来自它的 lease，但 lease 不能覆盖 blocklist：命中 blocklist 时子 agent 同样得到 `reason: "blocklist"`，并且不发出请求。被拒绝的操作**不发出请求**；重定向到未授权 origin 后，relay 会在派发写操作前再核对一次当前 origin，返回 `reason: "origin"`。`upload` 是独立 capability：允许 `interact` 不等于允许上传文件。测试或便携场景可以用 `ROTOM_BROWSER_POLICY_FILE` 指向别的策略文件绝对路径。

**devtools 工具**：`browser_devtools` 默认不常驻，需要先 `search_tools`（例如问「页面执行代码」「设备模拟」）才会加载；`ROTOM_BROWSER_DEVTOOLS=0` 时整个工具不注册。它要求 lease 里的 `devtools` 能力（子 agent）和该站点的 `devtools` 授权（主 agent）。`evaluate` 默认在 `Page.createIsolatedWorld` 建出的隔离世界里跑，**看不到页面的全局变量**；要读页面自己的对象必须显式给 `world: "main"`，主世界执行等同写操作，主 agent 会单独弹一次确认，子 agent 不能替用户确认（返回 `needs-approval`）。表达式上限 8 KiB、超时 10 秒、结果上限 64 KiB（超出标 `truncated`），抛错作为数据返回（`threw: true`），结果不确定就是 `unknown` 且不重放；audit 只记代码摘要。`viewport` 用 `Emulation.setDeviceMetricsOverride` 应用内置预设（`iphone-15`/`pixel-8`/`ipad`/`desktop-1440`）或显式 `{width,height,deviceScaleFactor,mobile,touch,userAgent?}`，`reset` 恢复真实视口；改完会提升 observation epoch，**之前拿到的坐标与视口测量全部作废**，下一次坐标点击前要重新截图。移动端预设若页面没有 `<meta name="viewport">`，Chrome 仍按 980px 布局视口排版，`window.innerWidth` 不会等于预设宽度。`screenshot_export` 把整页或当前视口存成 PNG/JPEG：`path` 必须是当前项目目录内的普通文件（拒绝符号链接、目录和 `../` 逃逸），扩展名要与 `format` 一致，`fullPage` 用 `captureBeyondViewport` 加内容尺寸裁剪，单边上限 5 000×20 000 像素、单个文件上限 8 MiB，超过直接报 `too large` 而不生成；结果只回相对路径、字节数、格式和尺寸，绝对路径不上行。`network_body` 按 `network` 结果里的 `requestId` 取响应体：首次调用会用较小缓冲重新 `Network.enable`（总 5 MiB、单资源 1 MiB），所以**只能读到这次启用之后发出的请求**，结果里的 `note` 会写明；只接受文本类 MIME（`text/*`、`application/json`、`+json`/`+xml` 等），二进制、base64 编码和含 NUL 的正文都直接拒绝，正文按 64 KiB 截断并标 `truncated`。`trace_start`/`trace_stop` 采一段性能 trace：全局同一时间只允许一个（Chrome 的 tracing 是浏览器级会话），停止时 relay 用 `IO.read` 按 1 MiB 分块读完事件流（上限 32 MiB），Pi 把完整文件写到 `~/…/tmp/rotom-traces/`（目录 0700、文件 0600）并回报路径、字节数、long task 数量与最慢 10 个、CLS、最慢 10 个脚本（含 URL 与行号）；事件扫描上限 50 万条，超过会标 `truncated`。`record_start`/`record_stop` 用 `Page.startScreencast` 录一段 2 fps、最长 2 分钟、最多 240 帧/16 MiB 的屏：Chrome 只对**可见且聚焦**的页面发帧，所以开始时会把 tab 置前（记为 agent 焦点活动），停止时把焦点交还用户；没有重绘就返回 `no frames` 而不是空动画。停止后帧写成 `frame-NNN.png`，并在 `os.tmpdir()/rotom-recordings/<id>/recording.gif` 合成 GIF（3-3-2 调色板 + 最近邻缩放，纯 JS 实现、不引入新依赖）；结果给出目录、GIF 路径、帧数、尺寸与是否 `truncated`。trace 与录屏文件不会自动删除，需要按返回的路径自行清理；重启不会恢复它们。

旧版尚无该命令时，可在终端沿用脚本入口（版本隔离安装需把 `ROTOM_DIR` 改为实际 `node_modules/rotom` 目录）：

```sh
ROTOM_DIR="$(npm root -g)/rotom"
node "$ROTOM_DIR/extensions/browser/install-chrome-relay.mjs" install
node "$ROTOM_DIR/extensions/browser/install-chrome-relay.mjs" status
```

脚本的 `installed: true` 只表示注册匹配，不包含连接检查。Chrome 125+ 的手动加载步骤见首页[配置浏览器](../README.md#配置浏览器)。

## Qoder：原生 provider（默认启用）

**独立浏览器登录（已在隔离原生凭据存储中完成真实登录与串行刷新；刷新测试仅强制隔离凭据的本地到期时间，未等待自然到期）**，无需安装或登录 Qoder CLI。Qoder provider 与浏览器认证模式均默认启用，从业务目录直接启动：

```sh
rotom
```

在 rotom 内执行 `/login qoder`，打开显示的链接并在 Qoder 网页确认账号授权；成功后执行 `/new`，启动或首次请求时会自动读取账号模型目录，再用 `/model` 选择已通过验证的模型。以后可直接启动：

```sh
rotom --provider qoder --model ultimate
```

- 浏览器模式由 Pi 原生 `/login`、`/logout` 和凭据存储管理，默认保存到 `~/.pi/agent/auth.json`（可通过 Pi 原生 `PI_CODING_AGENT_DIR` 改变用户目录）；令牌按 Pi 凭据文件方式落盘，不是系统钥匙串。不会读取或写入 `~/.qoder`，也不使用 `ROTOM_QODER_AUTH_DIR`。
- 已验证的账号模型目录与其他动态 provider 一样持久化到 `~/.pi/agent/models-store.json`，只记录模型元数据和非敏感账号摘要，不记录令牌；新进程恢复时重新校验目录结构及账号摘要，过期目录仍可用于模型选择，但实际请求前必须成功刷新。
- 复用公开 Qoder CLI `client_id`，不是 rotom 独立注册身份，也不代表官方支持。PKCE 链接有效期五分钟，取消/失败不自动重开登录。
- 到期前由 Pi 串行刷新并保存轮换令牌。刷新前在用户 Pi 目录的 `qoder-refresh-attempts/` 持久保存空文件及令牌摘要（不保存令牌正文），禁止同一个刷新令牌再次交换，包括超时、重启或凭据保存失败后。未知结果、非轮换令牌或刷新失败需重新登录；不要删除这些记录来强行重试。目录最多 4096 条，满时停止刷新，需维护者明确核实旧凭据已停用后再处理。
- 自动刷新和重新浏览器登录都保持会话绑定：设备 ID 持久化在用户 Pi 目录的 `qoder-device-id`（`0600`；首次使用时沿用在用凭据的机器标识，否则生成一次后不再轮换），同一账号重新登录得到同一账号绑定，旧会话可继续。切换账号或组织仍得到不同绑定，需要新会话；删除该文件等于换一台新设备，已绑定会话同样需要新会话。旧 CLI 会话不自动迁移到浏览器模式。

**默认即浏览器模式**：未设置 `ROTOM_QODER_AUTH` 时默认走上面的 `browser`（Pi 原生登录），不再依赖 Qoder CLI。**原只读 CLI 兼容路径改为显式 opt-in**——依赖 `~/.qoder` 登录态的旧用法在升级后默认行为会改变，需显式设置 `ROTOM_QODER_AUTH=qodercli` 才能保持原只读行为。先自行登录 Qoder CLI，再启动：

```sh
ROTOM_QODER_AUTH=qodercli rotom --provider qoder --model ultimate
```

`ROTOM_QODER_AUTH` 只接受 `browser` / `qodercli`。

扩展随包加载并默认注册 provider，但不会更改默认模型或迁移活跃会话；登录后启动会尝试读取当前账号的 Qoder 模型目录。设置 `ROTOM_QODER=0` 可完全停用 provider；`ROTOM_QODER` 只接受 `0` / `1`，其他值报配置错误。

- 直接调用模型 HTTP 接口，不启动 qodercli，不嵌套 agent 循环；工具、上下文、分支和压缩仍由 Pi 管理。
- `qodercli` 模式只读 `~/.qoder/.auth`，可用绝对 canonical `ROTOM_QODER_AUTH_DIR` 覆盖；拒绝 symlink、非私有/非本人文件。此模式不会刷新或写回 CLI 登录态；到期需用同账号正常登录后自行提交。两种模式都不能保证服务器在本地取消后停止计费。
- provider ID 为 `qoder`；升级前保存在 `qoder-experimental` 下的浏览器登录凭据不会自动迁移，请执行 `/login qoder` 并开启新会话。旧会话的账号绑定记录仍兼容；会话绑定账号/组织/机器摘要，同账号 token 更新可继续，换账号或旧未绑定 Qoder 历史须新会话。摘要不进入模型上下文。
- 当前适配层只开放 **4 项**：`ultimate`（旗舰（Ultra））、`gmodel_latest`（GLM-5.4）、`kmodel_latest`（Kimi-K3.1-Pro）、`dfmodel`（Deepseek-V4.1-Flash-1214）；其余模型即使出现在账号目录中也不会显示或派发。四项仍需出现在当前账号 enabled 目录，不再保留离线基线模型。普通 `assistant` 目录按原始 key 匹配；企业 `byok_enterprise` 目录中的这四项按固定显示名匹配，并使用该账号下发的 `mode-...` organization key 派发，不把显示名当路由 key。
- 四项路由均支持原生推理与工具往返，其中三条按实测白名单与当前目录交集开放 thinking 档位（见下表）；`gmodel_latest` 仍固定 enabled，单一 medium 不代表测得的中等强度。Ultimate 旧双字段与新 COSY 三字段 item（含 `target_hash`）使用不同 Pi signature 格式完整保存，并在同模型回传时严格校验；不解密、不丢字段、不跨模型迁移签名。切换模型时，仅在出站请求副本中丢弃其他 provider/model/api 的推理内容（不再转成可见文本，与 Pi 1.3 一致）和工具签名，保留可见文本和工具调用/结果配对；空白或 redacted 推理不发送，不改写已保存的历史。同模型签名损坏仍报错，不以兼容转换掩盖。仅 Ultimate、Kimi-K3.1-Pro、Deepseek-V4.1-Flash 开放图片和 272K 管理窗口（与 Codex 声明一致；已实测上游可吃超过 272K 输入）；`gmodel_latest` 仍为文本，沿用目录声明的真实上下文窗口（不再截断到 32K，声明前默认 128K）。默认不发送输出 token 上限，不将目录的 1M 当成已验证容量。
- Ultimate、Kimi-K3.1-Pro、Deepseek-V4.1-Flash 明确选择固定 COSY 单次推理协议；企业目录项（`source: organization`）的四项统一走该协议并传递 organization key/source/format，普通目录的 `gmodel_latest` 保留 direct endpoint。推理选中状态不照搬目录能力标记；没有 CLI 子进程、远程 agent 循环或失败后回退重试。
- **覆盖当前目录不等于任意未来模型可用**：除上述四项映射外，其他 BYOK/Enterprise、未实测的新 key 与未知 opaque 形状仍不开放。工具往返、原生 signature 和磁盘恢复的离线检查见维护面 [Provider 离线验证](agent/provider-verification.md)，不冒充真实 TUI 或完整业务验证。
- COSY 目录请求固定到 Qoder 的 `api2.qoder.sh`，无 CLI/WASM 依赖。兼容版本头为已核实的 `1.1.45`（影响 Sonus 目录可见性，不是 rotom 发行版本，也不表示官方支持）。目录绑定账号、有效一小时，并通过 Pi 原生 model store 持久化模型元数据、能力字段和非敏感账号摘要；恢复时重新解析并拒绝账号不匹配，绝不写入令牌。过期缓存仍可维持模型选择和默认模型，下一次推理前通过 Pi 原生 registry 自动刷新一次（含工具续轮与压缩，最长 30 秒）；新目录仍支持当前模型、上下文和思考档位才继续，不自动换模型或降档。同作用域并发请求共享刷新；刷新失败或取消不循环重试、不重放推理，也不会静默切换模型，沿用上次已验证目录，并由下一次过期后的推理前刷新恢复。账号变化仍受会话绑定约束，切换账号须新会话。独立 SDK 直建 provider、未接入 session 刷新回调时仍须显式 `refreshModels`。目录刷新不等于模型请求；浏览器令牌到期时仍按前述原生刷新规则处理。
- **Credit 不等于 USD 或最终账单**：完整流同时返回有效 `credits` / `billable` 才记为服务端 reported；缺失、畸形、错误或取消保持 unknown。本轮 Sonus 有明确 Credit，Lite 未返回该字段，不能据此说免费。选中 Qoder 时，普通状态统计行以 `Cr1.235` 形式显示本会话 **partial、billable-reported** 小计，固定保留三位小数；尚无观察显示 `Cr0.000`，只有未知观察显示 `Cr?`，已知小计同时存在未知观察时仍只显示数字、不追加后缀。统计行末以 `sid:<sessionId>` 显示当前 session ID。这里不显示 Pi 的 `$0` 占位，也不表示已知 USD 价格。记录包含整个会话树，但不归入继承自另一会话的费用。丢失作用域的迟到回调不写入新会话，计量不是完整审计账本或预算熔断。
- `/qoder-credits` 需要交互 UI，无 UI 不查询；仅请求当前账号的只读额度快照，分列 plan / addon / shared；不消费模型、不改变选中模型，不把快照差值归因到某次请求。余额只作 UI 通知，不写入对话、压缩或分支摘要。会话 Credit 观察单独落在非模型上下文的 custom entries；原始余额、模型倍率和 USD 不混算。Pi 的数字价格仍是零占位；headless/SDK 的 `usage.cost` 不能当账单。
- 本轮另通过 Lite/Sonus 的原生 AgentSession 合成文件修复、固定测试、分支隔离、磁盘恢复及手动压缩；维护面的 CLI/PTY 检查只验证内容与命令，不代表当前 `Cr` 合并行的桌面视觉或任意业务验收。日常入口见 [Qoder 维护验证](agent/provider-verification.md)。
- Qoder 已作为正式内置功能启用，不再显示 experimental 标签；但产品集成不等于 Qoder 官方背书，也不改变第三方接口及许可边界。

### Thinking 档位

在主输入界面用 `Shift+Tab`（或自定义 `app.thinking.cycle`）循环原生档位；不是只解锁 UI：选中值会进入 direct/COSY 请求，hook 不能偷换成另一档。

| 模型 | 已验证的可选档位 |
|---|---|
| Ultimate | low / medium / high / xhigh / max |
| Kimi-K3.1-Pro、Deepseek-V4.1-Flash | low / high / max |
| GLM-5.4 | 固定 enabled（未开放可选档位） |

当前账号目录可能进一步收窄选项。未验证档位不映射成别的档位；目录声明的 off 不开放。缺少可信配置的模型退回固定 enabled。参数正确转发和工具往返通过，不证明不同档位具有单调 token/延迟差异。reasoning 请求总 deadline 为 180 秒，其余 60 秒；超时/取消不重试，也不承诺服务端停止计费。长会话、重复工具、压缩/恢复、图片和实际安装检查按[验证与交付](agent/verification.md)选择对应的当前 smoke，不把历史结果当作新版本证据。

### 图片与大上下文

仅 `ultimate`、`kmodel_latest`、`dfmodel`：当前绑定账号仍须声明图片可用及有效 400K selector。产品管理窗口为 272K（与 Codex 一致，便于同一压缩百分比），后端固定 selector 为 400K；不是完整 400K/1M 输入承诺。Pi 的公式为 `输入 ≤ 窗口 − 8192` 才能拿满 4096 输出，因此单请求可用输入约 263,808；超出的单轮无法压缩时会削减回答预算而不是报错。日常由原生自动压缩（默认预留 16384，本机配置 27200 → 244,800 触发）兜住。

PNG/JPEG/WebP 支持用户多图、工具返回图片与原生 session 恢复；只接受内联 canonical base64。请求按体积预算重放图片：保留最新的图片，较早的换成 `(image omitted: Qoder request size limit)` 占位符并提示一次，base64 合计上限 8 MiB；不因体积拒绝请求。预算来自实测边界：同一会话图片 base64 17.05 MiB 仍返回 200，18.76 MiB 起每次请求 413，且删消息只降 token 不删图片，无法自行恢复。HTTP 413 现按上下文溢出处理，Pi 会压缩后重试一次（摘要只序列化文本，图片不进请求体）。远程图片 URL 和其他格式不自动转换/抓取。目录收窄、未知 signature 或不合法图片会明确拒绝，不静默降级或切路由。模型视觉/检索并不保证每次正确；Credit 缺失仍为 unknown，Ultimate 的新路由不假定与旧 direct 同价。

关闭用 `ROTOM_QODER=0`；不设置该变量时保持默认开启。不要向 launcher 追加 `-e` 绕过资源合同。模型/API、账号和网络边界未验证时会失败关闭，不自动重放。

## 边界

本机执行不是安全沙箱，没有统一权限确认层。安装/确定性验证不等于真实模型效果、真实 Chrome 按键或跨平台验收。没有公开 benchmark 优势声明。

## 许可与发布状态

按维护者明确决定，公开仓库移除根目录 MIT LICENSE，不再提供统一的仓库 MIT 许可；此前已经授予的 MIT 权利不受影响。npm 包仍标记为 `UNLICENSED`；源码和安装包公开不代表新增统一开源许可。

rotom 是独立项目，不是 Pi 或宝可梦官方产品；名称／IP 使用仍需独立审查。上游和第三方许可证不变，见[第三方声明](../rotom/THIRD_PARTY_NOTICES.md)和随依赖保留的原始许可证。README 使用的 Heat Rotom 图像权利不随自有代码授予，见[图像来源与权利说明](../assets/readme/ATTRIBUTION.md)。
