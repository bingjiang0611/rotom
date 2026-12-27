# Pi 1.12.0 对齐

以 [v1.10.0](https://github.com/earendil-works/pi/tree/23b38e60d3506a7fefc2b31db65e680f4d7a8350) 为共同基线，合入 [v1.12.0](https://github.com/earendil-works/pi/tree/145f6b3a1f9239e82e587ad60a17290227ae1b55)，覆盖 1.11.0。fork 版本为 `1.12.0-rotom.1`。Rotom 产品版本不变。

## 用户可见的变化

- `semver` 从 7.8.5 升到 7.8.6，修复 [GHSA-rfgr-cjwv-66j6](https://github.com/advisories/GHSA-rfgr-cjwv-66j6) 中的版本范围解析问题。`minimatch` 从 11.0.9 升到 11.0.13。
- Bash 从 `spawn()` 返回时计时。注册子进程和调用 `onSpawn` 花掉的时间计入超时时限。主进程退出后，后台进程仍占用输出管道时，超时提示包含主进程已运行的时间。
- `models.json` 可声明分类和图像模型。新增 Claude Opus 5.6、Sonnet 5.6 和 Gemini Helium。长提示词编辑和长会话重绘沿用上游优化。Markdown 文件链接可点击，`markdown.showLinkUrls` 可显示链接地址。
- `@` 补全直接插入路径。工具保留路径开头的 `@`。写入保留 Unicode 空格，读取和编辑先找原名，再按上游规则尝试其他拼写。调用方应直接传入文件名。

## 合并和维护

- 37 个文件两边都有改动，13 个有冲突。Rotom 拆出的 `bash-local-operations.ts`、`tool-call-execution.ts` 和 `retry-patterns.ts` 分别接入计时与 shell 缓存、缺失工具的自定义提示及严格模式输出失败重试。保留结构化错误码、批量读取、编辑预览和压缩逻辑。
- SoL-Pi `0.1.1-rotom.10` 使用 fork 导出的 `readCandidates` 和 `resolveToCwd`。编辑按所有候选路径排队。Pi 在写入前通过 `EditToolOptions.onResolvedPath` 报告实际目标，供 `then_run` 的变更检查使用。未命中原始拼写时也检查同一个文件。
- 保留 Qoder 的账号范围和缓存元数据，与上游 Radius 的 `source` 分开存储。交互页脚保留 Qoder 计量，其他模型支持上游账单标签。
- 官方 `@earendil-works/pi-ai@1.12.0` 归档已经核对 npm SHA-512 SRI 和 SHA-1。45 份模型目录文件与发行包逐字节一致，30 份有更新。维护目录仍排除上游应用、CI、指令和已省略的会话样本。
- `pi-env` 的代理和用户目录示例按上游文件逐字节核对，公开审计只登记路径及原始行摘要。提交大小例外只匹配本次合并的 Pi 暂存目录树。下次修改会恢复常规检查。

## 本次验证

macOS arm64，Node 24.18.0，npm 12.2.0。隔离构建的 9 批回归共 1,459 项通过、3 项跳过。TUI 全套 1,251 项通过、1 项跳过。运行时按锁文件安装后，八包均指向上述上游提交，coding-agent 实际解析到 `semver@7.8.6`。分发测试 39 项、运行时与扩展测试 99 项、离线工具场景 25 项全部通过。包含实际启动终端、带前导 `@` 的文件和 Unicode 空格回退后执行 `then_run`。

与 `367150fd` 比较，默认、完整、启用子代理进程组的完整工具面分别有 15、34、34 个工具。三个配置仅 Codemode 的工具说明增加 166 个 UTF-8 字节，解释脚本不能直接使用 Node 或浏览器 API。扣除文档路径差异后，工具定义分别从 25,007、51,964、51,188 字节变为 25,173、52,130、51,354 字节。调用参数和指引未变。这些数值不表示模型实际消耗。

## 复验

用 Node 24，在 PATH 中提供 `rg` 和 `fd`。在 `rotom/` 运行 `npm run build:pi` 和 `npm run check:pi`。构建器从根 Vitest 配置筛选 coding-agent 的共享和隔离测试，覆盖慢启动超时、Unicode 路径、后台压缩和 Codemode。构建后按锁文件安装两个运行时目录，执行 `npm run test:distribution` 和仓库根的 `node scripts/qa-tool-surface.mjs`。这些检查使用本地夹具，不测真实模型质量或终端性能。
