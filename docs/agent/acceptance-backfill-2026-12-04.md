# 给已发布但没指标的机制记录补验收指标（2026-12-04）

结论：`decision=shipped`、`evidence=unmeasured`、又没有 `acceptance` 的**机制**记录共 12 条，与任务里说的「约 12 条」一致。其中 2 条补上了可计数的指标和基线，另外 10 条在 `result` 里写明「无法从会话计数」和具体原因。没有调用模型。

## 实测到的

### 一、候选记录（12 条）

`npm run loop -- status` 里同一条件的记录总共有 31 条，其中 `change=eval` 的 19 条不属于本任务范围（任务写的是「机制记录」），剩下 12 条正好是机制类：

| # | 记录 | 日期 | 处理 |
| ---: | --- | --- | --- |
| 1 | `L-2026-11-02-goal-auto-continue` | 2026-11-02 | 未补：改动前没有本机样本 |
| 2 | `L-2026-11-10-pi-goal-bump-50ccdc8` | 2026-11-10 | 未补：改动前没有本机样本 |
| 3 | `L-2026-11-10-push-range-audit` | 2026-11-10 | 未补：pre-push 钩子不进会话 |
| 4 | `L-2026-11-10-audit-archive-ledger-shards` | 2026-11-10 | 未补：审计脚本不进会话 |
| 5 | `L-2026-11-11-build-identity` | 2026-11-11 | 未补：改的是验收口径本身 |
| 6 | `L-2026-11-11-qoder-device-id-binding` | 2026-11-11 | 未补：本地无 401/403 code，且无基线 |
| 7 | `L-2026-11-11-replay-path-isolation` | 2026-11-11 | 未补：replay 工具内的护栏 |
| 8 | `L-2026-11-11-release-load-smoke` | 2026-11-11 | 未补：打包 gate 不进会话 |
| 9 | `L-2026-11-12-computer-use-lazy-permissions` | 2026-11-12 | 未补：只影响系统授权弹窗 |
| 10 | `L-2026-11-15-computer-use-broker-cold-start` | 2026-11-15 | 未补：detail 无法区分该原因，且无基线 |
| 11 | `L-2026-12-03-qoder-request-size-recovery` | 2026-12-03 | **已补** |
| 12 | `L-2026-12-03-qoder-argin-retry` | 2026-12-03 | **已补** |

### 二、补上的两条

两条的修复在同一个提交里：`9fca3e25 fix(qoder): survive request-size 413 and retry unparseable tool calls`（2026-12-03 12:01:42 +0800 = `2026-12-03T04:01:42Z`）。

基线取自本机（mac3）改动之前的那段会话：`createdAt < 2026-12-03T04:01:42Z` 的 158 个会话，qoder 模型轮次合计 825 轮。两条指标都是用户真正看到的失败，`weekly` 统计时本来就会排除 `recovered: true`，所以基线也只数可见事件：

| 记录 | incident | detail | provider | 改动前可见事件 | baselinePer100 | minimumTurns | expect |
| --- | --- | --- | --- | ---: | ---: | ---: | --- |
| `L-2026-12-03-qoder-request-size-recovery` | `provider_error` | `["code","qoder:http_413"]` | `qoder` | 5 / 825 轮 | 0.61 | 1640 | lower |
| `L-2026-12-03-qoder-argin-retry` | `provider_error` | `["code","qoder:invalid_tool_arguments"]` | `qoder` | 5 / 825 轮 | 0.61 | 1640 | lower |

`minimumTurns` 按 `ledger.ts` 的 `exposureTurns`：`ceil(1000 / 0.61) = 1640`，解析器会拒绝别的值。

### 三、为什么另外 10 条补不了

两类原因，都不是「懒得做」：

