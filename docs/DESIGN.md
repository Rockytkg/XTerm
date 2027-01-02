# XTerm 设计与实现手册

[返回首页](../README.md) · [仓库协作约定](../AGENTS.md)

本手册描述 XTerm 当前的架构、数据流与界面约束。仓库级命令、编码与安全细则以根目录 `AGENTS.md` 为准。

## 追踪一次连接的数据流

Vue 组件处理交互 → Pinia store / composable 管理状态 → `src/services/` 封装 IPC → Rust 命令（`command_registry.rs`）调用协议实现 → 后端事件推送回前端。排查断开或重连问题时反向检查：事件关联的会话 ID、订阅释放时机、视图销毁顺序。

| 修改目标 | 首先检查 |
| --- | --- |
| 新增会话选项开关 | 存储模型、工作区双向映射、前端白名单、连接弹窗、侧边栏实时能力通道（链路详见 `AGENTS.md`） |
| 终端渲染与输出 | 当前视口、输出分片与队列、WebGL 上下文恢复与 DOM 回退 |
| 文件预览 | 内容嗅探（魔数优先于扩展名）、大小限制、读取取消、关闭后的资源释放 |
| 构建与体积 | `vite.config.ts`、离线 PDF 资源插件 `tooling/vite/pdfjs.ts` |

生产构建用 Oxc 压缩 JS、Lightning CSS 压缩样式；大型预览引擎从功能入口动态 `import()`。Rust release profile 开启 `opt-level = "z"`、`lto = true`、`codegen-units = 1`、`strip = true`。对比产物体积时分开统计首屏同步模块与按需 chunk。

## 界面与路由结构

- `src/layouts/AppShell.vue`：桌面窗口壳层（标题栏、主导航、路由出口）。
- `src/views/SessionsView.vue`（`/sessions`，`/` 重定向至此）：连接列表与新增/编辑/删除，进入工作区。
- `src/views/DashboardView.vue`（`/workspace`）：活动工作区，含终端面板 `TerminalWorkspacePane.vue` 与按会话能力挂载的 `SftpPanel.vue`。
- `src/views/KeysView.vue`（`/keys`，`/credential-graph` 重定向至此）：密码与 SSH 私钥凭证管理，内嵌凭证关系图谱。
- `src/views/ScriptsView.vue`（`/scripts`）：脚本库（新建、编辑、导入导出、更新检测）。
- `src/layouts/SettingsLayout.vue`（`/settings`）：设置壳层；子页面组件在 `src/views/settings/`，分组为通用（General）、路径（Paths）、外观（Appearance）、终端（Terminal）、关键字高亮（KeywordHighlight）、编辑器（Editor）、传输（Transfer）、快捷键（Shortcuts）、关于（About）。
- 状态栏 `src/layouts/shell/ShellStatusBar.vue`：连接状态、远端目录、延迟等指标；左侧快捷按钮（`QuickButtonDialog.vue` 配置、右键菜单管理）一键发送文本或运行脚本。快捷按钮文本支持转义序列与 `\d<毫秒>` 暂停标记（语法表见 `SCRIPTING.md`）。
- 持久化位置：连接、凭证元数据与设置存 `redb`（`data.redb`）；脚本、高亮方案、快捷按钮分别存数据目录下的独立 JSON 文件 `scripts.json`、`highlight-schemes.json`、`quick-buttons.json`（写入走同目录临时文件原子替换）。备份数据目录时包含 `data.redb` 与这三个 JSON 文件。

## Deep Link 与单实例

deep-link 支持 `ssh://` 与 `telnet://`（scheme 大小写不敏感）。

- **统一 pending 队列**：后端所有来源的 URL 一律先推入 `app.rs` 的 `PENDING_DEEP_LINKS` 队列，再 emit `"deep-link://pending"` 作为催拉通知（通知无负载，避免 listener 注册前直发事件丢 URL）。
- **前端消费**：`src/composables/useDeepLinkHandler.ts` 同时监听 `onOpenUrl`、监听 `"deep-link://pending"` 并调 `deep_link_pending_drain` 串行多轮拉取，启动时另读 `getCurrent()`。URL 经 `terminal_resolve_uri` 解析为临时连接对象，连接与跳转留在工作区层。
- **非 Windows 单实例**：注册 `tauri-plugin-single-instance`（不开 `deep-link` feature），插件回调把 argv 中受支持的 URL 入 pending 队列并恢复主窗口。
- **redb 文件锁前置拦截**：`Store::open` 在 Tauri 插件 setup 之前执行；若返回 `AlreadyOpen`，当前进程直接按第二实例处理——Windows 走 `handle_second_instance`，非 Windows 走 `forward_to_running_instance`（Linux 经 D-Bus/zbus 按插件协议转发给首实例）——随后 `process::exit(0)`。
- **Windows 自有单实例与转发**：命名 mutex `Global\com.liushicong.xterm.single_instance` 判重；主窗口 HWND 注册私有 Win32 property `com.liushicong.xterm.single_instance.main_hwnd` 供 `EnumWindows` 精确定位（禁止用窗口标题、进程名或模糊 class 名查找）。二次启动参数经 `WM_COPYDATA` 发送给首实例，由 `install_deeplink_subclass` 接收后入 pending 队列。

