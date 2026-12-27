# npm 正式发布顺序

> 本文最初原样搬自根 `CLAUDE.md` 第 1 节“npm 正式发布顺序”，后续在此维护，与 CLAUDE.md 具有同等约束力；改动本领域之前必须读完本文。文中出现的“本文件”指根 CLAUDE.md 连同本文。文中的具体版本号可能落后，以 `rotom/runtime/product-config.mjs` 与 `rotom/runtime/pi/fork-build.json` 为准。

npm publish 是不可逆外部写入。只有用户明确授权精确 version 与 dist-tag 后才执行；缺少任一项就停下询问，不从“准备发布”推断写入授权。

## 稳定版首选 GitHub Actions

对于已公开且是 latest 的版本，运行 `node scripts/npm-release.mjs rehearse VERSION latest` 检查托管环境。它安装公开版，再用当前提交的同版本临时包覆盖并核对文件。它没有发布和写仓库权限，不上传候选，结果不能用于发布。此检查不代替新版本的跨版本升级验收。

下面第 1、2 步同样适用。冻结后，从该提交的干净工作区执行。以下命令里的 VERSION 和 TAG 用已授权的实际值替换。脚本用本机 gh 身份触发工作流，npm 身份只在 GitHub 托管的发布任务里通过 OIDC 获取。普通 push、PR 和 Git 标签不触发发布。

- 一次配置。先将 [npm-release.yml](../../../.github/workflows/npm-release.yml) 合入公开 main。GitHub 环境 `npm-production` 只允许 main 分支，禁止管理员绕过。用户在 npm 包设置的 Trusted Publisher 选择 GitHub Actions，填写 `bingjiang0611`、`rotom`、`npm-release.yml`、`npm-production`，允许直接 publish。无需单独管理 dist-tag 的权限，无需 npm token。只在用户确认绑定后使用发布入口。
- 一次发版。执行 `node scripts/npm-release.mjs publish VERSION TAG`。入口先分发 prepare，再用该次返回的精确 run ID 分发 publish。只接受稳定三段版本，且新版本须高于当前 latest。标签用小写字母开头，可含数字、下划线和短横线。保护工作流文件和发布脚本，变更后先单独演练。
- 分段执行。准备尚未发布的候选用 `node scripts/npm-release.mjs prepare VERSION TAG`。这一步无 OIDC 或写仓库权限。已有成功候选时用 `node scripts/npm-release.mjs publish VERSION TAG PREPARE_RUN_ID`，不可重新构建。工作流只接受维护者本人从 main 发起的首次手工运行，校验公开 SHA、来源工作流、验收结论、版本、标签、构建印记与包摘要。候选在 Actions 中保留 14 天。进入正式发布前先确保 main 未移动。
- 构建与验收。prepare 在 macOS 独立 clone 完成第 3、4 步。历史对象以 0.5.4 审计基线分两组，每组使用现有审计器和原上限，合计覆盖此 clone 的全部 refs。打包器另审计当前树和实际 tgz。安装后的维护测试仅补齐缺少的受控文件。只有 publish 任务获得 `id-token: write`，该任务不安装产品依赖，不执行包脚本。
- 核验与恢复。publish 提交一次。仅 record 任务有写仓库权限，按第 7–9 步核验，成功才提交记录和注解标签并原子推送。CI 无登录态的 npm 审核页面，遇到可见性延迟会限时轮询。若提交结果不明，先只读核验，禁止重新发布、重跑工作流或另起手工发布。同一 SHA 已有生产部署时拒绝再次提交。仍在原 SHA 时用 `node scripts/npm-release.mjs verify VERSION TAG PREPARE_RUN_ID` 继续核验和补记录，不会调用 publish。主线已移动或候选已过期时，先人工核对冻结证据和 registry，避免覆盖后续提交。任何本机安装都须另行授权。

## 共用发布顺序和手工回退

第 5、6、10 步中涉及临时认证和前台发布的要求仅适用于手工路径。OIDC 未配置或失败时，须先排除已提交或审核中的发布，经维护者明确选择后才转手工路径。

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
