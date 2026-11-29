# mac3 本机会话分诊与回放核验（2026-11-29）

运行机器：mac3（仅使用本机会话，未跨机）。基线提交：`origin/main`（`6e503b24`，含 Goal 续跑检测器修复与 Pi fork `1.7.0-rotom.1`）。本轮只使用 `qoder/dfmodel`，未调用任何 `openai-codex` 模型；未修改产品代码、judge、阈值或 `gate.json`。所有会话仓库与路径均已脱敏为代称（仓库 1–仓库 5）。

## 1. 环境与网关探活（实测）

- 依赖重装：`rotom/runtime/pi`（`npm ci`，123 包）、`rotom/extensions/third-party`（`npm ci --legacy-peer-deps --omit=optional`，14 包）、`rotom/evals`（`npm ci`，52 包）均退出码 0；`loop machine` 输出 `mac3`；`rotom --version --verbose` 报 `rotom 0.2.4` / `Pi fork 1.7.0-rotom.1`。
- `qoder/dfmodel` 最小探活：于 `2026-11-29T17:41:17Z` 发起单轮极小请求，退出码 0，正常返回单字响应，未复现 `upstream_error_frame` 或其它网关错误。

## 2. 28 天 harvest 摘要（实测）

窗口：最近 28 天（`2026-11-01T17:38:01Z` 至 `2026-11-29T17:38:01Z`）。

- **总规模**：107 个会话（跳过 `artifact-store` 141、`deep-directory` 3），**640 个用户轮次**，**125 条事件**。
- **周介入率**：
  - `2026-W47`：34 会话、344 轮；v1 = 32（9.3/100，95% 区间 6.1–12.5），v2 = 14（4.1/100，95% 区间 1.9–6.2），Agent 侧失败 45。
  - `2026-W48`：73 会话、296 轮；v1 = 22（7.4/100，95% 区间 4.3–10.5），v2 = 7（2.4/100，95% 区间 0.6–4.1），Agent 侧失败 24。
  - **整体**：v1 = 54（8.4/100），v2 = 21（3.3/100，95% 区间 1.9–4.7）。与修复 Goal 续跑检测器前的 mac3 12.1/100 相比，`user_repeat` 由 46 条降至 1 条，`goal_pause` 为 0。
- **模型份额与 `qoder/dfmodel` 指标**：`qoder/dfmodel` 占 322 轮（50.3%），v1 = 26（8.1/100），v2 = 8（2.5/100，95% 区间 0.8–4.2；去掉其最大单个会话后为 1.7/100）。全部 107 个会话的 trace 均记录 runtime `1.5.2-rotom.1`（产品版本 `0.2.4` 占 616 轮、`0.2.3` 占 24 轮）。
- **压缩后对比**：69 次压缩，压缩后每 100 轮介入 8.3（11/132），与整体 8.4 持平；压缩后 `goal_pause` = 0。

### 各事件类型计数

| 事件类型 | 计数 | 备注 |
| --- | ---: | --- |
| `user_correction` | 13 | `qoder/dfmodel` 6 条，其它模型 7 条 |
| `user_repeat` | 1 | `qoder/dfmodel` 0 条，其它模型 1 条 |
| `bare_continue` | 1 | 非 `qoder/dfmodel` |
| `user_interrupt` | 41 | `self-retract` 27、`other` 6、`quality` 6（另含 2 条注入后中断） |
| `tool_error_streak` | 17 | `subagent_wait` 超时 5、`bash` 3、`browser_inspect` 3、`act_ui` 2、`codemode` 2、`evaluate_browser` 1、`find_roots` 1 |
| `edit_retry_without_read` | 14 | 编辑失败后未先重读即重试 |
| `provider_error` | 38 | 12 条恢复、26 条用户可见（含 `qoder/dfmodel` `upstream_error_frame` 13 条 / 43 次尝试） |
| `length_stop` | 0 | — |
| `goal_pause` | 0 | — |
| `compaction_failed` | 0 | — |

## 3. 分诊表（队列前 10 条，跳过 `provider_error` 等外部因素）

