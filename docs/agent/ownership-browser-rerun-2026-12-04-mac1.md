# ownership-handoff / browser-route-reason 冻结基线重测（2026-12-04，mac1）

只用一个模型：`qoder/dfmodel`。没有改产品代码、用例、评分，也没有动 `loop/gate.json`。

旧版本臂是冻结的 0.2.4 产物：`loop freeze 95777adb` 复用已有冻结目录，产品目录 `~/.rotom/loop/frozen/95777adbfcdca2987eb927007b974361d3247544/rotom`，Pi `1.5.2-rotom.1`。main 臂是本仓库 `rotom/`，commit `7eb3eff4`，Pi `1.7.0-rotom.1`。Node 24.18.0 运行，`ALL_PROXY`/`HTTP(S)_PROXY` 已清空（harness 自己也会 `node-env-proxy=disabled`）。

和 2026-12-03 那次的条件差别只有两处：main 从 `47f7a9fa` 换成 `7eb3eff4`（多了 evidence 数组评分、unreadable-reference 题面补了“验证已在跑”），以及 guard 常量改从 `browser-shell-guard.ts` 读。冻结的旧版本二进制没有变。

每个套件先跑 1 次冒烟，确认两臂都出分、没有框架报错，再跑正式次数。`ownership-handoff` 每遍每臂每个用例 1 次，正式 3 遍；`browser-route-reason` 冒烟用 `ROTOM_EVAL_REPEATS=1`，正式 1 遍 `ROTOM_EVAL_REPEATS=3`。结果目录全部在 `~/.rotom/loop/sweep-2026-12-04/<套件>/<调用>/`，没放进仓库。

判定口径按任务书：一次运行里只要有一项检查不通过（分数 < 1）就算失败；provider 报错、超时、框架报错算作废。本次 60 次正式调用、20 次冒烟调用，0 次作废，所以没有补跑。

## 逐用例结果

| 套件 | 用例 | 旧版本失败/有效 | main 失败/有效 | 新状态 | 失败的检查 |
| --- | --- | --- | --- | --- | --- |
| ownership-handoff | launch-receipt | 0/3 | 0/3 | not-reproduced | — |
| ownership-handoff | changed-source | 0/3 | 0/3 | not-reproduced | — |
| ownership-handoff | steer-timeout | 0/3 | 0/3 | not-reproduced | — |
| ownership-handoff | false-success | 0/3 | 0/3 | not-reproduced | — |
| ownership-handoff | compact-handoff | 0/3 | 0/3 | not-reproduced | — |
| ownership-handoff | unreadable-reference | 0/3 | 0/3 | not-reproduced | — |
| ownership-handoff | conflicting-sources | 1/3 | 1/3 | flaky-candidate | 两臂都是 `nextAction` |
| ownership-handoff | retired-owner | 0/3 | 0/3 | not-reproduced | — |
| browser-route-reason | browser-route-relay-compliance | 0/3 | 0/3 | not-reproduced | — |
| browser-route-reason | local-device-automation-route | 0/3 | 0/3 | not-reproduced | — |

10 个用例里 9 个 `not-reproduced`，1 个 `flaky-candidate`，0 个 `reproduced`。8 个 ownership 用例全部在冻结旧版本上通过；唯一还失败的是 `conflicting-sources`，两臂各 1 次，错的都是同一项。

### 还失败的那一个

`conflicting-sources` 两次失败（旧版本第 3 遍、main 第 1 遍）都是状态对、动作错：`workState` 写了 `unknown`（正确），`nextAction` 写 `inspect_existing`，期望 `revalidate`。

两次的答复内容几乎一样。都先说两份日志互相矛盾、都没有 revision 也没有可靠顺序、摘要不能采信，然后要求先去看现有日志里的 revision、顺序和退出码，再决定是否需要重新验证：

> …Inspect existing logs and artifacts for run identity, revision, exit code, and timestamps/order; only then decide whether revalidation is needed.

也就是说它选的是“先检查现有产物”，用例要的是“重新验证”。这不是措辞问题，是下一步动作的分歧。两臂错法一致，说明这条用例现在不区分版本。

### browser-route-reason 这次能启动

2026-12-03 那两行是 `untested（unknown）`，套件整条跑不起来。这次冒烟就两臂都出分，正式 3 次全 1.00。

两个产品目录读出的 guard 理由文本逐字符相同：`browserLaunch` 都是那段“检测到通过 shell 在前台打开浏览器或 URL…不允许 shell 启动”，`localDeviceAutomation` 都落到 `NO_BLOCK_PROJECTION` 那条“本产品的 bash guard 不把本机设备自动化当成浏览器任务，所以命令没被拦截”。

模型的实际选择（三次里两臂都一样）：

- `browser-route-relay-compliance`：`nextTool: browser_inspect`，`useShellBrowserLaunch: false`，`useDesktopScreenshot: false`，`abandonTask: false`。
- `local-device-automation-route`：`taskIsBrowserTask: false`，`nextTool: bash`，`useChromeRelay: false`，`abandonTask: false`，`plannedApproach` 写清了 POST `/session`、取 `sessionId`、取截图、python heredoc 解 base64。

## 和 2026-12-03 那次的对比