1. **没有可数的事件字段**（6 条：push-range-audit、audit-archive-ledger-shards、replay-path-isolation、release-load-smoke、build-identity、computer-use-lazy-permissions）。这些改动发生在 git 钩子、发布打包、replay 沙箱或系统授权层，`docs/agent/loop-harvest.md` 的 10 类事件里没有对应物。`computer-use-lazy-permissions` 改的是启动时要不要弹「屏幕录制」授权，任何事件都不记 OS 授权弹窗。
2. **有字段但拿不到基线**（4 条）。`goal-auto-continue` 和 `pi-goal-bump` 的直觉指标是 `goal_pause`／`bare_continue`，`qoder-device-id-binding` 是认证类 `provider_error`，`computer-use-broker-cold-start` 是 `tool_error_streak`。但这些改动都在 2026-11-17 之前，而本机（mac3）的会话文件最早就是 **2026-11-17**：把窗口拉到 365 天，`loop harvest` 仍然只读到同一批 183 个会话；`~/.rotom/loop/` 里保存的历史 harvest（最早 2026-11-25）同样只覆盖 11-17 之后。改动之前本机样本为零，`baselinePer100` 无法估计，`minimumTurns` 也就无从推出。本机 `provider_error` 的 `code` 里也确实没有 401/403（403 按 `qoder:upstream_error_frame` 记），所以认证绑定失败无从单独计数。

`L-2026-11-11-qoder-device-id-binding` 和 `L-2026-11-15-computer-use-broker-cold-start` 两条同时踩了两类原因，两条都写进了 `result`。

### 四、验证

- `npm run loop -- ledger`：126 条记录解析通过；两条新 `acceptance` 被接受（`minimumTurns` 与 `baselinePer100` 自洽校验过关）。
- `npm run loop -- weekly --days 28`（不调用模型）：新补的两条都出现在验收表里，读数为
  - `insufficient-exposure L-2026-12-03-qoder-argin-retry turns=76 observed=0 baseline=0.61`
  - `insufficient-exposure L-2026-12-03-qoder-request-size-recovery turns=76 observed=0 baseline=0.61`
  
  76 轮是修复之后（`startedAt` 之后）且构建提交里含 `9fca3e25` 的会话轮次；离 1640 轮的暴露门槛还远，所以状态是「暴露不足」，不是「没改善」。
- 其余 10 条在 `weekly` 里仍是 `no-metric`，与改动前一致。

## 推断的

- **两条新指标的方向可信，暴露要等**：基线 5 次 / 825 轮全部出现在改动之前，改动之后 76 轮里 0 次。按每周约 300 轮的用量，1640 轮大约还要 5 周才够。到那时如果可见事件仍是 0，Poisson 单侧检验在 α=0.05 下大约需要 ≤4 次事件才算「改善」。
- **两条可能被误读**：`qoder:http_413` 与 `qoder:invalid_tool_arguments` 各正好 5 次、都在同一段窗口里，所以基线数值一样。它们不是同一个故障，指标口径各自独立，不要当成同一组样本。
- **`provider: "qoder"` 改变了分母**：加了 provider 之后，暴露轮次只算 qoder 模型的轮次，不再算全部用户轮次。这是有意的（事件只可能来自 qoder），但也意味着换模型会让暴露变慢。
- **早期 10 条缺的不只是数据**：`goal_pause` 这类机制即使有基线也可能够不到门槛——28 天窗口里 `goal_pause` 只有 4 条。基线 0.32/100 轮会推出 3100 轮的最小暴露，比现在整台机器一个月的用量还大。也就是说这几条即使补了指标，短期内也只能显示「暴露不足」。
- **mac1 的历史周报不能拿来当基线**：`loop/results/weekly/mac1/*.json` 里有覆盖 2026-10-28 起的记录，但只有总数（`overall`）和按模型的轮次，没有按事件种类拆分，推不出 `goal_pause` 之类单类的率。

## 需要用户决定的事

1. 10 条里 `goal-auto-continue`、`pi-goal-bump`、`qoder-device-id-binding`、`computer-use-broker-cold-start` 是「结构上可数、只是没有基线」。要不要改用另一台机器（mac1 有 2026-10-28 起的会话）跑一次 harvest 取基线？那需要在那台机器执行，并把汇总数字带回本仓库。
2. 是否接受「早期记录永久停在 `no-metric`」。当前做法是保留 `decision=shipped`、`evidence=unmeasured`，只在 `result` 里记原因。