## 前端类型与状态基础设施约束

- **TypeScript 基线**：`src/` 全部为 `.ts` 或 `<script setup lang="ts">`，`pnpm typecheck` 在 `strict` 下检查源码与全部 SFC 模板。纯类型导入必须 `import type`，相对导入显式带 `.ts`（或 `.vue`）后缀；仅用可擦除 TS 语法（无 `enum`/`namespace`/参数属性），使 Node 24 无需构建步骤即可直接运行 `.test.ts`。组件 props/emits 用类型化声明，模板里不写未收窄的 `$event.target.*`（用具名 script handler 收窄 `currentTarget`）。
- **会话与 profile 一致性**：会话成员与标签顺序唯一数据源是 `sessionInstances` Map（Map 迭代顺序即标签顺序，标签重排直接重排 Map）；`sessionRegistry` 只负责运行期字段与后端 id/openRequest 路由索引，组件通过 store action 而非裸 registry 写运行期状态。连接 profile 的读改写全部走 `connectionProfileWriter` 按连接 id 串行队列（含目录乐观补丁与失败回滚重放），侧边栏与凭证流共用一条写通道。
- **IPC / 事件底座**：泛型 `invokeIpc` + `createServiceRunner` 统一日志 scope、脱敏摘要与级别；读请求单飞/缓存只用 `singleFlight.ts` 的显式策略（写操作从不自动去重）。Tauri 原生事件订阅走 `services/nativeEvents.ts` 的同步 disposer / disposer group，统一处理“退订发生在 `listen` Promise 完成之前”的竞态；终端事件只有一条 `terminal-event` 原生监听，内部按 topic Map 分发。
- **壳层与复合 UI 复用**：`AppShell` 将 `useWorkspaceShellController` 结果 provide 到 `workspaceShellContext`，路由帧 inject 消费，消除跨层纯转发 props。远程桌面面板（VNC/RDP）共享工具栏与状态浮层组件及 `remote-desktop.css`，连接/前台守卫、滚轮累计、剪贴板写入与异常断开标记统一在 `useRemoteDesktopPane` 实现；三个认证质询弹窗共享 `AuthPromptDialogShell` 骨架与禁止外部关闭、模态栈回焦规则。

## 核心子系统设计

### 终端

- 偏好（字体、字号、行高、内边距、光标、滚动）来自设置；终端 addon 集中在 `src/utils/terminal/addons/`：输出、尺寸同步、搜索、剪贴板（OSC 52）、桌面通知（OSC 9/777）、超链接、Unicode 11、连字、进度序列、关键字高亮、脚本桥接、trzsz 等默认加载；WebGL 渲染器独立开关（软件光栅与上下文丢失回退策略见 `AGENTS.md`）。
- **会话归属不变量**：每次 activation 绑定固定的 channel lease 与 generation；异步回调、写入队列与防抖 resize 必须绑定创建时的 session/channel/generation，拒绝跨会话同步。资源释放顺序：停止新输入 → 排空最后输出 → 解除订阅 → 清理本地状态。
- **内存与渲染预算**：工作区只保留当前活跃终端实例，切换会话从输出快照恢复；后台标签页约 30s 后挂起输出通道（`backgroundSessionSuspender.ts`），回前台恢复。输出按大批次分片写入 xterm.js，降低高吞吐下的 WebView 刷新频率。
- 尺寸变化同步到 Rust 会话；连接失败写入终端并给 Toast/状态提示，不只打控制台。

### 关键字高亮

