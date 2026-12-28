# 终端脚本手册

[返回首页](../README.md) · [可导入示例脚本](../examples/scripts/)

脚本在当前活动会话上模拟人工键入并发送真实输入。调试设备脚本时先记录各步骤的预期提示符，每次发送后等待明确回显并设置超时；超时后先检查设备状态，盲目重跑可能重复执行已生效的命令。

最小测试脚本（只弹一条提示）：

```js
// ==XTermScript==
// @name        首次运行
// @version     1.0.0
// ==/XTermScript==

await xterm.alert("脚本已启动");
```

## 脚本库、快捷按钮与元数据

### 使用入口

1. 侧边栏进入 **脚本库** → **添加脚本**，填写脚本名、作者、作者主页、备注（作者与主页会被记住）；编辑器内容自动保存。
2. 连接终端会话，点击终端工具栏 **运行脚本** 选择脚本执行；也可在运行选择器中查看排队/运行状态：点击排队项取消排队，点击运行项停止当前脚本。

状态栏左侧快捷按钮可绑定"执行脚本"或"发送内容"。发送内容按从左到右顺序展开并逐段下发：

| 写法 | 含义 |
| --- | --- |
| `\n` `\r` `\t` `\0` `\e` | 换行、回车、制表符、NUL、ESC 控制字符 |
| `\x1b` `\u0041` `\u{1f600}` | 十六进制字节 / Unicode 码点 |
| `\\` | 字面反斜杠（`\\d500` 发送字面 `\d500`，不暂停） |
| `\d<毫秒>` | 暂停指定毫秒后继续发送，如 `enable\n\d300\nconfig t\n` |

暂停解析先于转义展开（实现在 `src/utils/terminalEscapes.js` 的 `splitTerminalSendContent`）。发送文本经脚本桥接走正常终端输入链路，与 `xterm.send` 语义一致。

### 脚本头（元数据）

脚本以油猴风格头块声明元数据，脚本库直接解析头块；改元数据即改头块：

```js
// ==XTermScript==
// @name        交换机开局配置
// @author      zhangsan
// @homepage    https://github.com/Rockytkg/XTerm
// @description 批量下发主机名与管理 VLAN
// @version     1.0.0
// @updateURL   https://raw.githubusercontent.com/Rockytkg/XTerm/main/examples/scripts/switch-provisioning.js
// ==/XTermScript==
```

| 字段 | 说明 |
| --- | --- |
| `@name` | 脚本名（必填，新建弹窗写入） |
| `@author` | 作者 |
| `@homepage` | 作者主页（脚本库中可点击打开） |
| `@description` | 备注 / 用途说明 |
| `@version` | 点分版本号（如 `1.2.0`），用于更新比较 |
| `@updateURL` | 远程同份脚本地址（可选），供更新检测拉取 |

- **更新检测**：带 `@updateURL` 的脚本可在脚本库工具栏点 **检查更新**，或在 **设置 → 通用 → 脚本** 配置自动检测间隔（关闭 / 每 12 小时 / 每天 / 每周）。远程 `@version` 更高时提示可更新版本，确认后整体替换为远程脚本内容。更新拉取由后端 `script_fetch_text` 执行（仅 http/https，上限 1 MiB）。
- **导入 / 导出**：脚本库导入本地 `.js`（解析头块，缺省 `@name` 时用文件名）；卡片导出经原生保存对话框写为 `.js`。
- 内置示例参考：`examples/scripts/switch-provisioning.js`（VRP 用户视图改主机名、建 VLAN；只改运行配置，选保存会写入设备全部未保存改动，提示符不符即停止、不回滚）与 `dcn-factory-reset.js`（神州数码恢复默认，清配置、自动登录重试与型号识别，运行前务必备份并独占会话）。

## 沙盒、授权与调度

### 执行沙盒

脚本体编译为 async 函数在**独立 Web Worker** 中执行，可直接顶层 `await`。Worker 内没有 DOM、`__TAURI__` 桥和本地存储；脚本只能调用 `xterm.*` 和使用标准 JS 能力（`JSON`、`Math`、`URL`、`TextEncoder`、`atob`、`structuredClone`、`Promise` 等）。

- **Worker 隔离**：死循环只占 Worker 线程，界面保持响应；点"停止脚本"执行 `terminate()` 强杀并回收内存。Worker 启动失败则本次运行报错，不回退到主线程（仅 Node 测试环境无 Worker API 时直连执行）。
- **注入式屏蔽**：引擎在脚本作用域形参中注入"访问即抛错"的占位值，屏蔽以下全局名：
  - 网络与外部通信：`fetch`、`XMLHttpRequest`、`WebSocket`、`EventSource`、`WebTransport`、`BroadcastChannel`、`Worker`、`SharedWorker`、`importScripts`。
  - 宿主桥：`__TAURI__`、`__TAURI_INTERNALS__`、`__TAURI_METADATA__`。
  - 全局对象与 DOM 相关：`window`、`self`、`globalThis`、`document`、`top`、`parent`、`frames`、`opener`、`location`、`history`、`navigator`、`screen` 等。
  - 存储：`localStorage`、`sessionStorage`、`indexedDB`、`caches`、`openDatabase`。
  - 动态代码：`Function`、模块加载（`eval` 在 strict 函数作用域内无法作为形参名遮蔽，直接调用亦受作用域限制）。
