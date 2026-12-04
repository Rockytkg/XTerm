# AGENTS.md

本文件面向 AI 编码 Agent，介绍本仓库的架构、命令与约定。读者默认对项目一无所知。

## 项目概述

XTerm 是一个 Tauri 2 桌面终端工作区应用：在一个本地客户端中整合 SSH / Telnet / 串口 / VNC / RDP 连接、交互式终端（XTerm.js）、VNC 远程桌面（noVNC）、SFTP 文件管理、内置 TFTP/FTP/SFTP 文件服务器、凭证管理、会话记录和设置。

- 前端：Vue 3（`<script setup>`）+ Vite + Pinia + vue-router + vue-i18n（中英文）+ UnoCSS + SCSS + XTerm.js 6 + CodeMirror 6。
- 后端：Rust + Tauri 2，tokio 异步运行时。SSH/SFTP 用 `russh` / `russh-sftp`，FTP 服务端用 `libunftp`，串口、本地存储（`redb`）、keyring 加密凭证、防火墙管理等均为原生实现。SFTP 文件预览的内容嗅探用 `infer`（魔数）+ `content_inspector`（文本/二进制），随 `sftp_stat_file` 下发；前端判定以内容为准——魔数命中的具体类型覆盖扩展名映射（`text/plain` 弱信号除外），无扩展名文件采用嗅探 mime。
- 包管理：`pnpm`（锁文件 `pnpm-lock.yaml`；版本经 package.json 的 `packageManager` 字段固定，CI 的 `pnpm/action-setup` 直接读取该字段，不再单独指定版本——`patchedDependencies` 的 lockfile 记录格式在 pnpm 大版本间不兼容，CI 用旧大版本会报 `ERR_PNPM_LOCKFILE_CONFIG_MISMATCH`；升级 pnpm 大版本只需改 `packageManager` 并重跑 `pnpm install` 更新锁文件）。
- 应用标识：`com.liushicong.xterm`；`tauri.conf.json` 中 `bundle.targets` 显式列出 `["nsis", "deb", "rpm", "appimage", "app", "dmg"]`（Windows 只出 NSIS，不再打 MSI），本地 `pnpm tauri build` 按平台默认出包（Windows：NSIS；Linux：deb+rpm+AppImage；macOS：app+dmg）。
- 发版走 CI（`.github/workflows/build-release.yml`）：打 `v*` tag → 全平台构建并自动创建 GitHub Release；推送 main / 手动触发 → `<上一正式tag>-rc.<N>` 快照（N = 距该正式 tag 的提交数，即"第几次快照构建"），并发布同名 tag 的 prerelease 作为 dev 更新通道（预发行版仅保留最新一个：全部构建腿完成后由 `cleanup-snapshots` 删除旧快照 prerelease 连同 git tag，正式版发布时清空全部快照 prerelease，并顺带回收无对应 Release 的孤儿快照 tag；清场放在构建之后，构建失败时旧快照仍是完整可用的 dev 更新源；发行说明按增量生成——快照相对上一个快照 tag（先 rc 后历史 dev），正式版相对上一个正式 tag；说明按类型互斥分组、每条变更前附提交短 sha 链接，全角冒号提交规范先做字节级归一再分类）。并发由 `guard` job 控制（替代 concurrency 配置）：任何新运行取消本工作流更早的未完成运行（跨分支，即使仍在编译），但 dev 运行不打断进行中的正式版（tag）发布。流水线：`guard` → `version`（版本号与 build_debug 计算）→ `test`（前端单测门禁，失败阻断发布）→ `release-init` 与 `frontend`（前端 dist 全平台只构建一次，经 artifact 分发，构建腿以空 `beforeBuildCommand` 跳过重复 vite build——tauri CLI 对空 hook 直接跳过）→ `build-linux` / `build-desktop` 矩阵构建腿 → `arch`（pacman 包，仅正式版进 Release）→ `cleanup-snapshots`（构建完成后清场过期快照 prerelease 与孤儿快照 tag）→ `cleanup-runs`（无论成败清理历史 workflow 运行记录，保留最近 2 次）。runner 全部显式 pin 不跟随 latest：linux 腿直接在 ubuntu-24.04(-arm) runner 上构建（ubuntu-22.04 runner 2026-09 起退役；产物 glibc 基线 2.39，不再兼容 Ubuntu 22.04 / Debian 12 等旧发行版），windows 用 `windows-2025` / `windows-11-arm`，macos 用 `macos-26`。dev 快照默认同时出 debug 包（仅 workflow artifacts、文件名带 `-debug`），手动触发可用 `debug_bundles` 输入关闭；纯文档改动（docs/、examples/、*.md、LICENSE）推送 main 不触发构建。各腿共用的环境准备、打包与发布逻辑抽在 `.github/actions/` 的四个 composite action（`setup-frontend`、`setup-tauri-build`、`build-and-publish`、`publish-release`，`build-and-publish` 嵌套调用其余三个；本地 composite 不能包含 checkout，故 checkout 留在各 job 首步）。版本号由 `version` job 按 git ref 计算，经 `tauri build --config '{"version":"..."}'` 注入。应用更新检测（`src-tauri/src/app_info/mod.rs`）按用户可选通道（设置页"关于"，偏好键 `updateChannel`，默认 `stable`）过滤候选：stable 只与正式版按 semver 比较；dev 额外接收 prerelease 快照（`X-rc.N`，兼容旧 `X-dev.N`，同一序号轴），同基版本快照视为比该正式版更新（快照构建自 tag 之后的提交），同基版本正式版不会误判为快照用户的新版本。注意仓库会留下 `v*-rc.*`（及历史 `v*-dev.*`）标签，所有查正式基线的 `git describe --tags` 必须带 `--exclude='v*-rc.*' --exclude='v*-dev.*'`，否则基版本与发行说明会被快照 tag 污染。

