import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";

// 编辑和完整 Blob 的上限。流式媒体、PDF 和分页数据使用各自的预算。
export const PREVIEW_TEXT_MAX_BYTES = 5 * 1024 * 1024;
export const PREVIEW_BINARY_MAX_BYTES = 20 * 1024 * 1024;

const PREVIEW_IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  tif: "image/tiff",
  tiff: "image/tiff",
  avif: "image/avif",
};
export function inlineImageMime(path: unknown): string {
  const ext = extensionOfFileName(path);
  if (!Object.hasOwn(PREVIEW_IMAGE_MIME_BY_EXTENSION, ext)) return "";
  const mime = PREVIEW_IMAGE_MIME_BY_EXTENSION[ext];
  // TIFF 需要原生转换，内嵌图片只走浏览器解码。
  return mime === "image/tiff" ? "" : mime;
}

const PREVIEW_AUDIO_MIME_BY_EXTENSION = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  flac: "audio/flac",
  aac: "audio/aac",
  m4a: "audio/mp4",
  opus: "audio/ogg",
};
const PREVIEW_VIDEO_MIME_BY_EXTENSION = {
  mp4: "video/mp4",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  mov: "video/quicktime",
  wmv: "video/x-ms-wmv",
  webm: "video/webm",
  m4v: "video/mp4",
  // .ts 留给 TypeScript 源码，视频只映射 .m2ts。
  m2ts: "video/mp2t",
};

// 预览 Blob 的 mime 提示：基础识别靠文件名扩展名，未知类型留空；
// 后端魔数嗅探命中具体类型时覆盖此映射（见 resolveSniffedPreview）
const PREVIEW_MIME_BY_EXTENSION: Record<string, string> = {
  ...PREVIEW_IMAGE_MIME_BY_EXTENSION,
  ...PREVIEW_AUDIO_MIME_BY_EXTENSION,
  ...PREVIEW_VIDEO_MIME_BY_EXTENSION,
  pdf: "application/pdf",
};

export const PREVIEW_IMAGE_EXTENSIONS = new Set(Object.keys(PREVIEW_IMAGE_MIME_BY_EXTENSION));
export const PREVIEW_AUDIO_EXTENSIONS = new Set(Object.keys(PREVIEW_AUDIO_MIME_BY_EXTENSION));
export const PREVIEW_VIDEO_EXTENSIONS = new Set(Object.keys(PREVIEW_VIDEO_MIME_BY_EXTENSION));

// language-data 未覆盖的常见纯文本扩展名兜底
const EDITABLE_TEXT_FALLBACK_EXTENSIONS = new Set([
  "txt",
  "log",
  "md",
  "markdown",
  "rst",
  "json",
  "jsonc",
  "json5",
  "yaml",
  "yml",
  "xml",
  "csv",
  "tsv",
  "ini",
  "cfg",
  "conf",
  "env",
  "toml",
  "properties",
  "lock",
]);

export function extensionOfFileName(name: unknown): string {
  const value = String(name || "");
  const dot = value.lastIndexOf(".");
  if (dot <= 0 || dot === value.length - 1) return "";
  return value.slice(dot + 1).toLowerCase();
}

// 是否可转入文本编辑：语言匹配优先于视频扩展名（.ts 是 TypeScript 而非 MPEG-TS）
function isEditableTextFile(name?: unknown): boolean {
  const fileName = String(name || "");
  if (!fileName) return false;
  if (LanguageDescription.matchFilename(languages, fileName)) return true;
  return EDITABLE_TEXT_FALLBACK_EXTENSIONS.has(extensionOfFileName(fileName));
}

function isOverLimit(size: unknown, limit: number): boolean {
  const bytes = Number(size);
  return Number.isFinite(bytes) && bytes > limit;
}