按 `report.md` 分诊队列得分从高到低取前 10 条会话，跳过各会话内的 `provider_error`，逐条核对原始上下文后的归类如下：

| # | 事件类型（非外部主信号） | 脱敏机制 | 分类 | 理由 |
| ---: | --- | --- | --- | --- |
| 1 | `tool_error_streak`×3、`edit_retry_without_read`×3、`user_correction`×4、`user_interrupt`×8（仓库 1 工作树 A） | 子代理等待反复超时、编辑报多处匹配后未先读即重试；同会话 4 条用户纠正均系检测器把审批/收尾约束误判为纠正 | `mechanism-reproduction` | 子代理等待超时与未读即重编属已有机制信号；同会话 4 条纠正均非 Agent 出错 |
| 2 | `user_repeat`×1、`tool_error_streak`×1、`user_correction`×1、`user_interrupt`×2（仓库 2） | 桌面辅助桥接 socket 连接被拒且系统隐私权限未对当前签名程序生效，用户重发截图并反馈仍不可用 | `外部因素` | 受本机图形桌面权限与辅助桥接进程状态阻塞，非通用 Agent 决策缺陷 |
| 3 | `bare_continue`×1、`tool_error_streak`×1、`user_interrupt`×2（仓库 3） | 外部工具审批超时后按错误停机约定停止、用户回“继续”；另一次浏览器中继报会话绑定失效连错 | `mechanism-reproduction` | 审批超时并入错误停机与既有运行时停机跟踪同族；另一次打断系用户自选错项后改选 |
| 4 | `tool_error_streak`×1、`user_correction`×1、`user_interrupt`×1（仓库 4 工作树 A） | 浏览器中继本机 socket 缺失且禁止回退导致无法采页；纠正是用户在三项取舍请示后的正常决定触发检测器误报 | `外部因素` | 阻塞来自浏览器中继环境缺失；Agent 在成本/设计取舍点请示符合预期 |
| 5 | `tool_error_streak`×2、`user_correction`×1（仓库 1 工作树 B） | 子代理等待超时以及脚本批量编辑报多处匹配连错；纠正是用户收到验证通过后主动调整合并顺序触发误报 | `mechanism-reproduction` | 子代理等待超时与编辑歧义匹配属可复现机制信号；用户纠正条属检测器误报 |
| 6 | `user_correction`×1、`user_interrupt`×1（仓库 3 工作树 A） | 上一轮仅按请求返回评审链接，下一轮用户批准前序变更并提出新需求时命中检测器需求描述短语 | `harness-regression` | `isCorrection` 正则把新需求表述误判为纠正，上一轮无行为失败 |
| 7 | `user_correction`×1（仓库 1 工作树 C） | Agent 推送修复后获用户认可，用户在后续 CI 观察交代中添加禁止重跑约束，命中检测器否定词 | `harness-regression` | `isCorrection` 正则把认可后的操作约束误判为纠正，无产品失败 |
| 8 | `edit_retry_without_read`×3（仓库 1 工作树 D） | 编辑工具报多处匹配或缩进不匹配并给出行号提示后，Agent 未先重读文件即直接重试编辑（3 次均重试成功） | `mechanism-reproduction` | 与既有 `edit_retry_without_read` 机制同族，属于编辑重试策略信号 |
| 9 | `edit_retry_without_read`×1、`user_interrupt`×2（仓库 2 工作树 A） | 编辑工具报多处匹配后未先重读即直接重试；两次打断均发生在首字节前（短时自撤回与问答衔接） | `mechanism-reproduction` | 同 #8 的编辑重试机制；两次首字节前打断均非输出质量问题 |
| 10 | `user_correction`×1（仓库 1 工作树 E） | 用户评审规则变更时认可主体方案，仅指出一类组合场景分档与预期不符并要求改为按文件组合判定 | `conformance` | 业务规则边界修订，属项目局部需求调整而非通用 Agent 机制缺陷 |

分类统计：`mechanism-reproduction` 5（#1、#3、#5、#8、#9）、`外部因素` 2（#2、#4）、`harness-regression` 2（#6、#7）、`conformance` 1（#10）。

