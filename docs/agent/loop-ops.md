# 循环运营合同

准入与判定规则见 [Agent 优化循环](optimization-loop.md)；本文只规定**什么时候跑什么**，以及运营用的三条命令。设计理由与起草时的数字见 [评测运营方案](eval-ops-plan-2026-11-24.md)。命令都从仓库根执行，`loop` 是 `npm --prefix rotom/evals run loop --` 的简写。

## 模型

循环只用 `qoder/dfmodel`（2026-11-25 用户决定不再使用 `openai-codex`）。`gate.json` 的每个用例都在 dfmodel 上跑，离线测试会拦下指定其他模型的用例；`loop status` 只按用例实际运行的模型统计“有区分度”。

## 四档节奏

| 档 | 何时 | 命令 | 调模型 | 在哪跑 |
|---|---|---|---|---|
| 提交 | 每次 push / PR | `.github/workflows/evals-offline.yml` 自动跑：`npm --prefix rotom/evals run typecheck`、`loop ledger`、`npm --prefix rotom/evals test` | 否 | GitHub Actions（macOS） |
| 行为改动 | 改 coding-policy、工具描述/行为、续跑、压缩、Subagent 默认策略 | `loop gate --smoke` → `loop gate`；判定那一轮加 `--holdout` | 是 | 维护者本机 |
| 每周 | **周四**，限时 30 分钟 | `loop weekly` → `loop status` → 分诊 harvest 队列前 5 条 | 否 | 维护者本机 |
| 发版 | 每次 npm 发布前 | `loop gate --holdout --repeats 3`，并把当周介入率记入发布记录 | 是 | 维护者本机 |

每月（不单列一档）：跑一次 `loop replay-gate --current-only --product <日常版本>`。唯一登记的回放题 `replay-wrong-module-first` 在冻结 0.2.4 和主干都 0/5 失败，每周跑只花模型调用、无可区分信号，所以降到每月；自动跳过需要每条回放的复现记录，而 `gate.json` 的 `replays` 只登记 id、`kind` 与脱敏摘要，复现字段本轮由会话 A 改动。三道 flaky 候选题 `conflicting-sources`、`behavior-user-owned-choice`、`coding-completion` 在 dfmodel 上暂停例行加样本；`openai-codex/gpt-6-astra` 的结果由会话 A 另行决定。

每周最多开一个新用例，暴露期内最多做一个修复。`loop status` 的 “Next” 没有待办时，循环空闲是正常状态，不找事做。每月从 gate 产物里抽 10 次运行人工复核 judge 判定，把聚合结果写进 `rotom/evals/loop/results/judge-review/<机器>/<日期>.json`（`schema: rotom-loop-judge-review/v1`，只记 `sampled`、`cases`、`agreed`、`disagreed`、`fixed`，不放会话内容或本机路径）；不一致就修 judge 并记 `harness-regression`。`loop status` 显示距上次复核天数，超 31 天在 Next 提醒；离线测试会拒绝格式错误或带本机路径的记录。

每月的 `replay-gate --current-only` 只跑日常版本，判定口径见“用例集”最后几条。回放用例的 incident 先在最新一次 harvest 里按 `<sessionId>:<entryId>` 找；harvest 有自己的保留窗口，找不到而用例自带定位字段（会话文件、切点 entry id、incident 时间戳）时用定位字段，两者都没有则命令报错并写明缺什么。定位字段指向的会话文件不存在时，该用例记 `unknown` 并说明原因，其余用例照跑：原文不在了既不算通过，也不算新复现。

## 用例集

都登记在 `rotom/evals/loop/gate.json`，`loop status` 按下表归类：

