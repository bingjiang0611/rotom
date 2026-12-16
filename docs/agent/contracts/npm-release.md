# npm 正式发布顺序

> 本文最初原样搬自根 `CLAUDE.md` 第 1 节“npm 正式发布顺序”，后续在此维护，与 CLAUDE.md 具有同等约束力；改动本领域之前必须读完本文。文中出现的“本文件”指根 CLAUDE.md 连同本文。文中的具体版本号可能落后，以 `rotom/runtime/product-config.mjs` 与 `rotom/runtime/pi/fork-build.json` 为准。

npm publish 是不可逆外部写入。只有用户明确授权精确 version 与 dist-tag 后才执行；缺少任一项就停下询问，不从“准备发布”推断写入授权。

1. **先收口产品改动。** 功能、修复和非发布记录文档先各自验证并同步公开 `main`；进入发布后不再混入其他改动。从最新公开 `origin/main` 建独立干净 clone，使用 GitHub noreply identity，并用 Git 命令读取 commit SHA，禁止手填。确认远端没有不兼容移动、工作区干净、目标 npm version 尚不存在。
   - 若改了内化组件，先验证并重新打包组件，再更新 `rotom/extensions/third-party/` 下的 vendor 归档、`package.json` 和锁文件，核对 `rotom/runtime/product-config.mjs` 中的版本与 integrity。仅合入 `packages/rotom-subagents/` 源码仍可能打出旧的 `pi-subagents`。
2. **单独提交发布元数据并冻结。** 一次确定 package version、预期 dist-tag、`publishConfig.access=public`、`UNLICENSED` 与发行说明；更新 `rotom/package.json` 和相关文档，先将元数据提交快进推送或通过 PR 合入公开 `main`，回读合入后的 SHA，以该 commit 作为唯一构建源。Pi 源码或构建器变化时在此之前完成 `build:pi` / `check:pi`。
3. **只接受一个最终产物。** 在公开 clone 中仅对冻结 commit 成功执行一次 `npm --prefix rotom run pack:release -- /absolute/output-dir`（从仓库根执行）；只继承标准代理路由变量，不读用户全局 npmrc，不并发重度任务，不循环 pack。任何会改变 package 内容的后续修改都会使 tgz 失效，必须回到第 1 步重新冻结和构建。
4. **围绕实际 tgz 验证。** 记录文件数、压缩/解包大小、SHA-256 与 SRI；审计实际 tgz，并按 [verification.md](../verification.md) 在隔离 HOME/prefix、PATH 无全局 Pi 的环境完成安装、`rotom --version`、default/full smoke、`check-personal`、升级与卸载检查。不得用源码目录测试、dry-run 或旧 artifact 替代最终 tgz。
   - 用 Node 24+ 在空 prefix 验证新装。另建一个 prefix，先装旧版，再原地升级到候选版，验完卸载。新装和升级后都从实际安装目录核对 `build-info.json` 的 `commit` 与冻结 SHA 一致、`dirty=false`，逐个比对 tgz 内 `package/` 下的文件（含内置依赖），记录总数、缺失数和内容不一致数，后两项应为零。
   - `check-personal` 需要未随包分发的维护文件时，从冻结 SHA 补到隔离测试环境，保留已安装的产品与 Pi。PTY 卡在下载时先查隔离 PATH 中的 `fd`，缺 `jiti` 时查子组件测试依赖与锁文件。仅修复环境后复用原 tgz 重跑失败项，记录初次失败和复验结果。
