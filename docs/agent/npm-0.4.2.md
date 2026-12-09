# rotom 0.4.2 发布记录

`@bingjiang0611/rotom@0.4.2` 已发布到 npm `latest`。维护者在自己的前台终端执行登录与 `npm publish`；Agent 只做只读的 registry 核验，并确认下载字节与冻结 tgz 一致。

- 变化与冻结合同：[0.4.2 发布说明](../releases/0.4.2.md)。
- 精确构建源、摘要、检查结果与限制：[机器可读验证记录](npm-0.4.2-verification.json)。唯一最终 tgz 压缩 36,816,099 bytes，解包文件 159,890,246 bytes，共 20,192 个文件。
- 构建源 commit：`9d80cace46e48301f4d4776d1fe30b062a8e32a8`（`chore(release): freeze 0.4.2 for latest`），`build-info.json` 记录 `dirty=false`。
- 唯一构建：在公共仓库的干净 clone 中执行一次成功的 `npm run pack:release -- /private/tmp/rotom-release-0.4.2/out`；无第二次成功 pack，产物未被重新打包。

## 产物摘要

| 项 | 值 |
|---|---|
| tgz | `bingjiang0611-rotom-0.4.2.tgz` |
| 压缩 / 解包 | 36,816,099 bytes / 159,890,246 bytes |
| 文件数 | 20,192 |
| sha256 | `c97639f0dc276b216512483b81e3d65a0099d29c5837bda94429b64b26b3a02e` |
| shasum | `35e4ef5d3af8db47105c197a82f970df14947cbe` |
| integrity | `sha512-W6HYA+s34PASLSS4lkVA2tGeuoeCoUUpYXZTJyo717gDrFjJXJVZQbWaMJSipUmcpWZBJ4KQ6aB9m+ZETxMXlQ==` |

## 验证

| 检查 | 结果 |
|---|---|
| 隐私审计（维护树 + 实际 tgz） | `pack:release` 内两次均通过，0 finding |
| 打包闭合与扩展入口加载 | 对解包后的实际字节通过 |
| 隔离安装 | 空 HOME、空 npmrc、空 prefix；20,192 文件；`rotom 0.4.2` / Pi `1.8.0-rotom.1` |
| default public-runtime smoke | extensions 7、activeToolCount 29、deferredToolsEnabled true、lifecycleErrors 0、fauxProviderCalls 2 |
| full public-runtime smoke（`ROTOM_DEFERRED_TOOLS=0`） | extensions 7、activeToolCount 36、deferredToolsEnabled false、lifecycleErrors 0、realCreateAgentSessionBound true |
| 升级与卸载 | registry 0.4.1 → 本次产物：版本切到 0.4.2；卸载移除 package 与 `bin/rotom` |
| registry | version、`latest`、integrity、shasum、tarball URL 与下载字节全部与冻结 tgz 一致（`verified=true`） |

## 构建环境与两项实测事实

macOS 27.3 / arm64（mac1）。构建与安装检查都在 Node 24.18.0 与它自带的 npm 12.2.0 下运行。

- **Node 版本门禁**：本机 shell 默认解析到 Node 22（`~/.local/bin/node`），产品要求 `>=24`，第一次 `pack:release` 因此在产生任何产物前退出。改用 v24.18.0 后一次成功；失败尝试没有留下 tgz。
- **smoke 不能从 `node_modules` 里跑**：Node 拒绝对 `node_modules` 下的 `.ts` 做原生类型剥离，所以 npm 安装树无法直接执行 `register.ts`。smoke 改为在 tgz 解包出的普通目录上跑；该目录补了 17 个不随包分发的 `runtime/*.mjs`（smoke harness 与测试文件）和 `packages/rotom-subagents/src/extension/ephemeral-surface.ts`，全部取自同一冻结 commit。包内已有的 14 个同名 `runtime/*.mjs` 逐一 sha256 比对一致。

## 三台机器的安装切换

| 机器 | 布局 | 命令 | 结果 |
|---|---|---|---|
| mac1 | Node 24 全局 npm 树 | `npm install --global --prefix /Users/…/.nvm/versions/node/v24.18.0 <tgz>` | 0.4.1 → 0.4.2，`build-info` commit `9d80cace…`、`dirty=false` |
| mac2 | `~/.local/share/rotom/releases/<version>` | `rotom update --force` | 0.4.0 → 0.4.2，`bin/rotom` 软链切到 `releases/0.4.2`，0.4.0 保留 |
| mac3 | `~/.local/share/rotom/releases/<version>` | `rotom update --force` | 0.4.0 → 0.4.2，同上 |

三台都回读 `rotom 0.4.2` 与 Pi `1.8.0-rotom.1`。

mac1 的 `npm prefix -g` 仍指向 Node 22 的目录，全局安装必须显式 `--prefix`，否则会装到一个没有 `rotom` 的树里。mac2、mac3 走产品自带的 `rotom update`，它按版本目录新建 release 再原子切换软链，不覆盖旧版本。

切换时仍有进程在跑旧字节：mac1 本次执行安装的那个会话，以及 mac3 上一个存活会话。它们继续用各自加载的 0.4.0 / 0.4.1 字节；新代码在新会话里生效。

## 没有验证的

- 没有用产物内的 Pi 跑 `check-personal`；该入口不随 tgz 分发。
- 没有跑发版 gate；本次只做发布门禁与产物验证。
- 没有真实桌面 GUI 任务、真实 Provider、真实 Chrome、手机或 Windows 验收。
- 没有 CI 结果：本次发布流程未依赖 workflow，未核对远端 CI 状态。
- 没有在干净机器上跑首次 `/login qoder`；0.4.2 的 agent 目录修复只有单测与冻结前源码上的对照证据。
- 没有在新会话里做交互式 smoke，三台机器的结论只到 `--version --verbose`、`build-info` 与安装字节回读。