- 运行时按"方案 → 规则"组织：方案绑定一个或多个终端主题（字段 `themes`），同一主题只能归属一个方案；连接会话选项开启关键字高亮且当前终端主题被方案绑定时生效。
- 渲染只扫可视区域上下各 4 行 overscan，每行最多 32 处匹配，按帧分批扫描；在 `onWriteParsed`、渲染与滚动事件上做增量更新。
- 管理 UI：`src/views/settings/KeywordHighlightSettingsView.vue` 与 `KeywordHighlightSchemeEditor.vue`；导入合并进现有列表，导出走原生保存对话框。格式与规则语法见 `HIGHLIGHTING.md`，示例在 `examples/highlight-schemes/`。

### 脚本引擎

- 脚本主体在独立 Web Worker 沙盒中执行，通过异步 RPC 调用主线程的 `xterm.*`；Worker 无 DOM、无 Tauri 桥，网络/存储/宿主全局被屏蔽（同 realm 尽力隔离，兜底靠 CSP 与原生授权对话框）。Worker 启动失败标记本次运行失败，不回退主线程；仅 Node 测试环境直连执行。
- 停止脚本即 `terminate()` 强杀 Worker；敏感文件/记录能力一律经原生对话框授权。元数据用油猴风格 `==XTermScript==` 头块。完整契约见 `SCRIPTING.md`，示例在 `examples/scripts/`。

### SFTP

- 仅在会话具备 SFTP 能力时出现；上传/下载/删除有进度或确认反馈，新建/重命名/路径跳转保留错误提示。
- 文件列表 `src/components/sftp/SftpFileTable.vue` 使用固定行高虚拟渲染；拖放上传与右键菜单改动后需手动验证。

### 内置文件服务器（TFTP / FTP / SFTP）

- 分层：`FileServiceService` 管配置持久化、适配器选择与单一 runtime 生命周期；`src-tauri/src/file_service/` 下 `tftp/`、`ftp/`、`sftp/` 各自封装协议细节，不读前端状态。
- TFTP：Tokio 原生 UDP socket 实现 RFC 1350/2347/2348/2349，独立传输 TID、ACK/DATA 重传与 OACK 选项协商。请求文件名允许末尾 CR/LF，去除后须为非空可打印 ASCII，保留空格。仅上传目标不存在时回溯校验已有父目录。错误包使用固定英文消息，本地日志保留系统错误，Debug 级别的 tftp.request.filename 记录原始文件名字节与转义文本。
- FTP：`libunftp` + 自定义 `FtpStorage`（`ftp/storage.rs` 实现 `StorageBackend<DefaultUser>`）：负责 120s 数据停滞超时、`.part` 原子落盘、REST/ABOR 支持；`passive.rs` 管主动/被动模式与被动端口范围。
- SFTP：`russh` + `russh-sftp`，支持 password auth、目录列表、stat、断点 offset 读写与持久化 host key。
- 共享目录隔离：三种协议都以 `shared_dir` 为根；FTP `FtpStorage` 对 canonicalize 后的路径校验 `starts_with(root)` 防符号链接/父目录逃逸。
- 凭据与密码：配置持久化 `protocol`/`bind_ip`/`port`/`shared_dir`/`username` 等，快照只暴露 `password_set`；密码存 OS keyring（account `file-service-password`），首次读取或启停服务前经 `ensure_password_loaded` 异步加载。
- 防火墙与事件：控制端口与被动端口规则由同一生命周期添加/清理，停止服务先等监听任务退出再删规则（`file_service/firewall.rs`）。`TransferRegistry`（`transfer.rs`）统一记录三协议传输状态并发布协议无关的 `file-transfer` 事件。

### 设置页

- 修改尽量即时生效并持久化偏好；路径迁移、日志级别、开发者工具、更新检查给明确反馈。恢复默认设置不得删除已保存连接与凭证。

## 视觉、布局与样式约束