5. **npm 认证只交给用户的前台终端。** 已配置 GitHub Actions Trusted Publishing 时优先使用 OIDC；否则 Agent 不运行 `npm login`、不启动 Terminal/浏览器、不代填账号，也不接触密码、OTP、恢复码或短时 token。Agent 先用 `node scripts/npm-release-handoff.mjs commands <absolute-tgz> <tag>` 生成分阶段精确命令，向用户逐段贴出，不要整段执行。按下方安装方式选择或跳过 helper 第 5 步；用户在自己的前台终端执行 login、`npm whoami` 与网页确认并回报结果，Agent 独立只用 registry 查询核对公开状态。确认 `npm whoami` 返回目标包的发布账号，再交接发布命令。
6. **发布命令由用户执行一次。** Agent 再次确认公开 commit、目标 version 空缺、预期 dist-tag、固定 tgz 的 SHA-256/SRI 与授权一致，然后贴出 `npm publish <tgz> --ignore-scripts --access public --tag <tag> --registry=https://registry.npmjs.org`，不得自行执行。若出现 `EOTP`，用户只处理 npm 在该前台命令中显示的官方 challenge；Agent 先查 registry，不根据错误文本盲目要求重发。发布后立即执行 `node scripts/npm-release-handoff.mjs verify <absolute-tgz> <tag>` 只读核验。
7. **区分 submitted、reviewing 与 verified。** HTTP 202、CLI exit 0 或“being processed”只表示 npm 已接收，不表示已公开。目标 version 在 registry 尚不可见时，若 Browser Relay 可用，先只读检查 npm 官方 package 的 Versions 页；页面明确显示该 version 为 `Validating` 或 “Automated review hasn't finished” 时，立即告知用户“npm 正在自动审核，审核完成前版本不可用”，将状态记为 `reviewing` 并暂停当前发布流程。审核期间绝不重复 publish，也不更新本机安装、不写正式发布记录、不创建 release tag；用户后续要求继续时先只读复核页面与 registry。无法证明处于审核中时，才每 30–60 秒只读查询精确 version 与 dist-tag，最多 30 分钟；到时仍不可见则标记 `unknown` 并交接。
8. **用 registry 证明结果。** 只有精确 version、预期 dist-tag、integrity、shasum 与 tarball URL 同时出现，下载 tarball 的摘要及字节与最终 tgz 一致，且 helper 返回 `verified=true`，才算 npm 发布完成。需要更新本机时，再按下方步骤单独切换。
9. **记录并核对 Git。** 记录构建源 SHA、验证结果和产物摘要，创建指向发布记录提交的注解 `v<version>` tag。允许直推时将记录提交和 tag 原子快进推送。需走 PR 时保留发布记录提交，按仓库流程合入。两种路径都要回读远端 `refs/tags/v<version>^{}` 并确认它指向的记录提交已进入公开 `main`。随后同步本地 tracked tree。构建源 SHA、记录提交与合并提交可不同，分别核对。
10. **清理。** 使用临时 npm 认证时，向用户贴出 helper 第 6 步，在原前台终端 logout 并确认 `npm whoami` 因未认证失败。网络错误不能证明已退出。由用户核对并删除本次临时认证目录。保留脱敏验收记录后，Agent 再清理本次创建的 clone、staging 和临时 tgz。

## 本机切换与验收

先确认目标机器和安装方式。默认由用户在前台执行切换，Agent 只读回验。仅当用户看过含真实路径的完整切换命令并明确委托后，Agent 才可代为执行该次切换。发布授权不含安装或重启会话。

- **选择入口。** 在实际使用的 shell 中检查 `command -v node`、`node -v`、`command -v npm`、`command -v rotom` 和现有链接目标。helper 第 5 步仅适用于 npm 全局安装，按提示先退出存活会话。已有分版本安装时跳过第 5 步，保留第 6 步清理。
- **分版本安装。** 从仓库根执行 `PATH="<目标 Node bin>:$PATH" bash scripts/install-release.sh "<已验证 tgz 的绝对路径>"`。脚本在 `~/.local/share/rotom/releases/<version>/` 安装，只切换该 Node bin 下的 `rotom` 链接。保留旧目录与活跃会话。目标目录已存在时先查版本、文件与占用，不直接用 `--force` 覆盖。
- **从新进程回验。** 重新解析命令和链接，执行 `rotom --version --verbose`，核对 Rotom、Pi、构建 SHA，再按第 4 步比对实际安装文件。分版本脚本安装在 `node_modules/rotom`，npm 全局安装在 `$(npm root -g)/@bingjiang0611/rotom`。若宿主的 PATH 与终端不同，另查宿主实际启动的入口。
- **按机器记录结果。** 参照 [0.5.3 验收记录](../npm-0.5.3-verification.json) 分列 registry、安装、旧会话处理和未验证项。空会话的 `ping`、`probeIdle`、`readTasks` 只证明离线 RPC 可用，真实模型和后台任务需单独验证。
