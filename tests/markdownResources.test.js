import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  classifyMarkdownHref,
  cleanImageDimension,
  createHeadingSlugger,
  isSafeElementId,
  plainTokenText,
  relativeImagePath,
  resolveRelativePath,
} from "../src/components/sftp/markdownResources.js";
import { renderMarkdown } from "../src/components/sftp/markdownPreview.js";
import { previewSource, PREVIEW_TEXT_MAX_BYTES } from "../src/utils/filePreview.js";

test("链接分类放行 http/https/mailto、锚点与相对路径，拦截危险协议", () => {
  assert.deepEqual(classifyMarkdownHref("https://example.com/a"), {
    type: "external",
    url: "https://example.com/a",
  });
  assert.deepEqual(classifyMarkdownHref("//example.com/a"), {
    type: "external",
    url: "https://example.com/a",
  });
  assert.deepEqual(classifyMarkdownHref("mailto:hi@example.com"), {
    type: "external",
    url: "mailto:hi@example.com",
  });
  assert.deepEqual(classifyMarkdownHref("#%E9%80%89%E6%8B%A9"), {
    type: "anchor",
    fragment: "选择",
  });
  assert.deepEqual(classifyMarkdownHref("docs/SCRIPTING.md?x=1#用法"), {
    type: "relative",
    path: "docs/SCRIPTING.md",
    fragment: "用法",
  });
  assert.deepEqual(classifyMarkdownHref("javascript:alert(1)"), { type: "blocked" });
  assert.deepEqual(classifyMarkdownHref("data:text/html,<script>alert(1)</script>"), {
    type: "blocked",
  });
  assert.deepEqual(classifyMarkdownHref("file:///etc/passwd"), { type: "blocked" });
  assert.deepEqual(classifyMarkdownHref(""), { type: "blocked" });
});

test("图片路径只放行远端本地路径，外部 URL 与协议路径一律拒绝", () => {
  assert.equal(relativeImagePath("./assets/logo.png?raw=1"), "./assets/logo.png");
  assert.equal(relativeImagePath("/etc/avatars/a.svg"), "/etc/avatars/a.svg");
  assert.equal(relativeImagePath("https://img.shields.io/badge/a-b.svg"), null);
  assert.equal(relativeImagePath("//evil.example/a.png"), null);
  assert.equal(relativeImagePath("data:image/svg+xml,<svg/>"), null);
  assert.equal(relativeImagePath("javascript:alert(1)"), null);
  assert.equal(relativeImagePath("   "), null);
});

test("相对路径解析按 POSIX 归一化并限制在根目录之上", () => {
  assert.equal(
    resolveRelativePath("/home/u/repo/README.md", "docs/A.md"),
    "/home/u/repo/docs/A.md",
  );
  assert.equal(resolveRelativePath("/home/u/repo/README.md", "../A.md"), "/home/u/A.md");
  assert.equal(resolveRelativePath("/home/u/repo/README.md", "../../.."), "/");
  assert.equal(resolveRelativePath("/home/u/repo/README.md", "/opt/x.png"), "/opt/x.png");
  assert.equal(
    resolveRelativePath("/home/u/repo/README.md", "./a/b/../c.png"),
    "/home/u/repo/a/c.png",
  );
});

test("标题 slug 与元素 id 支持中文并去重", () => {
  const slugger = createHeadingSlugger();
  assert.equal(slugger.slug("选择安装包"), "选择安装包");
  assert.equal(slugger.slug("Hello, World! (2026)"), "hello-world-2026");
  assert.equal(slugger.slug("选择安装包"), "选择安装包-1");
  assert.equal(slugger.slug("选择安装包-1"), "选择安装包-1-1");
  assert.equal(isSafeElementId("sftp-follow"), true);
  assert.equal(isSafeElementId('x" onclick=alert(1)'), false);
  assert.equal(isSafeElementId("bad id"), false);
  assert.deepEqual(
    plainTokenText([
      { type: "text", text: "让 " },
      { type: "codespan", text: "SFTP" },
      { type: "strong", tokens: [{ type: "text", text: " 目录" }] },
    ]),
    "让 SFTP 目录",
  );
});

test("图片尺寸属性只接受 1–2000 的整数", () => {
  assert.equal(cleanImageDimension("84"), "84");
  assert.equal(cleanImageDimension("2000"), "2000");
  assert.equal(cleanImageDimension("0"), "");
  assert.equal(cleanImageDimension("99999"), "");
  assert.equal(cleanImageDimension("10px"), "");
});

test("README 完整解析：标题 id、锚点链接、相对链接、折叠块与图片全部保留", async () => {
  const source = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const { html } = await renderMarkdown(source);
  assert.ok(html.includes('<h2 id="选择安装包">选择安装包</h2>'));
  assert.ok(html.includes('href="#%E9%80%89%E6%8B%A9%E5%AE%89%E8%A3%85%E5%8C%85"'));
  assert.ok(html.includes('href="#sftp-follow"'));
  assert.ok(html.includes('href="docs/SCRIPTING.md"'));
  assert.ok(html.includes('href="https://github.com/Rockytkg/XTerm/releases/latest"'));
  assert.ok(html.includes('<div align="center">'));
  assert.ok(html.includes('<img src="favicon.svg" width="84" alt="XTerm">'));
  assert.ok(html.includes("<details>") && html.includes("<summary>"));
  assert.match(html, /<pre><code class="language-bash">/);
});

test("Markdown 预览读取上限与文本一致，超出后走 tooLarge 提示", () => {
  const source = previewSource("markdown", "README.md", PREVIEW_TEXT_MAX_BYTES, "text/markdown");
  assert.equal(source.limit, PREVIEW_TEXT_MAX_BYTES);
  assert.equal(source.blob, true);
});

test("重复标题跳过已占用的数字后缀", () => {
  const slugger = createHeadingSlugger();
  assert.equal(slugger.slug("A-1"), "a-1");
  assert.equal(slugger.slug("A"), "a");
  for (let i = 2; i <= 10000; i++) assert.equal(slugger.slug("A"), "a-" + i);
});
