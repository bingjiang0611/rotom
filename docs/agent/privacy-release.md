# 公开前隐私检查

> 2026-09-17 用户授权的提交身份修正及旧/新 SHA 映射见 [history-identity-repair.md](history-identity-repair.md)；未增加邮箱例外或放宽扫描规则。

> 以下“本轮”记录首次隐私清理与隔离验证，不是对当前公开版本重新审计的声明。项目仓库现为 [bingjiang0611/rotom](https://github.com/bingjiang0611/rotom)，npm 包现通过 `@bingjiang0611/rotom` 公开分发。后续上传/打包仍须对实际目标重新执行本页门禁，不能复用旧 PASS。

## 范围与清理策略

本轮检查的是 rotom 的本地源码、维护历史及 npm 归档，不代表已检查 GitHub 账号下的全部仓库。未创建远端、推送或发布 npm 包。

- 删除依赖私人安装路径的 recorder 自动发现/加载；可选公开集成仍须经过 identity 与 canonical path 验证。
- 移除依赖私人业务仓库结构的评测案例，将剩余示例改为独立通用 fixture。
- 清理维护者个人绝对路径、私人 App 标识和原始运行坐标；保留汇总验证结果、失败及实验局限，不用隐私清理掩盖负面结果。
- deferred state v1 只恢复当前声明的能力，忽略未知字符串 ID，不再保存私人旧平台名单。未知版本和结构损坏的记录不覆盖先前有效状态；resume/fork 仍保留 Subagent。
- `.pi/`、会话/凭据和本地构建状态通过 ignore 隐藏，不删除活跃状态。
- 干净初始仓库没有旧 reference commit 时，footprint 仍校验已冻结的当前合同，但历史源码差异标记为 unavailable / null；不伪造空 diff，也不为运行检查带回旧 Git 对象。

原维护历史保留在本机，不能直接推送。公开副本只复制清理后的 tracked 文件，在独立目录初始化全新 Git 仓库，以 GitHub noreply 身份建立初始提交；不复制原 `.git`、untracked 文件、宿主 HOME、node_modules 或凭据。公开副本还须检查所有 refs 的历史及提交者邮箱，不能仅凭工作树干净判定可发布。

## 可重复检查

需要 Python 3 与 Git，不联网、不上传文件、不调用模型：

```bash
python3 -m unittest discover -s scripts -p 'test_audit*.py'
python3 scripts/audit-public.py --root .
# 只检查一次推送引入的 commit 与 blob（pre-push hook 自动运行同一条命令）：
python3 scripts/audit-public.py --root . --history-range origin/main..HEAD
# 发布独立仓库前检查所有 refs 的完整历史：
python3 scripts/audit-public.py --root . --history
# 把本次实际扫描且自身没有发现的 fork 归档 blob 记入账本（记录是累加的，写进
# scripts/audited-history-archives.d/NNN.json 分片；原始 scripts/audited-history-archives.json 保持不变）：
python3 scripts/audit-public.py --root . --history-range origin/main..HEAD --record-audited-archives
# 检查实际分发包，递归覆盖嵌套 vendor tgz：
python3 scripts/audit-public.py --artifact /absolute/path/to/rotom.tgz
```

`--deny-term` 可重复传入企业域名、私有 namespace 或个人标记。不要把这些真实值提交到公共规则文件，也不要把含私有历史路径的审计结果公开。脚本仅报告相对位置、分类和 digest，不回显命中正文；超预算、无法读取或无完整覆盖时返回非零。

检查项包括常见凭据形状/私钥块、个人 HOME 路径、内网地址/域名、凭据与状态文件、归档 symlink/path traversal，以及历史中的非 GitHub noreply 邮箱。`pack:release` 自动执行 tracked-tree 与实际归档检查。

两种历史范围各回答不同的问题，不能互相替代：`--history-range <base>..<head>` 只扫这次推送新增的 commit、它们引入的 blob 和这两侧的提交身份，内容与全量一样逐字节检查，只是不重扫已经公开的部分；`--history` 扫全部 refs，是“这个仓库能不能公开”的问题，字节预算按这个尺度设定。推送前跑范围模式（`.githooks/pre-push` 已接入，身份检查通过后再跑），发布独立仓库或改写历史后跑全量。范围模式下 `findings` 里只会出现这次新增的内容，所以 PASS 的含义是“这次没有引入新泄漏”，不是“历史已经干净”。归档账本只记录**该 blob 自身扫不出发现**的归档：同一范围内别的文件有问题，不会连带阻止登记一个干净归档，也不会因为一次干净的运行就顺手登记一个没扫到的归档。

## 上游内容与局限

锁定的第三方归档保持原始字节、integrity 和许可证。以下误报已逐行核对公开标签，只按文件路径与完整行 SHA-256 放行并单独计数，不放宽凭据规则：

- [pi-subagents v0.52.1 的 configuration.md](https://github.com/nicobailon/pi-subagents/blob/v0.52.1/docs/configuration.md)：一个作者 HOME 示例。
- [highlight.js 11.12.0 的 RouterOS 语法定义](https://github.com/highlightjs/highlight.js/blob/11.12.0/src/languages/routeros.js)：三行公开路由示例，ES/lib 两份构建中共有 14 次私网地址示例命中。

- Pi fork 导入的上游 revision `da840b6216578c2a571d0374ac6a2091a83f9d91` 中，CHANGELOG、containerization 文档、Doom 构建产物、overlay/footer/terminal 测试及 test.sh 的公开示例，按精确路径与完整行 SHA-256 放行（含示例 `internal-host`，不豁免凭据规则）；已逐行核对上游 Git 对象。两份上游录制会话 fixture 不带入，大型 compaction 测试使用合成数据。

- Pi 随附的 registry 依赖中，Node 类型声明、OpenAI 的公开 Google metadata endpoint、diff 的论文 DOI、Undici/clipboard 的示例和 FormData 的公开 Git 作者 URL，按 `scripts/pi-public-examples.json` 记录的 package/version/integrity 与精确路径/行摘要核对。AWS 两处 SDK 类型文档中的官方非秘密示例 AccessKey 使用独立的精确行例外；不豁免任意 credential-shaped 值，改行/改值/改路径仍阻断，有专门负向测试。

修改这些示例或在其他位置出现类似路径/地址仍会阻断。过短的额外标记也可能命中普通 identifier 或 integrity；应核对并收窄标记，不修改锁定依赖来消除误报。

Pi CLI/SDK 闭包随包携带后，历史发行包实测约 51 MiB。公开历史持续保留已审查的 fork 归档；本轮新增一组归档后，完整 tree+history 扫描达到 893,627,793 bytes（约 852 MiB），超过原 832 MiB 总量上限。经用户明确批准，累计上限增加一个 64 MiB 档至 **896 MiB**。归档输入仍限 64 MiB，普通文件/归档成员仍限 32 MiB，嵌套深度与敏感信息规则不变；不跳过旧版本、依赖或二次归档。以后再次超限必须停止并重新评估覆盖范围和容量，不自动扩限。

Pi 1.0 迁移追加记录：独立公开 clone 在提交新 fork 归档后，tree + all-refs history 首次触及 896 MiB 上限；使用维护者已批准的下一个 64 MiB 档至 **960 MiB** 后，97 commits 的完整检查覆盖 951,595,196 bytes、0 findings。这个数包含当时待提交的审计预算修改；不是跳过旧历史的估算。归档输入、单文件、嵌套深度和所有敏感信息检测规则均不变；不得自动再扩限。当前候选包与验证范围见 [Pi 1.0 迁移](pi-1.0-migration.md)。

2026-10-09 工具执行卫生/紧凑输出追加记录：新 fork 归档提交后的完整公开 tree + all-refs history 在 1,140,868,207 bytes 处触及 1088 MiB 上限（67,043 个文件、116 commits 的已检查部分，覆盖未完成）；当时 push 尚未执行。用户明确批准仅增加一个 64 MiB 档至 **1152 MiB** 后完整复审，通过才推送。普通文件 32 MiB、归档输入 64 MiB、嵌套深度和敏感检测规则保持不变，不跳过历史、不自动扩限。维护面同步这一最新公开批准值。批准后的复审快照完整覆盖 68,109 个文件、1,157,011,879 bytes、116 commits，0 findings；审计器 13 项回归通过。新增这条记录和预算提交后，仍须在 push 前复审最终完整历史。验收约束见 [工具执行卫生与源头输出控制](tool-efficiency.md)。

Pi 1.1.0 fork 追加记录：`1.1.0-rotom.2` 的新 fork 归档提交后，完整公开 tree 加 all-refs history 需要扫描 1,225,976,856 bytes（约 1169 MiB），超过 1152 MiB 上限，审计返回 BLOCKED。当时尚未 push。用户明确批准再增加一个 64 MiB 档至 **1216 MiB**。普通文件、归档输入、嵌套深度和敏感检测规则保持不变，不跳过历史。用临时提高上限的副本复审：72,136 个文件、126 commits，0 findings；该副本已删除，未提交。两次提交进入历史后，正式审计器在 1216 MiB 上限下复审：74,799 个文件、1,268,471,040 bytes（约 1209.7 MiB）、128 commits，0 findings，PASS。余量只剩约 6 MiB，下一次 fork 归档提交几乎必然超限，需要重新评审预算或减少历史中的归档体积。

2026-10-11 codemode 嵌套调用上限追加记录：重建 `1.1.0-rotom.2` fork 归档并提交后，完整公开 tree 加 all-refs history 需要扫描 1,309,654,048 bytes（约 1249 MiB），超过 1216 MiB 上限，审计返回 BLOCKED。当时尚未 push。用户明确批准再增加一个 64 MiB 档至 **1280 MiB**。普通文件、归档输入、嵌套深度和敏感检测规则保持不变，不跳过历史。用临时提高上限的副本复审：77,418 个文件、132 commits，0 findings；该副本未提交。每次 fork 归档重建约增加 32 MiB，新上限约只能再容纳一次重建；之后须重新评审预算，或减少历史中重复扫描的归档体积。

2026-10-11 已审计 fork 归档账本：每次 fork 重建都会在历史中留下一组约 32 MiB 的归档，按 64 MiB 档反复加预算不可持续。经用户批准，历史扫描只跳过 `scripts/audited-history-archives.json` 中列出精确 blob oid 的 `rotom/runtime/pi/vendor/*.tgz`；账本只由完整 PASS 的 `--history --record-audited-archives` 写入，新出现或被替换的归档仍会完整扫描，被跳过的数量以 `skippedAuditedArchives` 单独报告、不计入字节预算。tracked tree 中的当前归档始终扫描。限制：账本信任维护者提交的 oid，评审时须核对其 diff 只来自 `--record-audited-archives`；检测规则变化时须清空账本并完整重扫，若届时超出 1280 MiB 仍需重新审批预算。

2026-11-10 账本分片与历史现状：全量 `--history` 曾因 184 个归档未登记、展开后超过 1280 MiB 而返回 `BLOCKED`，而登记它们又要求全量 PASS，形成死锁。现在登记按单个归档判定并累加到 `scripts/audited-history-archives.d/NNN.json` 分片（每片最多 120 条，原 `scripts/audited-history-archives.json` 保持不动），范围模式 `--history-range BASE..HEAD --record-audited-archives` 也能写入。382 个归档全部登记后，全量 `--history` 21 秒完成（27,819 个文件、576 MB、1,351 个 commit），报告 1,497 条既有发现：171 条 `personal-home-path`、26 条 `private-network-address`、3 条 `credential-shape`，全部位于早已删除的历史文件里，本分支没有新增。3 条 `credential-shape` 已逐条只读核查：都来自同一份已删除的 `docs/agent/eval-system/reports/14-behavioral-regression-cases.md`（blob `8bcc79c8` 于 `49d7e2f2`、`ea06dd1d`，blob `4fb0aaef` 于 `255edfcd`，2026-10-26；文件于 2026-10-28 由 `ef2b490a` 删除），两个候选串是合成示例（一个是形如 `sk-learn-…` 的包名式字符串，一个是连续字母序列的 `sk-proj-…`），当前 tracked tree 中都不存在，判定为格式误报，不需要轮换。历史未改写。

扫描是有界文本启发式，不是任意秘密不存在、二进制/OCR 内容安全、第三方供应链安全或代码所有权证明。未发现确认的真实密钥；若后续确认真实凭据泄露，应撤销/轮换，不能仅删文件或重建历史。

## 本轮复检

| 检查 | 结果 |
|---|---|
| 审计器确定性回归 | 21 passed（扫描级 12、历史与范围模式 9），覆盖脱敏、嵌套归档、路径/链接、历史删除、noreply、预算、归档账本分片与只登记自身干净的归档，以及精确公开示例例外 |
| `check-personal` | 123 passed / 0 skipped；default runtimeContractGate PASS |
| runtime identity | 32 passed / 0 skipped |
| Chrome API fixture | 21 passed；不是真实 Chrome 交互 |
| eval typecheck / 基础设施 / adapters | PASS / 87 passed + 1 既有可选 skip / 9 passed；无模型 eval |
| 实际 tgz | pack gate PASS；3,786 个普通文件，含 vendor 的递归审计 PASS |
| 隔离 HOME/prefix 安装 | PATH 无全局 Pi，CLI 0.85.1；installed default/full smoke 与 footprint PASS，lifecycleErrors=0 |
| 无旧历史公开副本 | 独立 Git 初始提交，noreply 身份；tree + all-refs history 审计 PASS；重新安装公开依赖后 123 tests 与 default/full footprint PASS，旧 reference 明确 unavailable |

保留的失败：最初的工具面断言多列了一个不属于产品的 supervisor，已按实际 declaration 修正；一次 eval fixture 因外层 `umask 077` 把预期宽权限目录变成私有目录而失败，恢复测试预期 umask 后通过，未削弱生产权限；首次 tgz 审计被公开上游路由示例阻断，核对精确行后补充有界例外并成功重新构建。独立仓库首次检查误带 `ROTOM_OBSERVABILITY=0`，导致 8 个要求启用 trace 的 fixture 失败；移除测试环境中的该开关后 123 项通过，未修改产品禁用语义。原始日志保持私有，失败未当作无效尝试抹除。

未执行模型评测、真实业务操作、Chrome 重载、推送或公开发布。仅本机 Mac 验证，产品仍为私有 alpha；许可证、名称/IP 与第三方完整分发审查不由本轮隐私检查替代。

## 0.5.1 历史审计预算复核

维护者为本次发布批准将累计扫描上限从 1280 MiB 调到 1408 MiB。登记本次逐段扫描通过的 fork 归档后，诊断测得 tracked tree 与剩余历史对象约需 1354 MiB。单文件、单归档、嵌套与检测规则未放宽；后续增长仍需另行复核。

历史 blob `cc500bd12bdfb05521eb3eb01662a39c907d174a`（`rotom/evals/test/loop-records.test.ts`）有两行合成 home 路径，共触发四处命中。当前测试已由 `69e47f03` 改为标准示例用户。本次只按历史 blob 标签、文件路径与整行 SHA-256 放行这两行，不改写历史，不放行当前文件或其他 blob。回归先在原规则下复现四处命中；不同路径、blob、内容及附加凭据仍被拦截。

维护者另行批准保留已在公开 `main` 和 `v0.5.0` 历史中的 `9d80cace46e48301f4d4776d1fe30b062a8e32a8`（0.4.2 冻结）身份记录。例外绑定完整 commit SHA、author/committer 字段及身份 SHA-256；不登记身份明文，不覆盖同一身份的新提交。回归先复现该提交的两处身份命中，再验证不同提交或不同身份仍被拒绝。调整后 23 项审计测试通过。完整扫描结果以实际发布验证记录为准。

## 0.5.4 历史审计预算复核

维护者为本次发布批准将累计扫描上限从 1408 MiB 再增加一个 64 MiB 档至 1472 MiB。登记本次通过范围审计的 16 个 fork 归档后，tracked tree 与历史对象完整扫描需要 1,526,744,806 bytes（约 1456 MiB），0 findings。单文件、单归档、嵌套和检测规则未放宽；后续增长仍需另行复核。

## 推送前身份与范围审计

以下原文自根 `CLAUDE.md`“最小验证与完成条件”搬来（2026-11-12）：

- **每次推送前**跑 `python3 scripts/audit-public.py --root . --history-range <base>..<head>`（pre-push hook 已自动执行同一命令）：它扫这次推送新增的 commit、其 blob 和提交身份，只跑 tree 模式看不到提交身份，而身份泄露只能靠改写历史修复。发布独立仓库或改写历史后仍须跑全量 `--history`。历史模式（`--history` 与 `--history-range` 共用同一套规则）只放行 `*@users.noreply.github.com`、提交者为 `noreply@github.com`（GitHub 网页合并）和精确地址 `noreply@anthropic.com`（维护者已同意的历史豁免），同域名其他地址照样拦。pre-push hook 先按这条规则拦身份、再跑范围审计，被拦下时按它打印的命令改写，不用 `--no-verify` 绕过。