- 风格：高密度桌面工具界面，浅色/深色主题信息层级一致，高风险操作反馈明确；不做 landing page。
- 样式入口与分层：
  - `src/styles/index.css`：全局样式清单入口（首行声明 `@layer` 层序，再用原生 CSS `@import` 集中内联 `tokens.css`、`base.css`、`global.css` 与各功能 CSS partial），仅由 `main.ts` 导入一次。组件不得再副作用 import 全局 partial（避免异步 chunk 改变同层规则先后顺序）；根节点与外壳高度链统一用 `100%`（禁止在 `html/body/#app` 与页面壳容器上使用 `block-size: stretch` 尺寸关键字，避免循环尺寸解析导致页面高度塌缩露出底层背景），只维护自身 `<style scoped>`；共享 `ui-*` 原语（`ui-button*`、`ui-input*`、`ui-nav-item*` 等）定义在 `src/styles/ui-primitives.css` 的 `@layer components` 中，基础类在前、修饰类在后并用选择器组共享基础属性；`src/components/sftp/markdownPreview.css` 因覆盖未分层 scoped 样式而刻意保持未分层，经 `<style src>` 引入。构建使用 Vite 默认 PostCSS 管线解析 `@import` 与资源 URL，并由 Lightning CSS 负责压缩与嵌套降级。
  - Token 只在 `src/styles/tokens.css` 维护：`--bg-*`、`--text-*`、`--border`/`--border-light`、`--accent*`、`--success`/`--warning`/`--danger`/`--info`（含 `*-bg` 变体）、`--radius-*`、`--shadow-*`、`--ease-default` 等。
  - `uno.config.ts`：只维护指向 `var(--*)` 的 `theme` 映射（`colors`/`fontFamily`/`borderRadius`）与纯原子工具 shortcut（`text-xs`–`text-xl` 语义字号、`ui-fill-inline`/`ui-fill-block`、直接输出原生 `box-shadow`/`font-variant-numeric` 的 `shadow-*`/`tabular-nums`）。元素重置统一由 `index.css` 的 `@unocss/reset/tailwind.css` 提供，preset 变量预检关闭（`preflight: false`，避免在每个节点写入数十个 `--un-*` 自定义属性拖慢样式重算）；`content.pipeline.include` 只扫描模板/HTML，并用 `blocklist` 排除代码字符串/变量 token 名误生成的死工具类。不在 `uno.config.ts` 中编写组件类 shortcut。
  - 全局基础层：`@unocss/reset/tailwind.css` 与 `@xterm/xterm/css/xterm.css`。
- 样式决策顺序：现有 token → 现有 `ui-*` 原语 → 现有功能组件类 → 模板局部用 UnoCSS 原子类微调 → 多处复用时沉淀为功能 CSS partial 中的语义类 → 局部结构/伪元素/第三方覆盖写 `<style scoped>`。单页一次性结构不新增全局 class，也不为原子工具类叠加多余的 `!`。

字号体系（全局唯一标尺，根字号 `--ui-font-size` 默认 14px）：

- `--font-size-*` 一律用 `rem` 锚定根字号，跟随「外观 → 界面字号」缩放，不受父容器字号影响（禁用 `em` 型 token，防止嵌套引用复利缩小）。
- UI 文本的字号只能用 `--font-size-*` token 或模板/shortcut 中的 `text-xs`–`text-xl` 语义类（`uno.config.ts` shortcuts 定义，仅输出 `font-size`、不带 `line-height`）：

  | Token / 类名后缀 | 值 | @14px | 用途 |
  | --- | --- | --- | --- |
  | `xs` | `0.7143rem` | 10px | 仅限紧凑计数/角标徽章，不用于正文 |
  | `sm` | `0.7857rem` | 11px | 辅助说明、提示、表头、快捷键、状态标签 |
  | `base` | `0.8571rem` | 12px | 正文、按钮、输入控件、标签（同尺寸正文优先靠容器继承，不重复声明） |
  | `md` | `0.9286rem` | 13px | 主标签、菜单与下拉选项、强调数值 |
  | `lg` | `1rem` | 14px | 区块标题、强调正文 |
  | `xl` | `1.0714rem` | 15px | 对话框标题、页面大标题 |

