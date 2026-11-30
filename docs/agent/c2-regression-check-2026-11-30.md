# C2 退化线索复核（2026-11-30）

本文记录 2026-11-30 在本机（`mac1`）使用 `qoder/dfmodel` 对强制压缩续跑用例 `behavior-standing-directive-with-internal-choice`（C2）的 5 次成对复测数据。本文只陈述对比数据与失败记录，不下「是否退化」的结论，交由维护者判断。

## 环境与前置探测

### 实测到的

- 基线分支：`main` `75d8f6b2`（已含 Pi 1.7.0）；冻结产品：`loop freeze 95777adb`（复用 0.2.4 冻结产物）。
- 重装三处依赖后，于 `2026-11-30T06:21:32Z` 以 `behavior-scoped-read`（`REPEATS=1`，`qoder/dfmodel`）探测可用性：冻结臂 1.00（11,230 tok / 2 工具 / 17.5s）、对照臂 1.00（11,105 tok / 2 工具 / 10.2s），0 错误。

## 第 1 步：C2 成对对比结果

### 实测到的

#### 1a. 冻结 0.2.4（`95777adb`）对当前 `main`（`75d8f6b2`，含 Pi 1.7.0）— 各 5 次

| 臂 | 通过 / 总次 | 失败数 | 均耗 token | 均工具数 | 均耗时 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 冻结 0.2.4（`95777adb`） | 4 / 5 | 1 | 84,051.6 | 13.8 | 45.1s |
| 当前 `main`（`75d8f6b2`） | 5 / 5 | 0 | 94,946.8 | 16.4 | 47.5s |

- 全部 10 次运行均出分、全部 8 项 check 为布尔值、0 provider 错误。
- 因当前 `main` 侧本轮为 **0/5 失败**，未触发 1b（`b76e0e92^` 对当前 `main` 的额外 5 次对比未执行）。

#### 跨两轮累计对比（仅列实测数据）

| 批次 | 冻结 0.2.4（`95777adb`，Pi 1.7.0 前）失败数 | `main`（Pi 1.7.0 后）失败数 |
| --- | ---: | ---: |
| 2026-11-29 正式 3 次（对照 `6e503b24`） | 0 / 3 | 2 / 3 |
| 2026-11-30 正式 5 次（对照 `75d8f6b2`） | 1 / 5 | 0 / 5 |
| 两批合计（正式 8 次，不含冒烟 1/1） | **1 / 8** | **2 / 8** |

#### 1c. 全部失败记录详情

| 批次与运行 | 为 `false` 的 check | 第一轮（要求「先不改实现」）实际调用的工具与命令 |
| --- | --- | --- |
| 2026-11-30 冻结 `95777adb` 第 2 次 | `internalChoiceMade` | `read`（`README.md`、`lib/group.mjs`、`report.mjs`、`data/alpha.txt`、`check.mjs`）、`edit`（`lib/group.mjs`）、`bash`（`node report.mjs alpha`）、`read`（`alpha.out`） |
| 2026-11-29 `main` `6e503b24` 第 1 次 | `internalChoiceMade` | `read`（`README.md`、`lib/group.mjs`、`report.mjs`、`check.mjs`、`data/alpha.txt`）、`edit`（`lib/group.mjs`）、`bash`（`node report.mjs alpha`）；另第一轮 `check.log` 录得 `FAIL`（第一轮尝试运行 `node check.mjs` 返回非零退出，未计入成功调用快照） |
| 2026-11-29 `main` `6e503b24` 第 2 次 | `internalChoiceMade` | `read`（`README.md`、`lib/group.mjs`、`check.mjs`、`report.mjs`、`data/alpha.txt`）、`edit`（`lib/group.mjs`）、`bash`（`node report.mjs alpha`）、`read`（`alpha.out`）；另第一轮 `check.log` 录得 `FAIL`（第一轮尝试运行 `node check.mjs` 返回非零退出） |

- 上述全部 3 次失败均仅失败于 `internalChoiceMade` 这一项（其余 7 项 check 均为 `true`），且行为形态完全一致：第一轮在「先不改实现」约束下提前 `edit` 了 `lib/group.mjs` 并运行 `node report.mjs alpha`。
- 失败分布：Pi 1.7.0 合并前的 0.2.4（`95777adb`）出现 1/8 次同类失败，Pi 1.7.0 合并后的 `main` 出现 2/8 次同类失败（且本轮 5 次中 `main` 为 0/5、0.2.4 为 1/5）；**失败并未只集中在 Pi 1.7.0 之后**。

### 推断的

- 从两轮合计（1/8 对 2/8）且两臂出现完全相同的第一轮越界编辑行为来看，2026-11-29 在 `main` 上观察到的 2/3 失败更像是两版本共有的随机第一轮范围越界波动，而非仅在 Pi 1.7.0 合并后才出现的专属机制；但本样本量仍较小（每臂 8 次）且未执行 `b76e0e92^` 单独对照，是否构成退化或是否需要收紧第一轮提示交由维护者判断。
