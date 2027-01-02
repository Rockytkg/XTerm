import { defineConfig, presetUno } from "unocss";

export default defineConfig({
  // 元素重置已由 index.css 的 @unocss/reset/tailwind.css 承担；关闭 preset 变量预检，
  // 避免在每个元素与伪元素上写入 50 个无用 --un-* 自定义属性增加样式重算负担。
  presets: [presetUno({ preflight: false })],
  // shortcuts 与 default（原子工具类）统一放进 index.css 声明在 components 之后的
  // utilities 层，用于在模板上按需覆盖组件默认样式。
  outputToCssLayers: {
    cssLayerName: (layer) => (layer === "shortcuts" || layer === "default" ? "utilities" : null),
  },
  content: {
    pipeline: {
      // 只扫描模板与 HTML：.ts 代码里的方法名/事件名会被误提取为工具类。
      include: [/\.(vue|html)($|\?)/],
      exclude: ["dist/**", "src-tauri/**", "node_modules/**"],
    },
  },
  theme: {
    colors: {
      bg: {
        primary: "var(--bg-primary)",
        secondary: "var(--bg-secondary)",
        tertiary: "var(--bg-tertiary)",
        terminal: "var(--bg-terminal)",
      },
      text: {
        primary: "var(--text-primary)",
        secondary: "var(--text-secondary)",
        tertiary: "var(--text-tertiary)",
      },
      accent: {
        DEFAULT: "var(--accent)",
        hover: "var(--accent-hover)",
        active: "var(--accent-active)",
        light: "var(--accent-light)",
      },
      border: {
        DEFAULT: "var(--border)",
        light: "var(--border-light)",
      },
      success: {
        DEFAULT: "var(--success)",
        bg: "var(--success-bg)",
      },
      warning: {
        DEFAULT: "var(--warning)",
        bg: "var(--warning-bg)",
      },
      danger: {
        DEFAULT: "var(--danger)",
        bg: "var(--danger-bg)",
      },
      info: {
        DEFAULT: "var(--info)",
        bg: "var(--info-bg)",
      },
    },
    fontFamily: {
      sans: "var(--font-sans)",
    },
    borderRadius: {
      sm: "var(--radius-sm)",
      md: "var(--radius-md)",
      lg: "var(--radius-lg)",
      xl: "var(--radius-xl)",
      "2xl": "var(--radius-2xl)",
      pill: "var(--radius-pill)",
    },
  },
  // 阻止 CSS 变量名/事件名字符串（如 border-light、accent-light、blur）被误生成为带默认色值的工具类。
  blocklist: [
    "transform",
    "filter",
    "blur",
    "backdrop-filter",
    "accent-light",
    "border-light",
    "container",
    "visible",
    "sticky",
    "m21",
    "ms",
    "block",
    "hidden",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "inline-flex",
    "flex-shrink",
    "table",
    "border-collapse",
    "resize",
    "outline",
    "transition",
    "ease-out",
    "@container",
  ],
  shortcuts: {
    // 语义字号类：只输出 font-size（不含 line-height），值取 tokens.css 的 rem 阶梯
    "text-xs": "font-size-[var(--font-size-xs)]",
    "text-sm": "font-size-[var(--font-size-sm)]",
    "text-base": "font-size-[var(--font-size-base)]",
    "text-md": "font-size-[var(--font-size-md)]",
    "text-lg": "font-size-[var(--font-size-lg)]",
    "text-xl": "font-size-[var(--font-size-xl)]",
    "ui-fill-inline": "[inline-size:stretch]",
    "ui-fill-block": "[block-size:stretch]",
    // 直接输出原生属性，不走 preset 的 --un-shadow/--un-numeric 变量链（省去预检变量依赖）。
    "shadow-sm": "[box-shadow:var(--shadow-sm)]",
    "shadow-md": "[box-shadow:var(--shadow-md)]",
    "shadow-lg": "[box-shadow:var(--shadow-lg)]",
    "shadow-xl": "[box-shadow:var(--shadow-xl)]",
    "tabular-nums": "[font-variant-numeric:tabular-nums]",
  },
});