## 项目结构

- `index.html`：Vite HTML 入口；`src/main.js` 创建 Vue 应用并注册 i18n、router、UnoCSS、全局 SCSS；`src/App.vue` 挂载应用壳层。
- `src/views/`：页面（会话、工作区、凭证、密钥、脚本、Dashboard、设置）。
- `src/components/`：终端、SFTP、连接弹窗、通知、选择器等组件。右键菜单始终在主窗口内以 DOM 渲染（`ContextMenu.vue`，条目渲染共用 `ContextMenuPanel.vue`，图标映射共用 `contextMenuIcons.js`），状态与动作分发在 `src/services/contextMenu.js`。VNC 会话在 `TerminalWorkspacePane.vue` 的会话循环中渲染 `VncDesktopPane.vue`（noVNC RFB 客户端）替代 `TerminalPanel.vue`，tab 切换复用会话切换；后端为每个 VNC 会话起 127.0.0.1 回环 WebSocket↔TCP 桥（`terminal/internal/protocols/vnc/`，URL 带一次性 token），并在 Rust 侧终止 RFB 握手（None + VNC-DES，密码从 keyring 取、不出后端），服务器只提供其它安全类型时退化为透传模式由 noVNC 自行应答认证。RDP 会话后端为 `terminal/internal/protocols/rdp/`（`rdp` cargo feature 门控，IronRDP 协议栈）：协议状态机完全在 Rust 侧（TLS/NLA 凭据从 keyring 取、不出后端，证书 accept-all），同样起 127.0.0.1 回环 WebSocket 桥（复用 `loopback_bridge.rs`），但桥上是自定义二进制帧协议（脏矩形 RGBA 下行、键鼠/缩放/剪贴板上行），而非字节透传。
- `src/composables/`：可复用逻辑（工作区状态、偏好设置、SFTP 操作、终端运行时等，均以 `use*` 命名）。
- `src/stores/`：Pinia store（连接状态机、工作区会话、终端几何、主机公钥提示、用户脚本等）。
- `src/services/`：前端到 Tauri Rust 命令的封装（`ipc/` 子目录为底层调用；`scripting/` 子目录为脚本引擎：终端桥接、运行器、弹窗交互）。组件中不要散落裸 `invoke`，应在 service 中添加明确封装。
- `src/i18n/`：中英文案。`src/utils/`：通用工具（如 `eventBridge.js`）。
- `src-tauri/src/`：Rust 后端。`lib.rs` 初始化状态、插件并注册 `tauri::generate_handler!`；模块包括 `terminal/`（api/app/domain/protocol 分层）、`credentials/`、`file_service/`、`tftp/`、`storage/`、`session_recording/`、`paths/`、`logging/`、`proxy/`、`firewall.rs` 等。
- `src-tauri/vendor/`：vendored 依赖，经 `Cargo.toml` 的 `[patch.crates-io]` 对所有依赖方生效（补丁点以 `PATCH(xterm)` 注释标注，升级注意事项见各自 `UPSTREAM.md`）。`russh/` 为 russh 0.65.4 的本地补丁副本（兼容非 UTF-8 文本的宽松解码）。`picky/`、`sspi/`、`winscard/` 为 RDP 协议栈（IronRDP）的传递依赖补丁副本：上游 rc 版本携带的 RustCrypto pre-release 依赖 pin 与本仓库正式版冲突，副本放宽/删除这些 Cargo.toml 声明并做少量源码适配（picky 适配 rsa 0.10 正式版、sspi 兼容 picky-krb 0.12.4/0.12.5 两版 GssApiMessageError、winscard 放宽 rsa pin），详见各自 `UPSTREAM.md`；上游修复后删除。RDP 协议栈依赖为 ironrdp 0.17 + ironrdp-tokio 0.10 + ironrdp-tls 0.2（rustls-ring；三者须同代配套，ironrdp-tokio 0.11+ 依赖 connector 0.11+ 与 ironrdp 0.17 的 connector 0.10 冲突），挂在默认开启的 `rdp` cargo feature 下，`cargo check --no-default-features` 必须可编译。
- 日志体系：`src-tauri/src/logging/`（`level`/`event`/`writer`/`retention`/`panic`/`commands` 子模块）。后端写日志一律用 `crate::logging::event(scope, action)` 结构化事件或带显式 `target: "<scope>"` 的 `log::<level>!`，scope 为点分逻辑名（如 `terminal.serial`），不使用默认模块路径 target；panic/启动应急路径除外。日志按日写入 `<log_dir>/YYYYMMDD.log`（无缓冲逐条 flush，保留 7 天 / 最多 14 个文件），`panic.log`、`startup-error.log` 超 4 MiB 截尾。级别持久化于 settings（`logLevel`），`log_level_set` 立即生效；嘈杂依赖 crate（russh/keyring/mio/tao）在级别低于 debug 时被钳制。前端统一用 `createLogger("frontend.<area>.<module>")` + 点分事件名（`src/utils/logger.js`），启动时经 `src/services/logging.js` 同步后端级别；生产模式 error/warn 转发到后端日志文件。日志相关 Tauri 命令：`log_level_get/set`、`log_files_list`、`log_file_tail`、`log_files_prune`、`log_dir_open`；设置页"通用"内置日志查看对话框。
- `src-tauri/capabilities/default.json`：Tauri 2 权限能力配置。
- `src-tauri/tauri.conf.json`：开发地址（`http://127.0.0.1:1420`）、`dist` 输出、无边框窗口（`decorations: false`）、deep-link scheme（`ssh`、`telnet`）和打包配置。
- `tests/`：Node 内置测试运行器的前端单元测试（如 `eventBridge.test.js`、`connectionStateMachine.test.js`）。
- `docs/DESIGN.md`、`docs/SCRIPTING.md`、`docs/HIGHLIGHTING.md`、`README.md`：设计、脚本编写、关键字高亮使用指南与产品说明（中文）。
- `examples/`：可供用户导入的示例资源（`highlight-schemes/` 终端高亮方案、`scripts/` 示例脚本，kebab-case 命名）。
- `patches/`：pnpm patch（在 `pnpm-workspace.yaml` 的 `patchedDependencies` 登记），均同时打 `lib/*.js` 与 `lib/*.mjs` 两份产物。三个 @xterm 补丁以源码级修改 + 上游构建工具链重编译生成（构建产物与官方 npm 包逐字节一致，仅补丁点不同），补丁内含 `src/*.ts` 修改；升级对应 @xterm beta 后按同法重建（checkout 对应 master commit → 套用 src 补丁 → `npm run build` + webpack + esbuild → 与官方 lib 做 diff 生成 patch）。
  - `@xterm__xterm@6.1.0-beta.340.patch`：修复 DecorationService/SortedList 的 decoration 泄漏（搜索高亮、关键字高亮关闭后残留单格高亮的根因）。SearchAddon 等消费方批量 dispose decoration 时，marker 被连带 dispose 会把 `SortedList._array` 中"已逻辑删除、待 idle 物理移除"条目的 key（`marker.line`）就地改为 -1，破坏排序不变量，使后续 `delete()` 的二分查找在目标明明存在时返回 false；而 `DecorationService` 把 `_lineCache.remove`（渲染数据源）门控在 `delete` 成功上，导致 decoration 永远残留渲染层。补丁三处：`SortedList.delete` 的两个早退点（二分搜索未命中、键不匹配）与恒等扫描未命中统一改为线性 `indexOf` 回退（`key === undefined` 保持原样早退）；`_flushInserted` 开头先 `_flushCleanupDeleted()` 结算待删索引（消除 deletedIndices 跨代错位）；`DecorationService` 的 `lineCache.remove` 与事件不再门控于 `delete` 返回值。可向上游提交后移除。RenderService 另将 decoration 增删的全视口刷新收窄到其实际可见行，避免高亮/搜索变化迫使 WebGL 重建整个模型。
  - `@xterm__addon-webgl@0.20.0-beta.333.patch`：按 DOM 渲染器的脏行思路降低 WebGL 开销。`CellColorResolver` 在每次模型更新内按行缓存 decoration 的单元格归属（同步渲染期间无需额外失效监听），无 decoration 的行不再逐格查询；背景按脏行重算 run、只上传有效顶点而非历史扩容容量；图集为每个字形记录写入版本，各 renderer 以独立版本游标用 `texSubImage2D` 只上传新增/变化区域，页面合并、清空或索引变化时仍整页上传。升级后需复核内部 decoration line cache、AtlasPage 版本与 WebGL2 `UNPACK_ROW_LENGTH`/`UNPACK_SKIP_*` 行为。
  - `@xterm__addon-search@0.17.0-beta.334.patch`：`clearDecorations()` 同时取消内部 `_highlightTimeout` 增量重排定时器（此前关闭搜索后定时器仍会触发一次 `findPrevious`，重排高亮并清掉用户选区）；定时器回调在缓存词已清空时直接返回，不再发起空词搜索。

