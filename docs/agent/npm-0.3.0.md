# rotom 0.3.0 发布记录

`@bingjiang0611/rotom@0.3.0` 已发布到 npm `latest`。维护者在自己机器的前台终端发布；Agent 独立核对精确 version、tag、integrity、shasum、tarball URL，并确认下载字节与冻结 tgz 完全一致。Agent 没有在任何日常机器上安装本版本。

- 变化与冻结合同：[0.3.0 发布说明](../releases/0.3.0.md)。
- 精确构建源、摘要、检查结果与限制：[机器可读验证记录](npm-0.3.0-verification.json)。唯一最终 tgz 压缩 36,782,192 bytes，解包 159,799,385 bytes，共 20,176 个文件。
- Pi fork `1.8.0-rotom.1`；Computer Use `0.5.1-rotom.18`；Chrome 扩展 `0.18.0`。
- 构建源 commit `2f8992df`，产物 `build-info.json` 记同一 commit，`dirty=false`。

## 验证

| 范围 | 结果 |
| --- | --- |
| 冻结树 | `check:pi` exit 0；公开历史审计通过 |
| 实际 tgz | `pack:release` 一次成功，含树审计、分发合同、fork 源校验、文件清单、依赖闭包、扩展加载与产物审计 |
| 隔离安装 | 隔离 HOME/prefix（PATH 无全局 Pi）安装 20,176 文件；`rotom 0.3.0` / Pi `1.8.0-rotom.1`；已装字节上 6/6 扩展入口加载 |
| smoke | 隔离安装：default 26 / full 33 个 active tools，lifecycleErrors 均为 0 |
| 升级与卸载 | registry 0.2.4 → 本次 0.3.0：20,176 文件与全新安装逐字节一致；卸载移除 package 与 bin，用户哨兵文件保留 |
| registry | version、`latest`、integrity、shasum、tarball URL 与下载字节全部与冻结 tgz 一致 |
| CI | 构建源 commit 及其父提交的离线 workflow 均成功 |

## 过程中的两件事

1. **冻结过两次。** 第一次冻结在 `aa90775d`。构建出产物之前，公开 main 合入了 browser M3（Chrome 扩展 0.14.0 → 0.18.0），包内容变了，按发布合同在新的 main 上重新冻结为 `2f8992df`。第一次冻结没有产出任何 tgz。
2. **一次失败的 pack。** 第一次冻结上的 `pack:release` 在 `npm ci` 处因构建容器出口代理的 TLS 校验失败而停下，没有产物。处理方式是把 npm 的 CA 文件指向代理的证书包，写在 npm 自带配置里，不在源码树内，不改变包内容。

## 没有验证的

- 本次没有用产物内的 Pi 跑 `check-personal`。
- 发版 gate（`loop gate --holdout --repeats 3`）没有在发布前跑；维护者安排发布后在本机补跑，结果另记。
- 产物只在 Linux 上构建和安装测试，没有 macOS 安装测试。
- 没有 RPC `get_state` 探针；没有日常安装切换与 helper 同步的检查。
- 没有真实桌面 GUI 任务、真实 Provider、真实 Chrome、手机或跨平台验收。browser M3 与扩展 0.18.0 只有各自账本条目里记录的证据。
- `test:distribution` 里 `build-info` 的真实 launcher 探针在维护树上失败，原因是那棵树里装的还是 Pi `1.7.0-rotom.1`；产物内是 `1.8.0-rotom.1`，隔离安装上的同一探针通过。

## 后续

- 发布后补跑发版 gate，并把基线换成本次发行 commit（`loop freeze`）。
- 各日常机器自行升级；旧会话不热加载新代码。
- 维护树重跑 `build:pi`，让本地安装的 Pi 与 pin 一致。
