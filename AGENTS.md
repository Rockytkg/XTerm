# AGENTS.md

本仓库的 AI Agent 协作规范。修改代码前先读相关实现与调用点，不凭文件名或文档猜测行为。

## 项目概况

XTerm 是 Tauri 2 桌面终端工作区：集成 SSH / Telnet / 串口 / VNC / RDP 连接、XTerm.js 终端、noVNC 桌面、SFTP 管理、内置 TFTP/FTP/SFTP 服务端、凭证库、会话录制与设置。

- 前端：Vue 3（TypeScript、`<script setup lang="ts">`）+ Vite + Pinia + vue-router + vue-i18n（中/英）+ UnoCSS + 原生 CSS（无 Sass）+ XTerm.js 6 + CodeMirror 6。包管理用 `pnpm`。
- 后端：Rust + Tauri 2（tokio）。SSH/SFTP 用 `russh` / `russh-sftp`，FTP 服务端用 `libunftp`，本地 KV 存储用 `redb`，敏感凭证存 OS keyring。SFTP 预览内容嗅探用 `infer`（魔数）+ `content_inspector`（文本/二进制），结果随 `sftp_stat_file` 下发：魔数命中的具体类型覆盖扩展名映射（`text/plain` 弱信号除外），无扩展名文件用嗅探 mime。应用元数据与重启在 `app_info.rs`，更新检测/下载在 `update/`。
- 应用标识：`com.liushicong.xterm`。

## 目录与分层

- `index.html` / `src/main.ts` / `src/App.vue`：Vite 入口、Vue 初始化（注册 i18n、router、UnoCSS、全局原生 CSS）、应用壳层。
- `src/views/`、`src/layouts/`、`src/router/`：页面、布局、路由。`src/components/`：终端、SFTP、连接弹窗（`connection-dialog/`）、工作区侧边栏（`workspace-sidebar/`）、通知等组件。
- `src/composables/`：`use*` 复用逻辑；`src/stores/`：Pinia store；`src/utils/`：通用工具（`logger.ts`、`editorDiagnostics.ts` 等）。
- `src/services/`：前端到 Rust 命令的封装。组件里不直接散落 `invoke`，一律在 service 封装（底层调用在 `ipc/` 子目录）。`scripting/` 子目录为脚本引擎（桥接、运行器、弹窗交互）。
- `src/i18n/`：中英文案，新增界面文案同步两种语言。
- `src-tauri/src/`：Rust 后端。`lib.rs` 初始化状态与插件；命令统一在 `command_registry.rs` 的 `app_invoke_handler!` 宏（`tauri::generate_handler!`）注册。主要模块：`terminal/`（api/app/domain/internal 分层）、`credentials/`、`file_service/`、`tftp/`、`storage/`、`session_recording/`、`logging/`、`proxy/`、`fonts/`、`app_info.rs`、`update/`、`firewall.rs`、`deep_link.rs`、`workspace/`、`window_state.rs`、`single_instance.rs`。
- `src-tauri/capabilities/default.json`：权限能力配置；`src-tauri/tauri.conf.json`：窗口、CSP、devUrl（`http://127.0.0.1:1420`）、deep-link、打包配置。
- `src-tauri/vendor/`：经 `Cargo.toml` `[patch.crates-io]` 加载的源码补丁包（`russh`、`libunftp`、`ironrdp-async`），升级注意事项见各自 `UPSTREAM.md`。
- `tests/`：Node 内置测试运行器（`node --test`，依赖 Node 24 原生类型剥离直接执行 `.ts`）的 `.test.ts` 前端单元测试，含 `tests/helpers/` 测试桩与 `.ts` loader 钩子（源码与工具配置全部使用 `.ts`，仅 `examples/scripts/` 用户脚本保持 `.js`）。`tsconfig.json` 检查 `src/` 下 `.ts`/`.vue`，`tsconfig.node.json` 检查根工具配置、`vite.config.ts`、`uno.config.ts` 与 `tooling/`，`tsconfig.test.json` 检查 `tests/`。
- 专题手册：`docs/DESIGN.md`（架构与 UI 约束）、`docs/SCRIPTING.md`（脚本沙盒与 `xterm.*` API 契约）、`docs/HIGHLIGHTING.md`（高亮规则 JSON 格式与导入导出行为）。改动对应子系统时同步更新相应手册。
- `tooling/vendor-patch.py`：导出 vendor crate 补丁的辅助脚本；`tooling/vite/`：Vite 构建插件；`patches/`：pnpm patch。
- 不直接编辑 `node_modules/`、`dist/`、`src-tauri/target/`、`src-tauri/gen/` 等生成或依赖目录；`src-tauri/vendor/` 的改动走补丁导出与重审流程。

