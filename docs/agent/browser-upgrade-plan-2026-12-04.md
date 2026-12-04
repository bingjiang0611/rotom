# Browser Relay 7 项能力升级任务书（2026-12-04）

> 目标：借鉴 `anomalyco/browse` 在真实日常浏览器上的抗干扰与人机协作实践，为 `rotom` Browser Relay 增量落地 7 项能力，同时严格守住 `rotom` 既有的安全、租约、诚实完成与不可重放合同。

## 1. 必读前提与硬边界

动手前先读完：
- 根 `CLAUDE.md`
- `docs/agent/contracts/browser.md`
- `docs/agent/change-checklists.md`
- `docs/agent/verification.md`

严守以下边界：
1. **不做**：不改 Pi fork；不引入静默自动更新；不引入 QuickJS `execute` 沙盒。
2. **不削弱既有合同**：保持 observation-bound、子 Agent capability lease、写前 origin 复核、`unknown` 不重放、intent/terminal 审计，以及 `snapshot` / `read_full` 的 `contentCoverage=scroll-end` 与 `contentComplete` 诚实标记。
3. **权限最小化**：不新增 `scripting` 等高危扩展权限；人工介入卡片与示范录制均复用 `chrome.debugger` 的 `Page.createIsolatedWorld` 隔离世界。
4. **打包与资源合同同步**：新增任何文件须同步登记到 `rotom/package.json`（`files`）、`rotom/runtime/product-config.mjs`、`rotom/scripts/pack-chrome-extension.mjs`（如在 `chrome-extension/` 下），确保 `module-packaging.test.mjs` 与 `pack-chrome-extension.test.mjs` 通过。
5. **协议与文档同步**：递增 `protocolRevision`、补充 `capabilities`、更新 `chrome-extension/manifest.json` 版本，并同步更新 `docs/agent/contracts/browser.md`。
6. **诚实证据**：不把代码级 L1 测试写成真实 Chrome L2/L3 已通过；不自动重装或重载用户 Chrome 扩展。

---

## 2. 分阶段执行（严格按 M1 → M2 → M3 顺序，每个里程碑独立验证并通过后单独 commit）

### Milestone 1：核心可靠性与静默抗干扰

1. **`targetRef` 遮挡检测（hit-test）**
   - 覆盖 `click`、`dblclick`、`right_click`、`hover`、`type`（含 batch 对应步骤）。
   - 派发前检查目标可见、未禁用、位置稳定，并沿 frame 链执行 hit-test；遇短暂遮挡（如渐隐 toast）有界重试最多 3 次；仍被遮挡时拒绝派发（干净拒绝，不进入 `unknown`），明确返回遮挡元素的角色/标签/摘要与坐标。
   - 为 `browser_interact` 增加可选参数 `force?: boolean`（默认 `false`），仅显式传 `force: true` 时跳过遮挡检测。

2. **延迟 `Runtime.enable` 与无痕主世界 `evaluate`**
   - 取消 `open` / `attach` 时默认调用 `Runtime.enable` 与 `Log.enable`，改为首次调用 `console` 时按需开启（并在 `captureSince` 诚实反映开启起点；关闭/分离时清理）。
   - 改造 `browser_devtools` 的 `evaluate`（`world: "main"`）：不依赖 `Runtime.enable`，改为 `Page.createIsolatedWorld`（随机 `worldName`）→ 取 `document` → `DOM.describeNode` → `DOM.resolveNode` → `Runtime.callFunctionOn(..., generatePreview: false)` → `Runtime.releaseObject`。
   - 同步更新 `docs/agent/contracts/browser.md` 中 `console` 捕获时机说明与既有单测断言（改写为新合同，不得删测或弱化断言）。

3. **Bot Challenge 分级探测**
   - 新增独立纯模块（如 `chrome-extension/challenge-detect.js`），在 `open`、`navigate` 及引发文档变更的交互后做有界只读探测（短页文本阈值防误报正常文章）。
   - 区分三类结果并结构化返回给模型：
     - `non-interactive`（自动跳转 JS 盾）：在有界窗口内（可配环境变量，默认 ≤15s，不超 operation deadline）轮询等待其自清；清掉则回报 `status: "cleared"` 与最终 URL/title。
     - `interactive`（Turnstile / reCAPTCHA / hCaptcha / PerimeterX / DataDome / AWS WAF 等）：立即停止并建议转人工介入（禁止自动破解验证码）。
     - `block`（Cloudflare / Akamai / Imperva 硬封禁）：明确回报 `status: "blocked"` 并提示禁止重试。

4. **第三方扩展浮层（1Password / Bitwarden / LastPass）致 detach 按需自愈**
   - 当 debugger 命令失败且匹配外国扩展拦截特征（如 `Cannot access a chrome-extension:// URL` 或紧随的 `Detached while handling command`）时，仅在此次失败后按需在隔离世界移除已知密码管理器注入的 `chrome-extension://` iframe / Bitwarden manual popover host，并对原标签原地 `re-attach` 一次（严格遵守“只对原标签 recover 一次、已派发写操作不重放”合同）。正常页面绝不碰 DOM。

---

### Milestone 2：统一动作后果、弹窗归属、类人输入与快照增强

