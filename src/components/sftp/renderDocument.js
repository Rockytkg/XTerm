export async function renderDocument(file, kind, signal) {
  signal.throwIfAborted();
  const worker = new Worker(new URL("./document.worker.js", import.meta.url), { type: "module" });
  try {
    const { html, sheets } = await new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      worker.onerror = reject;
      worker.onmessage = ({ data }) => (data.error ? reject(new Error(data.error)) : resolve(data));
      worker.postMessage({ file, kind });
    });
    if (sheets) return renderSheets(sheets);
    const { default: purifier } = await import("dompurify");
    // 只允许文档结构，禁止链接、外部资源、表单和自定义样式。
    return purifier.sanitize(html, {
      RETURN_DOM_FRAGMENT: true,
      ALLOWED_TAGS:
        "p br hr h1 h2 h3 h4 h5 h6 blockquote pre code strong b em i del s sub sup u ul ol li table thead tbody tr th td".split(
          " ",
        ),
      ALLOWED_ATTR: ["colspan", "rowspan", "start"],
      ALLOW_DATA_ATTR: false,
    });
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