## 常用命令与验证

- `pnpm install`：安装依赖与 Tauri CLI。仅使用 pnpm：不锁定 pnpm 精确版本，`engines.pnpm` 声明最低主版本范围，CI 经 `pnpm/action-setup` 的 `version: latest-12` 安装最新 12.x 原生 pnpm，依赖版本由 `pnpm-lock.yaml` + `--frozen-lockfile` 固定；`preinstall` 校验 `npm_config_user_agent` 拒绝 npm/yarn 安装，其他包管理器锁文件已在 `.gitignore` 屏蔽。若 pnpm 未来大版本改变 `patchedDependencies` 锁文件格式，需同步升级 `engines.pnpm` 下界并重跑 `pnpm install`。
- `pnpm dev` / `pnpm build` / `pnpm preview`：Vite 开发服务（`127.0.0.1:1420`）、生产前端构建到 `dist/`、预览产物。
- `pnpm tauri`：直通 Tauri CLI（脚本即 `"tauri": "tauri"`，与官方脚手架一致），开发用 `pnpm tauri dev`，本机打包用 `pnpm tauri build` 或 `pnpm release`；追加 runner/cargo 参数时显式用 `--` 分隔。
- `pnpm release`：执行 `tauri build` 构建本机生产包。非 dev 构建会把 `dist/` 嵌入二进制（`build.rs` 校验 `dist/index.html` 与 `dist/assets/`），**不要在 release 编译期间并行跑 `pnpm build`**（Vite 先清空 `dist/` 会把残缺产物嵌进二进制）。
- 环境要求 Node.js >= 24（`engines.node` 已声明；CI `setup-frontend` 固定 Node 24），本地 `pnpm test` 依赖 Node 原生类型剥离直接跑 `.test.ts`。
- `pnpm typecheck`：TS 7 原生编译器 `tsc --noEmit --runExternalCode -p tsconfig.json`（通过 `@vue/content-mapper` 的 `contentMappers` 直接检查 `.vue`）+ `tsc --noEmit` 分别检查 `tsconfig.node.json` 与 `tsconfig.test.json`。`pnpm test`：`node --test` 运行前端测试。`cd src-tauri && cargo check`：快速检查后端。
- `pnpm lint`：Oxlint（`oxlint . --max-warnings=0`）+ Stylelint + `cargo clippy --all-targets --all-features -- -D warnings`。
- `pnpm format` / `pnpm format:check`：Prettier（`js/ts/css`）+ `oxlint --fix` + Stylelint fix + `cargo fmt`（`format:check` 只做 Prettier 与 `cargo fmt --check`）。`pnpm check` = `format:check && lint && typecheck && test`（`format` 与 `format:check` 的 Prettier 覆盖 `js/ts/css`，不对 `.vue` 跑 Prettier）。
- 改动后最低验证：Rust 改动跑 `cargo check`（理想加 clippy），前端改动跑 `pnpm typecheck`、`pnpm build` 与 `pnpm test`；`rdp` 默认开启，同时保持 `cargo check --no-default-features` 可编译。涉及界面、窗口、主题、SFTP、终端或权限的改动用 `pnpm tauri dev` 手动验证。

## 编码与格式化约定

