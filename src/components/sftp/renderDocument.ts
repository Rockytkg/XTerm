import type { DOMPurify } from "dompurify";
import { classifyMarkdownHref, cleanImageDimension, isSafeElementId } from "./markdownResources.ts";

export interface WorkbookCell {
  text: string;
  numeric: boolean;
  fill?: string;
  span?: { rows: number; cols: number } | null;
}

export interface WorkbookRow {
  height?: number;
  cells: WorkbookCell[];
}

export interface WorkbookSheet {
  name: string;
  widths: Array<number | undefined>;
  rows: WorkbookRow[];
}

type ParsedDocument =
  | { html: string; formulas: string[]; sheets?: undefined }
  | { sheets: WorkbookSheet[]; html?: undefined; formulas?: undefined };

const HIGHLIGHT_CLASS_RE = /^tok-[a-zA-Z0-9]+( tok-[a-zA-Z0-9]+)*$/;
const FORMULA_CLASS_RE = /^formula-(\d+)$/;
const LANGUAGE_CLASS_RE = /^language-[\w.+#-]{1,32}$/;
const ALIGN_CLASS_RE = /^align-(left|center|right)$/;
const ALIGN_VALUES = new Set<string>(["left", "center", "right"]);
const ALIGN_TAGS = new Set(["div", "p", "th", "td"]);
const ID_TAGS = new Set(["a", "h1", "h2", "h3", "h4", "h5", "h6"]);

const MARKDOWN_TAGS =
  "p br hr h1 h2 h3 h4 h5 h6 blockquote pre code span strong b em i del s sub sup u mark kbd ul ol li table thead tbody tfoot caption tr th td a img details summary div".split(
    " ",
  );

// 除高亮与对齐外，只放行渲染器自身生成的精确类名组合。
// 文档里手写的 class（例如伪造 markdown-code-block）会被剥掉，不能套用预览 UI 样式。
export function isAllowedDocumentClass(localName: string, classes: string): boolean {
  if (ALIGN_TAGS.has(localName)) return ALIGN_CLASS_RE.test(classes);
  if (localName === "span") {
    return classes === "task-checkbox" || classes === "task-checkbox task-checked";
  }
  return false;
}

// DOMPurify 之后执行的白名单规范化：收窄属性适用范围、剥掉外链图片 src（改由本地加载器按需拉取）、
// 校验链接协议与锚点 id。返回的片段可直接挂到 DOM，不会触发外部请求。
function normalizeMarkdownFragment(
  fragment: DocumentFragment,
  formulas: Array<string | null> = [],
) {
  const seenIds = new Set<string>();
  // querySelectorAll 返回静态快照：替换公式占位后，不重复访问新插入的节点。
  for (const node of fragment.querySelectorAll(
    "[class],[align],[id],[href],[src],[open],[alt],[width],[height]",
  )) {
    const local = node.localName;
    const classes = node.getAttribute("class") || "";

    const formulaMatch = local === "span" ? FORMULA_CLASS_RE.exec(classes) : null;
    if (formulaMatch) {
      const index = Number(formulaMatch[1]);
      const formula = formulas[index];
      if (formula) {
        // 仅插入 worker 中 KaTeX 在 trust:false 下生成的内容，每个结果仅使用一次。
        node.innerHTML = formula;
        formulas[index] = null;
      }
    }

    if (
      local === "code" &&
      node.parentElement?.localName === "pre" &&
      LANGUAGE_CLASS_RE.test(classes)
    ) {
      node.parentElement.setAttribute("data-language", classes.slice(9));
    }

    const align = node.getAttribute("align")?.toLowerCase();
    if (align != null) node.removeAttribute("align");
    const highlight =
      local === "span" && HIGHLIGHT_CLASS_RE.test(classes) && node.closest("pre > code");
    if (!highlight && !isAllowedDocumentClass(local, classes)) {
      if (ALIGN_TAGS.has(local) && align != null && ALIGN_VALUES.has(align)) {
        node.className = `align-${align}`;
      } else {
        node.removeAttribute("class");
      }
    }

    const id = node.getAttribute("id");
    if (id !== null) {
      if (ID_TAGS.has(local) && isSafeElementId(id) && !seenIds.has(id)) {
        seenIds.add(id);
      } else {
        node.removeAttribute("id");
      }
    }

    if (local === "a") {
      const href = node.getAttribute("href");
      if (href !== null) {
        const target = classifyMarkdownHref(href);
        if (target.type === "blocked") {
          // 保留链接文字，去掉危险协议链接。
          node.removeAttribute("href");
        }
        if (target.type === "external") node.setAttribute("rel", "noopener noreferrer");
      }
    } else {
      node.removeAttribute("href");
    }

    if (local !== "details") node.removeAttribute("open");

    if (local === "img") {
      const src = node.getAttribute("src") || "";
      node.removeAttribute("src");
      for (const dim of ["width", "height"]) {
        const clean = cleanImageDimension(node.getAttribute(dim));
        if (clean) node.setAttribute(dim, clean);
        else node.removeAttribute(dim);
      }
      // data-src 仅在清洗后写入，enhanceMarkdownContent 读取后立即移除并替换为 blob: URL 或占位。
      if (src) node.setAttribute("data-src", src);
      else node.removeAttribute("data-src");
    } else {
      node.removeAttribute("src");
      node.removeAttribute("alt");
      node.removeAttribute("width");
      node.removeAttribute("height");
    }
  }
}

function sanitizeMarkdownHtml(
  purifier: DOMPurify,
  html: string,
  formulas: Array<string | null> = [],
): DocumentFragment {
  // 原始 HTML 可进入文档结构，但脚本、表单、样式和外部资源属性在清洗与规范化中被剥除。
  const fragment =
    purifier.sanitize(html, {
      RETURN_DOM_FRAGMENT: true,
      ALLOWED_TAGS: MARKDOWN_TAGS,
      ALLOWED_ATTR: [
        "colspan",
        "rowspan",
        "start",
        "class",
        "href",
        "title",
        "alt",
        "src",
        "width",
        "height",
        "id",
        "align",
        "open",
      ],
      ALLOW_DATA_ATTR: false,
    }) ?? document.createDocumentFragment();
  normalizeMarkdownFragment(fragment, formulas);
  return fragment;
}

async function parseDocument(
  file: Blob,
  kind: string,
  signal: AbortSignal,
): Promise<ParsedDocument> {
  signal.throwIfAborted();
  const worker = new Worker(new URL("./document.worker.ts", import.meta.url), { type: "module" });
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<ParsedDocument>((resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      worker.onerror = reject;
      worker.onmessage = ({ data }: MessageEvent) =>
        data.error ? reject(new Error(data.error)) : resolve(data);
      worker.postMessage({ file, kind });
    });
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
    worker.terminate();
  }
}

