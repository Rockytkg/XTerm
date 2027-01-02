import { pdfjsAssets } from "./tooling/vite/pdfjs.ts";
import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import UnoCSS from "unocss/vite";

export default defineConfig({
  // 全部翻译通过 Composition API 使用，不注册全局组件和指令。
  define: {
    __VUE_I18N_LEGACY_API__: false,
    __VUE_I18N_FULL_INSTALL__: false,
  },
  plugins: [pdfjsAssets, UnoCSS({ inspector: false }), vue()],
  // 样式统一为原生 CSS（嵌套、Cascade Layers、color-mix），不再使用 Sass。
  // 静态文件由模块导入或插件输出，不再打包旧版生成的 public/pdfjs。
  publicDir: false,
  clearScreen: false,
  // 文档 Worker 按格式动态导入解析库，需要 ES 模块分包。
  worker: { format: "es" },
  optimizeDeps: {
    exclude: ["@napi-rs/canvas"],
  },
  build: {
    // 由 Vite 默认 PostCSS 管线解析 @import 与第三方 CSS 相对资源 URL，再用 Lightning CSS 压缩与降级嵌套。
    cssMinify: "lightningcss",
    reportCompressedSize: false,
    chunkSizeWarningLimit: 650,
    rolldownOptions: {
      output: {
        codeSplitting: {
          // 只合并首屏已有的共享模块，避免把终端、语言包和预览引擎提前加载。
          groups: [
            { name: "vendor", tags: ["$initial"], test: /[\\/]node_modules[\\/]/, priority: 1 },
            { name: "shared", tags: ["$initial"], minShareCount: 2 },
          ],
        },
      },
    },
  },
  server: {
    strictPort: true,
    host: "127.0.0.1",
    port: 1420,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
});
