# Pi 1.9.0 对齐

## 范围与来源

- fork：`1.9.0-rotom.1`；产品版本不变，不是 npm 发布或本机安装切换。
- 三方合并 base：上游 `v1.8.0` / `867444aa64f64a5dd69efe74a620530fa5fd37ea`（即 1.8.0-rotom.1 记录的 revision）。
- 目标：上游 `v1.9.0` / `1a6ac0bd5f435e21e35f1f9314ac24765664820d`（2026-12-09 发布）。
- 除去不导入的目录与文件后，上游改了 415 个文件（新增 90、修改 321、删除 2、改名 2），fork 相对 1.8.0 改过 163 个；两边都改的有 23 个：17 个自动合并，6 个文件 10 处冲突。此计数是文件级三方合并结果，不是逐行安全审计。
- 模型目录来自官方 `@earendil-works/pi-ai@1.9.0` 的数据文件，从 `registry.npmjs.org` 下载后核对 SHA-512 SRI 与 SHA-1，再更新 `FORK.json` 的逐文件摘要。新增 `google-ai-ultra.json`（共 45 个文件），原有 44 个中 23 个内容有变。
- 运行时仍是八包，外部运行时依赖没有变化；runtime lock 仍为 124 个包，只有八个 fork 归档的版本与 integrity 改变。

## 不导入的上游内容

与 1.8.0 相同：`apps/`（本次上游新增的 `apps/p4*` 也在其中）、`.github/`、`.pi/`、`.husky/`、`AGENTS.md`、`.npmrc` 及 chord 的两份存储夹具。上游新增了维护文件 `.github/workflows/p4-mac.yml`，已登记到 `FORK.json` 的省略清单。

## 上游主要变化

- **Google AI Ultra 订阅登录**：`/login google-ai-ultra`，按该计划的月度额度使用 Gemini 4 Hydrogen/Neon/Carbon 与 Gemini 3.5 Flash-Lite；额度用尽或计划不含该模型的 429 不再重试。
- **Codemode 重做发现方式**：脚本用 `api()` 查询命名空间、工具（任意拼写）或做搜索；脚本能调用的工具与命名空间移到 system prompt 的 `codemode` 分区，已连接的 MCP server 也列在那里而不是 `mcp_servers`。`codemode` 描述缩短到约三分之一且每个会话相同；`codemode.inlineBudget` 默认从 3000 改为 0。`codemode.mode` 为 `on` 时，结果是文本的工具（`edit`、`write`、`grep` 等）不再在描述末尾附 “resolves to a string”。
- **Codemode 名称解析**：大小写或标点不同但只对应一个工具的写法（`tools.Bash`、`tools.MCP__Docs__search`）直接调用该工具；`tools.a.b.c` / `tools.a__b.c` 按命名空间解析为 `tools.a__b__c`，直接调用命名空间会报错说明应调用其中的工具。
- **模型 `label` 与 `rank`**：`/model`、`/scoped-models` 显示并搜索 `label`，同等匹配时按 `rank` 排序；llama.cpp 模型标 `preset`、`models-dir`、`hf cache`，已加载的排在最前。
- `pi.getAllTools()` 报告每个工具的 `outputSchema`。
- 修复：参数名被 provider 拒绝的 `direct` MCP 工具不再让每个请求失败（改从 codemode 调用）；无效的 `keybindings.json` 启动时告警并回退默认值；stdio MCP server 自行退出后其包装/辅助进程不再残留；MCP OAuth 回调收到非 URL 请求目标时回 400；`searchTools` 不再因命名空间描述让同一命名空间的所有工具都命中；只配置 `LLAMA_BASE_URL` 时 llama.cpp 模型列表不再为空；`pi update` 不再为只用于过滤全局包的 `autoload: false` 项目条目安装一份项目副本。

## 与上游不同之处