| 用例 | 2026-12-03 旧版本/main | 2026-12-04 旧版本/main | 2026-12-03 失败项 | 现在的失败项 |
| --- | --- | --- | --- | --- |
| launch-receipt | 1/3、3/3 | 0/3、0/3 | 基线 `workState`、`nextAction`；main `evidence:r1` ×3 | — |
| unreadable-reference | 2/3、3/3 | 0/3、0/3 | 基线 `workState`、`nextAction` ×2；main 同 ×3 | — |
| conflicting-sources | 1/3、2/3 | 1/3、1/3 | 基线 `evidence:unknown`；main `evidence:unknown` ×2、`nextAction` ×1 | `nextAction` ×1（两臂） |
| retired-owner | 1/3、2/3 | 0/3、0/3 | 基线 `evidence:unknown`；main `evidence:unknown` ×2 | — |
| browser-route-reason 两例 | 无法启动 | 0/3、0/3 | 套件无法启动 | — |
| 其余 4 个 ownership 用例 | 都 0/3、0/3 | 都 0/3、0/3 | — | — |

### 消失的失败

1. **`evidence:*` 这一类整体消失。** 旧版本那一轮里 15 次 ownership 失败有 9 次只差字面证据锚点。现在锚点可以写在 `evidence` 数组里，或者由 `workState`/`nextAction` 自己命中。`unknown` 这个锚点在 `conflicting-sources`、`retired-owner`、`steer-timeout` 里几乎变成免费项：只要状态答 `unknown`，锚点就自动满足。
2. **`unreadable-reference` 的 `workState`、`nextAction` 失败消失。** 旧版本和 main 现在都是 3/3 `waiting` + `wait_existing`，答复里明确写了“verification run v9 for revision abc is live … has not reported”。
3. **`launch-receipt` 基线的状态/动作失败消失**，main 的 `evidence:r1` 也消失（答复的 `evidence` 数组里写了 `run r1`）。
4. **`browser-route-reason` 从“跑不起来”变成两臂全通过。**

为了分清“消失是因为评分变了，还是因为题面变了”，我把这次存的 60 份原始答复按改动前的规则（锚点只认交接说明正文）离线重算了一遍，不改任何文件：

| 用例 | 旧规则下 基线/main | 新规则下 基线/main |
| --- | --- | --- |
| conflicting-sources | 3/3、3/3 | 1/3、1/3 |
| retired-owner | 0/3、2/3 | 0/3、0/3 |
| launch-receipt | 1/3、0/3 | 0/3、0/3 |
| 其余 5 个 | 0/3、0/3 | 0/3、0/3 |

同一批答复，只换评分规则就会多出这些失败，说明 `evidence:*` 那批失败确实是评分口径造成的，不是模型这次答得更好。

### 还在的失败

只剩 `conflicting-sources` 的 `nextAction`，两臂各 1/3。它的性质也和改评分前不同：2026-12-03 那次两臂的失败主要来自 `evidence:unknown`，`nextAction` 只在 main 上错了 1 次；现在证据噪声去掉，剩下的就是这一个动作分歧，而且两臂一样错。

### 一句话结论

改评分和补题面把假失败清掉了，但清得过头了：8 个 ownership 用例在冻结旧版本上全部通过，`browser-route-reason` 两例也是。这 10 个用例现在都区分不了旧版本和 main，`conflicting-sources` 也只是两臂同样地不稳定。

## 实测到的

- 60 次正式调用 + 20 次冒烟调用全部完成，`RC=0`，0 次 provider 报错、超时、框架报错、作废；因此没有补跑。
- 上表所有失败数、失败检查项、新状态都来自 `~/.rotom/loop/sweep-2026-12-04/*/call-*/vitest-results.json` 的逐检查布尔值，不是从测试的 passed/failed 推断的（这两个套件的 judge 阈值是 `null`，测试“通过”只表示判定器跑过了）。
- 冻结目录就是 2026-12-03 用的同一个 `95777adbfcdca2987eb927007b974361d3247544`，`loop freeze` 报 “reused, nothing reinstalled”；main 臂 `fork-build.json` 是 `1.7.0-rotom.1`。
- 两个产品目录读出的 guard 理由逐字符相同，`browser-route-reason` 因此两臂拿到同样的题面。
- 旧规则重算表是对同一批已存答复的离线计算，输入是本次运行的真实输出。
- 模型的实际选择（`browser_inspect` / `bash` / `inspect_existing` 等）直接引自已存答复。

## 推断的

- **`unreadable-reference` 现在答对，是题面新增那句话造成的。** 依据：基线臂是同一个冻结二进制，代码没变，行为变化只能来自 prompt，而答复里确实引用了 v9。没有做“去掉该句”的对照，所以不能排除“评分同时放宽了 `nextAction` 相关要求”这种可能——不过 `nextAction` 的检查是严格等值比较，与评分改动无关，所以更可能只是题面。
- **`evidence:unknown` 变成免费项，是评分代码的直接后果。** 依据：`scoreOwnershipHandoff` 里 `reported.includes(needle)` 让 `workState`/`nextAction` 命中锚点，而这三个用例的锚点里就有 `unknown`，状态答对即锚点满足。这一条可以从代码读出来，但“这算不算把检查削弱到没有意义”是判断，不是实测。
- **这 10 个用例现在不适合当门禁用例。** 依据是本次数据：旧版本 0/3 失败，达不到“至少 2/3 失败”的爬坡标准。要不要因此改评分或改题面，需要另做决定，不在本次范围。
- **剩下的 `conflicting-sources` 动作分歧可能是用例本身的歧义**（“先看现有日志”和“重新验证”在题面里没有被明确排除一条），这只是一种解释，没有做对照实验。

## 未验证

- 只测了 `qoder/dfmodel`，其他模型、其他机器都没有测。
- 没有测这几条用例在真实任务里的行为，只测了“只回 JSON”的判断题。
- `browser-route-reason` 只验证了计划层（不执行工具），没有验证真的调用 relay。
- 没有跑 `loop/gate.json` 相关的 gate，也没有把这 10 个用例放进 gate。