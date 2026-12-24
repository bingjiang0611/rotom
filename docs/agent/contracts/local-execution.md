# 本机执行与安全隔离合同

> 本文最初原样搬自根 `CLAUDE.md` 第 4 节（2026-11-12 拆分；本次同步 Computer Use 候选合同），与 CLAUDE.md 具有同等约束力；改动本领域之前必须读完本文。文中出现的“本文件”指根 CLAUDE.md 连同本文。文中的具体版本号可能落后，以 `rotom/runtime/product-config.mjs` 与 `rotom/runtime/pi/fork-build.json` 为准。

Pi 原生工具、Browser 和 Computer Use 都以启动 Pi 的本机用户权限运行。产品没有 Safety、Containment、QEMU 或权限 preset/profile；Computer Use 默认不要求操作授权；显式策略、Broker 仲裁和用户停止仅是运行控制，它不是隔离层，也不覆盖 Pi 原生工具与 Browser 的写操作。

- 外部写执行一次，随后按同坐标 readback；失败、超时或无法证明时返回 `unknown`，不盲目重试或自动回滚。
- Computer Use 仍是本机用户权限，不是安全沙箱。操作默认免授权，运行控制包括跨进程 Broker 仲裁 + 显式 deny/tier 策略 + 用户停止（菜单栏项与 `Ctrl+Option+Cmd+.`）。仲裁仍按**协作式**描述：helper 的租约 token/HMAC 与撤销校验已有离线测试和原生自测，但 B4 真机未通过；helper 角色自报，同一用户下的其他进程仍在同一信任边界，不能把它写成对任意本机进程的强制隔离，也不能阻止其他程序直接使用 AX/HID。
- 全部 Computer Use 操作免授权：首次 App 访问、敏感操作、强退、外部文件/App 打开和前台接管均不显示授权卡片。未配置 App 默认 `full`；显式 deny/tier、系统权限、headless 限制、活动/空闲检测、并发租约和用户停止仍保留。旧 broker 的审批事件自动单次放行，不写伪造授权。旧 sensitive/foreground 字段保留文件兼容，但不再控制操作授权。
- Computer Use 源码组件为 `0.5.1-rotom.21`，helper 协议 **11**、broker 协议 **2**。按维护者 2026-11-12 的明确要求，`rotom update` 完成安装后及正常会话启动前自动同步已有受管 macOS helper；npm `--ignore-scripts` 更新由下一次正常启动接上。版本、帮助、模型列表和包管理查询不触发同步；首次使用的安装流程不变，显式自定义 app 路径仍由调用方管理。同步比较已验签的源二进制摘要标记与 Info.plist，当前版本不停止、不重签。变更时复用现有签名 Authority 对应的唯一有效身份，先准备、签名并验签候选，再通过已核验 PID/可执行路径的 socket 自动关闭旧 helper，无额外询问；其他会话的 Computer Use 连接会断开，下次使用启动新 helper。证书签名不静默降级到 ad-hoc，不创建证书或导出私钥；签名失败保持旧进程运行，缺失/歧义身份明确报错。unknown shutdown/替换保留更新锁，后续启动不得重放，不强杀、不自动回滚。目录锁仅串行化 updater，不能阻止旧 launcher 或外部进程启动；替换前仍须读回无占用。`rotom helper update` 保留为手动修复入口（它会询问是否停止旧 helper），交互终端默认否。本版本的会话内协议/路径不匹配直接报错并保持本会话阻塞，不询问停止、不停止或重启旧 helper；不因本次升级扩大 GUI 能力或绕过系统权限。自动同步的源码验证与未验证范围见 [自动升级记录](../computer-use-v2/STATUS-8-auto-upgrade.md)；npm 0.2.0 不包含此后续改动。
- **Swift helper 默认路径的 Route 1 原生优化（L1 原生自测；本机已安装 helper 未重装）。** helper 协议保持 **11**。`look` 用 `AXUIElementCopyMultipleAttributeValues` 每节点一次批量取属性（`AXError` 占位按缺失处理，动作名不支持时回退 `AXUIElementCopyActionNames`），对目标 app 与 root 设置 0.4 s `AXUIElementSetMessagingTimeout`，并把 `buildLookOutline` 遍历 deadline 收紧到 6 s（超时返回 truncated outline，不再卡到 33 s）；semantic 模式（`includeImage == false && readText != "always"`）不进入 `captureWindow`/`SCShareableContent`。`SCShareableContent` 窗口映射使用 2.5 s 短 TTL 缓存，请求窗口不在快照内或捕获失败即失效。`policy == "default"` 先走后台 AX/定向投递；仅当非 AX/Chromium/Electron/JBR 目标的后台失败（`foreground_required`、`l2_unavailable` 或 `didnt`；`unknown` 不重放）时临时前台 HID，并在 `defer` 中按守卫恢复原前台 app 与剪贴板；`ax_only`/`background`/`background_text` 永不升级，显式 `l2`/`pid` 路径保留。合入前只由 Swift 离线自测（`--ax-batch-self-test`、`--background-delivery-self-test`）和组件单测验证；已装到 `~/Applications/pi-computer-use.app` 的旧 helper 不在此次改动内，真机效果未验证。
- **系统授权只能由用户打开，产品不代替授权。** helper 每次被重新签名都会让 macOS 的授权记录不再匹配当前二进制，会话因此可能报“setup is incomplete”而系统设置里的开关仍是开着的；这类残留记录只能删除后重新登记。`rotom helper setup` 与 `/computer-setup` 是同一实现的两种入口：先只读核对；两项都缺失或缺失一项时先重启 helper（只清进程内缓存，不是删授权），仍缺失才 `tccutil reset` 对应服务——此时已证明没有任何授权覆盖当前二进制，删除不会拿走可用权限——随后重新登记当前 helper、只打开缺失项的系统设置页面，并按超时轮询核对结果。`--check` 只读，不启动、不登记、不重置、不打开页面。helper 拒绝退出（旧补丁版本不实现退出）时报错并保留进程，不强杀、不代用户点击、不声称已就绪。会话启动时仅在 helper 已安装且授权缺失的情况下提示一次 `/computer-setup`，不打开页面、不写授权；未安装 helper 的机器不提示。
- **授权引导面板只引导，不授权、不代点。** 等待用户授权期间（两个入口都带超时等待），`helper-permissions.mjs` 每次轮询都把完整步骤状态发给 helper 的 `permissionGuide` 命令；helper 只负责在系统设置窗口旁画出浮动面板。请求只携带权限种类与 `granted`/`current`/`pending` 状态，文案固定在 helper 内，本机其他进程无法往面板里塞文字；面板里的图标只能拖出 helper 自身的 bundle。有面板时一次只打开当前缺失项的页面，该项授予后再打开下一项；注册也按当前步骤逐项进行，避免后一项的系统提示在第 1 步抢占系统设置页面；helper 不认识该命令（早于面板的构建）或调用不等待时保持原行为，一次打开全部缺失项。用户关闭面板后同一次运行不再弹出；30 秒收不到刷新（调用方已退出）面板自行消失；等待超时或 helper 不可达时调用方主动收起。面板不获取 key/main 状态，不激活 helper。helper 协议号不变，按命令是否存在探测。首次调用 Computer Use 工具时的授权菜单同样驱动面板：能画面板时自动打开第一个缺失项的页面，菜单打开期间只用现有 `checkPermissions` 后台核对（不重启 helper，不断开其他会话），全部授予时菜单自动关闭；不能画面板时保持原菜单流程，不自动打开页面。helper 的显示名为 `Rotom Computer Use` 并带占位图标；macOS 27 系统设置列表仍显示 bundle 文件名 `pi-computer-use`，提示文案以该列表名为准；`.app` 目录名、`CFBundleName` 与 bundle id 是授权归属与 helper 识别的依据，不改。
- 以下证据按 HANDOFF-6 保留，不表示本候选归档已经重新通过真机验收；历史版本的测试不外推到新版本。详见 [v2 状态](../computer-use-v2/STATUS.md) 与 [0.2.0 发布说明草稿](../../releases/computer-use-v2-draft.md)。