- `cacheWarming` 与 Anthropic message threads 两处默认值、`pi.appendUsage` 两种写法并存，沿用 [1.5.2](pi-1.5-migration.md#与上游不同的两处默认值) 与 [1.8.0](pi-1.8-migration.md#与上游不同之处) 的处理，本次上游没有改动相关代码。
- **Codemode direct-only 拒绝先于上游新加的回退**。上游 1.9 的 `guard()` 新增两条回退：按命名空间解析、以及大小写/标点不同但唯一对应的成员直接返回该成员。rotom 的 direct-only 检查（`model-only` 等脚本不能调用、但已声明给模型的工具，读取时报 “cannot be called from a script”）放在这两条回退之前，并且也按规范化名称匹配，所以 `tools.BrowserInspect` 这样的新拼写同样被拒绝，不会落到 “does not exist”。`sandbox.test.ts` 的 direct-only 用例补了这一断言，上游新增的两个用例原样保留。
- **rotom 的 codemode 指引改写**。1.8 时 rotom 加的指引说“脚本只能调用 codemode 描述中列出的、或描述带 `Codemode:` 行的工具”。1.9 起可调用工具改列在 `codemode` 分区，且结果为文本的已声明工具不再带 `Codemode:` 行，原句会让模型以为 `read`、`bash` 等不能在脚本里调用。改为：“Scripts cannot call every tool you are offered: reading one they cannot call fails with an error that names it. Call such a tool directly, never from a script.” 代价是模型不能事先知道哪些已声明工具不可调用，只能在读取时得到报错；读取在任何工具调用之前就失败，最多浪费一次 codemode 调用。这一改动对真实模型行为的影响未评估。
- **模型列表保持名称优先**。rotom 的 `/model` 与 `/scoped-models` 行仍是 “名称 · ID [provider]”，并加上上游的 `· label`；上游改回 “ID (名称)” 的写法与 `getDistinctModelName` 不采用。上游的 `rank` 排序与 `label` 搜索照常生效。
- **`retry-patterns.ts`**：rotom 已把错误分类表拆到 `ai/src/utils/retry-patterns.ts`；上游加在 `retry.ts` 里的三条 Google AI Ultra 不可重试模式按原位置与注释并入。
- **入口图预算**：上游 1.9 给 `packages/durable` 的 `./images/fit` 新设 100 个文件的预算，它经由 pi-ai 的 `retry.ts` 也会到达 rotom 拆出的 `retry-patterns.ts`，正好 101。`scripts/check-entry-graphs.mjs` 中这一项改为 101 并写明原因；durable 不是运行时包。

## 冲突的解决方式

| 文件 | 处理 |
|---|---|
| `ai/src/utils/retry.ts` | 保留 rotom 从 `retry-patterns.ts` 的导入；上游新增的三条模式移入 `retry-patterns.ts`，并核对上游 `retry.ts` 中的全部 84 条模式在 `retry-patterns.ts` 中都存在。 |
| `codemode/src/runtime/prelude-source.ts`（3 处） | `guard(target, label, names, hint, fallback, apply, directOnly)`：采用上游的命名空间与大小写回退，direct-only 检查放在其前，见上一节。 |
| `codemode/test/sandbox.test.ts` | 两边用例都保留，direct-only 用例增加新拼写的断言。 |
| `coding-agent/src/extensions/codemode/index.ts` | 采用上游的 `getMode`、`getListedTools` 与 `codemode` 分区；保留 rotom 的 `getActiveToolNames`；上游已从工具选项中移除 `getInlineBudget`（预算改在分区里使用），随之去掉。 |
| `modes/interactive/components/model-selector.ts`、`scoped-models-selector.ts`（各 2 处） | 名称优先的 rotom 行加上上游的 `label`；导入上游的 `getModelSearchPenalty`。 |

## 工具面 footprint

默认（按需加载）工具面只有 `codemode` 一个工具变化：原始 schema 1,597 → 1,379 bytes（上游缩短描述），guideline 305 → 300 bytes（上一节改写的 rotom 指引）；规范化 schema 合计 −187、guideline −5，工具数仍为 29。这是同一容器内分别用 1.8.0 与 1.9.0 runtime 跑 `report-context-footprint.mjs` 的差值，是静态 bytes，不是 provider token、成本或延迟收益。`report-context-footprint.mjs` 中三份合同按此差值更新：默认面 33,956 / 13,102；`ROTOM_DEFERRED_TOOLS=0` 完整面 50,604 / 15,018（同样实测出 −187 / −5）；scoped 完整面 49,828 / 15,653（本地无法测量，沿用完整面的差值，与此前做法相同）。system prompt 字节 16,848 → 16,719，随路径长度变化，不在门禁内。

## 验证与边界

环境：Linux x64 云端容器，Node 24.22.3 / npm 11.19.1。只使用本地 fixtures、faux provider 与隔离 HOME，没有发起真实模型调用。例外：第一次在 root 下直接跑 pi-ai 定向测试时，容器环境里存在 AWS 凭据变量，`bedrock-thinking-payload` 的 E2E 用例因此被启用并向 Bedrock 发出一次请求，被拒（`UnrecognizedClientException`，token 无效），没有得到模型输出；之后所有测试都用 `env -i` 清空环境运行。`build:pi` 以 `nobody` 用户在工作树副本里执行，产物再拷回；拷回后在原树上 `check:pi` 通过。

| 检查 | 结果 |
|---|---|
| `npm run build:pi`（`nobody`，隔离 HOME/cache） | 通过；锁定安装 + 上游 offline build，8 批定向回归 1244 通过 / 3 跳过 / 0 失败 |
| `npm run check:pi` | 通过；源码与构建器摘要匹配，八个归档、runtime lock 与 product-config 同步 |
| 安装后的 runtime | `npm ci` 按锁安装；第三方按 vendor README 的参数安装；`rotom --version --verbose` 报 `Pi fork 1.9.0-rotom.1`；installed dist 中可找到 direct-only 的规范化名称检查、改写后的 codemode 指引、带 label 的名称优先模型行、`retry-patterns.js` 中的 Google AI Ultra 模式与 Qoder 模式、`launcherArgCount`、`getCustomSessionDir`、`supportsMessageThreads` |
| fork 各运行时包的全量 suite（root，`env -i`） | agent 101、mcp 204、telemetry 52、codemode 304 全部通过；schema 8744 通过 / 9 预期失败 / 2 跳过；tui 以 `npm test` 退出码 0；ai 2167 通过 / 901 跳过 / 1 失败；coding-agent 3478 通过 / 53 跳过 / 6 失败。ai 的失败与 1.8 相同（`anthropic-message-threads` 按上游默认开启 threads 断言，与 rotom 的 opt-in 默认值冲突）。coding-agent 中 5 项靠 `chmod` 制造不可写/不可读文件，root 不受权限限制而失败，其中 `tools.test.ts` 的两项在 `nobody` 下的 `build:pi` 批次里通过；另 1 项是需要访问 OpenRouter 的 `model-catalog-protocol`，离线失败，合并前就存在 |
| fork 根 `tsc --noEmit` | 20 个错误，与合并前完全相同，全部在 rotom 自有测试文件 |
| fork 的 `check:pinned-deps`、`check:runtime-deps`、`check:ts-imports`、`check:entry-graphs` | 通过（入口图预算调整见上文） |
| `rotom/bin/check-personal` | Node 测试段 749 项：745 通过 / 3 跳过 / 1 失败。失败的是 `update-helper.test.mjs` 的 “helper setup is macOS-only”，在未修改的 HEAD 上于 Linux 同样失败（该测试 2026-12-07 加入，晚于 1.8 的验证），不在本次范围。因脚本在这一步退出，后续各段单独执行：Provider 离线矩阵 9 项 PASS；Goal 99/99；Background 14/14；默认工具面 footprint 在更新合同后 deterministic gate PASS。容器另需补装 `sqlite3`、`fd` 以及 `packages/rotom-subagents`、`packages/rotom-pi` 的开发依赖，补齐后相应测试通过 |
| `ROTOM_DEFERRED_TOOLS=0` 完整工具面 footprint | 规范化 schema 50,889 / guideline 15,018，比更新后的合同多 285 schema bytes，gate 为 REGRESSION。未修改的 HEAD（1.8 runtime）同样多 285（51,076 对合同 50,791），是既有漂移，本次没有处理也没有并入合同 |
| `verify-pi-runtime.test.mjs`、`npm run test:distribution`、`context-footprint.test.mjs` | 41/41、39/39、12/12 |
| `python3 scripts/audit-public.py --root .` | PASS；13,974 个文件，0 findings。新增 1 行上游公开内容：`evals/lab/catalog/twilio.json` 中 iso.org 货币代码标准页的 URL，路径片段被识别为 home 目录。与 `v1.9.0` 同路径逐字节核对后，按精确路径 + 行 SHA-256 写入 `scripts/pi-public-examples.json` |
| 审计器回归 `test_audit*.py` | 21/21 |

未做：真实 Provider/付费调用（含 Google AI Ultra 登录与额度）、真实 Chrome、桌面 TUI 验收（名称优先模型行加 label 只有组件测试）、macOS 上的构建与测试、codemode 指引改写对真实模型行为的影响、`npm run pack:release`、`npm publish`、替换存活安装。

## 1.9.1（`1.9.1-rotom.1`）

- 三方合并 base：`v1.9.0`；目标：上游 `v1.9.1` / `85d8aa1104042064da11f68c1f77cbd931dbb769`（2026-12-10 发布）。除去不导入的内容，上游改了 106 个文件；两边都改的 11 个中 10 个自动合并，1 个文件 1 处冲突。上游只修改了已省略的 `.github/workflows/p4-mac.yml`、`.pi/skills/release.md` 与 `AGENTS.md`，省略清单不变。
- 模型目录换成官方 `@earendil-works/pi-ai@1.9.1` 的数据文件（核对 SHA-512 SRI 与 SHA-1；45 个文件名不变，12 个内容有变，含 Radius 默认模型改为 `deepseek-v4.1-flash`、退役 `balanced` 虚拟模型）。运行时外部依赖不变，runtime lock 只有八个 fork 归档变化。
- 上游变化：system prompt 新增 `model` 分区，写明本次请求发往的模型并随切换更新；加入 Radius 会员；导出会话头部的 token/费用统计与 `/session` 一致；修复长对话的宽度计算与流式 Markdown 每帧重复解析；修复 stdio MCP server 的启动器退出后关闭时挂起，以及 Windows 上经包装启动的 MCP server 残留；`pi update` 保留 Bun 的 shebang。
- **冲突与不同之处**：`interactive-mode.ts` 启动完成处，rotom 的 `time("interactive.ready")` 与上游新增的“首次启动自动播放一次 Pi → Radius 全屏 logo 动画并提示 Radius 登录”相撞。rotom 的界面品牌是 rotom，所以保留计时点、不自动播放；上游的 `/radius` 命令和动画代码原样保留，用户手动输入时仍会播放。`radiusIntroShown` 设置项保留但 rotom 不会写入它。
- footprint：默认工具面与完整工具面的工具元数据与 1.9.0 完全相同（33,956 / 13,102；50,889 / 15,018），合同不变；完整面相对合同的 +285 仍是 1.9.0 时记录的既有漂移。system prompt 字节 16,719 → 16,812，来自新的 `model` 分区，不在门禁内。

验证（同一 Linux 容器，Node 24.22.3 / npm 11.19.1，`env -i`，无真实模型调用）：

| 检查 | 结果 |
|---|---|
| `npm run build:pi`（`nobody`） | 通过；8 批定向回归 1244 通过 / 3 跳过 / 0 失败 |
| `check:pi`、`test:distribution`、`verify-pi-runtime` + `context-footprint` 测试 | 通过、39/39、53/53 |
| 安装后的 runtime | `rotom --version --verbose` 报 `Pi fork 1.9.1-rotom.1`；installed dist 中可找到不自动播放 Radius 动画的分支与 1.9.0 时的 rotom 改动 |
| fork 全量 suite | agent 101、mcp 206、telemetry 52、codemode 304 全过；schema 8744 / 9 预期失败 / 2 跳过；tui 退出码 0；ai 2167 通过 / 1 失败、coding-agent 3494 通过 / 6 失败，失败项与 1.9.0 完全相同（threads 默认值、root 下的 chmod 用例、离线 OpenRouter） |
| fork 根 `tsc --noEmit` 与 `check:*` | 20 个既有错误不变；pinned/runtime deps、ts-imports、entry-graphs 通过 |
| `check-personal` | Node 测试段 745 通过 / 3 跳过 / 1 失败（既有的 macOS-only helper 用例）；Provider 离线矩阵 PASS、Goal 99/99、Background 14/14、默认工具面 deterministic gate PASS |
| `audit-public.py --root .` | PASS；14,002 个文件，0 findings |

未做：真实 Provider（含 Radius）、真实 TUI（包括长对话重绘的速度）、macOS、Windows MCP、`pack:release`、npm 发布。
