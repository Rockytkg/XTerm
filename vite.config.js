import { syncPdfjsAssets } from "./tooling/vite/pdfjs.js";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import UnoCSS from "unocss/vite";

export default defineConfig({
  // 全部翻译通过 Composition API 使用，不注册全局组件和指令。
  define: {
    __VUE_I18N_LEGACY_API__: false,
    __VUE_I18N_FULL_INSTALL__: false,
  },
  resolve: {
    alias: {
      util: fileURLToPath(new URL("./tooling/vite/shims/node-util.js", import.meta.url)),
      buffer: fileURLToPath(new URL("./tooling/vite/shims/node-buffer.js", import.meta.url)),
    },
  },
  plugins: [
    { name: "xterm:pdf-assets", configResolved: syncPdfjsAssets },
    UnoCSS({ inspector: false }),
    vue(),
  ],
  clearScreen: false,
  optimizeDeps: {
    // pdfjs-dist 的 Node 专用可选依赖（原生 .node 二进制），开发预打包必须排除
    exclude: ["@napi-rs/canvas"],
  },
  build: {
    sourcemap: false,
    minify: "oxc",
    cssMinify: "lightningcss",
    reportCompressedSize: false,
    chunkSizeWarningLimit: 1500,
    rolldownOptions: {
      checks: {
        invalidAnnotation: false,
        pluginTimings: false,
      },
      // pdfjs-dist 的 Node 专用可选依赖（原生 .node 二进制）：仅在 isNodeJS 的
      // NodeCanvasFactory 内通过 createRequire 触达，浏览器构建置为 external
      external: [/^@napi-rs\/canvas/],
      output: {
        minifyInternalExports: true,
        // 跟随动态 import 划分功能边界，避免按包名合并懒加载的语言和预览引擎。
        entryFileNames: "assets/[hash].js",
        chunkFileNames: "assets/[hash].js",
        assetFileNames: "assets/[hash][extname]",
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