| 能力 | 证据层级 |
| --- | --- |
| Finder 后台读取、AXOpen 打开文件夹、Ask 授权弹层、授权等待不再提前放弃 | 真机，用户报告不打扰（REVIEW-18、20、22） |
| 历史外部打开确认（O1，现已取消） | 旧行为真机通过（用户报告，细节未留存）；不外推为当前免授权路径的真机证据 |
| L2 定向投递 | 真机 0 次成功、5 次失败；IntelliJ 后台点击默认走 L2（用户决定保持开启），可能不生效 |
| pid 投递 | 真机没有成功记录 |
| 后台打字、输入法分流（H2）、剪贴板恢复、前台接管暂停与恢复、租约强制校验 | 只有离线测试和原生自测（L1） |
| B 阶段 B1–B6 | 未通过；本机端点安全会终止每次换新 bundle id 的 fixture 副本 |
| Swift helper Route 1：批量 AX、0.4 s 消息超时 + 6 s 遍历预算、2.5 s 截图缓存、`default` 两层投递与前台/剪贴板恢复 | 仅 L1 原生自测与组件单测（`prebuilt/macos/{arm64,x64,universal}` 重编并 ad-hoc 签名）；本机已安装 helper 未重装，真机未验证 |
| 授权引导面板 | 真机（macOS 27，`.rotom.19`）：面板位置/不抢焦点、跟随移动（用户报告）、关闭后同次运行不重弹、两项授予后完成并自动消失；首次工具调用菜单缺授权时打开面板与页面、全部授予后自动关闭并继续工具。中文文案/强调色/占位图标与拖拽（用户报告）已验证；英文文案仅 Swift 离线自测；Chrome 扩展加载仅用隔离 profile 经 CDP `loadUnpacked` 验证，未做手动拖拽与正常 HOME 联调 |

- 环境、发布阶段和 scope 必须来自当前请求或权威 preflight；不把预发扩大到生产、单机扩大到全量。
- `.pi/tasks/`、`.pi/delegate/`、`.pi/fusion/` 可能属于存活会话，不能当临时垃圾删除。
