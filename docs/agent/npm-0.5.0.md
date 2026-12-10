# rotom 0.5.0 发布记录

`@bingjiang0611/rotom@0.5.0` 已发布到 npm `latest`。维护者在自己的前台终端执行发布；Agent 未执行 npm 登录或 publish。2026-12-10，handoff `verify` 确认公开 version、tag、integrity、shasum、tarball URL 与下载字节均匹配冻结产物（`verified=true`）。

- 变化与冻结合同：[0.5.0 发布说明](../releases/0.5.0.md)。
- 机器可读证据：[验证记录](npm-0.5.0-verification.json)。
- 构建源：`80867027753e9102787fd9e7c13d0ac2df6fe8ae`，`dirty=false`；从公开干净 clone 执行一次成功 `pack:release`。

## 产物

| 项 | 值 |
|---|---|
| tgz | `bingjiang0611-rotom-0.5.0.tgz` |
| 文件数 | 20,231 |
| 压缩 / 解包 | 36,911,911 / 160,285,126 bytes |
| SHA-256 | `97c48040eb43348b5db2cd23e39719dbb8094b47cd7cb0c67ca5bdf4b2eccfca` |
| shasum | `9dbad58704195cc8e53c8d72e4ca4cf7c44f060d` |
| integrity | `sha512-CMlfrNqJ5GkBXP0mLbODBbPGFHP++61TEmsREZ2LuqdE1tNU9epVmY/46I7YVZm+mHrTGsR9w291sAC5/RykVw==` |

## 验证

macOS arm64，Node 24.18.0 / npm 12.2.0。

| 检查 | 结果 |
|---|---|
| 冻结前 `check:pi` | 通过 |
| 冻结前 `test:distribution` | 39/39；维护树旧依赖导致的首次 2 项失败在重装锁定依赖后消失 |
| 实际 tgz 隐私审计 | PASS，0 findings；启发式扫描不保证不存在任意秘密或代码所有权问题 |
| 空 HOME/npmrc/prefix 安装 | `rotom 0.5.0`，20,231 文件，build-info 对应冻结源 |
| default runtime smoke | extensions 7，activeToolCount 29，deferred=true，lifecycleErrors 0，fauxProviderCalls 2 |
| full runtime smoke | extensions 7，activeToolCount 36，deferred=false，lifecycleErrors 0，realCreateAgentSessionBound=true |
| 升级与卸载 | registry 0.4.1 → 最终 tgz 0.5.0；卸载移除包与 bin |
| registry | handoff `verify`：公开元数据与下载字节完全匹配 |

Runtime smoke 在 tgz 解包的普通目录运行，不是 npm 安装树内执行 TypeScript。补入同一冻结源的 21 个未分发 runtime `.mjs` 与一个 subagent 测试依赖；未覆盖包内已有文件。首次 smoke 因该依赖放错目录而失败，移到 harness 的实际相对路径后 default/full 均通过。不能把这两项冒充 npm 安装树中的真实业务或真实 Provider 验收。

## 三机安装

用户明确授权更新三台机器。三台均从 0.4.2 切到 0.5.0，回读 Pi `1.9.0-rotom.1`、冻结源 commit 与 `dirty=false`。

| 机器 | 更新方式 | 结果 |
|---|---|---|
| mac1 | `install-release.sh <已验证 tgz>`，不使用 `--force` | 新建独立 0.5.0 目录，Node 24 bin 入口切到该目录；旧全局 0.4.2 安装保留 |
| mac2 | `rotom update --force` | 新建 0.5.0 目录，`~/.local/bin/rotom` 切换，旧 0.4.2 保留 |
| mac3 | `rotom update --force` | 同 mac2 |

三台的目标目录事先均不存在。安装后逐一读取最终 tgz 中每个普通文件的 SHA-256，再与各机安装目录比较：每台 20,231 个文件，缺失 0，内容差异 0。这个检查验证包内文件，不检查额外文件或机器上其他安装。

没有终止或热升级存活会话。旧会话继续用已加载的旧字节；新会话使用新版本。

## 未验证与保留项

- 未运行最终产物的 `check-personal` 或完整发版 gate，也未核对远端 CI。
- 未验收真实 Provider/付费调用、Google AI Ultra 登录与额度、真实 Chrome、桌面 TUI、手机、Linux 安装；未评估 codemode 指引改写对真实模型的影响。
- 上游 Pi 合并时的完整工具面 footprint 既有漂移及暂存文件大小门禁未获豁免，沿用[迁移记录](pi-1.9-migration.md)所述状态；本次没有修复或豁免。
- npm 临时认证的 logout/删除尚无用户回报，Agent 不读取凭据或代执行认证清理。发布 staging 与证据暂留，等待用户完成认证清理后再删除。