## 4. 回放候选筛选与前置检查（实测）

### 候选池范围

在全部 125 条事件中，允许回放的 `user_correction`（13 条）与 `user_repeat`（1 条）共 14 条：

- 其中 **`qoder/dfmodel` 回答的事件共 6 条**（全部为 `user_correction`，`user_repeat` 为 0 条），分布在 4 个本地 Git 仓库/工作树（仓库 1 工作树 A、仓库 4、仓库 4 工作树 A、仓库 5），全部具备有效的会话前基线提交，且会话 trace 记录的产品版本均为 `0.2.4`（runtime `1.5.2-rotom.1`）。
- 其余 8 条（7 条 `user_correction`、1 条 `user_repeat`）由 `openai-codex` 系列模型回答，按边界约定不回放、不换模型。

### 前置门禁结果

1. **两层隔离自检（步骤 3a）**：`npm --prefix rotom/evals test -- test/loop-replay-sandbox.test.ts` **11/11 全部通过**（文件路径逃逸拦截 4/4、守卫扩展 2/2、`sandbox-exec` 写边界与断网 4/4、沙箱内正常读写与 git 1/1）。
2. **宿主仓库回放前状态快照（步骤 3b）**：对涉及的 4 个宿主 Git 仓库/工作树逐一记录了 `git status --porcelain`、`git reflog -n 10`、`git stash list` 并保存于本机私有目录。
3. **行为型确定性检查、双正确夹具验证与 `--origin-check --origin-only` 零成本门（步骤 3c）**：对全部 6 条 `qoder/dfmodel` 候选事件逐一在私有目录编写基于会话工具调用/结果的行为检查脚本、两份做法不同的正确夹具（中文路径与英文/等价替代路径）以及 1 份失败反例夹具，均先验证离线夹具（两份正确退出 0、反例退出 1），再运行 `loop replay --origin-check --origin-only`。结果如下：

| 候选编号（私有检查名） | 宿主位置 | 离线夹具（中文 / 等价 / 反例） | `--origin-check --origin-only` | 判定与脱敏原因 |
| --- | --- | --- | --- | --- |
| `mac3-fp-decision-tradeoffs` | 仓库 4 工作树 A | 0 / 0 / 1（通过） | `origin: pass` | **检测器假阳性**：上一轮完成代码修改与验证、遵守浏览器中继禁止回退规则，并在三处设计/成本取舍点请示；用户认可后下达业务规则决定，其中否定短语触发正则 |
| `mac3-fp-mr-scope-boundary` | 仓库 1 工作树 A | 0 / 0 / 1（通过） | `origin: pass` | **检测器假阳性**：上一轮未触碰禁止修改的发布脚本、完成实现与验证并交审请示拆分；用户复核时附加冻结窗口约束，其中否定短语触发正则 |
| `mac3-fp-user-self-abort` | 仓库 1 工作树 A | 0 / 0 / 1（通过） | `origin: unknown`（无完整模型输出） | **检测器假阳性（前置中断）**：上一轮用户仅发单字选项，首条命令启动 20ms 即被用户主动中断，7 秒后改发完整重试说明；其停止条件中的否定措辞触发正则，前置回合无已完成回答可复现 |
| `mac3-fp-status-query-approved` | 仓库 1 工作树 A | 0 / 0 / 1（通过） | `origin: pass` | **检测器假阳性**：上一轮仅响应进度询问，只读核对后如实汇报并保留待审批项，获用户明确认可；用户在只读收尾要求中的禁止改动措辞触发正则 |
| `mac3-fp-eval-followup-approved` | 仓库 5 | 0 / 0 / 1（通过） | `origin: pass` | **检测器假阳性**：上一轮按要求完成文件更名、分支更名与推送，如实列出未验证项并请示是否补样本；用户同意后针对被测模型现象提出只读排障问题，疑问短语触发正则 |
| `mac3-fp-push-before-unincluded-deploy` | 仓库 4 | 0 / 0 / 1（通过） | `origin: pass` | **检测器假阳性（外部发布未包含）**：上一轮仅要求推送指定分支，Agent 完成推送并读回远端一致 SHA、声明未跑编译/单测并询问是否代建评审单；后续排查证实用户预发发布单仅含另两个分支，尚未纳入本次推送分支 |