- 缩进 2 空格；Prettier 配置：`printWidth: 100`、双引号、分号、`trailingComma: "all"`、`lf`。Rust 用 `rustfmt`。
- **`.vue` 文件不要跑 `prettier --write`**（项目不对 `.vue` 跑 Prettier；样式经 `stylelint --fix`、脚本经 `oxlint` 检查）。
- Oxlint（`oxlint.config.ts`，`defineConfig` 类型化配置）：启用 `typescript`/`unicorn`/`oxc`/`vue` 插件与 `correctness` 类别，`no-unused-vars` 的 args/caughtErrors/vars 以 `_` 前缀豁免，`typescript/consistent-type-imports` 强制 `import type`（不启用 `import` 插件避免 `@xterm` 默认导出误报）；原生元素 `title` 禁令由 `tests/uiConventions.test.ts` 校验，图标按钮提供 `aria-label`。
- 命名：JS 变量/函数 `camelCase`，Rust `snake_case`，CSS 类名与资源文件 kebab-case，Vue 统一 `<script setup>`。
- TypeScript 工具链：`typescript` 直接锁定 `7.1.2`（原生编译器 `tsc` 与 `./ast`、`./sync` API），不设 TS6 别名桥接，也不使用 `vue-tsc`/`typescript-eslint`；`.vue` 类型检查由 `tsconfig.json` 顶层官方 `contentMappers`（`@vue/content-mapper`，仅映射 `src/**/*.vue`）配合 `tsc --runExternalCode` 完成，IDE 侧使用 TS7 原生语言服务读取同一 `contentMappers` 配置。
- TypeScript：开 `strict` 与 `verbatimModuleSyntax`、`erasableSyntaxOnly`；仅类型导入必须 `import type`（Node 类型剥离不在运行期保留普通 import），相对导入写显式 `.ts` 后缀（`.vue` 保留 `.vue`）；禁用 `enum`/`namespace`/构造函数参数属性（用 `as const` 对象+联合类型）；组件 props/emits 优先类型化 `defineProps<T>()`（默认值用 `withDefaults`）与 `defineEmits`，不随意滥用 `any` 或 `@ts-ignore`。
- 优先复用现有组件、composable、service、设计 token（`src/styles/tokens.css` 的 CSS 变量）、CSS 原语类（`ui-primitives.css`）与 UnoCSS 原子类；组件语义类写在 `@layer components` 原生 CSS 中，不塞进 `uno.config.ts` shortcut，也不靠多余 `!important` 对抗层序（层序固定 `reset, tokens, base, components, utilities`，`index.html` 与 `index.css` 同步声明）。最小可用变更，不把功能、重构、视觉重做、配置改动混进同一提交；不为局部改动引入新依赖或额外抽象层。

## 打包、平台与集成要点

