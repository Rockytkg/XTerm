import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyMarkdownHref,
  cleanImageDimension,
  createHeadingSlugger,
  isSafeElementId,
  plainTokenText,
  relativeImagePath,
  resolveRelativePath,
} from "../src/components/sftp/markdownResources.ts";

test("classifyMarkdownHref 放行 http/https/mailto、锚点与相对路径，拦截危险协议", () => {
  const cases: Array<[string, unknown]> = [
    ["https://example.com/a", { type: "external", url: "https://example.com/a" }],
    ["//example.com/a", { type: "external", url: "https://example.com/a" }],
    ["mailto:hi@example.com", { type: "external", url: "mailto:hi@example.com" }],
    ["#%E9%80%89%E6%8B%A9", { type: "anchor", fragment: "选择" }],
    [
      "docs/SCRIPTING.md?x=1#用法",
      { type: "relative", path: "docs/SCRIPTING.md", fragment: "用法" },
    ],
    ["javascript:alert(1)", { type: "blocked" }],
    ["data:text/html,<script>alert(1)</script>", { type: "blocked" }],
    ["file:///etc/passwd", { type: "blocked" }],
    ["", { type: "blocked" }],
  ];
  for (const [href, expected] of cases)
    assert.deepEqual(classifyMarkdownHref(href), expected, href);
});

test("relativeImagePath 只放行本地路径，resolveRelativePath 归一化且不越过根目录", () => {
  assert.equal(relativeImagePath("./assets/logo.png?raw=1"), "./assets/logo.png");
  assert.equal(relativeImagePath("/etc/avatars/a.svg"), "/etc/avatars/a.svg");
  for (const bad of [
    "https://img.shields.io/a.svg",
    "//evil.example/a.png",
    "data:image/svg+xml,<svg/>",
    "javascript:alert(1)",
    "   ",
  ]) {
    assert.equal(relativeImagePath(bad), null, bad);
  }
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

test("标题 slug 支持中文、跳过已占用后缀，元素 id 与图片尺寸严格校验", () => {
  const slugger = createHeadingSlugger();
  assert.equal(slugger.slug("选择安装包"), "选择安装包");
  assert.equal(slugger.slug("Hello, World! (2026)"), "hello-world-2026");
  assert.equal(slugger.slug("选择安装包"), "选择安装包-1");
  assert.equal(slugger.slug("选择安装包-1"), "选择安装包-1-1");

  const collision = createHeadingSlugger();
  assert.equal(collision.slug("A-1"), "a-1");
  assert.equal(collision.slug("A"), "a");
  assert.equal(collision.slug("A"), "a-2");
  assert.equal(collision.slug("A"), "a-3");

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
  assert.equal(cleanImageDimension("84"), "84");
  assert.equal(cleanImageDimension("2000"), "2000");
  assert.equal(cleanImageDimension("0"), "");
  assert.equal(cleanImageDimension("99999"), "");
  assert.equal(cleanImageDimension("10px"), "");
});