不要直接编辑 `node_modules/`、`dist/`、`src-tauri/target/`、`src-tauri/gen/` 等生成或依赖目录。

## 构建、测试与开发命令

- `pnpm install`：安装前端依赖和 Tauri CLI。
- `pnpm dev`：启动 Vite 开发服务（`127.0.0.1:1420`，strictPort）。
- `pnpm build`：构建前端到 `dist/`（terser 压缩，按包手动分包）。
- `pnpm test`：运行前端单元测试（`node --test`，无独立测试框架）。
- `pnpm lint`：ESLint（`--max-warnings=0`）+ Stylelint + `cargo clippy -- -D warnings`。
- `pnpm format` / `pnpm format:check`：Prettier（js/scss）+ ESLint/Stylelint fix + `cargo fmt`。
- `pnpm check`：`format:check` + `lint` + `test` 一键检查。
- `pnpm tauri dev`（或 `pnpm tauri`）：启动 Tauri 桌面开发环境（自动执行 `pnpm dev`）。`tauri` 脚本以 `-- --` 结尾：pnpm 追加的多余参数（如 `pnpm tauri dev` 中的 `dev`）会落为应用参数而非 runner 参数——runner 参数会被 tauri CLI 插到 `cargo run` 之后、cargo flags 之前，导致后续 `--features` 等被 cargo 吞掉、编译失败。
- `pnpm release`（即 `tauri build`）/ `pnpm release:debug`：构建生产/调试桌面包。非 dev 构建会把 `dist/` 整体嵌入二进制（编译期 `generate_context!`），`src-tauri/build.rs` 会校验 `dist/index.html` 与 `dist/assets/` 存在、不完整则直接报错；不要在 release 编译期间并行运行 `pnpm build`（vite 会先清空 `dist/`，并行编译会把残缺产物嵌进二进制）。
- `cd src-tauri && cargo check`：快速检查 Rust 后端。