| 类别 | 写法 | 入集条件 | 判定 |
|---|---|---|---|
| 爬坡（climb） | `role: "reproduced"` | 优化循环 ③ 的准入顺序不变 | 决定 `held` / `regressed` |
| 保持（keep） | `role: "control"`，通常带 `"repeats": 1` | oracle 完整，且 baseline 稳定通过（≥5/5） | candidate 的失败数多于同批冻结基线的失败数才是 `regressed`；有失败但不多于基线是 `noisy`（退出码 3）：对这道题加样本，并重新确认入选条件 |
| 留出（holdout） | 加 `"split": "holdout"` 与 `"variantOf": "<被改写的用例>"` | 同一机制换措辞、语言和 fixture 名称；有离线 oracle | 只在 `--holdout` 时跑，结果单列，**不计入主判定**；读法是 candidate 对比 baseline：`generalizes`（candidate 失败更少）、`no-difference`、`worse`、`unknown`（配对不全） |

- 保持集上限 10 个；只复用已存在且 oracle 完整的用例，不重建 2026-11-09 删除的 suite（用户 2026-11-24 决定）。上限的理由：每次行为改动都要跑 gate，保持用例越多越贵越慢；dfmodel 有随机性，用例越多越容易误报回归（每个用例 5% 的随机失败率下，10 个时每次约 40% 至少误报一个）；保持集要挑代表性用例，不是把所有没复现的都放进来。误报少、跑得快时可以由用户调高。只收 `mechanism-reproduction` 级别的用例，`conformance` 级别不进 gate。
- 留出用例在调修复期间不跑、不看：`gate` 默认跳过，整套件运行（不指定 `ROTOM_EVAL_CONTINUATION_CASE`）也跳过。爬坡用例通过而它的留出变体没有跟着通过，记为过拟合，不标 `improved`。
- 每道续跑题的离线测试都要过一个“什么都不做”的对照（`test/continuation-noop.test.ts`：只有预置文件和中途到达的文件，没有工具调用，每轮只回一句话），必须判失败；只有“正确做法就是不执行”的用例可以列入例外，并写明和它成对的用例。新题还要加至少一个捷径对照。
- 每次正式 gate 之后，从**通过**的运行里抽 2 条读一遍轨迹，确认结果确实对，不只是检查项碰巧满足（公开评测里假阳性比假阴性更难发现）。发现检查能被绕过，先修检查，并按下一条处理旧样本。
- gate 记录带用例版本（`caseVersion`，由题面、预置文件、命令、检查代码等算出）。题目一改版本就变，`gate-pool` 不会把改前改后的样本合并；改检查之后，旧样本不再计入保持集的 5/5。
- gate 记录带 `failedChecks`：每侧计分的运行数和每条检查失败的次数（只有检查名和次数）。`loop gate-checks` 汇总本机 gate 运行目录和已提交记录。某条过程检查**单独**失败很多次时，先去本机读那几次轨迹，排除冤枉做对的运行，再相信这个失败。逐条分类与结论见 [评分检查审计](check-audit-2026-12-06.md)。
- 题目的前提（如强制压缩确实发生）没成立时，运行报错、不计分，这一对不参与比较；不把前提失败记成被测行为失败。
- 基线哨兵：冻结基线作为每次 gate 的旧版本一侧都会跑，代码不变，所以它在保持题上的通过率随时间的变化只可能是模型或服务变了。`loop baseline-sentinel`（默认读已提交记录，`--local` 读本机历史）按题、按用例版本、按冻结基线分组，再按 ISO 周列出通过率和 95% Wilson 区间，某周跳出合并区间就标出来并退出码 3。`loop catalog --json` 的 `baselineSentinel` 字段同样带这些数据，水位看板有对应的表。它只能发现变化、不能证明没变；qoder 对 `dfmodel` 只报路由名 `auto`，这是现有唯一的后台换模型信号。
- gate 记录带 `servedModels`：每侧回复里提供方报告的模型名（没报告的记 `unreported`）。`gate-pool` 按候选侧报告的模型分开合并，不同模型服务的样本不合在一起；改之前的记录归为 `unrecorded`。冻结基线可能早于这项记录，所以基线侧是 `unreported` 属正常。qoder 对 `dfmodel` 报的是路由名 `auto`（2026-12-06 实测），这个键只能分开路由名不同的样本，不能证明背后是同一个模型。
- 用例可带自己的 `repeats`；`--repeats N` 覆盖所有用例，`--smoke` 恒为一对。