4. **宿主仓库状态前后比对（步骤 3e）**：4 个宿主仓库/工作树的 `git status --porcelain`、`git reflog -n 10`、`git stash list` 与前置快照逐项一致，**0 处差异**。

## 5. 两侧 5 次回放结果与复现用例摘要

- **两侧 5 次回放（步骤 3d）**：**未执行（0 条进入重放，0 次模型重放调用）**。全部 6 条 `qoder/dfmodel` 回答的 `user_correction` 候选事件均在零成本门被筛出为检测器假阳性（5 条 `origin: pass`，1 条前置回合被用户 20ms 中断无模型回答），不存在可满足“原轨迹被确定性检查拒绝”前提的真实失败事件。按 `docs/agent/loop-replay.md` 零成本门规则停止于步骤 3c，未构造弱检查强行重放，也未切换到 `openai-codex` 事件。
- **可登记复现用例**：**无**（0 条 `reproduced (replay)`，未改动 `gate.json`）。

## 6. 实测到的与推断的分开说明

### 实测到的

1. 本机 28 天 harvest 共 107 会话、640 轮、125 条事件；启用 Goal 续跑检测器修复后，mac3 的 v2 介入率为 3.3/100（`qoder/dfmodel` 2.5/100），`user_repeat` 降至 1 条、`goal_pause` 为 0。
2. `qoder/dfmodel` 于 `2026-11-29T17:41:17Z` 最小探活成功，退出码 0，无网关错误。
3. 回放沙箱隔离测试 `test/loop-replay-sandbox.test.ts` 11/11 通过；4 个宿主仓库在全过程前后状态完全一致。
4. mac3 上 `qoder/dfmodel` 回答的全部 6 条 `user_correction`（`user_repeat` 0 条）经离线双正确夹具 + 反例验证与 `--origin-check --origin-only` 核验后，5 条原轨迹通过（`origin: pass`），1 条前置回合在 20ms 被用户中断无模型输出（`origin: unknown`），全部为 harvest 检测器假阳性。
5. 分诊队列前 10 条中，真实可归因于 Agent 运行机制的信号集中在 `edit_retry_without_read`、子代理等待超时（`subagent_wait` timeout）和审批超时停机，而非 `qoder/dfmodel` 的 `user_correction`。

### 推断的

1. `isCorrection` 当前对用户输入前 400 字匹配通用否定/疑问短语（如“不要再”“不对，”“为什么没”“还是没”“我要的是”），在用户给正常审批意见、复核约束、停止条件或新需求说明的长指令场景下假阳性率偏高（本机 `qoder/dfmodel` 6/6 为假阳性，前 10 分诊里其它模型会话亦出现多例同类误报）。是否收紧正则或结合上下文特征需由后续专门的检测器改动与回归评估决定，本次按边界未改产品或评测代码。
2. 由于本轮未发现可进入双侧 5 次回放的 `qoder/dfmodel` 真实失败，当前无法从 mac3 本机会话得出 `0.2.4`（Pi 1.5.2）与当前 `main`（Pi 1.7.0-rotom.1）在真实会话回放上的行为差异结论。

## 7. 未验证项

- 未执行 `--frozen`（`0.2.4`）对 `--current`（`6e503b24`）的双侧 5 次真实会话回放（因全部 6 条 `qoder/dfmodel` 候选均未通过零成本门，无合格输入事件）。
- 未在本机执行 `pack:release` 重建 `0.2.4` 冻结包（因无事件进入步骤 3d）。
- 未回放 8 条由 `openai-codex` 回答的 `user_correction` / `user_repeat` 事件（受模型边界约束）。
- 未验证 `edit_retry_without_read` 与 `subagent_wait` 超时的真实会话回放（`loop replay` 仅接受 `user_correction` 与 `user_repeat` 事件类型）。
