# 终端关键字高亮

[返回首页](../README.md) · [暗色示例](../examples/highlight-schemes/network-ops-dark.json) · [亮色示例](../examples/highlight-schemes/network-ops-light.json)

## 生效条件

一条规则生效必须同时满足：

1. 方案绑定了当前终端主题（`themes` 包含该主题）。
2. 目标连接的会话选项中开启了 **关键字高亮**。

主题绑定规则：

- 一个方案可绑定多个主题，但**每个终端主题只能归属一个方案**：把某主题绑给方案 A 时，会自动从其它方案中移除该主题。
- 未绑定任何主题的方案不会生效。
- 常见做法：暗色与亮色主题各建一个方案分别配色，切换终端主题时高亮规则随之切换。

## 快速开始

1. 打开 **设置 → 关键字高亮**，点 **新建方案** 或 **导入**（可直接导入 `examples/highlight-schemes/` 下的示例）。
2. 在方案编辑弹窗选择 **生效主题**。
3. 添加规则：关键字或正则、颜色与生效方式。
4. 打开连接配置，在 **会话选项** 开启 **关键字高亮**。

示例方案：

- `network-ops-dark.json` / `network-ops-light.json`：覆盖日志级别（`%AAA/1/...`）、错误/警告/正常状态词、接口计数器（CRC、drops 等）、IP/MAC 地址。

导入后可用下面几行输出验证效果（示例方案突出 `DOWN`，避免误标 `no shutdown` 和零错误计数；高亮只做文本匹配，设备状态仍需结合上下文判断）：

```text
GigabitEthernet0/0/1 DOWN
no shutdown
0 input errors
enp3s0 UP 192.0.2.10/24
2001:db8::1/64
```

## 规则字段与 JSON 格式

规则编辑器字段与导出 JSON 字段对应关系：

| JSON 字段 | 编辑器选项 | 取值与说明 |
| --- | --- | --- |
| `matchType` | 匹配方式 | `"text"`（子串匹配，编辑器标签"文本"）或 `"regex"`（JavaScript 正则） |
| `pattern` | 关键字或表达式 | `text` 模式下可用 `\|` 分隔多个关键字共享同一颜色；`regex` 模式直接写表达式 |
| `caseSensitive` | 区分大小写 | 布尔值，默认 `false` |
| `effect` | 生效方式 | `"foreground"`（文字颜色）或 `"background"`（背景颜色，按亮度自动配对比色文字） |
| `color` | 颜色值 | 界面内为 `#rrggbb` 六位十六进制小写 |

规则按顺序参与匹配，同一行的多处匹配都会渲染。

导入/导出文件是 **JSON 数组**，每个元素为 `{ "name": "...", "rules": [...] }`。最小测试示例（保存为 `link-state.json` 导入并绑定当前主题，执行 `printf 'DOWN\ndown\nshutdown\n'`，前两行着色、`shutdown` 不着色）：

```json
[
  {
    "name": "链路中断",
    "rules": [
      {
        "matchType": "regex",
        "pattern": "\\bDOWN\\b",
        "caseSensitive": false,
        "effect": "foreground",
        "color": "#dc322f"
      }
    ]
  }
]
```

JSON 字符串中写正则边界用 `\\b`；在规则编辑器里直接输入 `\bDOWN\b`。

## 导入与导出行为

入口：**设置 → 关键字高亮** 工具栏 **导入**，方案卡片 **导出**（也可拖入 JSON 文件导入），均经原生文件对话框。

- **导入合并**：导入的方案追加进现有方案列表，保留已有方案。
- **不带主题**：导入结果 `themes` 为空数组，导入后须手动为方案选择生效主题。
- **按方案导出**：一次导出一个方案，文件内容为只含该元素的 JSON 数组，默认文件名 `keyword-highlight-schemes.json`。
- **宽容解析**（后端 `parse_imported_highlight_schemes`）：
  - 顶层接受方案数组或单个方案对象。
  - `matchType` / `effect` 大小写不敏感；未知值回落到 `text` / `foreground`。
  - `color` 接受 `#rgb`、`#rgba`、`#rrggbb`、`#rrggbbaa`（`#` 可省略、大小写不限），归一化为小写 `#rrggbb` 或 `#rrggbbaa`。
  - `caseSensitive` 省略时按 `false`。
  - 非法规则与无有效规则的空方案跳过并记日志；整份文件没有任何有效方案时导入报错。

## 性能预算与规则编写建议

渲染只覆盖可视区域上下各 4 行 overscan，每行最多 32 处匹配，按帧分批扫描，滚动和输出时增量更新，不全量匹配回退缓冲区。编写规则建议：

- 优先用文本匹配或带边界（`\b` / lookaround）的正则，避免大范围回溯表达式。
- 同颜色的多个关键字用 `\|` 合并到一条文本规则，减少规则条数。
- 颜色与所绑定终端主题底色保持足够对比度。