export async function renderDocument(
  file: Blob,
  kind: string,
  signal: AbortSignal,
): Promise<DocumentFragment> {
  const { html, sheets, formulas } = await parseDocument(file, kind, signal);
  signal.throwIfAborted();
  if (sheets) return renderSheets(sheets);
  const [{ default: purifier }] = await Promise.all([
    import("dompurify"),
    formulas?.length && import("katex/dist/katex.min.css"),
  ]);
  signal.throwIfAborted();
  const fragment = sanitizeMarkdownHtml(purifier, html ?? "", formulas ?? []);
  if (kind === "markdown") {
    const { highlightMarkdownCodeBlocks } = await import("./markdownCodeHighlight.ts");
    await highlightMarkdownCodeBlocks(fragment);
    signal.throwIfAborted();
  }
  return fragment;
}

// 工作表所有内容均按文本插入，不接受单元格自带的 HTML、超链接或样式字符串。
function renderSheets(sheets: WorkbookSheet[]): DocumentFragment {
  const fragment = document.createDocumentFragment();
  for (const { name, widths, rows } of sheets) {
    const heading = document.createElement("h2");
    heading.textContent = name;
    const table = document.createElement("table");
    const columns = document.createElement("colgroup");
    table.append(columns);
    for (const width of widths) {
      const col = document.createElement("col");
      col.style.width = (width || 80) + "px";
      columns.append(col);
    }
    const body = table.createTBody();
    for (const { height, cells } of rows) {
      const row = body.insertRow();
      if (height) row.style.height = height + "pt";
      for (const { text, numeric, fill, span } of cells) {
        const cell = row.insertCell();
        cell.textContent = text;
        if (span) {
          cell.colSpan = span.cols;
          cell.rowSpan = span.rows;
        }
        if (numeric) cell.style.textAlign = "right";
        if (fill && /^[a-f0-9]{6}$/i.test(fill)) {
          cell.style.backgroundColor = "#" + fill;
          const rgb = Number.parseInt(fill, 16);
          const brightness = (rgb >> 16) * 299 + ((rgb >> 8) & 255) * 587 + (rgb & 255) * 114;
          cell.style.color = brightness < 128000 ? "#fff" : "#111";
        }
      }
    }
    fragment.append(heading, table);
  }
  return fragment;
}
