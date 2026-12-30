# Context Manager 实现与验证边界

2026-12-30 · [总报告](../cm-delivery-2026-12-30.md) · [计量合同](../compaction-cache-evaluation.md)

## 谁负责什么

```text
当前分支、可见消息、模型能力、工具权限
        ↓
Pi 估算当前请求 ← SoL-Pi 只读展示计划
        ├─ 普通追加 → 真实发送时才归档、计数、换指针
        ├─ 进入预生成区间 → 同步准入 → 至多一个后台候选
        └─ 到达正式阈值 → Goal 和扩展准入
             ├─ 默认路径且能安全卸载 → 回读确认分支记录 → deferred
             └─ 仍需压缩 → 合格的原切点候选或现场摘要
                           ↓
                核对原文、工具结果、未完成工作、保留段容量
                           ↓
                   compacted / cancelled / failed
```

手动压缩和真实溢出直接走原生恢复。自动压缩阈值仍由实际路由窗口和预留量决定。进入提前区间不保证产生请求，扩展可拒绝预发送。切换模型、分支、修改已覆盖的历史或改变相关设置时必须重判。发送前按当前投影核对容量，不能拿上次对短指针的计量覆盖本次展开的原文。

| 实现位置 | 直接解决的问题 |
|---|---|
| [Pi 请求视图](../../../packages/rotom-pi/packages/coding-agent/src/core/compaction/request-view.ts)、[SoL-Pi 展示计划](../../../packages/rotom-sol-pi/src/sol-pi/extensions/observation-pack/projection.ts) | 原来只有发送时能看到短指针。现在用同一份规则估算切点、保留段和卸载前后的消息量。预览只允许替换成功纯文本工具结果的副本，不接触私有推理、图片原始字节。预生成准入只读内存 |
| [卸载](../../../packages/rotom-sol-pi/src/sol-pi/extensions/observation-pack/offload.ts)、[归档](../../../packages/rotom-sol-pi/src/sol-pi/extensions/observation-pack/observation.ts) | 原来可重复扣除已释放空间。现在用来源、内容和已验证对象区分原文与指针。登记提交函数后先让其他扩展完成准入，真实提交才写对象和确认记录。磁盘对象不能代替分支权限。恢复时确认当前来源和整份归档，再从同一份已核验字节切页 |
| [历史边界](../../../packages/rotom-pi/packages/coding-agent/src/core/compaction/history-boundary.ts)、[候选](../../../packages/rotom-pi/packages/coding-agent/src/core/compaction/precompute.ts) | 删除一条发生在锚点之后的空错误回复，不影响锚点之前的输入。真实替换、非空失败、其他历史编辑仍作废。候选绑定原始保留段，用户在后台生成期间追加的消息保留 |
| [AgentSession](../../../packages/rotom-pi/packages/coding-agent/src/core/agent-session.ts)、[用量回执](../../../packages/rotom-pi/packages/coding-agent/src/core/compaction/receipts.ts) | 只由 Pi 决定触发、取消、采纳和落盘。延后检查有独立结果，不触发失败退避或额外续跑。检查点只带成功请求的用量，失败重试、分裂回合失败的另一半及未采用候选按实际回执单记 |
| [关键段落](../../../packages/rotom-pi/packages/coding-agent/src/core/compaction/summary-format.ts)、[文件证据](../../../packages/rotom-pi/packages/coding-agent/src/core/compaction/file-evidence.ts) | 完成清单不能挤掉进行中、阻塞和未决写入。必需内容放不下时拒绝提交。调用与结果按来源核对，区分已执行、失败、部分执行和未知。老记录保留读写候选，无成功回执的路径不升级为已修改 |
| [交接来源](../../../packages/rotom-pi/packages/coding-agent/src/core/compaction/handoff.ts)、[回查](../../../rotom/extensions/context-layers/index.ts) | 只引用本次输入可见的真实条目。重复原话按最后出现的时间排序，分裂前的授权留在历史一侧。被编辑或隐藏的来源不会自动从旧摘要复活。切换工具后移除不可用地址。原有显式历史工具仍按当前分支和原始记录合同工作 |
| [观测](../../../rotom/extensions/observability/compaction-metrics.ts)、[离线汇总](../../../rotom/evals/src/context-report.ts) | 兼容旧版把卸载记作取消的记录。分别记录检查、实际卸载、后台采用、丢弃原因、缺失回执及首个非空生成事件。评测只输出允许的计数与指纹 |