// 预览标签分类：editable 供"转编辑"入口与图标，tooLarge 为预览读取上限预判
export function classifySftpPreview({ name, size }: { name?: unknown; size?: unknown } = {}) {
  const editable = isEditableTextFile(name) && !isOverLimit(size, PREVIEW_TEXT_MAX_BYTES);
  const tooLarge = isOverLimit(size, PREVIEW_BINARY_MAX_BYTES);
  return {
    editable,
    mime: PREVIEW_MIME_BY_EXTENSION[extensionOfFileName(name)] || "",
    tooLarge,
  };
}

// 后端内容嗅探结果的应用规则：
// - 魔数（infer）命中的具体类型优先于扩展名映射——扩展名可篡改，内容才是真实类型
//   （如压缩包改名 .hcl 仍应按压缩包预览，且不得因文本扩展名出现"转编辑"入口）；
// - text/plain 只是 content_inspector "是文本"的弱信号，不覆盖扩展名
//   （避免 .md 被嗅探成 text/plain 后失去按扩展名的渲染）；
// - 无扩展名文件采用嗅探 mime，文本可转编辑。
export function resolveSniffedPreview(name: unknown, size: unknown, sniffedMime: unknown) {
  const withinEditLimit = !isOverLimit(size, PREVIEW_TEXT_MAX_BYTES);
  const mime = typeof sniffedMime === "string" && sniffedMime ? sniffedMime : null;
  if (mime && mime !== "text/plain") {
    return { mime, editable: withinEditLimit && mime.startsWith("text/") };
  }
  if (extensionOfFileName(name)) {
    return { mime: null, editable: isEditableTextFile(name) && withinEditLimit };
  }
  return { mime, editable: mime === "text/plain" && withinEditLimit };
}

const DOCUMENT_KINDS = new Map<string, string>([
  ["application/pdf", "pdf"],
  ["application/msword", "doc"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx"],
  ["application/vnd.ms-excel", "sheet"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "sheet"],
  ["application/vnd.oasis.opendocument.spreadsheet", "sheet"],
  ["text/markdown", "markdown"],
  ["text/csv", "csv"],
  ["text/tab-separated-values", "csv"],
]);

export function previewKind(name: unknown, mime = ""): string {
  const known = DOCUMENT_KINDS.get(mime);
  if (known) return known;
  for (const kind of ["image", "audio", "video"]) {
    if (mime.startsWith(kind + "/")) return kind;
  }

  // 只有通用容器类型需要按后缀进一步区分，避免把改名的二进制文件按文本渲染。
  const ext = extensionOfFileName(name);
  if (!mime || mime === "application/x-ole-storage") {
    if (ext === "doc") return "doc";
    if (ext === "xls") return "sheet";
  }
  if (!mime || mime === "application/zip") {
    if (ext === "docx") return "docx";
    if (ext === "xlsx" || ext === "ods") return "sheet";
  }
  if (mime && mime !== "text/plain") {
    return mime.startsWith("text/") || mime === "application/json" ? "text" : "unsupported";
  }
  if (ext === "md" || ext === "markdown") return "markdown";
  if (ext === "csv" || ext === "tsv") return "csv";
  return mime || isEditableTextFile(name) ? "text" : "unsupported";
}

export function previewSource(kind: string, name: unknown, size: number, mime?: string) {
  const mib = 1024 * 1024;
  if (["pdf", "audio", "video"].includes(kind)) return { kind };
  if (kind === "text" && size > PREVIEW_TEXT_MAX_BYTES) return { kind };
  if (kind === "markdown") {
    return { kind: "blob", limit: PREVIEW_TEXT_MAX_BYTES, blob: true };
  }
  if (kind === "csv") {
    const tsv =
      mime === "text/tab-separated-values" ||
      (mime !== "text/csv" && extensionOfFileName(name) === "tsv");
    return { kind: tsv ? "tsv" : "csv", limit: 32 * mib };
  }
  if (
    kind === "sheet" &&
    (mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
      extensionOfFileName(name) === "xlsx")
  ) {
    return { kind: "xlsx", limit: 32 * mib, blob: size <= 4 * mib };
  }
  if (kind === "image") return { kind, limit: 48 * mib, blob: true };
  return { kind: "blob", limit: PREVIEW_BINARY_MAX_BYTES, blob: true };
}