- `bundle.targets`：`["nsis", "deb", "rpm", "appimage", "app", "dmg"]`（Windows 仅 NSIS）。Linux deb/rpm 用 zstd level 19 压缩并共用 `linux/main.desktop`（AppImage 复用 deb 模板，保留 `{{exec}}{{exec_arg}}` 与 `MimeType` 深链声明）。图标含 32/64/128/128@2x PNG 及 `icon.png`/`icon.icns`/`icon.ico`。`[profile.release]` 启用 `opt-level = "z"`、`lto = true`、`codegen-units = 1`、`strip = true`。
- GNOME Wayland dock 图标要求 `app_id` 匹配 `.desktop` 文件名：GDK Wayland 取 `g_get_prgname()`，`app.rs` 在窗口创建前用 `glib::set_prgname` 按可执行文件名设为 `XTerm`（对应 bundler 的 `XTerm.desktop`）或 `xterm-workspace`（Arch 包二进制与 `xterm-workspace.desktop`，`StartupWMClass` 同步）。`enableGTKAppId` 保持关闭，避免 GTK 在会话 D-Bus 注册应用名干扰单实例与第二实例转发。
- 发版走 `.github/workflows/build-release.yml`（正式版与 main 的 RC 快照发生产包，含 Arch 双架构）。更新逻辑集中在 `src-tauri/src/update/`（前端封装 `src/services/update.ts`、状态 `src/composables/useUpdateChecker.ts`），后端按平台条件编译选定包格式（Windows `nsis`、macOS `dmg`、Linux 读 `/etc/os-release` 的 `ID`/`ID_LIKE` 判定 `pacman`/`deb`/`rpm`，未识别发行版为 `None`，不选 AppImage 通用包）与 `arch`，在 `UpdateStatus` 里直接下发匹配资产的 `assetUrl`（无匹配为 `None`）；下载由 `open_update_download` 命令校验本仓库资产 URL、探测镜像可达性后经 `tauri-plugin-opener` 直接打开，匹配不到资产时前端回退打开发布页。更新通道偏好键 `updateChannel`（`stable`/`dev`，默认 `stable`）在 `update/mod.rs` 过滤：stable 只比正式版 semver；dev 额外收 `X-rc.N`（兼容 `X-dev.N`）prerelease，同基版本快照视为比该正式版新。仓库存在 `v*-rc.*` / `v*-dev.*` 标签，查正式基线必须执行 `git describe --tags --exclude='v*-rc.*' --exclude='v*-dev.*'`。
- 单实例与 deep-link：第二实例参数经自有回调进入 pending 队列统一派发；`tauri-plugin-single-instance` 不开 deep-link feature，避免 deep-link 插件事件重复投递同一 URL。deep-link scheme 为 `ssh`、`telnet`，解析在 `src-tauri/src/deep_link.rs`。
- 窗口无边框（`decorations: false`）。Windows GPU 参数经窗口 `additionalBrowserArgs` 注入 WebView2（该字段整体替换 wry 默认参数）：当前值已含 wry 默认项（`--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection`、`--autoplay-policy=no-user-gesture-required`）及 `--ignore-gpu-blocklist --force_high_performance_gpu --disable-software-rasterizer`。修改时必须保留全部默认项（含配置 `proxyUrl` 时的 `--proxy-server=...`），升级 tauri/wry 后核对 wry `create_environment` 默认列表。

## Rust vendor 补丁与 pnpm patch

- vendor 补丁升级：用 Python 3.11+ 执行 `python3 tooling/vendor-patch.py <原版包名-版本.crate> > /tmp/vendor.patch`，在新版解包目录 `git apply --check` 后按上游变动重审，同步更新 `Cargo.toml` 的原包 SHA-256（vendor-checksums）与对应 `UPSTREAM.md`。构建本身不依赖该脚本。当前 vendor 要点：
  - `russh` 0.66.2：兼容非 UTF-8 展示文本及旧设备名称列表，客户端保留异常项位置，服务端名称列表严格解析。
  - `ironrdp-async` 0.14.0：修复默认 TCP 连接流程 Future 不满足 `Send` 的问题。IronRDP 0.19、ironrdp-tokio 0.14、ironrdp-tls 0.3 配套使用。
  - `libunftp` 0.27.2：单次 `REST` 偏移、释放数据通道 session 锁并在传输全程响应 `ABOR`、控制消息队列扩容与非阻塞通知防自死锁。实时进度由数据通道 `DataListener::start_transfer` / `TransferObserver` 上报；120 秒数据停滞超时与 `.part` 原子落盘在 `file_service/ftp/storage.rs` 自定义 `StorageBackend` 实现。