首版保留原扩展注册顺序和用户开关。没有新增常驻任务、调度器、检索服务或审查模型。摘要总预算沿用 16,000 个 UTF-16 码元，文件展示和用户摘录各至多 2,048，省略线索至多 1,024。上限服从总预算。过长原话可留下省略线索，不能保证全文进入摘要。已知地址可先查一页，当前文件或写入结果仍要从环境确认。语义冲突靠模型和现有工具准入处理，交接文字本身不能授权写入。

## 决定性反例

| 验证 | 冻结或中间版本 | 修复后 |
|---|---|---|
| [混合大小与预览副作用](../../../packages/rotom-sol-pi/tests/context-manager.test.ts) | 48 KiB 已展示为指针，另有 3 × 8 KiB。旧分母 19,457，算成剩余 5,065，错走摘要 | 同一视图分母 7,282，剩余约 1,327，低于 4,200 的实验目标。重复预测不写对象、账本或计数 |
| [异常回复清理](../../../packages/rotom-pi/packages/coding-agent/test/compaction-estimation.test.ts) | 用量估算跳到 357,212。候选被错误丢弃 | 恢复为 198,317。受控重试少一次模型请求，7 次变 6 次。保留真实编辑失效反例 |
| [摘要预算](../../../packages/rotom-pi/packages/coding-agent/test/compaction-bounded.test.ts) | 在 16,000 边界多一个字符即可丢失待办和阻塞 | 中文、emoji、长路径和分裂回合均有保护。单独标题、空内容、只有失效来源的回复会被拒绝 |
| [写入结果](../../../packages/rotom-pi/packages/coding-agent/test/compaction-file-evidence.test.ts)和[分支文件](../../../packages/rotom-pi/packages/coding-agent/test/branch-summary-files.test.ts) | 尝试写入即可进入已修改列表 | 按回执和并发调用配对。旧分支无回执时保留未知，重复摘要不把未知升级为成功 |
| [原话](../../../packages/rotom-pi/packages/coding-agent/test/compaction-handoff.test.ts)和[引用边界](../../../packages/rotom-pi/packages/coding-agent/test/compaction-view-boundary.test.ts) | 首次去重可能把最后一次撤销移到授权之前 | 两次交接后顺序仍正确。阻止跨分裂输入、被隐藏来源、错误分支和伪造文件标签 |
| [归档恢复首发](../../../rotom/evals/test/context-archive-recovery.test.ts) | 中间版本在 10,000 窗口发送了估值 14,567 的消息，随后才压缩 | 热会话丢对象、重开丢对象、分叉无对象均先做摘要，首个主请求约 475。此为指定夹具的消息估值 |
| [切换矩阵](../../../rotom/evals/test/cm-model-switch.test.ts) | 真实随包 SDK 加受控响应，13/16 | 16/16，含四种协议间的 12 个方向及大窗转小窗、在途候选、历史编辑和三次压缩回查。图片降级、推理签名隔离只在受控响应中改变能力 |

[预生成套件](../../../packages/rotom-pi/packages/coding-agent/test/suite/agent-session-background-compaction.test.ts)还覆盖已就绪、仍在生成、模型异常、超时、取消、切分支、晚到回执和扩展接管。[容量套件](../../../packages/rotom-pi/packages/coding-agent/test/suite/agent-session-capacity.test.ts)拒绝超窗提交。[终态套件](../../../packages/rotom-pi/packages/coding-agent/test/suite/agent-session-context-manager.test.ts)核对一次检查只结束一次，Goal 的预算和扩展否决仍然生效。

补充审查发现了四类问题，已纳入交付构建。