5. **统一 Action Aftermath + 弹窗自动归属**
   - 为交互动作（单步与 batch 每步）补充结构化 `aftermath`：`navigated`、`from`、`redirects`、`httpStatus`（可得时）、浏览器错误页告警、`dialog`、`crashed`、`challenge`、`newTabs`。
   - 当 Agent 标签触发新弹窗（`window.open` / `target=_blank`）时：
     - **主 Agent**：自动将该弹窗纳入同一 Agent 的标签组与 session，在 `newTabs` 返回已分配的 `tabName` 与 `url`（受既有 tab 配额约束，超额明确报错且不静默丢弃）。
     - **子 Agent**：按 `lease` 校验弹窗 origin；允许则归属，越权或缺失 lease 绝不附权，仅在 `newTabs` 标注 `needs-approval` + `origin`。
   - 保留既有 `discover` / `claim` 路径兼容。

6. **可选类人输入运动学（默认关闭，opt-in）**
   - 在 `pointer-events.js`（或独立模块 `human-input.js`）实现可选类人输入：三次贝塞尔曲线轨迹 + minimum-jerk 速度分布 + 整数 CSS 像素取整 + 轻微偏心落点 + 按下保持 60–140ms + 打字间隔抖动 + 缓动滚轮。
   - **默认关闭**（不拖慢常规任务与 `bench.mjs`），仅在 `ROTOM_BROWSER_HUMAN_INPUT=1` 或显式传 `humanInput: true` 时启用；坐标点击仍须先通过原 hit-test 校验。

7. **Snapshot 语义缩域与增量增强**
   - 为 `snapshot_visible` 增加可选参数：
     - `scope?: "auto" | "full"`（默认保留向后兼容或按文档明确约定）：`auto` 在页面存在唯一 `<main>` / `[role="main"]` 时优先缩域并明确报告省略了哪些外围区域（如 nav/header/footer），`contentComplete` 始终诚实标 `false`。
     - `diff?: boolean`：相对同一 tab 同一 `documentGeneration` 上一次 `snapshot_visible`，输出交互树增删改增量（保留现有 `omittedUnchangedTextNodes` 逻辑，导航/恢复/关闭时清空基线）。
     - `context?: number`：配合现有 `text` / `role` 查询返回命中节点前后邻近上下文节点。
   - 绝不破坏 `snapshot` / `read_full` 的全文覆盖语义与 `contentCoverage=scroll-end` 合同。

---

### Milestone 3：人机协作——人工介入卡片、工具栏状态与演示录制

8. **人工介入暂停（Human Intervention）**
   - 保留现有 `handoff`（归还 claimed 用户标签）语义不变；新增独立操作（如 `request_human` / `human_wait`）。
   - 在目标标签页用 `chrome.debugger` 隔离世界 + `closed` Shadow DOM + 纯 DOM API（抗严格 CSP / Trusted Types）渲染右下角卡片，展示原因、当前站点 origin 与 **Continue / Cancel** 按钮。
   - 防网页伪造点击：校验 `event.isTrusted === true`、500ms 延迟武装、`MutationObserver` 防篡改、`elementFromPoint` 校验，以及不透明度/变换/遮挡（`:modal` / `:popover-open`）校验。
   - **锁与非阻塞要求**：等待人工点击期间**绝不持有 session 写锁**，不阻塞同 session 其他标签读写；支持超时或取消清理，页面跳转/刷新后在 deadline 内自动补挂。

9. **工具栏 Badge 与一键借出/收回**
   - 工具栏图标展示清晰 Badge：`ON`（已借出/受控）、`RUN`（执行中）、`WAIT`（等待人工介入）。
   - 点击工具栏图标：未连 native host 时仍触发连接；已连接时，在普通网页标签支持一键借出给当前活跃主 session 或一键收回（执行中点击立即收回并中止挂起等待；`chrome://` 与 Chrome Web Store 等内部页拒绝借出）。

10. **操作示范录制（`demonstrate`）**
    - 新增可选操作（放在 `browser_devtools` 或 `browser_inspect`，保持工具面紧凑）：配合人工介入卡片，在隔离世界监听当前标签（含子 frame）的点击、输入、勾选、下拉选择与导航，合并连续输入并输出结构化步骤列表（含可复用的 role/name/selector 描述）。
    - **脱敏强制要求**：`type="password"` 及一次性验证码字段（OTP / 2FA / PIN）只记录 `{ redacted: true }`，绝不记录明文值；结束或取消时彻底移除监听器。

---

## 3. 验证与交付门禁（每个 Milestone 均须执行）

1. 新增 colocate 单元测试（覆盖正常路径、边界条件、错误/拒绝路径、子 Agent lease 限制与旧错误反例），运行：
   - 全部受影响的 `rotom/extensions/browser/*.test.{ts,mjs}`（`--test-concurrency=1`）
   - `rotom/scripts/pack-chrome-extension.test.mjs`
   - `rotom/bin/check-personal`
   - `npm --prefix rotom/evals run check:quality && npm --prefix rotom/evals run typecheck`
   - `git diff --check`
2. 每个 Milestone 提交前：
   - 按 `.githooks/commit-msg` 要求在 commit message 末尾带 `Ledger: L-YYYY-MM-DD-<slug>`（并在 `rotom/evals/loop/ledger/` 补记录）或 `Ledger: none — <具体理由>`。
   - 跑 `python3 scripts/audit-public.py --root . --history-range <base>..<head>`。
3. 交付汇报须如实区分：
   - 已实现范围与 L1 测试结果（精确命令与通过数）；
   - 未验证项（明确标注真实 Chrome L2/L3 需用户手动在 `chrome://extensions` 重载扩展后验收；涉及性能时须同机跑 `bench.mjs` 对照 P50/P95）；
   - 每个 Milestone 的 commit hash 与推送状态（如无需自动保留本任务书文件，可按用户指示清理或纳入 `docs/agent/`）。
