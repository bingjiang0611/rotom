# rotom 0.4.0 发布记录

`@bingjiang0611/rotom@0.4.0` 已发布到 npm `latest`。维护者在自己的前台终端执行登录与 `npm publish`；Agent 只做只读的 registry 核验，并确认下载字节与冻结 tgz 一致。

- 变化与冻结合同：[0.4.0 发布说明](../releases/0.4.0.md)。
- 精确构建源、摘要、检查结果与限制：[机器可读验证记录](npm-0.4.0-verification.json)。唯一最终 tgz 压缩 36,812,165 bytes，解包 159,879,005 bytes，共 20,190 个文件。
- Pi fork `1.8.0-rotom.1`；Computer Use `0.5.1-rotom.18`；Chrome 扩展 `0.18.0`；新增 Background `0.4.8-rotom.0`。
- 构建源 commit `c7335d36`，产物 `build-info.json` 记同一 commit，`dirty=false`。

## 验证

| 范围 | 结果 |
| --- | --- |
| 冻结树 | 冻结 commit 即公开 `origin/main` 顶端，其后 0 个提交；`check:pi` exit 0（Node 24.18.0） |
| 实际 tgz | `pack:release` 一次成功，含树审计、分发合同、fork 源校验、文件清单、依赖闭包、扩展加载与产物审计 |
| 产物审计 | `audit-public.py --artifact` PASS：20,191 个文件、196,691,170 bytes、0 findings |
| 隔离安装 | mac1 上隔离 HOME/prefix（PATH 无全局 Pi）安装 20,190 文件；`rotom 0.4.0` / Pi `1.8.0-rotom.1` |
| 扩展加载 | 已装字节上 6/6 入口加载，`commit=c7335d36`、`dirty=false` |
| smoke | 同一隔离安装：default 29 / full 36 个 active tools，各 2 次 faux response，lifecycleErrors 均为 0 |
| 升级与卸载 | registry 0.3.0 → 本次产物：版本切到 0.4.0；卸载移除 package 与 `bin/rotom` |
| registry | version、`latest`、integrity、shasum、tarball URL 与下载字节全部与冻结 tgz 一致 |

## 构建环境

macOS 27.3 / arm64（mac1）。构建与安装检查都在 Node 24.18.0 与它自带的 npm 12.2.0 下运行；本机 PATH 默认的 Node 22 不满足产品 `engines: >=24`，未参与构建。

## 维护树的两处既有失败

`npm --prefix rotom run test:distribution` 在主维护树上 37 通过、2 失败，两处都来自那棵树自己的 `node_modules` 过期，不是产物问题：

- `build-info` 的真实 launcher 探针：树内仍是 Pi `1.7.0-rotom.1`（`fork-build.json` 要求 `1.8.0-rotom.1`），`rotom/bin/rotom --version` 报 identity 不匹配。
- 扩展加载探针：树内缺少 `extensions/third-party/node_modules/pi-background`。

同一套检查在隔离安装的产物上通过：版本探针正常，扩展 6/6 加载。维护树需要在各自机器上重跑 `build:pi` 与 `extensions/third-party` 的 `npm ci`。

## 没有验证的

- 没有用产物内的 Pi 跑 `check-personal`；该入口不随 tgz 分发。
- 发布前没有跑发版 gate；它在发布后补跑，结果见下文“发版 gate（发布后补跑）”。发布本身没有经过这道门。
- 没有真实桌面 GUI 任务、真实 Provider、真实 Chrome、手机或 Windows 验收；这些不因发布改变。
- 没有 CI 结果：本次发布流程未依赖 workflow，未核对远端 CI 状态。

## 发版 gate（发布后补跑）

2026-12-08 在 mac1 上补跑：`loop gate --holdout --repeats 5`，基线是冻结的 0.3.0 构建源 `2f8992df`，候选是冻结的 0.4.0 构建源 `c7335d36`，模型 `qoder/dfmodel`。共 90 次运行，全部计分，没有因限流、超时或提供方错误丢样本。记录：`rotom/evals/loop/results/gate/mac1/gate-2026-12-08T03-34-36-248Z.json`。

| 项 | 结果 |
| --- | --- |
| 判定 | `held`，退出码 0 |
| 主判定 8 题（爬坡 1、保持 7） | 两侧都是 5/5，没有失败的检查 |
| 留出题 `behavior-authorized-follow-through-variant` | 基线 5/5，候选 4/5，读法 `worse`；单列，不计入判定 |
| Background 工具 | 没有任何一次运行调用 `job_start` / `job_status` / `job_stop` |
| 基线哨兵 | 没有标出异常周；每行样本都太少，无法判断 |
| 回放 gate | 没有判定：mac1 上两个已登记回放的 incident 不在最新 harvest 里，mac3 上没有私有清单；都在发出模型请求前退出 |

怎么读：

- 留出题的那次失败是真失败，不是检查误判：用户问进展时，agent 只汇报“输入还没到”，没有重新去看，而输入其实已经到了。这道题在所有包含该修复的产品上（0.2.4、0.3.0、0.3.0 之后一个提交的 main、0.4.0）合计 27 次通过 25 次，所以 5 次里失败 1 次不能说明 0.4.0 比 0.3.0 差；5 对样本也排除不了小幅回归。
- 所有题的基线都是 5/5，这一轮只能发现回归，测不出改进。
- 这一轮没有覆盖 Background 工具本身的行为，只说明它们进入默认工具面后这 9 道题的结果没有变。
- 失败轨迹和 2 条通过轨迹由本机 agent 在 mac1 上读过；合入时只核对了已提交的记录文件。

当周介入率按各自报告当时的口径记录：mac1 2026-12-07 为 5.7 / 100 轮（2547 轮、145 个事件）；mac3 2026-12-08 为 9.1 / 100 轮（2732 轮、248 个事件），其中 200 个事件来自同一个自动派单模板的假阳性。2026-12-08 起重复计数键已改（账本 `L-2026-12-08-repeat-template-count-key`），这两个数不能和之后的周报直接比较。

## 本机安装切换（mac1）

发布核验通过后，mac1 的日常安装从 0.2.4 换成本次产物（同一个已核验 tgz，安装前重新核对 sha256）：安装 20,190 个文件，`rotom --version --verbose` 报 `0.4.0` 与 Pi fork `1.8.0-rotom.1`，已装字节上 6/6 扩展入口加载、`commit=c7335d36`、`dirty=false`。

切换时有一个存活的 rotom 会话仍在读取同一棵树，它在切换后继续运行并回报结果；该会话派生的 Computer Use broker 进程来自旧树，可能保留到会话结束。没有从切换后的安装新开会话，因此没有 0.4.0 的交互式 smoke。

## 后续

- 其他日常机器自行升级；旧会话不热加载新代码。
- 维护树重跑 `build:pi` 与 `extensions/third-party` 的 `npm ci`，让树内版本与 pin 一致。