1. 24K、32K 窗口下，默认保留的 20,000 tokens 可能比整个可用空间还大。切点计算先扣除系统开销。仅当目标保留量本身已经装不下，才为有界摘要留位置。64K 对照不改变切点，用户配置也不被改写。真正不可拆的最新消息仍受提交上限约束。
2. 一个工具批次后可能紧跟用户消息或扩展通知。只要模型还没接收过这批结果，就不能把调用和结果一起挪到摘要里。两个并发结果的唯一回执均位于截断区，修复后在下一次主请求中可见。对应的文件历史测试补齐了已接收结果的助手回复，原有文件断言保留。
3. 工具输出被上下文编辑替换后，即使新旧正文相同，也不继续生成指向失效原件的指针。[5 个新增反例](../../../packages/rotom-sol-pi/tests/observation-estimates.test.ts)覆盖三种策略、热对象和混合批次。预览只接收编辑目标 ID。

4. 前一版将重试耗尽后的大结果也视为尚未送达，导致 Goal 的压缩检查被拒。保留最后一次失败响应时，之前的工具批次可以进入历史。若错误已被省略而当前在等重试，仍保留工具对。新增容量回归与原有 Goal 五项恢复测试同时通过，单次写入未被重放。

实际安装包的额外对照在每个回合结束时连续读取 5 次上下文估算，至少 35 次预览。去除消息时间与耗时后，逐请求在内存里比较完整消息数组、系统信息和工具声明的摘要值。对照组与重复预览组的请求数量、内容、卸载次数都相同。测试只读合成输入，未使用模型服务。

## 逐路产品实测

以下主任务和摘要请求都从 Rotom 的真实加载器和 AgentSession 发出。工作区、归档、会话和测试文件按次隔离。无私人历史。测试环境关闭 Action Fusion、Reducer 和 Online Context Compact，单独比较 Pack 和 Offload。推理档位仅确认客户端实际选择和发送参数，无法据此判断上游内部计算量。

| 服务与模型 | 选用档位 | 管理窗口 | 验证情况 |
|---|---|---:|---|
| tokenswitch / Deepseek-V4.1-Flash-1214 | xhigh | 272,000 | Completions 努力参数已核对 |
| qoder / ultimate | xhigh | 272,000 | COSY 选择器 400,000，已核对启用推理和档位 |
| qoder / dfmodel | high | 272,000 | 该目录禁用 xhigh。COSY 选择器 400,000 |
| openai-codex / gpt-6.3-astra | xhigh | 272,000 | Responses 请求和配置更新的最终 effort 已核对 |
| google-ai-ultra / gemini-4-neon | xhigh | 1,048,576 | 识别模型并收到首次响应。后续 HTTP 429，产品提示额度限制。无法完成压缩和正式对照 |
| 原生 agy CLI | 未运行 | 未核实 | 无独立 Rotom 路由。未直接调用 CLI，不能借用上一行证明兼容 |

Qoder 首次检查误将目录别名当作线上的路由键，两次请求在本地发送前拦截。改用产品目录解析键后，两个模型各 3 次定位任务，在交付版分别核对 14、12 个最终 COSY 请求的模型、推理开关、档位和窗口。正式矩阵逐请求在产品请求钩子完成后核对模型和档位，Qoder 此处位于 COSY 编码之前。两侧都保留适配器自己的编码和参数检查。

| 路由 | 原话和地址 | 三次手动压缩后按 ID 找回长原文 | 阈值前最后一轮输入 | 超窗实收输入 | 关闭回查 | 明确恢复一次重试权 |
|---|---|---|---:|---:|---|---|
| DeepSeek | 3/3 | 通过 | 246,334 | 295,320 | 通过 | 通过 |
| Ultimate | 3/3 | 通过 | 245,869 | 294,829 | 通过 | 通过 |
| dfmodel | 3/3 | 通过 | 246,305 | 295,240 | 通过 | 通过 |
| Codex | 3/3 | 通过 | 245,959 | 294,919 | 通过 | 通过 |

上表原话地址项在交付版每路三次，其余为前期构建中的逐路功能检查。地址和引文两项共 12/12 正确，完整取文件并回答通过 11/12。DeepSeek 首次没有成功读取样本文件，未正确报告组号。旧版相同任务答对 12/12，带正确地址 0/12。两种结果分别保留。真实阈值 244,800，保留 20,000。四路都实际触发阈值摘要并正确返回批号和尾部码。四个超窗样本均为上游 HTTP 200，回执超过 Pi 窗口，触发原生 overflow 处理后继续正确作答。dfmodel 额外一次达到 401,517 输入，也返回 HTTP 200。未观测到上游明确拒绝输入，拒绝后重试仅有可控响应覆盖。不能把 400K 选择器当作 Pi 管理窗口。

