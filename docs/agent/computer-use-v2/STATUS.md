# Computer Use v2.1 当前状态

本页保留 HANDOFF-6 与阶段 2 审核 REVIEW-25（`f06cbb6`）的证据分级，发布进度已更新至 0.2.1 实际产物、原生自动升级与 registry 核验完成。它替代旧版协议 8 的笼统结论；历史记录保留在各 STATUS / evidence 文档和 Git history 中，不据此扩大本候选的真机证据。

## 当前源码行为（2026-11-16）

Computer Use `0.5.1-rotom.9` 已取消全部操作授权，包括敏感操作、强退、外部打开和前台接管；未配置 App 默认 full。显式策略、系统权限、空闲检测、租约和用户停止仍保留。12 个新用例在 `.rotom.8` 全失败，修复后全通过；真实桌面免授权重放未验证，当前日常安装未修改。该源码变更不等于 npm 发布。下表的 Ask/O1 是历史行为证据，不能外推到当前版本。

## 合入与发布边界

- main 源码组件：`@injaneity/pi-computer-use@0.5.1-rotom.10`；helper 协议 **11**，broker 协议 **2**。`.rotom.5` 接入的 [helper 随产品自动同步](STATUS-8-auto-upgrade.md) 已随 npm 0.2.1 发布，不属于 npm 0.2.0；后续 `.rotom.9` 免授权源码改动尚未据此发布。
- 用户已授权发布 **0.2.0 / latest**；[REVIEW-27](https://github.com/bingjiang0611/rotom/blob/4936306eaee2e6bcf8d1abf530a3c7309f5871b0/docs/agent/computer-use-v2/REVIEW-27.md) 接受的功能提交 `4c7f7bb3f81843532b4d3b9adb4483cbc0056b43` 已快进到 main。
- **0.2.1 / latest 已发布并核验**，见 [发布记录](../npm-0.2.1.md)。维护者前台发布，另行授权 Agent 全局安装；19,049 个文件与固定 tgz 匹配。日常 helper 在本次 npm 安装中未修改，下次正常启动自动同步；旧会话不热升级。
- 0.2.0 记录见 [历史发布记录](../npm-0.2.0.md)；旧版本的手动步骤见下文和[历史升级说明](../../releases/computer-use-v2-draft.md)，不再作为 0.2.1 的常规操作要求。

## 保留的证据等级

| 能力 | 证据层级 |
| --- | --- |
| Finder 后台读取、AXOpen 打开文件夹、Ask 授权弹层、授权等待不再提前放弃 | 真机，用户报告不打扰（REVIEW-18、20、22） |
| 打开文件或 App 的确认（O1） | 真机通过（用户报告，细节未留存） |
| L2 定向投递 | 真机 0 次成功、5 次失败；IntelliJ 后台点击默认走 L2（用户决定保持开启），可能不生效 |
| pid 投递 | 真机没有成功记录 |
| 后台打字、输入法分流（H2）、剪贴板恢复、前台接管暂停与恢复、租约强制校验 | 只有离线测试和原生自测（L1） |
| B 阶段 B1–B6 | 未通过；本机端点安全会终止每次换新 bundle id 的 fixture 副本 |
| 授权引导面板 | JS 驱动逻辑有离线测试（L1）；Swift 面板只有源码，未编译、未打进归档、未上真机 |

表中 GUI 能力证据未因发布而扩大。0.2.1 的实际 tgz 原生门禁新增了自动签名复用、停止/替换/再启动、协议 11 与隔离 PID/可执行路径验证，不证明 GUI 任务或 B1–B6 通过。旧文档的测试行数、截图相似、源码构建成功和 isolated fixture 结果不能替代对应真机验收。

仲裁仍按**协作式**描述：helper 已有 token/HMAC、过期和撤销校验实现，但 B4 未通过真机验收，角色自报也没有变成本机同一用户下的身份隔离。Computer Use 默认免操作授权；仲裁和用户停止不是 OS 沙箱。

## 授权引导面板（未交付）

2026-12-17 新增 `native/macos/permission_guide.swift`、helper 的 `permissionGuide` 命令和 `rotom/runtime/helper-permissions.mjs` 里的驱动逻辑，行为合同见 [本机执行合同](../contracts/local-execution.md)。当前状态：

- JS 驱动（逐项打开页面、每次轮询刷新面板、旧 helper 回退、超时收起）有离线测试；它已随 runtime 源码生效，但遇到现有 helper 会因命令不存在而回退到原行为，用户看不到任何变化。
- 首次调用 Computer Use 工具时的授权菜单（组件内 `src/permissions.ts`）也接上了面板：能画面板时自动打开第一个缺失项的页面，菜单打开期间后台轮询授权并驱动面板，缺失项变化时重绘菜单、全部授予时菜单自动关闭；Recheck 与 Cancel 保留。旧 helper 保持原菜单流程，不自动打开页面、不后台轮询。这部分在组件归档里，需随 helper 一起重新打包才会生效。
- helper 增加显示名 `Rotom Computer Use` 与占位图标（`assets/macos/AppIcon.icns`，由 `scripts/make-placeholder-icon.py` 生成）。`.app` 目录名、`CFBundleName` 与 bundle id 不变；系统设置列表到底显示新名还是 `pi-computer-use` 未在真机确认，提示文案因此同时写两个名字。改 `Info.plist` 会让下次自动同步替换已装 helper，ad-hoc 签名的安装会因此丢授权，由 `/computer-setup` 修复。
- Swift 面板在没有 macOS 工具链的环境里写成，**从未编译**。源码树因此与已打包的 `.rotom.18` 归档不一致，`third-party-archive.test.mjs` 的 Computer Use 源码一致性用例在重新打包前会失败，这是预期状态而不是可以忽略的噪声。
- 交付前必须在 Mac 上完成：`npm run test:macos-native-self-tests`（含新增的 `--permission-guide-self-test`）、构建 universal helper、升包版本并重新打包归档、同步 `product-config.mjs` 与 lockfile，然后在真机上核对下列未验证项。
- 真机未验证项：面板是否跟随系统设置窗口并留在屏幕内；首次点击能否触发关闭按钮；图标能否拖进辅助功能/屏幕录制列表；面板是否抢走系统设置的焦点；屏幕录制授予后同一 helper 进程是否立刻读到（读不到时依赖既有的一次重启恢复）；中英文文案是否与系统语言一致；系统设置列表显示的名字与图标；首次调用时菜单能否被后台轮询自动关闭。
- 未覆盖：系统设置里的 "System & App Protection Override" 面板。代码不认识它，也未确认 helper 是否需要它；见该面板的调查结论前不要把它加进引导。

## 已完成的代码与离线工作

- 完整 TypeScript 检查已恢复为 `pretest`；类型问题与运行时问题分开处理。
- O1 的目标核验和 wire 参数修复已进入组件；Ask UI 保留原生问卷/弹层，不把权限选择变成模型的普通问答续跑。
- 两个 macOS 构建入口共用完整 Swift 列表；显式更新命令能对安装副本使用已有签名身份。
- main 的协议确认/错误提示、permission readiness 修复和 broker 并发测试收尾修复保留，不用旧分支覆盖它们。
- 历史阶段 2 结果见 [类型检查](STATUS-3-typecheck.md)、[只读签名调查](STATUS-3-signing.md)、[阶段 2 归档](STATUS-3-archive.md)。其中归档摘要属于审核分支当时的产物；main 候选合并后重新打包的摘要以 [vendor 清单](../../../rotom/extensions/third-party/vendor/README.md) 为准。
- clean-main replay 的原始检查见 [main 候选报告](STATUS-4-main-candidate.md)；REVIEW-26 M1 升级修复和审计范围澄清见 [后续修复报告](STATUS-5-upgrade-m1.md)。

## npm 0.2.1 自动同步

更新后正常启动 rotom 即可；不需要独立 helper 命令、停止确认或签名变量。实际安装的 launcher/RPC 自动同步与 updater API 的真实原生停替启分别通过；后者使用正常 HOME 的 keychain 和独立 fixture，日常 helper 在该测试期间未变。签名身份不可用或系统策略拒绝时仍报错，不绕过权限。完整范围见 [0.2.1 验证记录](../npm-0.2.1.md)。

## npm 0.2.0 的手动更新方式（历史发布版本）

1. 退出所有所属 rotom 会话，在整个更新期间保持会话关闭；无需另找 helper 的退出入口。
2. 受管 Mac 先把 `PI_COMPUTER_USE_CODESIGN_IDENTITY` 设置为已有、获准的签名身份；没有身份或策略不允许时停止。
3. 运行 `rotom helper update`（它会询问是否停止旧 helper），安装到 `~/Applications/pi-computer-use.app`。运行中的 helper 只在交互终端明确同意后通过 socket 关闭，默认否；其他使用它的会话会失去 Computer Use。拒绝或非交互环境不停止、不替换。命令不启动 helper、不强杀进程、不创建/导出证书。无身份时保留归档签名和 ad-hoc 覆盖保护。
4. 命令明确成功后，再开新会话检查协议和权限。自定义 app 路径/socket 不自动迁移。

会话协议不匹配时只询问是否停止旧 helper，以便显式更新；不会重启旧二进制，且同一实例后续调用不重新启动它。更新器收到关闭确认后仍须读回无占用；结果未知或仍被占用时拒绝替换。它的目录锁不是 OS 启动锁。签名校验也不是企业策略批准或实际启动证明。macOS 的 ScreenCaptureKit 可能按系统策略每月显示屏幕录制确认弹窗，需要用户自行处理。

0.2.0 发布安装当时只更新了日常 CLI 的全局入口，没有更新日常 helper。该次最终 tgz 的受管 Mac 启动与 diagnostics 已按用户批准的“两步安装、签名”路径通过，隔离进程确认退出后已清理；不宣称 updater 内建签名在隔离 HOME 下通过。未来验收若被端点安全终止仍须停止，不绕过安全软件。

## 历史证据入口

- [真实机器会话记录](evidence/real-machine-session.md)
- [早期并行验收记录](evidence/acceptance-run.md)（历史 scope，不外推为当前 B1–B6 通过）
- [逐项行为变化](behaviour-changes.md)
- [O1 wire 修复](STATUS-2-open-request-wire.md)
- [原生 Ask 授权适配](STATUS-2-ask-approval.md)
