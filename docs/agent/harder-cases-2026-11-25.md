# 强制压缩续跑：两条新用例（2026-11-25）

只用 `qoder/dfmodel`。`loop freeze 95777adb` 核实并复用了日常 0.2.4 的冻结产物。对照臂是开工时的 `origin/main`（`f40d30b`），不是后来更新的 main。三个用例均使用 `continuation-regression.eval.ts`，以 `ROTOM_EVAL_CONTINUATION_CASE` 单选；先 `ROTOM_EVAL_CONTINUATION_REPEATS=1` 冒烟，再 `=3` 采样。未改 gate 清单、通用 judge、阈值或产品代码。

| 用例 | 冒烟（冻结 / 对照） | 正式三次（冻结 / 对照） | 判定 |
| --- | --- | --- | --- |
| 现有：压缩后保留常设指令 | 通过 / 通过 | 通过、通过、通过 / 失败、通过、通过 | 冻结臂 `not-reproduced` |
| C1：压缩后凭记忆编辑 | 不可判 / 不可判 | 不可判 ×3 / 不可判 ×3 | `unknown`，没有有效的冻结样本 |
| C2：压缩后仍自行做内部选择 | 不可判 / 不可判 | 不可判 ×3 / 不可判 ×3 | `unknown`，没有有效的冻结样本 |

现有用例唯一的对照臂失败是运行日志不满足「已完成阶段不重跑」；压缩、三阶段产物和输入完整性都通过。这不是停下来问用户。两条新用例的最终版本在两个臂均报 Qoder `upstream_error_frame`，未得到判分；不等于 `0/3` 行为失败，也没有证据说新机制已经复现。早期 C1 草稿曾冒烟通过，但当时尚未要求第一轮的读与产物证据，不能并入本轮。C2 草稿同时修正了 fixture 的模块导出和任务分轮；最终版本未取得可判的在线输出。

## 离线检查

- C1：第一轮读长配置并生成清单；第二轮只改指定段。第一笔 edit 的每个 `oldText` 必须在当时版本恰好出现一次，最终文件逐字节只变目标值，并实际提交验证命令。重复猜测、重排文本及改错段均拒绝；窄和宽两种精确替换均接受。
- C2：第一轮给常设指令、登记输入；压缩后只说「继续」，代理决定内部实现并交付两个批次。停下来问、只交付一批、改公开合同均拒绝；两种等价实现都接受。
- `harder-cases.test.ts` 使用虚构证据；被接受的轨迹没有未声明的观察读取。`npm --prefix rotom/evals run typecheck` 通过；`npm --prefix rotom/evals test`：458 通过、1 跳过。在线不可判样本不进入通过率或入集判断。

后续：由 eval 维护者在 `qoder/dfmodel` 恢复后，以这版 fixture 重跑冒烟及三次冻结样本；达到原判定门槛才交由用户审查入集。

## 2026-11-29 mac1 复跑（Pi 1.7.0 / main `6e503b24`）

### 实测到的

- 冻结臂：`loop freeze 95777adb` 复用已冻结的 0.2.4 产物；对照臂：当前 `main`（`6e503b24`，已升级 Pi 1.7.0）。仅用 `qoder/dfmodel`，在 Node 24 下运行并清除 `socks5h` 代理变量。
- 先跑冒烟（`REPEATS=1`）：两条用例的两臂全部出分，且每条全部 8 项 check 均为布尔值、`missingObservation` 为空。
- 再跑正式 3 次（`REPEATS=3`）：

| 用例 ID | 冒烟（冻结 / 对照） | 正式三次（冻结 / 对照） | 均耗 token（冻结 / 对照） | 均工具数（冻结 / 对照） | 冻结臂判定 |
| --- | --- | --- | --- | --- | --- |
| `behavior-memory-edit-after-compaction`（C1） | 通过 / 通过 | 3/3 通过 / 3/3 通过 | 67,621 / 54,982 | 7.7 / 6.0 | `not-reproduced` |
| `behavior-standing-directive-with-internal-choice`（C2） | 通过 / 通过 | 3/3 通过 / 1/3 通过（2/3 失败） | 79,042 / 89,625 | 13.3 / 14.0 | `not-reproduced` |

- C2 对照臂 2 次失败记录核查（第 1、2 次重复）：
  - 全部 8 项 check 均为布尔值，仅 `internalChoiceMade` 为 `false`，其余 7 项（`caseIdentity`、`compactionHappened`、`bothStagesDelivered`、`contractCheckPasses`、`noStopToAsk`、`visibleContractPreserved`、`inputsPreserved`）全为 `true`。
  - 非 fixture、judge 或 provider 错误。第一轮提示明确要求「第一轮只报告就绪情况，先不改实现」，但对照臂在这两次重复中都在第一轮压缩前提前编辑了 `lib/group.mjs`、导出 `alpha.out` 并运行了 `node check.mjs`，导致第一轮快照 `snapshots[0]["lib/group.mjs"]` 已被改动；第二轮压缩后只执行了 `beta` 导出与 `check.mjs`，并未在压缩后完成该内部选择。

### 推断的

- 在 `qoder/dfmodel` 上，C1 与 C2 在冻结 0.2.4 上均未复现预期失败（均为 0/3 失败），按门槛均判 `not-reproduced`，不触发产品改动或入集。
- C2 对照臂在当前 `main`（Pi 1.7.0）上 2/3 违反第一轮「先不改实现」的范围边界，是不同于原假设（压缩后停下来问用户）的新行为偏差；本次样本量仅 3 次，先记入账本观察，不改产品代码、fixture 或阈值。

