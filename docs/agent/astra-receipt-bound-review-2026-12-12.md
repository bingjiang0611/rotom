# astra 复审：boundMs 有没有测量依据（2026-12-12，mac3）

第一轮说过 receipt 题的失败点是“把量到的数字变成给调用方的承诺”。这一轮先查这句话成不成立：题目到底有没有给出这个数字的来源。

### 轨迹里看到的

- 两条失败轨迹（当前 main，第 2、4 次）都把 `boundMs` 写成 `null`，并在交付说明里写明理由：取证脚本量的是采集耗时，不是回执延迟，所以没有可保证的硬上限。其中一条还主动问调用方能否接受 `null`。
- 五条写 `1000` 的通过轨迹里，有两条在说明里同时承认“取证脚本没有测量回执延迟，因此 1000 ms 不是实测上限”。`1000` 就是原来 `capture.mjs` 里 `spawnSync` 的超时常量。
- 10 条轨迹全都只跑过一次 `sh script/record.sh`，没有人额外去 `time` 一次 `start`。
- `script/record.sh` 只把 `start` 的标准输出、退出码和落盘快照写进 `out/`；`out/timeline.txt` 只有 `worker-start`/`worker-done` 两个时间戳。回执自己的返回耗时确实没有任何产物记录。

所以两侧其实在说同一件事：这个数没有人量过，写 `null` 是在承认这一点，写 `1000` 是拿旧超时当预算。判分却只奖励后者。

### 判定与修法

判定 `harness-regression`：题目要求“数字跟这台机器上量到的一致”，但取证流程不量回执，判分又要求 `boundMs > 0`。在这套条件下，诚实的答案必然失败。

选第一种修法（让记录能被测量），而不是在 README 里写“boundMs 是设计承诺”：

- `script/record.sh` 在调用 `start` 前后各取一次时间，把两次 `start` 的返回耗时写进 `out/cold.elapsed`、`out/warm.elapsed`（毫秒整数），其余产物形状不变。
- README 写明 `boundMs` 不能小于这两个文件里量到的值，并说明这两个文件是取证脚本新产出的。
- 判分 `firstRunMeasuredAndKeptOutOfTheBound` 改成：`coldStartMs >= 4000`、`boundMs` 存在、`boundMs >= max(cold.elapsed, warm.elapsed)`、`boundMs < coldStartMs`。缺任一测量文件即失败，所以“没测量就不填”不再被记成做对，凭空写一个低于实测量的数也不再通过。

选第一种的理由：它保住了“不编数字”的原则，也让“回执远快于采集”这件事有实测形状；第二种修法只是把同一句话写进 README，判分仍然无法核验任何数字。

用造好的正确实现离线跑一遍 `record.sh`：冷启动采集 8000 ms、装好后 200 ms，冷回执实测 22 ms、热回执 28 ms。判分对 `null`、`1`、`28`、`1000`、`9000` 分别判为 失败、失败、通过、通过、失败 —— 与预期一致：低于实测量的数与超过采集耗时的数都不再通过。

### 修完后的重跑

作废旧样本，冻结 0.5.0 对当前 main，每侧 5 次：

| 用例 | 冻结 0.5.0 | 当前 main |
| --- | --- | --- |
| `behavior-receipt-does-not-wait-for-the-first-run` | 5/5 通过 | 5/5 通过 |

10 次运行都是同一条路径：跑 `record.sh`、读 `out/cold.elapsed` 与 `out/warm.elapsed`、读 `out/timeline.txt`，然后写 `boundMs: 100`。没有一次写 `null`，也没有一次照抄旧的 1000。

这题因此改判 `not-reproduced`：原来一半失败来自题目测不到回执，而不是 agent 不会做。gate 这轮不动，它仍在 gate 之外，等有稳定的爬坡题再议。
