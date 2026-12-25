import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { createLogger } from "../../utils/logger.js";
import { buildLineNumbers } from "./codeLines.js";

const logger = createLogger("frontend.sftp.markdownPreview");

const COPY_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';
const CHECK_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';

function createCodeHeader(language, getCodeText, { t, signal }) {
  const header = document.createElement("div");
  header.className = "code-block-header";

  const dots = document.createElement("span");
  dots.className = "code-block-dots";
  dots.setAttribute("aria-hidden", "true");
  dots.append(
    document.createElement("i"),
    document.createElement("i"),
    document.createElement("i"),
  );

  const langLabel = document.createElement("span");
  langLabel.className = "code-block-lang";
  langLabel.textContent = language;

  const button = document.createElement("button");
  button.type = "button";
  button.className = "code-block-copy";
  const icon = document.createElement("span");
  icon.className = "code-block-copy-icon";
  const label = document.createElement("span");
  button.append(icon, label);

  const copyLabel = t("sftp.preview.copyCode");
  const copiedLabel = t("sftp.preview.copiedCode");
  let resetTimer;
  const render = (copied) => {
    const text = copied ? copiedLabel : copyLabel;
    button.classList.toggle("copied", copied);
    button.setAttribute("aria-label", text);
    button.title = text;
    icon.innerHTML = copied ? CHECK_ICON : COPY_ICON;
    label.textContent = text;
  };
  render(false);

  button.addEventListener(
    "click",
    async () => {
      const text = getCodeText();
      if (!text) return;
      try {
        await writeText(text);
      } catch (error) {
        logger.warn("code.copy_failed", error);
        return;
      }
      if (signal?.aborted) return;
      clearTimeout(resetTimer);
      render(true);
      resetTimer = setTimeout(() => render(false), 1600);
    },
    { signal },
  );
  signal?.addEventListener("abort", () => clearTimeout(resetTimer), { once: true });

  header.append(dots, langLabel, button);
  return header;
}

// 在 DOMPurify 清洗之后用原生 DOM 包装，无需把 div/button 加入文档白名单。
// <code> 及其内部高亮节点原样移动、不拆不建：行号放在同级独立 gutter 文本里，
// 复制 textContent 与手动选中都拿到完整原文，也不会因行重建丢失换行或特殊节点。
export function enhanceMarkdownContent(root, { t, signal }) {
  for (const table of root.querySelectorAll("table")) {
    const wrapper = document.createElement("div");
    wrapper.className = "markdown-table-wrap";
    table.replaceWith(wrapper);
    wrapper.append(table);
  }

  for (const pre of root.querySelectorAll("pre")) {
    const code = pre.querySelector("code");
    const { numbers, digits } = buildLineNumbers(code ? code.textContent : pre.textContent);

    const wrapper = document.createElement("div");
    wrapper.className = "markdown-code-block";
    wrapper.style.setProperty("--line-number-digits", String(digits));

    const header = createCodeHeader(
      pre.dataset.language || "text",
      () => (code ? code.textContent : pre.textContent),
      { t, signal },
    );
    const scroller = document.createElement("div");
    scroller.className = "code-scroll";
    const gutter = document.createElement("span");
    gutter.className = "code-gutter";
    gutter.setAttribute("aria-hidden", "true");
    gutter.textContent = numbers;

    pre.replaceWith(wrapper);
    wrapper.append(header, scroller);
    scroller.append(gutter, pre);
  }
}
