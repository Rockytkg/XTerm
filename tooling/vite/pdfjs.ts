import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { Plugin } from "vite";

// PDF.js 按原始文件名请求离线资源。直接交给 Vite 输出，避免写入 public 或残留旧版资源。
export const pdfjsAssets: Plugin = {
  name: "xterm:pdf-assets",
  apply: "build",
  generateBundle() {
    const root = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
    for (const dir of ["cmaps", "standard_fonts", "iccs", "wasm"]) {
      for (const file of readdirSync(join(root, dir))) {
        // 预览没有启用 PDF 脚本沙箱。保留图像解码器、非 WASM 回退及许可证。
        if (dir === "wasm" && file.startsWith("quickjs-eval.")) continue;
        this.emitFile({
          type: "asset",
          fileName: `pdfjs/${dir}/${file}`,
          source: readFileSync(join(root, dir, file)),
        });
      }
    }
  },
};
