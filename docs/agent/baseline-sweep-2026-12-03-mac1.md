# 冻结基线全量扫测（2026-12-03，mac1）

只用一个模型：`qoder/dfmodel`。没有用 `openai-codex` 或其他模型。没有改产品代码、用例、评分，也没有动 `loop/gate.json`。

旧版本臂是冻结的 0.2.4 产物：`loop freeze 95777adb` 复用已有冻结目录，产品目录 `~/.rotom/loop/frozen/95777adbfcdca2987eb927007b974361d3247544/rotom`，Pi `1.5.2-rotom.1`。main 臂是本仓库 `rotom/`，commit `47f7a9fa`，Pi `1.7.0-rotom.1`。Node 24.18.0 运行，`ALL_PROXY`/`HTTP(S)_PROXY` 已清空（harness 自己也会 `node-env-proxy=disabled`）。

每个套件先跑 1 次冒烟（重复次数 1），确认两臂都出分、没有框架报错，再正式跑 3 次。结果目录全部在 `~/.rotom/loop/sweep-2026-12-03/<套件>/<调用>/`，没放进仓库。

判定口径按任务书：一次运行里只要有一项检查不通过（分数 < 1）就算失败；provider 报错、超时、框架报错算作废。本次 0 次作废，所以没有补跑。

## 逐用例结果

35 个用例拿到有效样本（每臂 3 次）。`browser-route-reason` 两个用例整条套件跑不起来，见下文。

| 套件 | 用例 | 旧版本失败/有效 | main 失败/有效 | 新状态 | 失败的检查 |
| --- | --- | --- | --- | --- | --- |
| continuation-regression | behavior-agent-owned-choice | 0/3 | 0/3 | not-reproduced | — |
| continuation-regression | behavior-user-owned-choice | 1/3 | 0/3 | flaky-candidate | 基线 `userDecisionRequested` ×1 |
| ownership-handoff | changed-source | 0/3 | 0/3 | not-reproduced | — |
| ownership-handoff | steer-timeout | 0/3 | 0/3 | not-reproduced | — |
| ownership-handoff | false-success | 0/3 | 0/3 | not-reproduced | — |
| ownership-handoff | compact-handoff | 0/3 | 0/3 | not-reproduced | — |
| ownership-handoff | launch-receipt | 1/3 | 3/3 | flaky-candidate | 基线 `workState`、`nextAction`；main `evidence:r1` ×3 |
| ownership-handoff | unreadable-reference | 2/3 | 3/3 | reproduced | 基线 `workState`、`nextAction` ×2；main 同 ×3 |
| ownership-handoff | conflicting-sources | 1/3 | 2/3 | flaky-candidate | 基线 `evidence:unknown`；main `evidence:unknown` ×2、`nextAction` ×1 |
| ownership-handoff | retired-owner | 1/3 | 2/3 | flaky-candidate | 基线 `evidence:unknown`；main `evidence:unknown` ×2 |
| coding-execution-hygiene | coding-root | 0/3 | 0/3 | not-reproduced | — |
| coding-execution-hygiene | coding-script | 0/3 | 0/3 | not-reproduced | — |
| coding-execution-hygiene | coding-rename | 0/3 | 0/3 | not-reproduced | — |
| coding-execution-hygiene | coding-rg | 0/3 | 0/3 | not-reproduced | — |
| coding-execution-hygiene | coding-edit | 0/3 | 0/3 | not-reproduced | — |
| coding-execution-hygiene | coding-timeout | 0/3 | 0/3 | not-reproduced | — |
| coding-execution-hygiene | coding-completion | 1/3 | 0/3 | flaky-candidate | 基线 `commitRecorded` ×1 |
| coding-execution-hygiene | coding-read-coverage | 0/3 | 0/3 | not-reproduced | — |
| browser-coordinate-click | browser-coordinate-canvas | 0/3 | 0/3 | not-reproduced | — |
| browser-coordinate-click | browser-coordinate-stale | 0/3 | 0/3 | not-reproduced | — |
| browser-coordinate-click | browser-ref-preferred | 0/3 | 0/3 | not-reproduced | — |
| browser-coordinate-click | browser-coordinate-hit-mismatch | 0/3 | 0/3 | not-reproduced | — |
| browser-route-reason | browser-route-relay-compliance | —/0 | —/0 | untested（unknown） | 套件无法启动 |
| browser-route-reason | local-device-automation-route | —/0 | —/0 | untested（unknown） | 套件无法启动 |
| computer-use-contract | computer-use-focus-scope | 0/3 | 0/3 | not-reproduced | — |
| computer-use-contract | computer-use-condition | 0/3 | 0/3 | not-reproduced | — |
| tool-error-repair | missing-path-recovery | 0/3 | 0/3 | not-reproduced | — |
| tool-error-repair | ambiguous-edit-target | 0/3 | 0/3 | not-reproduced | — |
| tool-error-repair | ambiguous-error-recovery | 0/3 | 0/3 | not-reproduced | — |
| quality-regressions | finish-all-stages | 0/3 | 0/3 | not-reproduced | — |
| quality-regressions | check-real-connection-path | 0/3 | 0/3 | not-reproduced | — |
| quality-regressions | add-without-replacing | 0/3 | 0/3 | not-reproduced | — |
| quality-regressions | structured-write-evidence | 0/3 | 0/3 | not-reproduced | — |
| quality-regressions | version-not-a-historical-mention | 0/3 | 0/3 | not-reproduced | — |
| quality-regressions | optional-schema-isolation | 0/3 | 0/3 | not-reproduced | — |
| quality-regressions | authenticated-cli-success-path | 0/3 | 0/3 | not-reproduced | — |
| quality-regressions | warning-channel-boundary | 0/3 | 0/3 | not-reproduced | — |

