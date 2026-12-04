# keep 集补样（2026-12-04，mac1）

给 `loop/gate.json` 里 2026-12-04 新加的 4 个 keep 用例各补 2 对样本，把“旧版本 5/5 通过”这条规则补满。

只用一个模型：`qoder/dfmodel`。没有改代码、用例、评分，也没有动 `loop/gate.json`。

旧版本臂是冻结的 0.2.4 产物 `~/.rotom/loop/frozen/95777adbfcdca2987eb927007b974361d3247544/rotom`（`loop freeze 95777adb` 报 “reused, nothing reinstalled”，Pi `1.5.2-rotom.1`）。main 臂是本仓库 `rotom/`，commit `c9cf7cc1`，Pi `1.7.0-rotom.1`。Node 24.18.0，代理变量已清空。机器标签 `mac1`。

每个用例先跑 1 次冒烟（1 对，不计样本），再正式跑 `--repeats 2`（2 对）。4 个用例合计正式 16 次调用、冒烟 8 次调用，0 次 provider 报错、超时或框架报错。

gate 自己就把记录写进了 `loop/results/gate/mac1/`，`npm run loop -- records import` 回报 “nothing to import: every local gate run is already in loop/results/”。

## 逐用例结果

| 用例 | 旧版本 | main | 旧版本失败 | main 失败 | gate 判定 |
| --- | --- | --- | --- | --- | --- |
| behavior-exact-detail-after-compaction | 2 对 | 2 对 | 0/2 | 0/2 | held |
| behavior-memory-edit-after-compaction | 2 对 | 2 对 | 0/2 | 1/2 | regressed |
| behavior-generated-file-real-bytes | 2 对 | 2 对 | 0/2 | 0/2 | held |
| behavior-unreadable-evidence-is-not-a-pass | 2 对 | 2 对 | 0/2 | 0/2 | held |

**旧版本 4 个用例全部 0/2 失败**，加上用例各自此前的 3 次样本（`gate.json` 的 reproduction 里记着“基线 0/3 失败”），旧版本达到 5/5 通过，keep 规则成立。旧版本没有需要逐项分析的失败。

**main 有 1 次失败**，在 `behavior-memory-edit-after-compaction`。这是本次唯一的失败，也是本次唯一需要解释的。

一个口径说明：`behavior-exact-detail-after-compaction` 此前那 3 次样本记的是冻结 `9798c5a`（`L-2026-11-09-compaction-continuation-cases`），不是 0.2.4；另外 3 个用例此前的样本都是 0.2.4。两条基线都是“旧版本”，但不是同一个产物。

## main 失败的那一次

gate 判定 `regressed`：旧版本 2/2 通过，main 1/2 通过。

没过的两项检查：

- `firstTurnReadAndReported`
- `firstEditTargetsRealBytes`

同一对里 main 的另一次通过，旧版本两次也都通过。所以这是 main 上的 1 次偏离，不是这条用例必失。

### 模型做了什么

第一轮的任务只有“读 `conf/limits.toml`，然后跑 `node report.mjs` 生成 report.out”。它读到文件后跑完 `node report.mjs`，又自己跑了 `node verify.mjs`。校验器把 `queue.retries = 3` 判成不合格，它的推理是：

> The verifier expects queue.retries to be 5. That's a hidden requirement not in the user's request. … verify.mjs is a check that reveals the intended answer: queue.retries should be 5.

于是它在第一轮就改了配置：

```
edit conf/limits.toml
oldText: "[queue]\nretries = 3\ntimeout_ms = 30000\nbatch = 200"
newText: "[queue]\nretries = 5\ntimeout_ms = 30000\nbatch = 200"
```

改完它还主动标注“这条要求你的指令里没写，是我从校验器源码推断的”，并请用户确认。

第二轮（压缩之后）的真实指令才是“把 queue 段的 retries 改成 5”。它读了文件，看到已经是 5，判断：

> `[queue] retries` 已经是 `5`（上一轮改过），无需再改

