import { matchEditorLanguage } from "../../utils/editorLanguages.ts";

const MAX_HIGHLIGHT_BUDGET = 100_000;
const LANGUAGE_CLASS_RE = /(?:^|\s)language-([\w.+#-]{1,32})(?:\s|$)/;

function escapeCode(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

// 输出内容先整体转义，标签仅由固定 classHighlighter 生成，可在 DOMPurify 之后安全写入。
export async function highlightMarkdownCode(
  code: string,
  languageName: string,
): Promise<string | null> {
  const description = matchEditorLanguage(languageName);
  if (!description || !code) return null;
  const [{ language }, { classHighlighter, highlightTree }] = await Promise.all([
    description.load(),
    import("@lezer/highlight"),
  ]);
  let html = "";
  let offset = 0;
  highlightTree(language.parser.parse(code), classHighlighter, (from, to, classes) => {
    html += escapeCode(code.slice(offset, from));
    html += `<span class="${classes}">${escapeCode(code.slice(from, to))}</span>`;
    offset = to;
  });
  return html + escapeCode(code.slice(offset));
}

// 在主线程对已完成 DOMPurify 与结构规范化的片段做代码高亮，复用编辑器同一套语言模块。
export async function highlightMarkdownCodeBlocks(fragment: DocumentFragment): Promise<void> {
  let budget = MAX_HIGHLIGHT_BUDGET;
  const jobs: Array<Promise<void>> = [];
  for (const codeNode of fragment.querySelectorAll("pre > code")) {
    const match = LANGUAGE_CLASS_RE.exec(codeNode.getAttribute("class") || "");
    const text = codeNode.textContent || "";
    if (!match || !text || text.length > budget) continue;
    budget -= text.length;
    const language = match[1];
    jobs.push(
      highlightMarkdownCode(text, language)
        .then((html) => {
          if (html !== null) codeNode.innerHTML = html;
        })
        .catch(() => {
          // 单个语言包加载或解析失败时保留转义后的原文代码块。
        }),
    );
  }
  await Promise.all(jobs);
}