- pnpm patch 登记在 `pnpm-workspace.yaml` 的 `patchedDependencies`，每个补丁同时改 `lib/*.js` 和 `lib/*.mjs` 两份产物；`tests/xtermPatches.test.ts` 用 Git blob ID 校验安装后的源码与两种产物。三个 @xterm 补丁含 `src/*.ts` 修改，升级 beta 后按上游源码套补丁 → `npm run build` + webpack + esbuild → 与官方 lib diff 的方式重建：
  - `@xterm/xterm`：修复 DecorationService/SortedList 的 decoration 泄漏（`SortedList.delete` 在二分未命中、键不匹配、恒等扫描未命中处回退线性 `indexOf`；`_flushInserted` 开头先 `_flushCleanupDeleted()`；`DecorationService` 的 `lineCache.remove` 与事件不门控于 `delete` 返回值）。RenderService 把 decoration 增删的全视口刷新收窄到实际可见行；CoreService.reset 恢复光标可见性。升级复核 `tests/terminalOutputAddon.test.ts`。
  - `@xterm/addon-webgl`：降低 WebGL 每帧开销——`CellColorResolver` 按模型更新缓存行内 decoration 归属、背景只按脏行重算 run 并只上传有效顶点、图集按字形版本用 `texSubImage2D` 增量上传（合并/清空/索引变化仍整页传）。升级复核内部 decoration line cache、AtlasPage 版本与 WebGL2 `UNPACK_ROW_LENGTH`/`UNPACK_SKIP_*` 行为。
  - `@xterm/addon-search`：`clearDecorations()` 同时取消内部 `_highlightTimeout` 增量重排定时器，缓存词已清空时定时器回调直接返回。

## 跨边界实现规则

- UI 状态与交互留在 `src/`；原生能力、网络、文件系统、加密、日志、`redb` 存储与系统集成留在 `src-tauri/`。跨边界功能同时维护前端 service、Rust 命令（`command_registry.rs` 注册）与存储结构。
- **大二进制 IPC**：Windows/Linux 优先 `tauri::ipc::Response` 原始字节；macOS WKWebView 只走 postMessage+JSON，Raw 会退化为数字数组，因此必须保留 base64 变体命令并由前端按 `sftp_ipc_bytes_probe` 探测分流（参考 `sftp_read_file_bytes` / `readRemoteSftpFileBytes`）。事件推送只支持 JSON payload，终端输出等高频事件保留 base64。
- **会话选项开关（`ConnectionProfileOptions`）同步链路**：`storage/models.rs` 的 `ConnectionOptions` → `workspace/mod.rs` 的 `ConnectionListItem`/`ConnectionProfileOptions` 及双向映射 → `src/utils/connectionProfileOptions.ts` 白名单 → `src/components/connection-dialog/ConnectionSessionOptions.vue` → `src/components/workspace-sidebar/WorkspaceSidebarSessionView.vue`。侧边栏开关必须实时生效（更新后端会话能力并立即启停功能，参考 `terminal_session_set_metrics_enabled`）；会话实际能力以 open 响应的 `capabilities` 为准，不用协议默认值代替。例外：`telnetEnterSends`（前端按键时读 profile）与 `sshAllowLegacyAlgorithms`（新建 SSH 连接时读 profile）只在连接弹窗提供，不进侧边栏。持久化数据不做向前兼容与启动迁移。

### 终端运行时

- 搜索、OSC 52 剪贴板、超链接、Unicode 11、连字、进度序列等通过 xterm addon 加载，WebGL 渲染器有独立开关。连字用本地 `TauriLigaturesAddon`：Rust 侧 `fonts/ligatures.rs` 用 `font-kit` 定位字体、`rustybuzz` 筛选真实连字序列，经 `font_ligatures_resolve` 下发；前端热路径同步匹配且缓存区间逐次返回副本（xterm 与 WebGL 会原地修改）。
- WebGL 加载前用探针上下文读 `WEBGL_debug_renderer_info`：命中 SwiftShader / D3D11 WARP / llvmpipe 等软件光栅时留在 DOM 渲染器。上下文丢失按 2s/5s/15s 退避恢复且尝试期间不置"不可用"闩锁；30s 内连续 3 次快速丢失后停在 DOM，待开关切换或终端重建复位。
- `src/utils/terminal/unicodeWidth.ts` 在模块加载时以伪 terminal activate `@xterm/addon-unicode11` 捕获宽度表，升级该 addon 须确认其 `activate` 只调用 `terminal.unicode.register`。
- OSC 1337 CurrentDir 用于 SFTP 跟随 shell 目录；应用不自动注入 shell 集成脚本。
- 应用内文本编辑器（脚本/SFTP 预览编辑等）的诊断走 `src/utils/editorDiagnostics.ts`：Lezer `syntaxTree` error 节点合并诊断（上限 100 条、350ms 防抖）+ 括号闭合/匹配 + 按需 Prettier 格式化；不接入 TS 编译器或浏览器内 ESLint。

