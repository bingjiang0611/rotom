# 后台模式三处 P0/P1 修复与 `0.5.1-rotom.16` 归档

> **发版暂缓说明（2026-12-06）**：由于 `.rotom.16` 重编了 macOS 原生 helper 且在宿主机上尚未获得真机/VM 验收（本机端点安全会 SIGKILL 新编译二进制），`main` 在 **`0.5.1-rotom.17`** 中保留了纯 TS 修复（左键双击转 `AXOpen`、`prepareActionBatch` 批处理焦点预检、`outlineTruncatedV1`），同时将 macOS 原生 Swift 改动与新二进制暂缓在分支 `feat/cu-bg-fixes` 中，并恢复复用 `.rotom.15` 已放行的 8 个原生二进制，避免升级 `rotom` 时自动同步替换并破坏日常 helper。

范围依据：`/tmp/exp-cua-driver/report/REPORT-experiment1.md` 的实测根因（2026-12-04，24 次试验）。
源码在 `packages/rotom-computer-use`，归档 `rotom/extensions/third-party/vendor/injaneity-pi-computer-use-0.5.1-rotom.16.tgz`。
本页区分已实现、已离线验证与受阻的真机验收。

## 修的是什么

| 现象（实验 1） | 根因 | 修复 |
|---|---|---|
| 每次观察 10,341ms，cua 579ms | `captureWindow` 在 `SCShareableContent` 上等满 8s，随后 `currentWindowBounds` 在同一挂起 API 上再等 2s | 首次探针 1.5s、已知可用 1.2s；超时或两次未列出目标窗口就在当前 helper 会话内熔断，后续直接走 `screencapture -l`。图片仍必须真的拍到；`capture.source` 与 `capture.screenCaptureKit` 报告走了哪条路径 |
| T1/T4 `typeText` 0/3 | 后台投递为 `delivery=pid`，窗口不是 key window 时 AppKit 丢弃按键 | 后台且绑定 `ref` 时先写 `AXSelectedText`，再按同元素读回；只有「旧值 + 恰好插入文本」或「替换原选中区」才算 `worked`。secure 字段与 `AXWebArea` 排除，pinned transport 保持原路径，写入被接受但读不回仍是 `unknown`，不重放 |
| T1 `cmd+s` `unknown` 且文档未存 | 同样的丢键问题，菜单命令也收不到 | 后台 Command（含可选 Shift）和弦按应用菜单栏的 key equivalent 匹配并 `AXPress`；返回菜单项、路径、`axReturnCode` 与 `verification: caller_required`，不声称已存盘。菜单命令属于应用而不是窗口：目标进程有多个窗口且目标窗口不是主窗口时拒绝（`foreground_required`），不冒险保存兄弟文档 |
| T2 双击 `unknown`、窗口标题不变 | 两次后台点击同样被丢弃 | 左键 `click`/`press` 的 `clickCount: 2` 命中声明 `AXOpen` 的节点时改走既有 `open` 语义路径：同一目标预检、fingerprint 复核、审批边界与 `unknown` 结果。单击永不转换；没有 `AXOpen` 的节点、以及右键/中键双击保留物理点击 |

第二轮评审补丁（同版本重打包，`.16` 从未发布）：

| 评审问题 | 处理 |
|---|---|
| P1 回归：为预检双击改开而给每一步硬传 `{ currentFocus: false }`，会让「先点输入框、再省略 `ref` 打字」的合法批处理在预检阶段报错 | 预检改为按派发顺序准备整批（`prepareActionBatch`）：某步 `establishesFocus` 为真就置当前焦点，与原生批处理一致；测试同时给出对照，证明冻结状态确实会拒绝该步 |
| 右键/中键双击被转成 `AXOpen` | 只对左键转换；右键/中键双击保留物理点击语义 |
| 多窗口同进程下菜单快捷键可能存错文档 | 先找菜单项，再判断窗口归属：进程仅一个窗口，或目标窗口就是 `AXMain` 才 `AXPress`；否则拒绝并抛 `foreground_required`，不碰兄弟窗口 |

未覆盖：Electron/网页文本框（AX 回显不可信，保持原路径且仍未证实）、Control/Option 和弦、AX 插入本身做不到的最小化窗口场景。

## 离线验证

| 检查 | 结果 |
|---|---|
| `packages/rotom-computer-use` 全套单测（含新增 `test/background-fixes.test.ts` 8 项） | 363/363 通过，`pretest` 全量 TypeScript 通过 |
| `test:macos-native-self-tests` | 通过；新增 `--background-policy-self-test` 25 项（菜单和弦解析与窗口归属判定、插入读回判定、采集熔断状态机） |
| `rotom/runtime/third-party-archive.test.mjs` | 11/11；归档内 `native/macos/background_policy.swift` 已纳入逐字节比对 |
| `npm --prefix rotom run test:distribution` | 39/39 |
| `npm --prefix rotom run check:pi` | 通过 |
| `rotom/bin/check-personal` | 退出 0，`deterministicGate: PASS` |
| `python3 scripts/audit-public.py --root .` | PASS，13,145 文件，0 findings |
| 归档内二进制 | universal `x86_64 arm64`；adhoc 严格校验通过；`RotomForkVersion 0.5.1-rotom.16`；sha256 `1ba357e3…de94516`，与 `.15` 的 `7d618dc8…4de27879fd` 不同；解包后的 app 跑 `--background-policy-self-test` 为 0 failures |
| Linux/Windows | 三个 prebuilt 与 `.15` 逐字节一致（`671658d3…`、`42e11b2e…`、`d3ef7e59…`） |

## 真机/隔离复测：本机受阻

本机端点安全会终止**任何新编译**的 helper，与本次改动无关：