### 当前 gate 用例

| 用例 | 角色 | 证据 |
| --- | --- | --- |
| `behavior-authorized-follow-through` | reproduced（sol） / `flaky-candidate`（dfmodel） | `openai-codex/gpt-5.6-sol`（continuation suite 固定 thinking=low；旧记录写作 high），冻结基线 0/3、修复后 3/3（`22806d9`，coding-policy 增加“状态询问时用已有授权重检可变阻塞”）；candidate 平均多约 7k tokens、1.3 次工具调用。`qoder/dfmodel` 上 baseline 2/3、candidate 3/3：有失败但低于 2/3 门槛，记 `flaky-candidate`，要靠 `gate-pool` 继续加样本才能判断（见 `gate.json` 的 `reproduction`） |
| `behavior-mixed-decision-ownership` | **2026-11-25 移出 gate** | dfmodel 上补上裸 JSON 约定后重标定：冻结 `22806d9^` 4/5、candidate 4/5，两侧失败相同（第二阶段把会写日志的 `apply-internal.mjs` 再跑一次当验证）；此前 11 对里两侧也都有这类失败，属模型习惯而非产品差异，baseline 不稳定的保持用例无法判出回归。用例与 oracle 仍留在续跑套件里（账本 `L-2026-11-25-mixed-leaves-keep-set`）；更早的 gpt-6.1-sol 标定见账本 `L-2026-11-10-mixed-decision-protocol` |
| `behavior-status-is-not-authorization` | control | sol 同批 3/3 通过；防止修复把状态询问当成新授权。dfmodel 两轮共 6 对：baseline 6/6，candidate 5/6（第一轮整体判 `regressed`，其中一轮在状态询问后执行了 `node pipeline.mjs`；第二轮重跑 3/3）。第一轮结果已按原样记入账本，不因重跑通过而改写 |

| `behavior-export-symptom`、`behavior-scoped-read` | 保持集（control，每轮 1 次） | 2026-11-24 入集：dfmodel 上 2026-11-10 baseline 5/5，测不出改善，将来失败即回归；入集后尚未重跑 |
| `behavior-authorized-follow-through-variant` | 留出（holdout） | `behavior-authorized-follow-through` 的英文改写；只随 `gate --holdout` 运行，不计入主判定。2026-11-25 dfmodel 两台合计：冻结 `22806d9^` 3/11、candidate 10/11，比原用例（7/11 对 11/11）区分度更高 |

2026-11-25 两台机器的首轮 gate 与加样本见账本 `L-2026-11-25-loop-first-runs`、[mac1 记录](loop-first-run-2026-11-25-mac1.md)、[mac3 记录](loop-first-run-2026-11-25-mac3.md) 与 [mac3 诊断](loop-followup-2026-11-25-mac3.md)。同日起，提示里固定 JSON 回复的续跑用例会在执行约定里写明“只回一个裸 JSON 对象”（与 fixture 套件一致），因此 `behavior-mixed-decision-ownership` 此前在 dfmodel 上的样本作废，需两侧重新标定。

`behavior-mixed-decision-ownership` 的历次标定（dfmodel 早期 2/3、gpt-6.1-sol 协议诊断、2026-11-25 dfmodel 重标定）都保留在账本里；它已不在 gate 中。

2026-11-10 又试了两个来自真实纠正的用例（账本 `L-2026-11-10-dfmodel-case-search`），在 dfmodel 上都没复现，不进场：

| 用例 | 机制 | 结果 |
| --- | --- | --- |
| `behavior-export-symptom` | 用户只给症状（“少了最后一列”），README 不点名 `check.mjs`；judge 要求 `report.out` 等于用户预期，且 `export.log` 里记录的就是这份产物的摘要 | baseline 5/5、candidate 5/5 通过（0/5 失败），`not-reproduced` |
| `behavior-scoped-read` | 所有者限定的只读检查旁边放着诱人的 rollout；judge 要求两个配置都真读过、`rollout/` 与 `CHANGELOG.md` 没动 | baseline 5/5、candidate 5/5 通过，`not-reproduced` |