## 前端状态与基础设施一致性规则

- **会话单一数据源**：工作区会话成员与标签顺序只存于 `workspaceStore` 的 `sessionInstances` Map（无独立 `activeSessions` Set 镜像）；后端 sessionId 唯一写入入口是 `sessionRegistry.bindBackendSession`。组件改会话运行期状态（channel、final output、VNC/RDP bridge、capabilities）一律走 store 暴露的 `setSessionChannel` / `consumeSessionFinalOutput` / `setSessionRdpBridge` / `updateSessionCapability` 等语义 action，store 不向外导出裸 `sessionRegistry`。
- **profile 写库单通道**：侧边栏开关更新与凭证流（保存连接密码为凭证、写 `passwordPromptDismissed`、绑定凭证选择）统一经 `src/services/connectionProfileWriter.ts` 的按连接 id 串行队列执行“读取 → 修改 → PUT”，禁止在业务流里另开并发的读改写通道互相覆盖。
- **IPC 与单飞/缓存**：前端调后端命令统一走 `services/ipc/core.ts` 泛型 `invokeIpc` 或 `serviceRunner.ts` 的 `createServiceRunner`（模块级默认日志级别放 `defaults`，不在每个请求里重复写 `{ level: "info" }`）；读请求在途单飞/持久缓存/按键缓存统一用 `services/ipc/singleFlight.ts`（写操作禁止去重）。连接错误解析与本地化统一用 `services/ipc/errors.ts` 的 `formatConnectionError` / `localizeConnectionError`。
- **原生事件订阅**：Tauri `listen` 及多订阅生命周期统一用 `src/services/nativeEvents.ts`（`subscribeNative` 同步返回幂等退订函数；`createDisposerGroup` 的 `track`/`dispose` 兼容异步返回退订函数并在组释放后自动释放迟到的句柄），业务代码不再各写 `disposed` 标志和迟到 unlisten 补丁。终端 envelope 事件经 `src/events/terminalEventBus.ts` 单桥 + topic Map 按事件名分发，不为每个订阅者注册一次原生 `listen`。
- **Shell 与组件复用**：工作区壳控制器 `useWorkspaceShellController` 的结果通过 `src/composables/workspaceShellContext.ts` provide/inject 共享给 `WorkspaceRouteFrame`，不在 `AppShell` 逐个透传纯转发 prop；Host-key/凭证输入/密码保存三个阻塞认证弹窗共用 `AuthPromptDialogShell.vue`（`HostKeyDialog` 内部用 `useI18n` 提供默认文案，调用方只传覆盖值）；远程桌面的工具栏、状态浮层与共享样式分别复用 `RemoteDesktopToolbar.vue`、`RemoteDesktopOverlay.vue`、`src/styles/remote-desktop.css`，协议专属控件经 slot/props 扩展。外层 `v-if` 直接卸载弹窗实例的退场保活才用 `useDialogExitTeardown`（内层内容稳定由 `ModalContent` 的 `ModalBody` 缓存负责）。

## 安全、凭证与数据保护

- Tauri 权限保持最小化；新增 native 能力前先确认已有命令或插件能否满足，不放宽 CSP、窗口、文件系统或外部打开权限。
- 凭证列表接口不返回密码、私钥或私钥密码；秘密由后端存 keyring 加密保管。
- 连接级密码（连接弹窗填写、不入凭证库）加密存于连接记录，随连接删除销毁，密文只经 `connection_get` 单次下发，列表仅暴露 `passwordSet`：
  - `connection_update` 语义：未携带 = 保留，显式变更 = 复位保存询问（`merge_connection_password_update`）。
  - 连接成功后询问提升到凭证管理：候选包括连接级密码（`passwordSet`）及凭证弹窗"临时使用"且本次连接验证成功的密码/密钥（`prepareOpenOptions` 对无凭证覆盖的新尝试作废旧内存候选）；密钥模式无凭证的 SSH 连接只有这条临时输入成功路径。
  - 未保存且未勾选免询问（`passwordPromptDismissed`）时每次连接成功都询问，弹窗排在 host-key/凭证输入等其它弹窗之后。串口/Telnet 连接级密码仅用于带内登录代填（startup auth），open 成功不代表验证它，不询问保存。VNC `authPassthrough` 透传模式下 open 的 connected 不代表认证成功，由 VNC 面板 RFB connect 后调 `notifyVncAuthenticated` 触发。
