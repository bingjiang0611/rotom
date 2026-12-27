# 离线工具面对照验收

在看运行结果前冻结以下门槛。候选必须全部通过；基线允许出现预期的红项，仍以非零状态退出，不把基线红项当作候选豁免。

| 场景 | 验收门槛 |
| --- | --- |
| `edit` 正常、超长 | 传给离线接收端的正文里有正确行号和 `-`/`+` 两行；超长正文（含截断提示）≤3000 UTF-16 code units，且明显标注省略。SDK `details.diff`、`details.patch` 仍保留完整改动，`firstChangedLine` 正确，磁盘逐字节正确。 |
| `edit` 失败 / SoL-Pi | 多处替换中有一个找不到时整次不写、`then_run` 不执行，仍是错误而非成功 diff。成功 follow-up 看到新文件；命令非零是工具错误，但修改已应用、diff 仍在，`details.actionFusion` 明确两阶段结果；短超时的 `then_run` 仍在前台终止，不转后台。 |
| 长 `bash` | 同一份非零输出的模型正文同时保留首末错误、指出省略并提供实际可用的完整文件路径，非零退出状态不丢失。默认 excerpt ≤2000 个原始输出行且 ≤50 KiB（另允许最多 1024 bytes 的状态/路径说明）。完整文件须逐字节匹配夹具。 |
| `bash compact` | 同样保留首末错误、非零状态、完整文件；直接和结构化输出都 ≤80 个原始输出行、≤8 KiB（仅正文允许另有上述说明）。分别用“行多字节少”“行少字节多”触发，防止只碰到其中一个阈值；短输出不应无故截断。 |
| 进度条 | 默认与 compact 的模型正文均含最后一帧和其后的正常行，不含已被覆盖的帧或 CR/ANSI 控制序列。原始日志仍须无损。 |
| 别名 | 原样派发 `bash {cmd}`、`read/write {file_path}`、`edit {file_path, edits}`、`edit {path, old_string, new_string}` 和三个别名的组合；验真实输出/磁盘。另测规范 `command`、`path`、多项 `edits` 及旧有 `oldText/newText`，不允许退化。 |
| 特殊路径 / SoL-Pi | 只有 `@meeting notes.md` 存在时，用全角空格拼写编辑，补丁和后续命令都应指向实际文件。再用全角空格写入同名新文件，前导 `@` 与全角空格须保留，原文件内容不变。 |
| Background | 短超时后，`bash` 先交还 job id，夹具此时尚未获准结束；同一作业继续运行并以 23 退出，验完成通知、`job_status`、原始日志文件和 POSIX 权限。 |

## 复跑

在**待测 worktree** 的 `scripts/` 放置以下 4 个文件，缺一不可：入口 `qa-tool-surface.mjs`、模块 `qa-tool-surface-support.mjs` 与 `qa-tool-surface-fixtures.mjs`、标准本身 `qa-tool-surface.md`。只拷入口会因缺少模块报 `ERR_MODULE_NOT_FOUND`；漏拷 `.md` 会在计算 `criteriaSha256` 时报 `ENOENT`。4 个文件都须与冻结标准一致，`.md` 同时是运行输入。Node 24+；每个 worktree 在自己的根目录各自安装、各自运行，只使用该 worktree 的产品锁定安装，不从 PATH 查找 Pi，不借用其他 worktree。若该 worktree 依赖未安装，参照 [安装合同](../docs/agent/architecture.md#启动与依赖入口)，用当前锁文件安装：

```sh
(cd rotom/runtime/pi && npm ci --ignore-scripts --no-audit --no-fund --prefer-offline --offline --bin-links=false --registry=https://registry.npmjs.org --replace-registry-host=never)
(cd rotom/extensions/third-party && npm ci --ignore-scripts --no-audit --no-fund --prefer-offline --offline --omit=optional --legacy-peer-deps --registry=https://registry.npmjs.org --replace-registry-host=never)
node scripts/qa-tool-surface.mjs
```

每次运行生成独立 `.qa-tool-surface/run-*/report.json`；`0` 全绿，`1` 有未达门槛项，`2` 验收基础设施失败。保留该路径内的合成证据，勿提交本机产物。对照 `report.json` 的脚本及 lock SHA-256、版本、Git SHA、每项 `checks` 与 `metrics`；不比较 wall time、随机路径或 job id。这里测的是已安装工具行为，不是模型选参、任务成功率、token、成本或性能。

脚本用 Pi 内置 faux provider 只投递预先写好的工具调用、接收下一轮实际工具正文；不访问真实模型。走 verified SDK、真实会话派发、SoL-Pi、Background 和 coding policy；不是公共 CLI/TUI 或 Qoder wire replay。HOME、配置、临时目录、工具 cwd 均在本次运行目录；禁用 Qoder 与产品 trace，不读现有会话或用户配置。只在可信的待测 checkout 中运行，这不是 OS 沙箱。