修改 Rust 后端后至少运行 `cargo check`（理想情况 `cargo clippy` 无警告）；修改前端后至少运行 `pnpm build` 和 `pnpm test`。涉及界面、窗口、主题、SFTP、终端或权限的变更，需要通过 `pnpm tauri dev` 手动验证。

## 编码风格

- JavaScript、Vue、SCSS、JSON 使用两空格缩进，Prettier 格式化；Rust 使用 `rustfmt`。
- Vue 组件统一 `<script setup>`；JS 变量/函数用 `camelCase`；Rust 用 `snake_case`；CSS 类名和资源文件名用描述性 kebab-case。
- ESLint 未使用变量以 `_` 前缀豁免（`argsIgnorePattern: "^_"` 等）。
- Rust 命令保持小而清晰，用 `#[tauri::command]` 并在 `src-tauri/src/lib.rs` 注册；改命令时同步检查 `src/services/` 调用点。
- 优先延续现有组件、composable、service、UI token、UnoCSS shortcut 和 SCSS 变量，不为局部改动引入新框架、新依赖或大抽象。
- 做最小可用变更，不把功能、重构、视觉重做和配置改动混在一起。

## 实现边界

- UI 状态和交互留在 `src/`；原生能力、网络连接、文件系统、加密、日志、SQLite/redb 和系统集成留在 `src-tauri/`。
- 连接、凭证、路径、日志、会话记录等跨边界功能，需要同时维护前端 service、Rust 命令和存储行为。
- 大二进制内容过 IPC：优先 `tauri::ipc::Response` 原始字节响应（Windows/Linux 自定义协议），但 macOS/iOS 的 WKWebView 只走 postMessage+JSON 通道，Raw 会退化为数字数组（比 base64 更差）——必须保留 base64 变体命令并由前端按 `sftp_ipc_bytes_probe` 探测结果分流（参考 `sftp_read_file_bytes` / `readRemoteSftpFileBytes`）。事件推送只支持 JSON payload，终端输出等高频通道的 base64 不可省略。
- 新增或删除会话选项开关（`ConnectionProfileOptions`）时必须同步整条链路：`storage/models.rs` 的 `ConnectionOptions` → `workspace/mod.rs` 的 `ConnectionListItem`/`ConnectionProfileOptions` 与双向映射 → 前端 `src/utils/connectionProfileOptions.js` 白名单 → 连接弹窗 `ConnectionSessionOptions.vue` → 工作区侧边栏 `WorkspaceSidebarSessionView.vue`。侧边栏开关必须实时生效（更新后端会话能力并立即启停对应功能，参考 `terminal_session_set_metrics_enabled`），不能只在下次连接时生效；会话实际能力经 open 响应的 `capabilities` 下发，不要用协议默认值代替。例外：`telnetEnterSends`（Telnet 回车编码）与 `sshAllowLegacyAlgorithms`（SSH/SFTP 旧算法兼容）按用户决定只出现在连接弹窗，不进侧边栏；前者在前端按键时读取 profile，后者在新建 SSH 连接时读取 profile，均无需侧边栏实时通道。持久化数据不保留向前兼容：不接受旧格式记录，也不做启动迁移。
- 终端附加能力（搜索、剪贴板 OSC 52、超链接、Unicode 11、连字、进度序列）默认通过 xterm addon 加载；连字使用本地 `TauriLigaturesAddon`，Rust 侧 `fonts/ligatures.rs` 通过 `font-kit` 定位字体并以 `rustybuzz` 筛选真实连字序列，字族变化时经 `font_ligatures_resolve` 一次性下发；渲染热路径只在前端同步匹配，缓存区间必须逐次返回副本（xterm 与 WebGL 会原地修改）；WebGL 渲染器有独立开关。加载 WebGL 前先以探针上下文读取 `WEBGL_debug_renderer_info`，命中 SwiftShader / D3D11 WARP（Microsoft Basic Render Driver）/ llvmpipe 等软件光栅时自动留在 DOM 渲染器（WebGL 每帧全视口绘制在 CPU 上稳定慢于 DOM 的按行 patch，`--disable-software-rasterizer` 挡不住 WARP）。上下文丢失恢复按 2s/5s/15s 退避且恢复尝试不得落"不可用"闩锁；30s 内连续 3 次快速丢失后停在 DOM，等开关切换或终端重建复位。`src/utils/terminal/unicodeWidth.js` 在模块加载时以伪 terminal activate `@xterm/addon-unicode11` 捕获宽度表，依赖其 activate 只调用 `terminal.unicode.register`；升级该 addon 时必须复核。Windows GPU 参数（`--ignore-gpu-blocklist`、`--force_high_performance_gpu`、`--disable-software-rasterizer`）经 `tauri.conf.json` 窗口配置的 `additionalBrowserArgs` 确定性注入 WebView2（环境变量方式在部分启动路径下不生效，勿回退）；该字段会整体替换 wry 的默认浏览器参数（`--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection`、`--autoplay-policy=no-user-gesture-required`，配置窗口 `proxyUrl` 时还有 `--proxy-server=...`），修改时必须把默认项一并保留，升级 tauri/wry 后复核 wry `create_environment` 的默认参数列表。OSC 1337 CurrentDir 用于 SFTP 跟随 shell 目录（应用不自动注入 shell 集成脚本）。

