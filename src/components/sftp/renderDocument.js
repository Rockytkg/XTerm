const HIGHLIGHT_CLASS_RE = /^tok-[a-zA-Z0-9]+( tok-[a-zA-Z0-9]+)*$/;
const FORMULA_CLASS_RE = /^formula-\d+$/;
const LANGUAGE_CLASS_RE = /^language-[\w.+#-]{1,32}$/;

// 除高亮与公式占位外，只放行渲染器自身生成的精确类名组合。
// 文档里手写的 class（例如伪造 markdown-code-block）会被剥掉，不能套用预览 UI 样式。
export function isAllowedDocumentClass(localName, classes) {
  if (localName === "th" || localName === "td") {
    return /^align-(left|center|right)$/.test(classes);
  }
  if (localName === "span") {
    return (
      classes === "task-checkbox" ||
      classes === "task-checkbox task-checked" ||
      classes === "image-note"
    );
  }
  return false;
}

export async function renderDocument(file, kind, signal) {
  signal.throwIfAborted();
  const worker = new Worker(new URL("./document.worker.js", import.meta.url), { type: "module" });
  try {
    const { html, sheets, formulas } = await new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      worker.onerror = reject;
      worker.onmessage = ({ data }) => (data.error ? reject(new Error(data.error)) : resolve(data));
      worker.postMessage({ file, kind });
    });
    if (sheets) return renderSheets(sheets);
    const [{ default: purifier }] = await Promise.all([
      import("dompurify"),
      formulas.length && import("katex/dist/katex.min.css"),
    ]);
    signal.throwIfAborted();
    // 只允许文档结构，禁止链接、外部资源、表单和自定义样式。
    const fragment = purifier.sanitize(html, {
      RETURN_DOM_FRAGMENT: true,
      ALLOWED_TAGS:
        "p br hr h1 h2 h3 h4 h5 h6 blockquote pre code span strong b em i del s sub sup u mark kbd ul ol li table thead tbody tr th td".split(
          " ",
        ),
      ALLOWED_ATTR: ["colspan", "rowspan", "start", "class"],
      ALLOW_DATA_ATTR: false,
    });
    // 文档中的原始 HTML 不能借 class 套用应用样式。
    for (const node of fragment.querySelectorAll("[class]")) {
      const classes = node.className;
      if (node.matches("pre > code > span") && HIGHLIGHT_CLASS_RE.test(classes)) continue;
      if (isAllowedDocumentClass(node.localName, classes)) continue;

      node.removeAttribute("class");
      const formula =
        node.localName === "span" && FORMULA_CLASS_RE.test(classes) ? classes.slice(8) : null;
      if (formula !== null && formulas[formula]) {
        // 仅插入 worker 中 KaTeX 在 trust:false 下生成的内容，每个结果仅使用一次。
        node.innerHTML = formulas[formula];
        formulas[formula] = null;
      }
      if (node.matches("pre > code") && LANGUAGE_CLASS_RE.test(classes)) {
        node.parentElement.dataset.language = classes.slice(9);
      }
    }
    return fragment;
  } finally {
    worker.terminate();
  }
}

// 工作表所有内容均按文本插入，不接受单元格自带的 HTML、超链接或样式字符串。
function renderSheets(sheets) {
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
        if (/^[a-f0-9]{6}$/i.test(fill)) cell.style.backgroundColor = "#" + fill;
      }
    }
    fragment.append(heading, table);
  }
  return fragment;
}
