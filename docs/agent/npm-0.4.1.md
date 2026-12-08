# rotom 0.4.1 发布记录

`@bingjiang0611/rotom@0.4.1` 已发布到 npm `latest`。维护者在自己的前台终端执行登录与 `npm publish`；Agent 只做只读的 registry 核验，并确认下载字节与冻结 tgz 一致。

- 变化与冻结合同：[0.4.1 发布说明](../releases/0.4.1.md)。
- 精确构建源、摘要、检查结果与限制：[机器可读验证记录](npm-0.4.1-verification.json)。唯一最终 tgz 压缩 36,812,577 bytes，解包 159,880,908 bytes，共 20,190 个文件。
- 构建源 commit：`9bc456a94093f7c186738e0634056330503af02d`（`chore(release): freeze 0.4.1 for latest`），`build-info.json` 记录 `dirty=false`。
- 唯一构建：在公共仓库的干净 `--depth 1` clone 中执行一次 `npm run pack:release -- /private/tmp/rotom-artifact-0.4.1`；无失败的 pack 尝试，产物未被重新打包。

## 产物摘要

| 项 | 值 |
|---|---|
| tgz | `bingjiang0611-rotom-0.4.1.tgz` |
| 压缩 / 解包 | 36,812,577 bytes / 159,880,908 bytes |
| 文件数 | 20,190 |
| sha256 | `3a68d4ebc5a8dca766333ceca3178475de24f95019503e07206d1e67f09086fa` |
| shasum | `5eb2ea8a5f30acbd4321539a600acfa24c80b46c` |
| integrity | `sha512-DjUMOJkBXMLChHBkzR0BCVwQKnPBiXwCkWf8iUx+37mmEKQ76c+Nl7tgzes21pGV8aRvM4ir8GgSWL8Kttt16A==` |

## 验证

| 检查 | 结果 |
|---|---|
| 隐私审计（维护树 + 实际 tgz） | `pack:release` 内两次均通过，0 finding |
| 打包闭合与扩展入口加载 | 对解包后的实际字节通过 |
| 隔离安装 | 空 HOME、空 npmrc、PATH 无全局 `rotom`；20,190 文件；`rotom 0.4.1` / Pi `1.8.0-rotom.1` |
| default public-runtime smoke | extensions 7、activeToolCount 29、lifecycleErrors 0、fauxProviderCalls 2 |
| full public-runtime smoke（`ROTOM_DEFERRED_TOOLS=0`） | extensions 7、deferredLoader false、lifecycleErrors 0、`realCreateAgentSessionBound=true` |
| 升级与卸载 | registry 0.4.0 → 本次产物：版本切到 0.4.1；卸载移除 package 与 `bin/rotom` |
| registry | version、`latest`、integrity、shasum、tarball URL 与下载字节全部与冻结 tgz 一致 |

## 构建环境

macOS 27.3 / arm64（mac1）。构建与安装检查都在 Node 24.18.0 与它自带的 npm 12.2.0 下运行；本机 PATH 默认的 Node 22 不满足产品 `engines: >=24`，未参与构建。

本机一个已确认的坑：`npm prefix -g` 在这台机器上指向 Node 22 的目录（`~/.local/opt/node-v22.23.1-darwin-arm64`），而 `rotom` 命令解析到 Node 24 的全局树。全局安装必须显式 `--prefix /Users/…/v24.18.0`，否则会装到一个没有 `rotom` 的树里。

## 没有验证的

- 没有用产物内的 Pi 跑 `check-personal`；该入口不随 tgz 分发。
- 没有跑发版 gate；本次发布只做发布门禁与产物验证。
- 没有真实桌面 GUI 任务、真实 Provider、真实 Chrome、手机或 Windows 验收；这些不因发布改变。
- 没有 CI 结果：本次发布流程未依赖 workflow，未核对远端 CI 状态。
- 发布后没有跑真实会话的 `/computer-setup`；只在已安装 runtime 上用只读的 `rotom helper setup --check` 核对，结果为辅助功能与屏幕录制均已授予。

## 本机安装切换（mac1）

registry 核验通过后，mac1 的日常安装（Node 24 全局树）从 0.4.0 换成本次产物：安装 20,190 个文件，`rotom --version --verbose` 报 `0.4.1` 与 Pi fork `1.8.0-rotom.1`，`build-info.json` 的 commit 为 `9bc456a9…`、`dirty=false`，安装字节上能找到本次修复（`HELPER_UNREACHABLE`）。

切换时仍有进程在跑旧字节：本机 0.4.0 的 Computer Use broker 守护进程，以及切换时存活的那个 rotom 会话本身。新代码要在新会话（和下次启动的 broker）里才生效。