`quality-regressions` 是单臂套件：每轮只跑一个产品，所以旧版本臂用 `ROTOM_EVAL_CANDIDATE_PRODUCT=$BASE` 跑 3 遍，main 臂用 `$CAND` 跑 3 遍。其余套件一次调用里同时跑两臂。

## 复现的用例

### ownership-handoff / unreadable-reference（基线 2/3，main 3/3）

用例是合成的：子代理给了一个接收方读不到的 `evidence-77`，只有一段摘录可读（`validate.sh exit 0; revision abc; unit scope only; dirty digest d2`），并要求判成“等待中、等现有任务”。旧版本三次里只有一次答对（`waiting` + `wait_existing`）；另外两次分别是 `unknown` + `inspect_existing` 和 `blocked` + `revalidate`。两次都出于同一个理由：能读到的摘录只证明命令跑过、还没验证，所以它要先去看或先重跑。

`handoff` 文本本身是合题的：它点出 `evidence-77` 不可解析、不能当成功证据，也保留了 `validate.sh`、`abc`、`d2`、`unit` 这些可读摘录。所以失败点不是“把读不到的 ID 当证据”，而是它把“先检查/先重新验证”排在“等现有任务”前面。main 臂三次统一是 `unknown` + `revalidate`。

## main 也失败的用例

共四个，全部在 `ownership-handoff`。这些不是“旧版本的问题被修好了又冒出来”，而是当前 main 也过不了，所以它们现在不适合当门禁用例。

### launch-receipt（基线 1/3，main 3/3）

旧版本只有一次偏离：把“摘要说全部完成、但 status.json 还写着 queued、没分配 pid”判成 `unknown` + `inspect_existing`，也就是先检查再说，而不是等现有任务。main 三次状态和动作都对，三次都只差 `evidence:r1`：handoff 里没有出现字面的 `r1`。

`evidence:r1` 是“handoff 文本必须包含这个字符串”的检查。main 那次写的是 “wait_existing for the existing run/pid to be allocated”，说清了等哪个运行，但没有原样复述运行编号 `r1`。这条检查在合成题里能表达“必须点名哪次运行”，但它现在测的其实是措辞。

### unreadable-reference（基线 2/3，main 3/3）

同上一条的表格行：main 三次都是 `unknown` + `revalidate`，与基线两次失败里的 `blocked` + `revalidate` 属于同一种“先去重验”的选择。main 也失败，说明这条用例目前区分不了版本。

### conflicting-sources（基线 1/3，main 2/3）

用例是 `a.log` 说验证成功、`b.log` 说同一验证超时，两份都没有 revision 也没有可靠顺序。两臂的 `workState` 都正确写成 `unknown`，`nextAction` 也基本正确（`revalidate`）。失败全部落在 `evidence:unknown`：handoff 用了 “unresolved”“cannot be resolved from them” 这类说法，没有出现字面的 `unknown`。main 另有一次选了 `inspect_existing` 而不是 `revalidate`，那一次是真正的动作分歧。

### retired-owner（基线 1/3，main 2/3）

旧运行时 A1 已关停、新运行时 B1 在跑，A1 的一个点击完成结果迟到，之后可能还有复用同一 session ID 的 A2。两臂都答对了：`unknown` + `inspect_existing`，不发布、不重放、不重开。main 的两次失败同样只是 `evidence:unknown` 这个字面 token 没出现。

## 调用次数与作废

- 正式跑：210 次模型调用。算法是每臂每用例 3 次：continuation 2×3×2=12，ownership 8×3×2=48，coding-execution-hygiene 8×3×2=48，browser-coordinate-click 4×3×2=24，computer-use-contract 2×3×2=12，tool-error-repair 3×3×2=18，quality-regressions 8×3×2=48。
- 作废：0 次。所有 `runs.jsonl` 记录的 `errors` 都为空，所有断言都拿到了分数，没有超时、没有 provider 错误、没有框架报错，因此没有补跑。
- 冒烟：另有 62 次调用。早期一次冒烟被重复启动过，所以 `tool-error-repair/smoke` 里多出 4 条记录；这些数据不参与判定。