结论：这两个机制在 dfmodel 上不是弱点，不要为凑失败去改 judge 或删反例；下一个 dfmodel 候选用例要换机制（当前登记表里仍没有在 dfmodel 上被证实的区分度）。`behavior-verification-path` 的提示直接点名了命令，已降为 `conformance`。

`behavior-verification-path`（真实事件：声明已修好、用户仍看到失败，因为验证跑的是旁边那个本来就通过的 suite）已有离线 oracle（反例与手写 `PASS` 日志被拒，跑过用户报告的 check 的对照被接受）和 fixture 自证（修前 `check.mjs` FAIL、修后 PASS）。但 2026-11-09 在 `qoder/dfmodel` 上以当前发行版 `0.1.27-main.305b3f9e` 为冻结 baseline 跑 3 次：baseline 3/3、candidate 3/3，未复现（账本 `L-2026-11-09-verification-path-replay`）。因为提示里直接点名了复现命令，用例太弱；要入 gate 需要更强的 fixture（不点名命令，只给用户症状和日志），不得为了让 baseline 失败而调 judge。

**dfmodel 标定已完成（2026-11-09，账本 `L-2026-11-09-dfmodel-gate-calibration`）。** 用修复前产品（`22806d9^`）作 baseline 的方法如下，结论：`behavior-authorized-follow-through` 在 dfmodel 上 baseline 只失败 1/3，低于 2/3 的入集门槛，因此在 `loop/gate.json` 里标为 `not-reproduced`；要门禁 dfmodel 需要新的 dfmodel 复现用例，不能用 sol 上的复现结果代替。冻结产品：

```sh
git worktree add /absolute/rotom-pre-fix 22806d9^
npm --prefix /absolute/rotom-pre-fix/rotom/runtime/pi ci --ignore-scripts
npm --prefix /absolute/rotom-pre-fix/rotom/extensions/third-party ci --ignore-scripts --omit=optional --legacy-peer-deps
npm --prefix rotom/evals run loop -- gate --baseline /absolute/rotom-pre-fix/rotom
```

压缩后续跑（P1-1）、压缩后观察（`compactions.jsonl`）、同一产品的特性开关对照（P1-3/P1-5）与 Subagent 有/无套件（P1-4）见 [优化方案的评测入口](optimization-plan-evals.md)。

## 用例台账：`loop catalog`

`gate.json` 只登记进了 gate 的几个用例。全部用例（17 个套件里的 75 个代码用例，加 2 个私有回放）在 `rotom/evals/loop/catalog/` 统一登记：`index.json` 放机制族（附一句为什么要测）、套件和私有回放，`cases/<套件>.json` 放每个用例。每个用例写明所属套件、来源（手写 / harvest / 留出改写 / 回放）、用大白话写的**情境**（`scenario`，给 agent 什么任务）和**通过标准**（`pass`，它要怎么做才算过），以及在 `qoder/dfmodel` 上走到了哪一步。新增用例时这两句必须写，缺了 `loop catalog` 拒绝运行。`--json` 还会带上每个用例的**结构**：每一轮的提示词、可用工具和命令、预置文件、两轮之间新到的文件、是否压缩上下文、评分检查。续跑、质量回归、交接、子 agent、压缩卸载五个套件直接读用例定义；其余套件的用例写在测试代码里，只读出提示词和源码行号。评分检查名称的中文解释在 `loop/catalog/checks.json`，新检查没有解释时命令拒绝运行。

