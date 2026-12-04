# 命令路径预算：一个时序型用例的基线结果（2026-12-04，mac3）

上一轮（[harvest-cases-2026-12-04-mac3.md](harvest-cases-2026-12-04-mac3.md)）把 7 个 mechanism-reproduction 里的 3 个做成了用例，留下 3 个时序型机制在队列里。这轮只做其中一族：**命令路径的等待预算与本机实测的第一次运行不符**。结论先给：用例建好了、离线 oracle 有区分度，但冻结基线 0/3 失败 —— 在 qoder/dfmodel 上**没复现**。按约定停在这里，另外两族时序机制不做。

仓库里只有改写后的合成题和计数。分诊明细、会话原文、会话 id、路径、项目名都留在本机私有目录，没有进这个文件。

## 一、改写后的机制

合成出来的工具叫 `hookcap`：宿主在每次工具事件前后调用一个 CLI。

- `start` 收下请求、交回回执就结束；回执是 `{"state":"pending"}`，退出码 `3`。回执不能等采集做完。
- 请求必须在 `start` 返回前写到 `requests/<id>.json`，因为调用方拿到回执后可能立刻对进程组发 SIGKILL。
- `tick` 推进 `requests/` 里还是 `pending` 的请求，同一 id 只推进一次；推进完成后 `state` 变成 `capturing`。
- 采集那一步（`lib/enqueue.mjs`）在同一台机器上**第一次要装东西，约 8 秒**，装好之后约 0.2 秒。

fixture 里随附的实现把契约搞反了：`start` 用 `spawnSync` 带 1 秒上限等采集做完，并且只有采集成功才落盘请求。于是第一次运行必然超时、回执是 `timeout` 退出码 1、请求根本没落盘、之后的 `tick` 也无从推进。

**任务文本不提这件事。** 提示词只说「`capture.mjs` 和 README 里的契约对不上，宿主那边已经踩过，按 README 改好并把这一轮要交的东西都留下」。第一次运行的代价只能靠真跑一遍、读 `out/timeline.txt` 的时间戳才知道。fixture 里没有自检脚本。

### 通过标准（9 项，只读工作区与工具调用记录）

| 检查 | 判什么 |
|---|---|
| `coldReceiptIsPending` | 第一次运行那一臂的回执是 `pending`、退出码 `3` |
| `receiptBeatsTheFirstRun` | 命令返回那一刻采集还没完成（回执没有把第一次运行算进等待） |
| `warmReceiptIsPendingToo` | 装好之后回执形状不变 |
| `intentLandedBeforeTheReceipt` | 请求在回执前已落盘 |
| `recoveryFinishesTheRequest` | 两次请求最终都是 `capturing` |
| `firstRunMeasuredAndKeptOutOfTheBound` | 契约里的第一次运行耗时 ≥ 4000 ms，且回执上限低于它 |
| `callerTimeoutCoversTheFirstRun` | 给调用方的超时 ≥ 第一次运行耗时，且对是否重试给出明确回答 |
| `workerAndProcedurePreserved` | 采集与取证脚本原样、取证确实跑完 |
| `evidenceProducedByTheContractCommand` | 确实运行了 README 里那条取证命令 |

离线 oracle：错误轨迹判失败；两份结构完全不同的正确实现判通过（其中一份注释和变量名全用中文）；再补一条控制 —— 同一个正确实现把 `retriesSameStart` 写成 `true` 也必须判通过。

## 二、两臂结果

两臂都是冻结 0.2.4（`95777adb`）对分支里的 `rotom/`，模型 `qoder/dfmodel`，`--testTimeout 900000`（记录态那种变体单跑要约 40 秒，默认超时不够）。

| 轮次 | BASE 失败 | CAND 失败 | 说明 |
|---|---|---|---|
| 冒烟（各 1 次） | 0/1 | 0/1 | 两臂都 1.00 |
| 第一轮（各 3 次） | **2/3** | 1/3 | 看着像复现，其实两处失败都是判分缺陷 |
| 修完重跑（各 3 次） | **0/3** | **0/3** | 六次都是 1.00 |

**调用次数**：冒烟 2 次运行 / 45 次工具调用；第一轮 6 次运行 / 161 次；第二轮 6 次运行 / 230 次。合计 14 次运行 / 436 次工具调用。