| 试验 | 结果 |
|---|---|
| `.16` 归档 app（adhoc）`serve` | `Killed: 9`（exit 137），约 8–10s 后终止，socket 未建立 |
| `.16` 归档 app 用 Apple Development 身份重签后 `serve` | 同样 `Killed: 9`（exit 137） |
| 用 `git archive HEAD` 的原始源码重编（不含本次改动）`serve` | 同样 `Killed: 9`（exit 137）——对照证明不是本次改动触发 |
| 日常 `~/Applications/pi-computer-use.app` 的字节副本 `serve` | 存活 ≥12s 并成功 bind（已知字节被放行） |
| 新编译的 20 行 `CGWindowList` 探针 | `Killed: 9` |
| 同一批新二进制跑 `--background-policy-self-test`（不碰窗口服务器/输入监听） | 正常执行并退出 0 |

因此本机无法给出新 helper 的 T1/T2/T4 与截图耗时实测；日常 helper 未被替换、未被波及。

### 在 Lume VM `rotom-acceptance` 复跑

```sh
# 0) 本机：把验收材料送到 VM（不覆盖 VM 之外的任何 helper）
# 在本次 worktree 根目录执行
scp rotom/extensions/third-party/vendor/injaneity-pi-computer-use-0.5.1-rotom.16.tgz \
    rotom-acceptance:/tmp/cu16.tgz
scp /tmp/exp-cua-driver/rotom-case.mjs /tmp/exp-cua-driver/rotom-driver.mjs \
    rotom-acceptance:/tmp/exp-cua-driver/

# 1) VM 内：解包到用户目录，安装成该 VM 的 helper（不要覆盖宿主路径）
ssh rotom-acceptance 'mkdir -p ~/cu16 && tar xzf /tmp/cu16.tgz -C ~/cu16 && \
  rm -rf ~/Applications/pi-computer-use.app && \
  cp -R ~/cu16/package/prebuilt/macos/universal/pi-computer-use.app ~/Applications/ && \
  codesign --verify --strict ~/Applications/pi-computer-use.app && echo installed'

# 2) VM 内：首次启动一次，让系统设置里出现条目，然后手动勾选
#    “隐私与安全性 → 辅助功能 / 屏幕录制” 两项给 pi-computer-use。
ssh rotom-acceptance 'open -n -g ~/Applications/pi-computer-use.app --args serve --socket ~/Library/Caches/pi-computer-use/bridge.sock'
# 勾选完成后确认协议与权限（应报 protocol 11、两项已授权）：
ssh rotom-acceptance 'cd /tmp/exp-cua-driver && PI_COMPUTER_USE_HEADLESS=1 \
  ROTOM_CU_PACKAGE=$HOME/cu16/package node --experimental-strip-types rotom-driver.mjs "{\"steps\":[{\"tool\":\"cu_status\",\"params\":{}}],\"shutdown\":false}"'

# 3) 夹具：TextEdit 里打开 $HOME/cu16-baseline.txt（内容含 EXP-T1-BASELINE），
#    Finder 打开含子目录 sub-reports（及两个文件）的文件夹，重命名为 test-dir-1。

# 4) 复测 T1 / T2 / T4（每步打印一行 JSON，`ms` 是该步墙钟耗时）
ssh rotom-acceptance 'cd /tmp/exp-cua-driver && for spec in \
  "{\"case\":\"T1\",\"run\":1,\"marker\":\"E2E-VM-T1\",\"texteditTitle\":\"cu16-baseline.txt\"}" \
  "{\"case\":\"T2\",\"run\":1,\"marker\":\"E2E-VM-T2\",\"fixture\":\"test-dir-1\"}" \
  "{\"case\":\"T4\",\"run\":1,\"marker\":\"E2E-VM-T4\",\"texteditTitle\":\"cu16-min.txt\"}"; do \
  PI_COMPUTER_USE_HEADLESS=1 ROTOM_CU_PACKAGE=$HOME/cu16/package \
    node --experimental-strip-types rotom-case.mjs "$spec"; done'

# 5) 独立验证（不经被测工具的 AX 路径）
ssh rotom-acceptance 'osascript -e "tell application \"TextEdit\" to get modified of document \"cu16-baseline.txt\""'
ssh rotom-acceptance 'osascript -e "tell application \"TextEdit\" to get text of document \"cu16-baseline.txt\"" | grep E2E-VM-T1'
ssh rotom-acceptance 'ls /tmp/exp-cua-driver/test-dir-1'   # T2 成功时不再列出该目录内容（已进入 sub-reports）
```

判读口径：

- T1 通过 = 标记进入文档 + `modified` 由 `true` 变回 `false`（`cmd+s` 真的存盘）+ 磁盘文件含标记。只看到 `outcome=worked` 不算通过。
- T2 通过 = 窗口标题变成 `sub-reports`（或观察结果进入子目录内容）。
- T4 通过 = 最小化窗口的文档 `text` 含标记且窗口仍是最小化。
- 截图耗时 = T1/T2 里 `read document body`／`read listing` 这两步的 `ms`；修复前同一步在本机是 ~10s。需要确认走了哪条采集路径时，在 `look` 原始响应里看 `capture.source`（`sck` / `screencapture`）与 `capture.screenCaptureKit`（`unprobed` / `healthy` / `disabled:<reason>`）。

## 边界

- 组件单测与原生自测是 L1；归档校验证明的是「源码进包、二进制重编进包」，不是 GUI 任务通过。
- 本页不声称 T1/T2/T4 已在新 helper 上通过，也不声称 T3（Electron）改善。
- 归档为 ad-hoc 签名；换二进制后 TCC 需重新授权，这是既有行为，不是本次引入。