import assert from "node:assert/strict";
import test from "node:test";
import { base64ToBytes, bytesToBase64 } from "../src/utils/base64.ts";
import { asByteView } from "../src/utils/bytes.ts";
import {
  classifySftpPreview,
  previewKind,
  previewSource,
  isEditableTextFile,
  PREVIEW_BINARY_MAX_BYTES,
  PREVIEW_TEXT_MAX_BYTES,
  PREVIEW_VIDEO_EXTENSIONS,
  resolveSniffedPreview,
} from "../src/utils/filePreview.ts";

test("isEditableTextFile detects text via language-data and fallback extensions", () => {
  assert.equal(isEditableTextFile("main.py"), true);
  assert.equal(isEditableTextFile("app.js"), true);
  assert.equal(isEditableTextFile("style.vue"), true);
  assert.equal(isEditableTextFile("server.log"), true);
  assert.equal(isEditableTextFile("nginx.conf"), true);
  assert.equal(isEditableTextFile("notes.txt"), true);
});

test("isEditableTextFile treats .ts as TypeScript text, not MPEG-TS video", () => {
  assert.equal(isEditableTextFile("index.ts"), true);
});

test("isEditableTextFile rejects binary and empty names", () => {
  assert.equal(isEditableTextFile("photo.png"), false);
  assert.equal(isEditableTextFile("archive.zip"), false);
  assert.equal(isEditableTextFile("setup.exe"), false);
  assert.equal(isEditableTextFile(""), false);
  assert.equal((isEditableTextFile as (name?: unknown) => boolean)(), false);
});

test("classifySftpPreview resolves mime by extension and leaves unknown empty", () => {
  assert.deepEqual(classifySftpPreview({ name: "photo.png" }), {
    editable: false,
    mime: "image/png",
    tooLarge: false,
  });
  assert.equal(classifySftpPreview({ name: "cover.JPG" }).mime, "image/jpeg");
  assert.equal(classifySftpPreview({ name: "song.mp3" }).mime, "audio/mpeg");
  assert.equal(classifySftpPreview({ name: "movie.mp4" }).mime, "video/mp4");
  assert.equal(classifySftpPreview({ name: "doc.pdf" }).mime, "application/pdf");
  assert.deepEqual(classifySftpPreview({ name: "archive.zip" }), {
    editable: false,
    mime: "",
    tooLarge: false,
  });
});

test("classifySftpPreview marks text files editable", () => {
  assert.equal(classifySftpPreview({ name: "notes.txt" }).editable, true);
  assert.equal(classifySftpPreview({ name: "main.py" }).editable, true);
  assert.equal(classifySftpPreview({ name: "index.ts" }).editable, true);
});

test("classifySftpPreview flags files over the preview limit as tooLarge", () => {
  const overLimit = classifySftpPreview({ name: "big.png", size: PREVIEW_BINARY_MAX_BYTES + 1 });
  assert.equal(overLimit.tooLarge, true);
  assert.equal(overLimit.mime, "image/png");

  const atLimit = classifySftpPreview({ name: "ok.png", size: PREVIEW_BINARY_MAX_BYTES });
  assert.equal(atLimit.tooLarge, false);

  const bigText = classifySftpPreview({ name: "big.txt", size: PREVIEW_BINARY_MAX_BYTES + 1 });
  assert.equal(bigText.tooLarge, true);
  assert.equal(bigText.editable, false);

  const unknownSize = classifySftpPreview({ name: "photo.png", size: undefined });
  assert.equal(unknownSize.tooLarge, false);
});

test("classifySftpPreview disables edit for text over the editor limit", () => {
  const overEditLimit = classifySftpPreview({ name: "big.txt", size: PREVIEW_TEXT_MAX_BYTES + 1 });
  assert.equal(overEditLimit.editable, false);
  assert.equal(overEditLimit.tooLarge, false);

  const atEditLimit = classifySftpPreview({ name: "ok.txt", size: PREVIEW_TEXT_MAX_BYTES });
  assert.equal(atEditLimit.editable, true);
});

// 回归：.ts 是 TypeScript 源码而非 MPEG-TS 视频——该 mime 会成为预览 Blob 的 type，
// 预览优先用 blob.type，video/mp2t 会把源码文件送进视频播放器（无法正常预览）。
test("classifySftpPreview treats .ts as TypeScript source, not MPEG-TS video", () => {
  const result = classifySftpPreview({ name: "index.ts", size: 100 });
  assert.equal(result.mime, "");
  assert.equal(result.editable, true);
  assert.equal(PREVIEW_VIDEO_EXTENSIONS.has("ts"), false);
  assert.equal(classifySftpPreview({ name: "movie.m2ts" }).mime, "video/mp2t");
});

test("resolveSniffedPreview adopts sniffed text mime for extensionless files", () => {
  assert.deepEqual(resolveSniffedPreview("nginx", 1024, "text/plain"), {
    mime: "text/plain",
    editable: true,
  });
  assert.deepEqual(resolveSniffedPreview(".bashrc", 512, "text/plain"), {
    mime: "text/plain",
    editable: true,
  });
});

test("resolveSniffedPreview keeps sniffed binary mime but not editable", () => {
  assert.deepEqual(resolveSniffedPreview("logo", 2048, "image/png"), {
    mime: "image/png",
    editable: false,
  });
});