[独立机制检查](../../../rotom/evals/src/context-probes.ts)还得到以下结果。

- 四路都在后台候选生成后收到新要求，跨过正式阈值，实际提交预生成摘要，增量只加载一次。Ultimate 首次第二个主请求流异常，未收到该请求用量。原样保留，独立复测通过。共 4 次成功、1 次未完成。
- 分别由 DeepSeek、Ultimate、Codex 切入 dfmodel high，由 dfmodel 切入 DeepSeek xhigh。四次都在候选已发出但未就绪时切换。原候选失效，未被提交。真实路由窗口都为 272,000，未声称这四次是真实缩窗。
- 另将有效阈值设为 19,000，五份中型分片每路各做一对。启用卸载均仅生成一条独立记录，模型通过 `obs_recall` 读回的首片与原文逐字节相符。关闭卸载均走原生摘要，最终回答含正确值。该组只验证路径。
- DeepSeek → Ultimate → Codex → DeepSeek 完成 15 次调用、三次手动压缩和三批文件验收。没有重复提交。Ultimate → Codex → Neon → Ultimate 在 Neon 摘要阶段收到额度错误，未完成最后一次返回。
- 正文已足够时，关闭回查仍可完成三次交接。另一反向对照中，先读到未落盘，再按用户的新授权补交一次并复查，四路都通过。先行候选 `b3a5b3df` 上 DeepSeek 曾分别失败一次，两份旧结果均保留。

## 交付构建的安装产物

从干净的 `5e3966e175c2214bd309ae9ce508022ae1208633` 本地打包一次。版本号仍为 0.6.2，Pi 为 1.12.0-rotom.1。用户安装没有切换。

- Pi 源码指纹 `77cce944bebd8d7119d244dc8137ef4179fc1a350f652f9f6bf73f1556592323`。SoL-Pi `0.1.1-rotom.11` 的 SHA-256 为 `fc17219c4f0b42e4e358a5019f140ca281ab6f1526da31e5a61c80f05a52646c`。
- tgz 共 20,374 个文件，压缩 37,782,953 字节，展开 163,368,583 字节。SHA-256 为 `8c60081335c8e8e9333365064a07475a887e96e723f3a616f888b71ecd7093ac`。SRI 为 `sha512-FBA8qEAhCYnWwp0HyMavILAHLmKDRj1N6wN7HRvhylCEf46Dcu4RHT1Lc3kFYgOfj++80FHHL5qmbzgORrgRrg==`。
- 隔离 HOME 和 npm prefix，不依赖全局 Pi。全新安装、从核验过摘要的 0.6.1 升级，文件均无缺失、新增或内容差异。卸载后命令和包移除，隔离 HOME 内哨兵保留。两次公开加载分别为 15 和 34 个活动工具，8 个扩展、0 个生命周期错误。实际 tgz 隐私审计通过。
- 将相同 20,374 个安装文件与冻结源码中的维护文件组合后执行 `check-personal`。核心 824、Goal 121、后台任务 11 项通过，厂商 9 组及确定性工具面检查通过。未安装到用户目录，未发布 npm，未重启会话。

`build:pi` 最终运行通过 1,637 项，3 项条件跳过。`check:pi` 通过。对安装包直接执行分支恢复、重复预览、跨模型和夹具验收共 32 项。额外 Google、Codex 受控协议测试 69 项、分发测试 39 项、SoL-Pi 409 项通过。Qoder 离线历史交接、流形状和长会话检查通过。评测套件首次 86 个文件、773 项通过，另有 1 项未配置外部 sidecar 的条件跳过。各组有重叠，不相加作为总测试量。按 lock 独立安装开发依赖后，Pi 工作区全量 `tsc --noEmit` 在旧版和新版均有 4 个相同诊断，位于 `error-message-tool-calls.test.ts` 和 `footer-width.test.ts`。本次测试扩展曾额外返回取消注册函数，改为返回 void 后新旧诊断逐字节一致。