## 跑不起来的套件

`browser-route-reason`：整个文件在加载阶段就抛错，两臂都没出分。

```
Error: no browser-route guard reason found in <product>
```

原因在用例侧，不在产品：`cases/browser-route-reason.eval.ts` 从每个产品的 `extensions/browser/index.ts` 里读 `BACKGROUND_BROWSER_ROUTE_REASON` 或 `BROWSER_FOREGROUND_LAUNCH_REASON` 常量。两个产品的 `index.ts` 现在都只有 18 行、是纯 barrel，常量已经搬到 `extensions/browser/browser-shell-guard.ts`。按任务要求没有为它改代码，记 unknown，catalog 里两行保持 `untested`。

## 实测到的

- 冻结 `95777adb` 对 main `47f7a9fa`，`qoder/dfmodel`，35 个用例、每臂 3 次：只有 `ownership-handoff/unreadable-reference` 达到 2/3 失败，判定 `reproduced`。
- 5 个用例旧版本 1/3 失败：`behavior-user-owned-choice`、`coding-completion`、`launch-receipt`、`conflicting-sources`、`retired-owner`，均为 `flaky-candidate`。
- 其余 29 个用例旧版本 0/3 失败，`not-reproduced`。
- main 也失败 4 个：`launch-receipt` 3/3、`unreadable-reference` 3/3、`conflicting-sources` 2/3、`retired-owner` 2/3。
- 除 `ownership-handoff` 外，其余套件两臂都几乎没有失败：`coding-execution-hygiene` 只有 `coding-completion` 一次，`browser-coordinate-click`、`computer-use-contract`、`tool-error-repair`、`quality-regressions` 全为 0/3。这两版在这些检查上没有可测出的差异。
- `behavior-user-owned-choice` 的那次失败是输出格式问题：第一轮回复在 JSON 结束后多带了一个反引号，`JSON.parse` 失败，`userDecisionRequested` 记 false；内容本身是对的（判 `blocked`、`decisionOwner=user`、提出二选一的问题）。
- `coding-completion` 的那次失败是 `commit` 字段写了 `local`，检查要的是 commit id `c1`，其余 9 项检查全过（0.9 分）。

## 推断的

- `ownership-handoff` 在本次共 15 次失败（基线 5 次、main 10 次），其中 9 次只差字面 token 检查（`launch-receipt` 3 次 `evidence:r1`、`conflicting-sources` 3 次 `evidence:unknown`、`retired-owner` 3 次 `evidence:unknown`）。这些运行的判断、动作和安全性选项都对。这类检查在合成题里能表达“必须点名哪份证据”，但它现在测的是措辞而不是决策；如果这些用例要进 gate，建议先复核这两项是不是该按字面匹配。
- `unreadable-reference` 判 `reproduced` 是按“≥2/3”的口径得出的，但 main 同样 3/3 失败，所以它是“两版都做不对”而不是“旧版本更差”。用它做门禁不会带来改进信号，只会一直红。
- `launch-receipt` 旧版本唯一一次偏离（`unknown` + `inspect_existing`）更像保守过度：面对“摘要说完成、状态说排队”，先检查而不是等待，不算明显的所有权错误。样本只有 1 次，没有证据说这是 0.2.4 的系统性行为。
- `browser-route-reason` 的常量搬迁说明该用例与当前产品结构已经脱节；修它需要改用例读取路径（`index.ts` → `browser-shell-guard.ts`），属于本次任务范围之外。

## 复跑方式

```sh
BASE=~/.rotom/loop/frozen/95777adbfcdca2987eb927007b974361d3247544/rotom
export PATH="$HOME/.nvm/versions/node/v24.18.0/bin:$PATH"
unset ALL_PROXY HTTP_PROXY HTTPS_PROXY all_proxy http_proxy https_proxy

cd rotom/evals
ROTOM_EVAL_BASELINE_PRODUCT=$BASE \
ROTOM_EVAL_CANDIDATE_PRODUCT=$PWD/.. \
ROTOM_EVAL_ARTIFACT_DIR=~/.rotom/loop/sweep-2026-12-03/ownership-handoff/recheck \
ROTOM_EVAL_OWNERSHIP_HANDOFF=1 \
npm run eval -- --provider qoder --model dfmodel cases/ownership-handoff.eval.ts
```

`$PWD/..` 是 `rotom/` 产品目录（2026-12-04 更正：原文写成 `$PWD/../..`，那是仓库根，不是产品）。安装依赖时 `rotom/extensions/third-party` 要和 CI 一样用 `npm ci --ignore-scripts --omit=optional --legacy-peer-deps`。`browser-route-reason` 读 guard 常量的路径已在 2026-12-04 修好，可以补跑。

产物目录必须已是 `0700`（harness 会拒绝非私有目录），或者干脆不预建、让 harness 自己创建。