- **网络兜底**：Worker 继承应用 CSP，`connect-src` 不允许任意外联。沙盒属于同一 JS realm 内的尽力隔离，刻意构造的原型链访问仍可能触达 Worker 原生全局；导入第三方脚本前应审查内容。
- **完成时机与异步追踪**：运行器通过运行时追踪定时器、微任务与脚本创建的 Promise 链（`ScriptTaskPromise`），主体返回后须等托管的后台工作清空才标记完成。因此可以直接声明 `async function` 或调用辅助函数而不包 IIFE，主体返回后由异步函数继续发起的日志和终端操作也会生效：

```js
async function provision(hostname) {
  await new Promise((resolve) => setTimeout(resolve, 100));
  await xterm.sendLine(`sysname ${hostname}`);
}
provision("SW1");
```

已被 `try/catch` 或 `.catch()` 消费的 Promise 拒绝不会判为运行失败；未被消费的拒绝（含后台任务回调抛错）会终止脚本。

### 需用户授权的能力

以下能力只能走专用函数，由用户确认目标；**所有授权对话框的取消（含 `input` / `form`）都视为停止脚本**（运行状态记为已停止），唯独 `confirm` 的取消返回 `false`：

| 能力 | 函数 | 授权方式 |
| --- | --- | --- |
| 读本地 UTF-8 文本 | `xterm.readFile()` | 原生打开对话框选定文件（≤ 32 MiB） |
| 保存 UTF-8 文本 | `xterm.saveFile()` | 原生保存对话框选定路径（≤ 32 MiB） |
| 会话记录落盘 | `xterm.startRecording()` | 原生保存对话框选定文件 |
| 收集用户输入 | `xterm.input()` / `xterm.form()` | 应用内弹窗 |

`xterm.getScreen()`、`getBuffer()`、`searchBuffer()`、`isRecording()` 等读取函数均为异步 RPC，**必须 `await`**。

### 会话调度

- 同一终端会话同时只运行一个脚本，后续请求按 FIFO 排队；每会话最多排队 **20** 个，队满时新请求失败并提示稍后重试。不同会话互不阻塞。
- 运行期间状态栏脚本快捷按钮禁用。已停止、已完成或出错的脚本不影响该会话后续队列。

## API 参考

所有 API 挂在 `xterm` 上。除 `log`、`session` 外均为 async，需 `await`。

### 发送输入

```js
await xterm.send("system-view");      // 发送文本，不追加回车
await xterm.sendLine("sysname SW1");  // 发送文本并追加 \r
await xterm.press("ctrl+c");          // 发送命名按键
```

`press(key)` 支持的按键名（不区分大小写）：

- 控制与编辑：`enter`、`tab`、`esc`（或 `escape`）、`backspace`（按会话设置发 `\x08` 或 `\x7f`）、`space`
- 导航：`up`/`down`/`left`/`right`、`home`/`end`、`pageup`/`pagedown`、`insert`/`delete`
- 功能键：`f1`–`f12`
- 组合控制键：`ctrl+<字母>`（`+` 或 `-` 分隔均可，如 `ctrl+c`、`ctrl-z`）

未知键名抛 `TypeError`，不静默发送错误序列。

### 等待与读取新输出

匹配基于剥离 ANSI 控制序列后的可读文本；命中的内容会被消费，后续等待不会重复命中同一段输出。等待超时默认 **10000 ms**，`timeout <= 0` 表示永不超时。

```js
await xterm.waitFor("[SW1]", 5000);                  // 返回匹配文本；第三参数可自定义超时错误消息
await xterm.waitFor("[SW1]", 5000, "未等到系统视图提示符");
await xterm.waitForAny(["[SW1]", "[SW2]"], 5000);    // 任一模式命中
const text = await xterm.read(1000);                 // 收集接下来 1 秒内的输出（默认 1000ms）
const screen = await xterm.getScreen();              // 当前可视区域文本（异步，await）
```

未消费输出缓冲有字符上限（约 128K 字符，超出裁剪保留尾部），避免无限输出撑爆内存。

#### 结构化匹配 `expect` / `expectAny`