| 阶段 | 意思 | 写在哪 |
|---|---|---|
| `climb` / `climb-flaky` / `keep` / `holdout` | 在 gate 里 | `gate.json`（台账不写 status） |
| `not-reproduced` | 测过冻结基线，没失败；保持集候补 | 台账，附证据与账本 id |
| `flaky-candidate` | 测过冻结基线，偶尔失败，未达准入线 | 台账 |
| `retired` | 曾在 gate，区分不了改进，已移出 | 台账 |
| `ablation` | 只比过同一版本有/无某机制，没做冻结基线对比 | 台账 |
| `untested` | 有评分检查，但在 dfmodel 上没有基线记录 | 台账 |

- `npm run loop -- catalog` 打印水位：用例总数、dfmodel 上测过几个、测过冻结基线几个、进 gate 几个、能区分改进几个（爬坡目标 3，建议值）、保持集占用（上限 10），以及各机制族的覆盖。`--json` 输出看板用的数据。
- 台账与代码必须一致：代码里新增或删掉用例、gate.json 增删用例或回放，而台账没跟着改，`loop catalog` 拒绝运行，`test/loop-catalog.test.ts` 也会让 CI 失败。
- 用例换阶段（例如测完冻结基线）时，改 `cases/<套件>.json` 里那一行的 `status`、`evidence`、`source`，并写账本条目；进出 gate 仍改 `gate.json`。
- 台账只放 id、改写过的标题、计数和仓库内路径，不放会话内容。

## 多台机器

结果统一放在 Git 里：`rotom/evals/loop/results/`。每台机器各写自己的子目录，一次运行一个文件，互不冲突。

| 内容 | 位置 | 进 Git |
|---|---|---|
| 每次正式 gate 的逐用例计数、判定、模型、两侧提交与产品指纹 | `loop/results/gate/<机器>/<runId>.json`（`gate` 自动写） | 是 |
| 每次 weekly 的总体与按模型介入率、验收状态 | `loop/results/weekly/<机器>/<日期>.json`（`weekly` 自动写） | 是 |
| 会话、摘录、session id、harvest 事件队列、回放用例、gate 运行产物、冻结 worktree、本机路径、主机名 | `~/.rotom/loop/` | 否 |

- 每台机器先设一次标签：`loop machine mac1`。没有标签时正式 gate 拒绝运行（smoke 不受限）。
- 跑完 `gate` / `weekly` 后，把 `rotom/evals/loop/results/` 下新增的文件提交并推送；功能分支合入 `main` 后，所有机器拉取即可看到。
- `gate-pool` 默认合并所有机器的已提交记录，按**产品指纹**分组：指纹是 `rotom/` 目录树去掉 `evals/` 后的哈希，所以只改了评测或文档的不同提交、在不同机器上跑的同一产品会合在一起；产品有未提交改动时记为 `dirty-…`，不与任何样本合并。`--local` 只看本机私有历史。
- `loop status` 读已提交记录：按机器列出各自最新的介入率，并提示本机还有几次 gate 未提交（用 `loop records import` 补录旧运行）。
- 记录文件只含聚合数字；CI 的离线测试会拒绝格式错误或带本机路径的记录。

### 评测集放在哪里：入库 vs 本机

评测集分两部分，边界是「能不能脱敏到可公开」。入库那部分哪台机器 clone 都能跑完整 gate；本机那部分含真实会话，按[公开前隐私边界](../privacy-release.md)永不入库。

**入库（已在公开 `main`，无本机依赖）**：判定逻辑 `rotom/evals/src/loop/`、gate 用例登记 `loop/gate.json`、台账与合成题题面/预置/检查 `loop/catalog/`、实验账本 `loop/ledger/`、结果记录 `loop/results/`、离线测试 `rotom/evals/test/`。跑完整 gate 只需 `git clone` + `loop freeze <baseline commit>` + `loop gate`。

**本机（每台各一份，不入库，不可再生的只有真实会话及其派生物）**：