test("resolveSniffedPreview handles missing sniff result", () => {
  assert.deepEqual(resolveSniffedPreview("data", 100, null), { mime: null, editable: false });
  assert.deepEqual(resolveSniffedPreview("data", 100, undefined), { mime: null, editable: false });
});

test("resolveSniffedPreview disables edit for sniffed text over the editor limit", () => {
  const overLimit = resolveSniffedPreview("huge", PREVIEW_TEXT_MAX_BYTES + 1, "text/plain");
  assert.deepEqual(overLimit, { mime: "text/plain", editable: false });

  const atLimit = resolveSniffedPreview("huge", PREVIEW_TEXT_MAX_BYTES, "text/plain");
  assert.equal(atLimit.editable, true);
});

// 回归：压缩包改名 .hcl（扩展名无映射）之前会因"有扩展名"完全忽略嗅探而无法预览；
// 魔数命中的具体类型必须覆盖扩展名映射，同时关掉"转编辑"入口。
test("resolveSniffedPreview prefers magic-sniffed mime over extension mapping", () => {
  assert.deepEqual(resolveSniffedPreview("bundle.hcl", 4096, "application/zip"), {
    mime: "application/zip",
    editable: false,
  });
  // 真实图片改成文本扩展名：以内容为准预览图片，且不可转编辑
  assert.deepEqual(resolveSniffedPreview("notes.txt", 2048, "image/png"), {
    mime: "image/png",
    editable: false,
  });
  // 扩展名与魔数一致时结果不变
  assert.deepEqual(resolveSniffedPreview("photo.png", 100, "image/png"), {
    mime: "image/png",
    editable: false,
  });
});

test("resolveSniffedPreview treats concrete text MIME types as editable", () => {
  assert.deepEqual(resolveSniffedPreview("notes.txt", 100, "text/html"), {
    mime: "text/html",
    editable: true,
  });
  assert.deepEqual(resolveSniffedPreview("unknown", 100, "text/xml"), {
    mime: "text/xml",
    editable: true,
  });
});

test("resolveSniffedPreview keeps text/plain from overriding the extension", () => {
  // text/plain 只是"是文本"的弱信号：.md 仍按扩展名匹配，保住 markdown 渲染与编辑判定
  assert.deepEqual(resolveSniffedPreview("notes.md", 100, "text/plain"), {
    mime: null,
    editable: true,
  });
  // 未知扩展名的文本文件沿用扩展名行为，且可转编辑
  assert.deepEqual(resolveSniffedPreview("app.log", 100, "text/plain"), {
    mime: null,
    editable: true,
  });
});

test("base64ToBytes round-trips arbitrary bytes", () => {
  const original = Uint8Array.from({ length: 256 }, (_, index) => index);
  let binary = "";
  for (const byte of original) binary += String.fromCharCode(byte);
  const base64 = Buffer.from(binary, "binary").toString("base64");

  const decoded = base64ToBytes(base64);
  assert.ok(decoded instanceof Uint8Array);
  assert.deepEqual([...decoded], [...original]);
});

test("base64ToBytes decodes empty input to empty bytes", () => {
  assert.equal(base64ToBytes("").length, 0);
});

test("bytesToBase64 round-trips arbitrary bytes, including large inputs", () => {
  const original = Uint8Array.from({ length: 100_000 }, (_, index) => index % 256);
  const encoded = bytesToBase64(original);
  assert.equal(encoded, Buffer.from(original).toString("base64"));
  assert.deepEqual([...base64ToBytes(encoded)], [...original]);
  assert.equal(bytesToBase64(new Uint8Array(0)), "");
});

test("asByteView normalizes ArrayBuffer, views, and JSON-channel arrays", () => {
  const bytes = [1, 2, 255];
  assert.deepEqual([...asByteView(Uint8Array.from(bytes).buffer)], bytes);
  const source = Uint8Array.from([0, ...bytes, 0]);
  const view = source.subarray(1, -1);
  assert.equal(asByteView(view), view);
  assert.deepEqual([...asByteView(new DataView(source.buffer, 1, bytes.length))], bytes);
  assert.deepEqual([...asByteView([...bytes])], bytes);
  assert.deepEqual([...asByteView(null)], []);
  assert.deepEqual([...asByteView(undefined)], []);
});

test("预览使用最终 Blob 类型，只有通用 ZIP 容器按文档后缀细分", () => {
  for (const [name, mime, expected] of [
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
  ]) {
    assert.equal(previewKind(name, mime), expected, name);
  }
});

test("按内容选择流式、分页和完整预览，并保留小型工作簿的样式视图", () => {
  const mib = 1024 * 1024;
  assert.equal(previewSource("csv", "data", 0, "text/tab-separated-values").kind, "tsv");
  assert.equal(previewSource("csv", "data.tsv", 0, "text/csv").kind, "csv");
  assert.equal(previewSource("text", "a.log", 100 * mib).kind, "text");
  assert.equal(previewSource("sheet", "a.xlsx", 2 * mib).blob, true);
  assert.equal(previewSource("sheet", "a.xlsx", 10 * mib).blob, false);
  assert.equal(previewSource("docx", "a.docx", 100 * mib).limit, PREVIEW_BINARY_MAX_BYTES);
  assert.equal(previewSource("video", "a.mp4", 100 * mib).limit, undefined);
});