```js
await xterm.sendLine("display version");
const hit = await xterm.expect(/uptime is (\d+) days/, 8000);
// hit = { text, groups, before }
//   text:   匹配文本
//   groups: 正则捕获组数组（字符串模式时为 []）
//   before: 自上次消费点到本次匹配起点之间的输出（命令回显 + 结果正文）

const branch = await xterm.expectAny(["[SW1]", /Error|Failed/], 5000);
// branch.index 为命中模式在数组中的序号（从 0 开始）
```

`expectAny` 同时可命中多个模式时，**输出中位置最早者胜出**；起始位置相同则数组靠前者优先。消费与超时语义同 `waitFor`。

#### 超时重试选项

四个等待函数的第二参数都可传选项对象代替数字 `timeout`：

```js
const hit = await xterm.expectAny([CONFIRM, /[#>][ \t]*$/], {
  timeout: 5000,                    // 单轮超时 ms，默认 10000；<= 0 永不超时
  retryDelays: [500, 1000, 2000],   // 每轮超时后的等待 ms 数组；默认 [0]（超时后自动探针一次）；[] 关闭重试
  retryInput: "\r",                 // 等待延迟后发送的探针输入，默认 "\r"；传 null 只等待不发送
  message: "多次检测后仍未出现确认提示", // 最终超时错误消息（也接受 options.timeoutMs）
});
```

上例共最多 4 轮检测；前 3 轮超时在内部处理（按 `retryDelays` 延迟后发 `retryInput`），最后一轮仍超时才抛 `SCRIPT_WAIT_TIMEOUT`。

#### 发送并捕获 `sendAndExpect` / `runCommand`

`sendAndExpect(command, patterns, options)`：发送命令（发送前清除未消费的旧输出，避免历史提示符抢先命中）后按 `expectAny` 语义等待一个或多个模式，返回 `{ text, groups, before, index }`。选项同上面的超时重试对象。

`runCommand(command, options)`：封装提示符等待、分页应答与分页输出合并：

```js
const result = await xterm.runCommand("dir", {
  prompt: /[#>][ \t]*$/,   // 必填：结束提示正则
  more: /-+\s*more\s*-+/i, // 可选：分页提示正则
  moreInput: " ",          // 可选：分页应答输入，默认空格
  maxPages: 100,           // 可选：最大翻页次数上限，默认 100
  timeout: 10000,
  retryDelays: [500, 1000, 2000],
});
result.output; // 合并后的命令输出（不含最终提示符与分页提示）
result.pages;  // 实际翻页次数；另含最终匹配的 text / groups / before
```

所有等待与命令 API 共享同一条消费流，**不要在同一脚本中并发调用多个等待/命令**。

### 等待、弹窗与表单

- `await xterm.sleep(ms)`：暂停指定毫秒。

弹窗消息支持 `html: true` 富文本（`input`/`confirm`/`alert`/`form` 均适用）：纯文本模式下 `\n` 直接换行；HTML 模式经 `src/utils/sanitizeHtml.js` 白名单重序列化消毒——保留排版标签（`p`/`br`/`b`/`strong`/`i`/`em`/`u`/`s`/`code`/`pre`/`span`/`div`/`ul`/`ol`/`li`/`blockquote`/`h1`–`h4`/`hr`/`table`/`thead`/`tbody`/`tr`/`th`/`td`/`a`），未知标签解包保留子节点，`script`/`style`/`iframe`/表单控件连同内容剥除；`a` 只保留 `http:`/`https:`/`mailto:` 协议的 `href`（自动加 `target="_blank" rel="noopener noreferrer"`）。

```js
const name = await xterm.input("请输入主机名", { defaultValue: "SW1", required: true });
const ok = await xterm.confirm("确认下发配置？"); // true / false
await xterm.alert("<b>配置完成</b>", { html: true });
```

`input(messageOrOptions, options?)`：支持 `defaultValue` / `placeholder` / `required` / `type` / `pattern` / `message`（自定义错误文案）。

`form({ title, message?, fields })`：一次弹出多字段表单，提交返回 `{ [key]: value }`。字段属性：

| 属性 | 说明 |
| --- | --- |
| `key` | 必填，结果对象属性名 |
| `label` | 显示标签，缺省用 `key` |
| `type` | `text`（默认）/ `password` / `select` / `switch` / `url` / `email` / `phone` / `number` |
| `defaultValue` | 默认值 |
| `placeholder` | 占位提示 |
| `options` | `select` 的选项数组（字符串或 `{ label, value }`） |
| `required` | 必填，未填阻止提交并提示 |
| `pattern` | 自定义验证正则（`RegExp` 或源码字符串；带 `g`/`y` 标志时自动复制去状态） |
| `message` | 自定义错误文案，覆盖默认提示 |