## 安全与权限

- Tauri 权限（`capabilities/default.json`）保持最小化；新增 native 能力前确认已有命令或插件能否满足。不要无理由放宽 CSP、窗口能力、文件系统或外部打开权限。
- 凭证列表接口不得返回密码、私钥或私钥密码；敏感内容由本地后端（keyring）加密保存。
- 连接级密码（连接弹窗填写、不落凭证库）加密存储在连接记录上，随连接删除而销毁；`connection_update` 遵循"未携带 = 保留、显式变更 = 复位保存询问"（`merge_connection_password_update`）；连接成功后由前端询问是否提升到凭证管理——可提升的材料除连接级密码（`passwordSet`）外，还包括凭证弹窗"临时使用"且刚被本次连接成功验证的密码/密钥（内存候选经成功转正，`prepareOpenOptions` 对无凭证覆盖的新尝试作废旧候选），密钥模式无凭证的 SSH 连接只有这条临时输入成功路径；串口/Telnet 的连接级密码仅用于带内登录代填（startup auth），open 成功不验证它，永不询问。只要未保存且未勾选"不再询问"（持久化为 `passwordPromptDismissed`）则每次连接成功都询问，弹窗在 host-key/凭证输入等其它弹窗关闭后最后显示；VNC 透传模式（`authPassthrough`）下 open 的 connected 不代表认证成功，改由 VNC 面板在 RFB connect 后经 `notifyVncAuthenticated` 触发。密文只经 `connection_get` 单次下发，连接列表仅暴露 `passwordSet` 布尔信号。
- SSH 主机公钥需用户确认后才信任；首次连接展示指纹。
- 涉及本地路径、注册表、keyring、数据库和日志迁移的变更，应把失败模式处理清楚。
- FTP/SFTP 服务器密码保存在 OS keyring（service `com.liushicong.xterm`，account `file-service-password`），不出现在配置快照中（快照只暴露 `passwordSet`）；SFTP host key 保存在应用数据目录以稳定设备指纹。

## 文档原则

代码是主要文档。除非变更影响开发者安装、运行、权限、安全模型、打包发布或外部集成，否则不要新增独立 Markdown 文件（禁止 `SUMMARY.md`、`WORK_REPORT.md` 之类的重复说明）。注释应说明"为什么这样做"和"失败时会怎样"，而不是复述代码。

## 常见反模式

- 未读实现就修改 Tauri 命令、capability、前端交互或文档。
- 用旧文档覆盖当前 Vue/Vite/Tauri 结构。
- 为单个功能引入额外层、全局状态或新依赖。
- 新增宽泛权限只为绕过局部问题。
- 把用户未要求的视觉重做、重构和功能改动混入同一提交。

## Git 提交规范

用户要求提交时：先参考 `git log` 最近提交的实际格式，再将全部变更一次性提交；提交信息沿用 `类型(中文范围)：中文说明` 格式（如 `fix(系统)：修复终端交互`），提交后确认提交内容与工作区状态。
