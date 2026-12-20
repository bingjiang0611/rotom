# 工具执行卫生与输出控制

本文约束工具执行的证据保留和模型可见输出，不改变 compaction、子任务收尾、自动重试或业务验收标准。

## 产品合同

- `coding-policy` 复用已观察的 Git root/cwd、路径和 package scripts；移动、删除、切分支或生成失败使相关证据失效时才重新检查，不机械重复 preflight。
- edit 错误使用已有 `repair-hints` 的块编号和候选行号。Pi 原生 edit 在纯匹配阶段拒绝时明确返回 `No edits were written by this call`；写入、取消及未知错误不附加该结论。调用方须读取当前目标并重新构造匹配，不能用旧参数盲重放。
- `then_run` 的已应用 mutation 和失败验证分开处理。退出码及工具派发不冒充业务完成。
- 大 diff 先文件/stat 概览再按文件读；进程诊断限定相关进程与资源聚合，不倾倒全机 command arguments；过滤输出必须保留原检查的退出状态。

## edit 结果预览

成功回执后单列 `-` 旧行和 `+` 新行的行号及内容，不重复未变上下文。模型可见正文（成功回执、分隔换行、预览标题与预览行合计）至多 **3000 个 UTF‑16 代码单元**；超长单行在 Unicode 字素边界截断，超出总预算时保留首尾并标明省略。完整 `details.diff`、`patch`、`firstChangedLine` 不变；TUI 显示一次完整 diff，不重复预览。匹配失败不返回已应用预览；`then_run` 非零退出或超时仍单列为验证失败，不回滚已应用编辑。预览不是完整补丁或业务验收。

## shell 输出

- 最终正文超限时保留首尾，中间标明省略；默认 **2000 行 / 50 KiB**，`compact: true` 为 **80 行 / 8 KiB**，任一上限先到即截断，状态和日志提示另计。共用 shell 实现的 PowerShell 也适用。Codemode 的默认结构化正文仍按 **1 MiB** 的原始输出读取预算，超限带省略标记；`compact: true` 改用同一摘录。
- 最终摘录去除 ANSI 和控制字符，把裸 `\r` 覆写折为该行最后一帧，`\r\n` 仍是换行；超长单行在 UTF‑8 字节边界截断并标出省略。这不是终端模拟。流式更新不折叠，保留原始前缀／滚动尾部供 Background 交接；`then_run` 仍同步前台执行。
- 摘录与原始输出不同（截断、ANSI／控制字符清洗或进度折叠）时，完整原始 stdout/stderr 字节写入私有本地日志，包括被覆写的帧和原始 ANSI。保存失败报告原因，不把摘录当全文。非零退出保留退出码，超时和取消仍为中断。中间的错误可能没进摘录；缺证据先定向回读日志，不为取输出重跑命令。行数和字节是展示预算，不是模型 token。

## 参数兼容

公开 schema 不变。Pi 在校验前将 `bash.cmd` 映射为 `command`、`read`/`write`/`edit.file_path` 映射为 `path`。`edit` 接受 `old_string`/`new_string` 作为 `edits` 内 `oldText`/`newText` 的别名，也可在没有 `edits` 时作为顶层替换对。保留 `edits` 的单对象和 JSON 字符串兼容，以及顶层 `oldText`/`newText` 追加到合法 `edits` 的行为。

不同值的同义字段、非字符串别名、`edits` 和顶层蛇形替换字段混用都会拒绝，不猜测意图；外层工具调用参数解析出错时不会用别名补救。直接调用 SDK `execute` 绕过参数准备时仍须传规范字段。

## 验收

`node scripts/qa-tool-surface.mjs` 使用合成输入和 faux provider，经产品实际加载的工具取回模型可见文本，不请求真实模型。同一 `ecd4962b` 基线、同一组 4 个验收文件（入口、support、fixtures 和标准 `.md`）：未应用候选改动的独立 worktree 为 **6/23**；加本次候选改动的隔离重建安装连续两次 **23/23**，每次工具派发 24 次、0 次网络尝试、0 个扩展错误。两次运行与基线使用相同用例集，差异只来自候选改动；这是离线结构对照，不是真实模型 A/B。长编辑用例的模型正文为 2975 个 UTF‑16 代码单元（含成功回执，上限 3000）；完整 `details.diff`/`patch`、目标文件、失败不写入和 `then_run` 状态均通过。bash 用例核对首尾、预算、退出码和完整日志字节/哈希；进度摘录不含 CR/ANSI；别名与 Background 交接通过。

候选改动在隔离重建安装上通过 `check:pi`，重装后的 runtime identity 与构建时的源码摘要一致，日志以 `Verified runtime identity` 结束。未发版，也未切换日常版本。

这批改动的真实模型效果仍未测量。Qoder dfmodel 的 `gate --smoke` 控制用例 `behavior-scoped-read` 两侧都返回 `upstream_error_frame`，只有 0/1 个可评分配对，结果为 unknown。不得据此推断任务成功率、token、成本或延迟变化；账本保持 `evidence: unmeasured` 和 `decision: open`。若获授权做真实模型对照，先固定模型、任务和预算，确认任务正确性与关键错误可见性不退化，再比较每任务输入/输出 token、回读次数和工具错误。离线字节不是 provider token。