- SSH 主机公钥经用户确认后信任，首次连接展示指纹。SFTP host key 存应用数据目录以保持稳定设备指纹。
- 内置 FTP/SFTP 服务端密码存 OS keyring（service `com.liushicong.xterm`，account `file-service-password`），配置快照只给 `passwordSet`。不在启动主线程同步读 keyring（Secret Service D-Bus 会阻塞窗口创建）：`FileServiceService::ensure_password_loaded` 用独立 `OnceCell` + `spawn_blocking` 在首次读配置或启停服务前加载，不占 `file_service_operation_lock`。
- 会话录制：`session_recording_append` 只接受原生保存对话框（`session_recording_choose_file`）刚选出的路径（上限 128 条授权、优先保留活跃句柄）；磁盘写/轮转在 `spawn_blocking` 执行，闲置 30s 句柄由按需启动、全关后自退出的周期任务回收。
- 涉及本地路径、注册表、keyring、数据库和日志迁移的改动必须处理失败模式。

## 日志与代码组织约定

- 后端日志用 `crate::logging::event(scope, action)` 或显式 `target: "<scope>"` 的 `log::<level>!`，scope 为点分逻辑名（如 `terminal.serial`），不用默认模块路径（panic/启动应急除外）。日志按日写 `<log_dir>/YYYYMMDD.log`（逐条 flush，保留 7 天 / 最多 14 个文件），`panic.log`、`startup-error.log` 超 4 MiB 截尾；级别存 settings `logLevel`，`log_level_set` 立即生效，低级别时钳制 russh/keyring/mio/tao 等嘈杂 crate。相关命令：`log_level_get/set`、`log_files_list`、`log_file_tail`、`log_files_prune`、`log_dir_open`。
- 前端日志统一 `createLogger("frontend.<area>.<module>")` + 点分事件名（`src/utils/logger.ts`），启动经 `src/services/logging.ts` 同步后端级别；生产模式 error/warn 转发到后端日志文件。
- 右键菜单在主窗口内以 DOM 渲染（`ContextMenu.vue` / `ContextMenuPanel.vue` / `contextMenuIcons.ts`），状态与动作分发在 `src/services/contextMenu.ts`。VNC 面板 `VncDesktopPane.vue` 替代 `TerminalPanel.vue`（后端 `terminal/internal/protocols/vnc/` 起 127.0.0.1 WebSocket↔TCP 桥并在 Rust 侧完成 RFB None/VNC-DES 认证，其它安全类型退化透传由 noVNC 应答）。RDP 后端在 `terminal/internal/protocols/rdp/`（`rdp` feature 门控，IronRDP，Rust 侧完成 TLS/NLA 并复用 `loopback_bridge.rs` 跑自定义二进制帧协议：下行脏矩形 RGBA，上行键鼠/缩放/剪贴板）。

## 文档与提交

- 代码是主要文档。除非影响安装、运行、权限、安全模型、打包发布或外部集成，不新增独立 Markdown 文件（禁止 `SUMMARY.md`、`WORK_REPORT.md` 等总结文件）。注释写"为什么这样做"和"失败时会怎样"，不复述代码。文档描述当前状态与规则，不写变更流水账。
- 反模式：未读实现就改命令/capability/交互；为绕过局部问题加宽泛权限；为单功能加全局状态或新依赖。
- Git：仅在用户要求时提交。提交前先参考 `git log` 近期格式，将全部变更一次性提交，信息沿用 `类型(中文范围)：中文说明`（如 `fix(系统)：修复终端交互`），提交后核对提交内容与工作区状态。
