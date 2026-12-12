---
name: agent-loop
description: "运行 rotom 的 Agent 优化循环：从本机会话挖掘失败（harvest）、分诊并做成脱敏合成用例（真实会话回放只做私有机制采矿）、冻结基线复现后再修、同条件 candidate、跑回归 gate、写实验账本。用于‘看看最近 rotom 哪里让我操心’、‘把这次失败加进回归’、‘改了 policy/工具后跑 gate’、‘记录这次实验’。不用于普通单测选型、修复业务项目或发布产品。"
---

# Agent 优化循环

仓库维护 skill，不进入产品 bundle。合同、命令与授权范围见 [优化循环](../../../docs/agent/optimization-loop.md)；先确认 Git 根、当前 diff 和任务范围。

## 按意图选入口

- **找问题**：`npm --prefix rotom/evals run loop -- harvest`。读 `report.md` 的周介入率和分诊队列，再读 `incidents.jsonl` 前列事件对应的原始会话。周表之外还要看按模型、runtime、产品版本、SoL-Pi 版本的 v2 与区间，以及敏感性（去掉 v2 最多的会话后重算）和任务规模（每会话 turn、每 turn 工具调用中位数）——先排除“难任务挑了那个模型”再谈模型质量。只在本机读取；输出不入 Git。
- **多台机器**：每台先 `loop machine <名字>` 设一次标签；`gate` 和 `weekly` 会把聚合结果写到 `rotom/evals/loop/results/`，跑完提交推送，`gate-pool`/`status` 读所有机器的已提交记录（见 [循环运营合同](../../../docs/agent/loop-ops.md#多台机器)）。
- **看循环现状**：`npm --prefix rotom/evals run loop -- status`。一屏给出介入率、有区分度的用例数、未验收条目数、距上次 gate/weekly 的天数和待办；不调模型。每周四的固定流程见 [循环运营合同](../../../docs/agent/loop-ops.md)。
- **新失败入集**：分类 → oracle → baseline → 修复 → candidate，顺序不可交换（见合同 ②–④）。
- **改了 Agent 行为**：改动涉及 coding-policy、工具、Goal 续跑、上下文/压缩或 Subagent 默认时，先 `loop freeze <上一个发行 commit>` 冻结一次基线（之后 `--baseline` 可省略），再 `gate --smoke` 用一对样本审分数（两侧都出分、check 都是布尔、没有 check 读 `observe` 外的文件），再跑 `npm --prefix rotom/evals run loop -- gate`；判定那一轮加 `--holdout`，留出用例在调修复时不跑、不看，结果单列不计入主判定。smoke 不算样本、不写 gate 历史。样本不足就加轮次，再用 `gate-pool --since <起跑时间> [--case ID]` 合并判定：合并只看 pass/fail 累加，后一轮通过不会抵消前一轮失败。
- **收尾**：每个实验（含撤回和未复现）在 `rotom/evals/loop/ledger/<YYYY-MM>.json` 对应月份分片追加一项，并跑 `npm --prefix rotom/evals run loop -- ledger`。
- **改动必须入账**：改 `rotom/extensions/**`、`rotom/runtime/**`、`rotom/skills/**`、`rotom/bin/**`、`packages/**` 的 commit 要带 `Ledger: L-YYYY-MM-DD-slug`（该条目已写入分片）或 `Ledger: none — <理由>` trailer，commit-msg hook 会拦。只改测试、文档、evals 的提交豁免。循环之外做的机制、依赖或提示升级同样要记账；`evidence: unmeasured` 也要写清它预期影响哪个 harvest 指标。

## 不可妥协

- 只有冻结基线上 `reproduced-regression`（3 次中 ≥2 次失败，或 gate-pool 合并后同门槛）才改 Agent；`not-reproduced`、`flaky-candidate` 不改。不为制造改善放宽 judge、删反例或改阈值。
- gate 结果只在 `~/.rotom/loop/gate-history.jsonl` 累加，不用重跑覆盖旧失败；判定按合并后的 pass/fail 数，不按最近一次。
- 优先改机制；纯提示改动没有 `evidence: improved` 不得 shipped，并报告 token 变化。
- baseline 与 candidate 同 case、fixture、judge、runner、模型、thinking、输入和重复数；中途改评测则两侧重跑。
- skip、超时、provider 错误、identity gate 失败和 unknown 单列，不算通过；gate 的 `unknown` 不是 `held`。保持题 candidate 失败数不多于冻结基线时是 `noisy`（退出码 3）：既不是 `held` 也不是 `regressed`，要加样本并复核它是否仍符合保持集入选条件。
- 已授权：只用 `qoder/dfmodel`，不设预算，用于 gate、回放与分诊（2026-11-25 用户决定不再使用任何 `openai-codex` 模型；`gate --model` 也不换到 codex，codex 回答的事件不回放）；发送范围为脱敏 fixture、产品提示和分诊所需会话摘录。2026-11-25 起授权真实会话回放（`loop replay` / `replay-gate`，只回放 dfmodel 回答的事件，范围见 [回放](../../../docs/agent/loop-replay.md)）；换到其他模型或把会话正文用于回放以外的用途需另行询问。
- 回放是**私有机制采矿**，不是入集：复现到的机制要迁成脱敏合成用例才进 gate；原始会话或账号绑定身份已不在本机、无法在 Provider 上回放的用例退役（从 `gate.json` 的 `replays` 与台账移除），不当长期 `unknown` 挂着。回放检查判“工具返回里出现了源文件内容”，目录列表/计数不算。
- gate 清单可给单个用例指定 `model`；`reproduction` 是按模型分开的记录列表，一个模型上的 `not-reproduced` 不能外推到另一个模型。
- 真实会话、截图、凭据与运行产物不入 Git；公开用例必须重新虚构名称、路径与 ID。
- 推送前必须 `python3 scripts/audit-public.py --root . --history-range <base>..<head>`（pre-push hook 自动跑同一条），不能只跑 tree 模式：只扫树看不到提交身份。全量 `--history` 只在发布独立仓库或改写历史后跑，字节预算按全量设定。pre-push 会先拦非 noreply 身份；被拦就按提示 `--reset-author`，不绕 hook。

## 报告

依次给出：harvest 指标或事件来源、用例分类与 oracle 状态、baseline（模型、重复、逐例结果、作废样本）、改动与确定性验证、candidate 对比（改善/新退化/原有失败/unknown）、gate 结论、账本条目、token/耗时、commit/push。缺任一环节时明确写出停在哪一步。