- UI 层禁止裸 `em`（如 `0.8214em`）和 `text-[...em]` 任意值。仅允许例外：富文本/Markdown 文档流内部相对正文的比例（`markdownPreview.css` 的标题/表格/正文 `code`、`ReleaseNotes.vue` 与富文本弹窗内 `code`）、CodeMirror 编辑器专属字号、启动兜底 `fatalErrorOverlay.ts` 固定 px、受行高变量约束的 `PreviewGrid` 单元格。
- 级联顺序：严格使用标准层序 `@layer reset, tokens, base, components, utilities`（声明于 `src/styles/index.css` 首行；`index.html` 首屏内联关键样式也声明同一层序以防 FOUC，两处必须保持一致）。`components` 承载语义组件类，`utilities` 在最后承载 UnoCSS 原子类与 `text-*` 字号类，模板上的工具类可直接覆盖组件默认值。
- 主题：`:root[data-theme="dark"]` / `:root[data-theme="light"]` 属性选择器切换 token，色值用 `oklch()`；主题与外观不依赖 `@media (prefers-color-scheme)` 分支。所有换肤入口（标题栏、设置切换、`auto` 跟随系统）统一经 `useAppPreferences` 调用 `services/themeTransition.ts` 串行过渡执行器应用：换肤期间用 `theme-switching` 类同步禁用元素颜色过渡并在换肤后移除；View Transition 动画在 Linux WebKitGTK 用纯 `opacity` 淡入（`--theme-fade-duration`），其他引擎用径向 `clip-path`（`--theme-transition-duration`）。
- 最小窗口基准：`tauri.conf.json` 窗口 `minWidth: 960`、`minHeight: 600`（初始 1180×720）；全局最小画布用 `--viewport-min-inline` / `--viewport-min-block`。填充容器宽度用 logical size shortcut（如 `ui-fill-inline`），不用百分比宽度工具类或内联百分比宽度。
- 适配手段：优先 Flex/Grid、`clamp()`、Container Queries、Anchor Positioning（带回退）与 View Transitions；布局分支用 Container Queries，不新增 `@media` 布局断点。
- 组件与交互：按钮用 lucide 图标 + `ui-button-*`（图标继承当前文本色，图标按钮给 `aria-label`）；输入复用 `ui-input`、`UiSelect.vue`；表单/连接配置/host-key 确认用弹窗，短反馈用 Toast；卡片不套大卡片；焦点态保留 `--accent-glow`。原生元素不写 `title` 属性（用 `AppTooltip`）。
- 弹窗焦点：所有 Dialog/AlertDialog 统一经 `ModalPortal` + `ModalContent.ts`（`DialogContent`/`AlertDialogContent`）接入 `modalStack`。初始主输入用 `data-autofocus`（由 `ModalContent` 在 open-auto-focus 同步处理），关闭/回父窗的焦点交接只由 `composables/modalStack.ts` 在 `active` 的 post-flush 监听里执行一次，弹窗自身和业务代码不再加 `setTimeout`/延迟回焦。IME 组合态 Esc 由 `ModalContent` 统一拦截。会话键盘输入面（xterm、RDP、VNC）统一用 `useSessionInputFocus` 把响应式条件注册到单一焦点协调器 `services/sessionFocusCoordinator.ts`（按输入面身份用 Set 管理注册项，同会话后注册优先；窗口键盘焦点为单槽资源，协调器只持有单份待交付意图、按 sessionId/前台在交付时解析目标，调用方只发起一次意图，不自行 `nextTick` 或延时补焦；全局只挂一套 `focusin`/`pointerdown`、`IntersectionObserver` 与窗口焦点监听，并订阅原生 `onFocusChanged` 统一做幂等焦点交付，各面板不自行挂焦点监听或跑帧轮询），输入面标 `data-session-input`（显式操作默认聚焦，自动恢复传 `{ force: false }` 不抢可见控件）；全局/SFTP 快捷键经 `isAppShortcutAllowed` 避开模态、菜单、文本输入与已消费事件。

## 动效与国际化

- 应用动效统一经 `src/utils/motion/index.ts`：DOM 补间用 WAAPI（`element.animate()`），循环与状态切换用 CSS keyframes/transition，路由/主题/侧栏切换用 View Transition API；不引入 GSAP 等动画库。
- 时长与缓动只读 token（`tokens.css`）：`--motion-duration-quick`（70ms）、`--motion-duration-base`（110ms）、`--motion-duration-slow`（180ms）、`--motion-duration-spin`（800ms）、`--motion-ease`、`--motion-ease-exit`；旋转共享 `motion-spin` keyframes。sortablejs 拖拽参数经 `getSortableMotion()` 读同一来源。
- 终端输入、输出、滚动、尺寸同步与 xterm 渲染链路禁止接入应用级动效。动效须跟随 `prefers-reduced-motion`（CSS 媒体查询 + JS `motionEnabled()`）。
- i18n 文案在 `src/i18n/locales/zh-CN.ts` 与 `en-US.ts`：新增用户可见文案必须双语同步（语义以中文为准），模板不写死中文字符串。

## 修改前检查清单

1. 复用了现有 token、`ui-*` 原语、组件与 composable？
2. 同时验证浅色与深色主题、960×600 最小窗口布局？
3. 新文案同步了 `zh-CN.ts` 与 `en-US.ts`？
4. 涉及 Tauri 命令、capability、文件系统、凭证或网络权限时同步了注册与最小权限配置？
5. 跑过对应的 `pnpm build`、`pnpm test`、`cargo check`？界面/窗口/SFTP/终端/权限改动用 `pnpm tauri dev` 手动验证？
