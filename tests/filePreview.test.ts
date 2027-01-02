import assert from "node:assert/strict";
import test from "node:test";
import { asByteView } from "../src/utils/bytes.ts";
import {
  classifySftpPreview,
  PREVIEW_BINARY_MAX_BYTES as MAX_BIN,
  PREVIEW_TEXT_MAX_BYTES as MAX_TXT,
  previewKind,
  previewSource,
  resolveSniffedPreview,
} from "../src/utils/filePreview.ts";

test("classifySftpPreview 分类文本可编辑性、MIME 与大小上限（.ts 不按 MPEG-TS 处理）", () => {
  for (const name of [
    "main.py",
    "app.js",
    "style.vue",
    "server.log",
    "nginx.conf",
    "notes.txt",
    "index.ts",
  ]) {
    assert.equal(classifySftpPreview({ name }).editable, true, name);
  }
  for (const name of ["photo.png", "archive.zip", "setup.exe", "", undefined]) {
    assert.equal(classifySftpPreview({ name }).editable, false, String(name));
  }
  // .ts 若映射为 video/mp2t，预览会优先用 Blob.type 把源码送进视频播放器。
  const cases: Array<[string, number | undefined, string, boolean, boolean]> = [
    ["photo.png", undefined, "image/png", false, false],
    ["cover.JPG", undefined, "image/jpeg", false, false],
    ["doc.pdf", undefined, "application/pdf", false, false],
    ["archive.zip", undefined, "", false, false],
    ["index.ts", 100, "", true, false],
    ["movie.m2ts", undefined, "video/mp2t", false, false],
    ["big.png", MAX_BIN + 1, "image/png", false, true],
    ["ok.png", MAX_BIN, "image/png", false, false],
    ["big.txt", MAX_BIN + 1, "", false, true],
    ["edit-big.txt", MAX_TXT + 1, "", false, false],
  ];
  for (const [name, size, mime, editable, tooLarge] of cases) {
    assert.deepEqual(classifySftpPreview({ name, size }), { mime, editable, tooLarge }, name);
  }
});

test("resolveSniffedPreview 魔数具体类型优先于扩展名，text/plain 仅作弱信号", () => {
  const cases: Array<[string, number, string | null | undefined, string | null, boolean]> = [
    ["nginx", 1024, "text/plain", "text/plain", true],
    ["logo", 2048, "image/png", "image/png", false],
    ["data", 100, null, null, false],
    ["data", 100, undefined, null, false],
    ["huge", MAX_TXT + 1, "text/plain", "text/plain", false],
    ["huge", MAX_TXT, "text/plain", "text/plain", true],
    ["bundle.hcl", 4096, "application/zip", "application/zip", false],
    ["notes.txt", 2048, "image/png", "image/png", false],
    ["notes.html", 100, "text/html", "text/html", true],
    ["notes.md", 100, "text/plain", null, true],
    ["app.log", 100, "text/plain", null, true],
  ];
  for (const [name, size, sniffed, mime, editable] of cases) {
    assert.deepEqual(resolveSniffedPreview(name, size, sniffed), { mime, editable }, name);
  }
});

test("previewKind 与 previewSource 按内容选择预览方式与大小预算", () => {
  const kinds: Array<[string, string, string]> = [
    ["report.md", "application/pdf", "pdf"],
    ["photo", "image/png", "image"],
    ["notes.MD", "text/plain", "markdown"],
    ["LICENSE", "text/plain", "text"],
    ["log.ts", "text/plain", "text"],
    ["notes.md", "application/zip", "unsupported"],
    ["legacy", "application/msword", "doc"],
    ["old.doc", "application/x-ole-storage", "doc"],
    ["old.xls", "application/x-ole-storage", "sheet"],
    ["old.doc", "image/png", "image"],
    ["report.docx", "application/zip", "docx"],
    ["data.xlsx", "application/zip", "sheet"],
    ["data.csv", "text/plain", "csv"],
    ["data.md", "text/csv", "csv"],
    ["notes.csv", "text/markdown", "markdown"],
    ["data", "text/tab-separated-values", "csv"],
    ["data.docx", "image/jpeg", "image"],
    ["data", "application/vnd.ms-excel", "sheet"],
    ["archive.7z", "", "unsupported"],
  ];
  for (const [name, mime, expected] of kinds) assert.equal(previewKind(name, mime), expected, name);

  const mib = 1024 * 1024;
  assert.equal(previewSource("csv", "data", 0, "text/tab-separated-values").kind, "tsv");
  assert.equal(previewSource("csv", "data.tsv", 0, "text/csv").kind, "csv");
  assert.equal(previewSource("text", "a.log", 100 * mib).kind, "text");
  assert.equal(previewSource("sheet", "a.xlsx", 2 * mib).blob, true);
  assert.equal(previewSource("sheet", "a.xlsx", 10 * mib).blob, false);
  assert.equal(previewSource("docx", "a.docx", 100 * mib).limit, MAX_BIN);
  assert.equal(previewSource("video", "a.mp4", 100 * mib).limit, undefined);
  assert.equal(previewSource("markdown", "README.md", MAX_TXT, "text/markdown").limit, MAX_TXT);
});

test("asByteView normalizes ArrayBuffer, subviews, DataView, arrays and nullish values", () => {
  const source = Uint8Array.from([0, 1, 2, 255, 0]);
  assert.deepEqual([...asByteView(source.buffer)], [0, 1, 2, 255, 0]);
  const view = source.subarray(1, -1);
  assert.equal(asByteView(view), view);
  assert.deepEqual([...asByteView(new DataView(source.buffer, 1, 3))], [1, 2, 255]);
  assert.deepEqual([...asByteView([1, 2, 255])], [1, 2, 255]);
  assert.deepEqual([...asByteView(null)], []);
  assert.deepEqual([...asByteView(undefined)], []);
});