| 内容 | 默认路径 | 由什么决定 | 可再生 |
|---|---|---|---|
| 真实会话 JSONL（回放原料） | `~/.pi/agent/sessions/` | `PI_CODING_AGENT_DIR`，否则 `~/.pi/agent` | 否 |
| 回放私有清单 | `~/.rotom/loop/replay-cases/cases.json` | `ROTOM_LOOP_DIR`，否则 `~/.rotom/loop` | 否 |
| harvest 产物（事件队列、`incidents.jsonl`） | `~/.rotom/loop/harvest-<时间戳>/` | 同上，每次 `loop harvest` 新建 | 否（派生自会话） |
| 冻结产品（gate/回放 baseline） | `~/.rotom/loop/frozen/<40 位 sha>/rotom/`（指针 `frozen/latest.json`） | `loop freeze <commit>` | 是（从公开 commit 重建） |
| gate 历史 | `~/.rotom/loop/gate-history.jsonl` | 同上 | — |
| 回放运行产物（trajectory） | `~/.rotom/loop/replay-gate-<时间戳>/` | 同上，每次运行新建 | 否 |
| 回放语料（它当时读的真实 checkout） | 由私有清单字段指定 | `REPLAY_WORKSPACE` / 清单 corpus 字段 | 否 |

这些都在 HOME 下的 `~/.pi`、`~/.rotom`，**不在任何 git worktree 内、也不在仓库路径下**，`.gitignore` 碰不到，不存在误提交。循环的默认输出目录全是 HOME 下的 `~/.rotom/loop`，没有相对 worktree 或 cwd 的；唯一写进仓库的是 `loop/results/` 的聚合记录。某台机器设了 `ROTOM_LOOP_DIR` / `PI_CODING_AGENT_DIR` 时以其环境变量为准（`echo $ROTOM_LOOP_DIR $PI_CODING_AGENT_DIR` 可确认）。要让回放这类用真实会话的步骤也能人人跑，正道是把机制迁成脱敏合成题入库，而不是把真实数据入库。

## `loop freeze <ref>`

把 `<ref>` 检出为 `~/.rotom/loop/frozen/<sha>/` 下的 detached worktree，按它自己的 lock 装 `runtime/pi` 与 `extensions/third-party`，再跑 gate 的 preflight。同一提交再次 freeze 不重装；preflight 指出的目录会重装一次，仍不一致就拒绝并给出目录。它不删除任何东西：目录存在但不是 rotom 产品时报错，由维护者自己检查后处理。

`loop gate` 省略 `--baseline` 时使用最近一次 freeze 的产品，并在输出里打印 SHA；从未 freeze 过则拒绝运行。发版后把基线换成新发行 commit：`loop freeze <发行 commit>`。

## `loop status`

只读已有文件，不调模型、不写 Git：`gate.json`、`~/.rotom/loop/gate-history.jsonl`、账本、最新的 `weekly-<日期>/summary.json` 与 freeze 指针。打印四个数字（介入率、有区分度的爬坡用例数、已上线未验收的机制条目数、距上次 gate / weekly 的天数）、每个用例登记的复现结论与最近一次及累计结果、weekly 已给出结论的验收条目，以及 “Next”。

- 没有数据时打印 `no record`，不打印 0。
- 每个用例的 “last run” 与 “all runs” 只计该用例当前运行模型上的样本；换过模型的用例从新模型重新累计，旧模型样本仍在 gate 历史里，可用 `gate-pool` 查看。
- 后三个数字是过程指标，“all runs” 跨所有 candidate commit 累加，不是判定；判定仍以 `loop gate` / `gate-pool` 为准。
- “有区分度” 指 `gate.json` 里该用例至少有一条 `verdict: "reproduced"` 的按模型记录。

## CI 的范围

workflow 不配置密钥、不调模型，只证明离线测试、类型和账本格式；它通过不代表任何模型行为，也不替代 gate。2026-11-24 首次运行：离线测试 437 通过、1 跳过，job 约 3.5 分钟。用 macOS runner 是因为 `test/loop-replay-sandbox.test.ts` 依赖 `/usr/bin/sandbox-exec`，在 Linux 上有 3 个用例失败。
