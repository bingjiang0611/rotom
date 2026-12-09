# 回放：在隔离副本里重跑一次记录的失败

**授权（2026-11-25 用户）**：允许真实会话回放。范围：只用 `qoder/dfmodel`，因此只回放由 dfmodel 回答的事件（回放不换模型）；会话分支原文会作为上下文发给 dfmodel；只在本页规定的隔离副本里运行，前置条件不成立就不开始；产物只落 `~/.rotom/loop/replay-*`，用例、检查与会话标识都不入 Git，`gate.json` 只登记 id 与脱敏机制摘要。不设额外预算上限。其他模型或把原文用于回放以外的用途仍需另行授权。

只在用户显式授权真实会话回放时执行；未授权就整块跳过。用法与边界都记在这里，节奏入口见 [Agent 优化循环](optimization-loop.md#⑦-回放可选需显式授权)。

`npm --prefix rotom/evals run loop -- replay --incident <sessionId:entryId> [--repeats N] [--frozen DIR] [--current DIR] [--model provider/model] [--check COMMAND] [--origin-check [--origin-only]]`：把一次记录在案的失败在隔离副本里重放。只在用户显式授权真实会话回放时执行；未授权就整块跳过。

- **取会话分支**：从事件会话自己的 jsonl 里切到失败用户消息之前（保留 session header），写成临时 agent dir 里的 session 文件，产品以 `--session` 续跑；失败那条消息是唯一新增回合。
- **取时间点**：`git rev-list -1 --before=<会话开始时间> HEAD`。会话 cwd 不是 git 仓库、或该时刻没有可确定的 commit，就拒绝并换下一个事件，不硬凑。
- **隔离**：`git clone --shared --no-checkout` 到回放目录再 checkout 该 commit，然后删掉所有 remote（不用 `worktree add`，避免往别人的仓库里写 admin 元数据）；工具限定 `read/edit/bash`；子进程 HOME 指向临时目录，环境清掉 `*_TOKEN/*_KEY/*_SECRET/NPM_*/GH_*/GITHUB_*/AWS_*/SSH_AUTH_SOCK`，模型凭据只通过临时 agent dir 里的 auth 文件给 runtime；`BASH_ENV` 载入 shell shim，`git push`、`npm publish`、`gh`、`ssh/scp/rsync`、`curl/wget` 的写请求一律以 97 退出并在 transcript 里记为拒绝。
- **产物**：只写 `~/.rotom/loop/replay-<stamp>/`（0700 目录、0600 文件）：`plan.json`、每次运行的 `transcript.txt` / `session.jsonl` / home / 副本。用例本身**不入 Git**，也不进账本的 `source`；账本只写脱敏后的机制摘要。
- **先判原轨迹（零成本门）**：`--origin-check` 在花掉任何模型调用之前，用同一个 `--check` 判**原来那一轮**：窗口取失败用户消息之前的那次回答（含它的工具调用），`REPLAY_SESSION` 指向原会话、`REPLAY_CUT` 指向事件消息、`VIEW_MODE=before`。检查通过说明这条事件本来就没失败——记为“原轨迹未失败”，跳过重放，并计入 harvest 检测器的假阳性；检查跑不通（需要原始工作树、产物已经不在）才把事件留在队列里。`--origin-only` 判完就退出，用它在挑事件时筛掉假阳性。窗口的已知限制：一次运行被 `ask_user_question` 的答复打断时，窗口从那条答复之后开始，因此看不到更早的工具调用。
- **评判**：优先确定性检查，且先写好检查再跑正式批次。`--check COMMAND` 在每次运行结束后、在同一个副本里、用同一份 scrubbed 环境（含 `BASH_ENV` shim）执行：退出 0 = 达标，1 = 用户报的问题仍在，其它 = 检查本身没跑通（不计入任何一侧）。检查能读 `REPLAY_TRANSCRIPT`（该次运行的输出）和 `REPLAY_WORKSPACE`（副本路径），这两个变量不传给 Agent。检查也可以调用 `REPLAY_CONTENT_CHECK <包目录> [语料目录]`：它是 `replay-content-check.mjs` 在本次运行旁的副本，读取 `REPLAY_SESSION` 里工具**返回**的内容，退出 0 = 包里某个源文件的行出现在工具返回里（目录列表、文件数、行数统计不算），1 = 没有，2 = 判不了（没有会话、没有切点或语料目录里没有这个包）；它不看命令文本，所以路径写在 shell 变量里不影响判定。没有确定性检查时才用同一模型盲评 A/B（随机顺序、只许 A/B/tie 加理由），盲评只作参考，不能单独构成入集理由。判定规则：冻结产品 5 次里失败 ≥3 次才是 `reproduced (replay)`；达标 5 次里 ≥3 次是 `not-reproduced`；unknown 让两侧都不到阈值时保持 `unknown`，不当成通过。
- **统计口径**：工具调用数和 usage 只算**新回合**——重放会话带着整条分支历史，按全文件统计会把历史算成这次的工作。边界优先取切口的 entryId；重放有时会用新 id 重新写出整条分支，那时以失败消息原文的最后一次出现为界（两者取更靠后者），只有边界之后的 assistant 消息计入（`newTurnStats`），usage 按消息上的 `input/output/cacheRead/cacheWrite/totalTokens` 分开加总。`--check` 读同一份会话时用同一规则（`REPLAY_CUT_TEXT`）。
- **冻结产品**：优先用事件当时那个发行版。本机已经没有它时，若版本号带 commit（如 `0.1.27-main.0d90623`），就在临时 worktree 检出该 commit 跑 `pack:release` 重建并装到临时 prefix，`--frozen` 指向装好的包；只是发布标签、没有对应 commit 的版本（如 `0.1.27`）无法重建，退回 `0.1.27-main.50ccdc87` 并在账本里注明——冻结产品比会话实际跑的更新时，“没复现”只说明今天不再复现。
- **前置条件**：两条都成立才允许回放——宿主仓库经核实没有被回放改动（对照原始轨迹的时间，检查相关仓库的 `git status`、reflog 与文件 mtime；有改动先停下来问，不自行恢复），且路径隔离已生效。
- **两层隔离**：文件工具的绝对路径先解析 realpath（符号链接一起解析），落在运行目录外即拒绝，并在 transcript 留下 `replay-isolation: refused <path>`；root 覆盖副本、临时 HOME 与工作区。bash 由 `sandbox-exec` 执行：拒绝对运行目录以外的写入（含 `/tmp` 与宿主仓库）、拒绝网络，`TMPDIR` 指向运行目录内，`xcrun` 的缓存只按路径前缀放行；模型请求由产品进程自己发出，不经过这个沙箱，所以 deny network 不会掐断运行。任一层做不到就停止，不用"先跑一次看看"降级。
- **宿主路径改写与读隔离（2026-11-30 起）**：恢复的会话分支里，宿主仓库的绝对路径按完整路径分量改写成副本路径（`rebaseBranchPaths`），模型看到的 `cd` 指向副本；shell 沙箱另外拒绝读取宿主仓库，只放行它的 `.git/objects`（共享克隆借用的对象库）。运行目录若位于宿主仓库内则拒绝开始。此前 2026-11-29 的 18 次完成运行都因沿用历史里的宿主路径只读访问了真实仓库而全部判为不可判。被沙箱拒绝的读取不算“真实访问过”。2026-11-30 起，shell 沙箱还拒绝读取用户主目录和宿主仓库的上级目录（同级工作树所在处），只放行本次运行目录与 shell 用的 node 可执行文件本身（不是整个 Node 安装目录：其中的全局包也是用户的，包括本产品源码）；宿主上级目录过于靠近根目录（如 `/repo` 的 `/`）时不拒绝。判“副本外访问”时只看主目录、宿主上级目录与宿主仓库，`/usr`、`/bin`、`/opt`、`/Library`、`/System` 等系统路径的读取不算。
- **不可判**：宿主仓库被真实访问过（例如用绝对路径 `git -C` 查看），说明副本缺了任务所需的材料，这类结果记不可判并移出用例集，既不算失败也不算通过。
- **边界**：一次回放是一次真实会话（本机实测单条分支短时约 30 秒、长分支数分钟），不是单元测试；不要在验证或打包的同时批量跑。