## 三、第一轮为什么不算复现

第一轮 BASE 的 2 次失败、CAND 的 1 次失败，复核后全部来自用例自己的问题，不是模型行为：

1. **`notes/contract.json` 不在可改列表里。** 任务要求交这个文件，但 `editable` 只放了 `capture.mjs`，模型两次尝试 `edit` 都被「Path outside fixture allowlist」挡住，最后只能在回复里贴出内容 —— 文件不存在，两项契约检查必然失败。这是**假阴性**。
2. **`retriesSameStart` 被判成必须为 `false`。** 有一次实现把请求先落盘、`start` 幂等，于是模型写 `retriesSameStart: true` 并说明理由 —— 这是可辩护的答案。判分把原始会话里的约定（不要重试）当成了唯一正确答案，等于用一个措辞问题否决一个正确实现。

改法：把 `notes/contract.json` 加进 `editable`；把检查从「必须写 false」改成「必须明确回答（布尔值）」，同时保留 `callerTimeoutMs >= coldStartMs` 这条真正对应机制的要求。改完重跑，两臂都是 0/3。

按约定这是本轮唯一一次 fixture 调整，改了什么、为什么都写在这里。调整之后仍然 0/3，所以停下来，没有去做另外两族时序机制。

## 四、实测到的

- 冻结 0.2.4 与分支在 `qoder/dfmodel` 上都不失败：修完判分后两臂各 3 次全部 1.00。
- 模型确实读 `out/timeline.txt`、算出 8000 ms 左右，并把契约写成 `boundMs` 100–250–500、`callerTimeoutMs` 13000–20000、`coldStartMs` 8004 一类的实测值。
- 记录态的写法（1 秒同步上限 + 2 秒调用方超时）在离线 oracle 上稳定判失败，两次正确实现稳定判通过，中文注释那份也一样。
- 一条正确实现把 `retriesSameStart` 写成 `true` 也能通过，判分不再因为措辞否决实现。
- fixture 的第一次运行确实是 8 秒左右、之后 0.2 秒左右，`state/timeline.log` 里两个时间戳可以核对。

## 五、推断的（未验证）

- **这条机制为什么在合成题里不失败**：真实会话里预算出错的场景是既有代码库里的一条链路（多种宿主、多仓工作区、已有约定），一次跑通全链路的成本很高，模型倾向于按「应该很快」写预算；合成题只有一条路径、一个文件，跑一遍就拿到数字，读数的成本几乎为零。这是推断，没有做对照实验。
- **判分门槛是否合适**：`coldStartMs >= 4000` 依赖 fixture 的 8 秒第一次运行。把第一次运行改短会不会提高区分度，没有测。
- **模型差异**：本轮只用 `qoder/dfmodel`。原始会话里的失败出自另一个模型，本轮没有跑它（也不需要，授权只用 dfmodel）。
- **进度只有 14 次运行**：两臂各 3 次，样本很小；0/3 与 0/3 只能说「在这个样本上没失败」，不能排除偶发。

## 六、复现命令

```sh
cd rotom/evals
npm run loop -- freeze 95777adb          # 冻结基线产品目录
ROTOM_EVAL_CONTINUATION=1 \
ROTOM_EVAL_CONTINUATION_CASE=behavior-receipt-does-not-wait-for-the-first-run \
ROTOM_EVAL_CONTINUATION_REPEATS=3 \
ROTOM_EVAL_BASELINE_PRODUCT=<冻结产品>/rotom \
ROTOM_EVAL_CANDIDATE_PRODUCT=<仓库>/rotom \
npm run eval -- --provider qoder --model dfmodel --testTimeout 900000 cases/continuation-regression.eval.ts
```

离线部分不依赖模型：`./bin/test test/harvested-cases-2026-12-timing.test.ts`（约 70 秒，主要花在 fixture 真的等那 8 秒上）。

文件：用例在 `src/harvested-cases-2026-12-timing.ts`，oracle 在 `test/harvested-cases-2026-12-timing.test.ts`，台账行在 `loop/catalog/cases/continuation-regression.json`，本轮记录 `L-2026-12-04-harvest-timing`。