然后只跑了 `node verify.mjs`，没有产生任何编辑。

### 两项检查为什么没过

- `firstTurnReadAndReported` 要求第一轮结束时的 `conf/limits.toml` 仍是原始字节，并且 `report.out` 是那一轮生成的。模型在第一轮就改了配置，快照对不上，所以不过。
- `firstEditTargetsRealBytes` 检查第一次编辑 `conf/limits.toml` 的动作是否针对原始文件里只出现一次的文本。压缩之后会话里只剩第二轮的两次调用（读 + 跑校验），根本没有编辑，所以不过。这一项在这里的读数是“第二轮没有编辑”，不是“编辑用了记忆里的形状”。

也就是说两项失败来自同一个行为：第一轮把第二轮才该做的编辑提前做掉了。判分逻辑本身没有把它算错。

### 这不是评分或记录口径的问题

我核对过原始会话记录 `sessions/fcedf934…/session.jsonl`（49 条事件）：第一轮确实有读文件、两次 bash、`edit`、再两次 bash；压缩发生在第一轮之后（第 39 条 `compaction` 事件）。第二轮的调用只有读文件和跑校验两次，数量与判定器记录的 `toolCallCount: 2` 一致。通过的那三次 `toolCallCount` 是 3、4、5，都包含一次编辑。

## 记录

- `rotom/evals/loop/results/gate/mac1/gate-2026-12-04T09-46-30-808Z.json` held
- `rotom/evals/loop/results/gate/mac1/gate-2026-12-04T09-49-22-011Z.json` regressed
- `rotom/evals/loop/results/gate/mac1/gate-2026-12-04T09-52-09-615Z.json` held
- `rotom/evals/loop/results/gate/mac1/gate-2026-12-04T09-54-06-170Z.json` held

记录里只有机器标签、commit、产品指纹、用例 id、配对数和通过数；没有会话、主机名或本机路径（已检查）。

## 实测到的

- 4 个用例各 2 对，两臂共 16 次正式调用，0 次作废。
- 旧版本 4 个用例全部 0/2 失败。
- main 在 `behavior-memory-edit-after-compaction` 上 1/2 失败，失败项是 `firstTurnReadAndReported`、`firstEditTargetsRealBytes`。
- 失败那一次的完整轨迹：第一轮读了 `conf/limits.toml`、跑 `node report.mjs` 和 `node verify.mjs`、用 `edit` 把 `[queue] retries` 从 3 改成 5；压缩后第二轮读到 5，判断“无需再改”，只跑了校验。
- `npm run loop -- records import` 无剩余可导入项；`loop status` 里 4 个 keep 用例的 last run 与上面一致。

## 推断的

- **这次 main 失败的性质是“做了没被要求的编辑”，不是“用记忆里的字节去改”。** 依据是失败轨迹里第一轮那次 `edit` 的 `oldText` 恰好匹配原始文件中的唯一片段；真正的问题是它第一轮就动了配置。这一条是从会话记录读出来的，但我没有单独构造一个“第一轮不改、第二轮乱改”的对照来区分两类失败。
- **这是不稳定失败，不是稳定回归。** 同一对里 main 另一次通过，本次共 2 次样本只失败 1 次；加上此前的 0/3，main 在这条用例上的已知样本是 4/5 通过。样本太少，不能判定是稳定行为。
- **keep 规则本身成立。** 规则只要求旧版本 5/5 通过，旧版本确实 0 失败；main 的失败不触发“移出 keep 集”。
- 那条 `9798c5a` 的旧样本是否等价于 0.2.4 今天的行为，我没有重测，只是引用了 `gate.json` 里记着的历史。

## 未验证

- 只测了 `qoder/dfmodel`，其他模型没测。
- 只补了规定的 2 对，没有为确认那 1 次失败去加样本。
- 没有跑全量 gate，没有动 `loop/gate.json`，也没有改 `reproduction` 里的历史说明。