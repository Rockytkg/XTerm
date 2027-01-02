import { defineConfig, presetUno } from "unocss";

export default defineConfig({
  presets: [presetUno()],
  // shortcuts 与 default（原子工具类）统一放进 index.css 声明在 components 之后的
  // utilities 层，用于在模板上按需覆盖组件默认样式；
  // preflights/properties 等内部层返回 null 保持原样。
  outputToCssLayers: {
    cssLayerName: (layer) => (layer === "shortcuts" || layer === "default" ? "utilities" : null),
  },
  content: {
    pipeline: {
      include: [/\.(vue|html)($|\?)/, "src/**/*.{ts,vue}", "index.html"],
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
    boxShadow: {
      sm: "var(--shadow-sm)",
      md: "var(--shadow-md)",
      lg: "var(--shadow-lg)",
      xl: "var(--shadow-xl)",
    },
  },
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
  },
});