内置 `type` 校验规则（`formValidation.js`）：`url` 要求 `http:`/`https:` URL；`email` 匹配邮箱格式；`phone` 为中国大陆手机号（`^1[3-9]\d{9}$`）；`number` 为有效有限数字（`Number.isFinite(Number(value))`）。

### 日志、缓冲区与文件

- `xterm.log(...)` 及 `console.log`/`info`/`debug`/`warn`/`error`：打印到 Web 控制台（DevTools），每条带 `[脚本名]` 前缀（log/info/debug/warn/error 经运行时 console 出口映射级别）。脚本日志**不写入应用日志文件，也不做额外限流**。
- `const text = await xterm.getBuffer()`：读取整个本地终端缓冲区文本（回退 + 屏幕，尾部空行已裁剪），只读无 UI 副作用。
- `const r = await xterm.searchBuffer(pattern)`：逐行检索（字符串按子串，或 `RegExp`），返回 `{ count, matches }`：`count` 为命中总行数，`matches` 最多 100 条 `{ line, text }`。
- `const content = await xterm.readFile()`：弹原生打开对话框读 UTF-8 文件（≤ 32 MiB）返回文本。
- `const path = await xterm.saveFile(content, { fileName: "result.csv", title: "保存结果" })`：弹原生保存对话框写 UTF-8 文本（≤ 32 MiB），返回实际写入路径；`fileName` 默认 `data.txt`（路径分隔符等非法字符替换为 `_`）。

```js
const hosts = (await xterm.readFile()).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
const results = [];
for (const host of hosts) {
  await xterm.sendLine(`ping ${host} count 3`);
  const hit = await xterm.expect(/0% packet loss|100% packet loss/, { timeout: 5000 });
  results.push(`${host}: ${hit.text}`);
}
await xterm.saveFile(results.join("\n"), { fileName: "巡检结果.txt" });
```

### 会话记录、会话控制与会话信息

```js
const path = await xterm.startRecording(); // 弹原生保存对话框选记录文件，返回路径
await xterm.sendLine("display current-configuration");
await xterm.waitFor("#", 10000);
await xterm.stopRecording();               // 冲刷收尾并返回路径
const active = await xterm.isRecording();
```

脚本正常结束**不会自动停止记录**（未调 `stopRecording()` 则继续记录，可在工具栏手动停）；脚本被中途停止时若记录保存对话框仍悬停，刚开始的记录会自动回滚。取消保存对话框 = 停止脚本。

串口波特率重检：

```js
const d = await xterm.redetectBaudRate();
// 返回 { serialPort, baudRate, confirmed }；不要求配置波特率为"自动"
// 会话不具备 serialBaudDetection 能力时抛错；检测期间终端输入被屏蔽
```

会话只读信息（不含密码、私钥等凭证）：

```js
xterm.session.id;          // 会话 id
xterm.session.label;       // 显示名
xterm.session.protocol;    // ssh / telnet / serial 等
xterm.session.host;        // 目标地址（串口为空串）
xterm.session.port;        // 端口（串口为串口名，如 "COM3"）
xterm.session.username;    // 登录用户名
xterm.session.capabilities.serialBaudDetection; // 是否支持波特率重检

await xterm.requireCapability("serialBaudDetection"); // 不支持时抛 SCRIPT_CAPABILITY_UNAVAILABLE
```

## 错误处理与运行边界

### 稳定错误码

错误对象的 `error.code` 取以下四种（`serializeScriptError` 序列化保留 `name`/`message`/`code`，能力错误另带 `capability`）：

| `error.code` | 触发场景 |
| --- | --- |
| `SCRIPT_WAIT_TIMEOUT` | 等待/expect/runCommand 最终轮超时 |
| `SCRIPT_COMMAND_ERROR` | 会话输入发送失败、目标会话断开等命令执行错误 |
| `SCRIPT_STOPPED` | 脚本被停止，或用户取消 input/form/文件授权对话框 |
| `SCRIPT_CAPABILITY_UNAVAILABLE` | 会话缺少所需能力（如 `requireCapability`、`redetectBaudRate`） |

```js
try {
  await xterm.expect(/[#>][ \t]*$/, 3000);
} catch (error) {
  if (error.code === "SCRIPT_WAIT_TIMEOUT") {
    xterm.log("提示符超时，执行兜底流程");
  } else {
    throw error;
  }
}
```

未捕获的错误使脚本以"出错"结束并弹 Toast 提示。

### 使用边界清单

- 脚本操作当前目标终端；目标会话断开时发送输入抛错。
- 后台标签页约 30s 挂起输出通道：脚本在后台标签运行时 `waitFor`/`read` 收不到新输出，执行脚本应保持该终端在前台；`getBuffer`/`searchBuffer` 读本地缓冲区，不受挂起影响。
- `readFile`/`saveFile`/`startRecording` 每次都会弹系统原生对话框由用户确认文件，脚本无法静默读写任意路径。
