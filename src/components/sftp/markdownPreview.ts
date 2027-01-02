import { Marked } from "marked";
import type { TokenizerAndRendererExtension, Tokens } from "marked";
import { createHeadingSlugger, plainTokenText } from "./markdownResources.ts";

type HighlighterModules = [
  typeof import("@codemirror/language"),
  typeof import("@codemirror/language-data"),
  typeof import("@lezer/highlight"),
];

function escapeCode(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function escapeAttr(text: unknown): string {
  return escapeCode(String(text ?? "")).replaceAll('"', "&quot;");
}

// 由 marked 分词，避免在行内代码、围栏代码和转义美元符号中匹配公式。
function mathExtension(block: boolean, formulas: string[]): TokenizerAndRendererExtension {
  const pattern = block
    ? /^\$\$[ \t]*\n([\s\S]+?)\n[ \t]*\$\$[ \t]*(?:\n|$)/
    : /^(\$\$?)(?![\s$])((?:\\[^\n]|[^\\$\n])+?)(?<!\s)\1(?!\d)/;
  const name = block ? "displayMath" : "inlineMath";
  return {
    name,
    level: block ? "block" : "inline",
    start(src) {
      return block ? src.search(/^\$\$[ \t]*$/m) : src.indexOf("$");
    },
    tokenizer(src) {
      const match = pattern.exec(src);
      if (!match) return;
      return {
        type: name,
        raw: match[0],
        text: block ? match[1] : match[2],
        display: block || match[1] === "$$",
      };
    },
    renderer(token) {
      if (!token.formula) return escapeCode(token.raw);
      return `<span class="formula-${formulas.push(token.formula) - 1}"></span>`;
    },
  };
}

const ALIGN_VALUES = new Set<string>(["left", "center", "right"]);

export async function renderMarkdown(
  source: string,
): Promise<{ html: string; formulas: string[] }> {
  // 限制语法解析和生成的 DOM 规模，大段日志仍可按原文阅读。
  let codeBudget = 100000;
  let mathBudget = 30000;
  const formulas: string[] = [];
  const slugger = createHeadingSlugger();
  let katexModule: Promise<typeof import("katex")> | undefined;
  let highlighter: Promise<HighlighterModules> | undefined;
  const parser = new Marked({
    extensions: source.includes("$")
      ? [mathExtension(true, formulas), mathExtension(false, formulas)]
      : [],
    async: true,
    renderer: {
      // 表格对齐与任务勾选使用受限 class 表达（DOMPurify 不放行表单元素）；
      // 图片先输出标准 <img>，由 renderDocument 清洗并转为本地 SFTP 加载或安全占位。
      heading(token) {
        const tag = `h${token.depth >= 1 && token.depth <= 6 ? token.depth : 2}`;
        const id = slugger.slug(plainTokenText(token.tokens) || token.text);
        return `<${tag} id="${escapeAttr(id)}">${this.parser.parseInline(token.tokens)}</${tag}>\n`;
      },
      tablecell(token) {
        const tag = token.header ? "th" : "td";
        const alignClass =
          token.align != null && ALIGN_VALUES.has(token.align)
            ? ` class="align-${token.align}"`
            : "";
        return `<${tag}${alignClass}>${this.parser.parseInline(token.tokens)}</${tag}>\n`;
      },
      checkbox(token) {
        const classes = token.checked ? "task-checkbox task-checked" : "task-checkbox";
        return `<span class="${classes}"></span> `;
      },
      image(token) {
        const title = token.title ? ` title="${escapeAttr(token.title)}"` : "";
        return `<img src="${escapeAttr(token.href)}" alt="${escapeAttr(token.text)}"${title}>`;
      },
    },
    walkTokens(token) {
      if (token.type === "inlineMath" || token.type === "displayMath") {
        if (token.text.length > 4096 || token.text.length > mathBudget) return;
        mathBudget -= token.text.length + 32;
        katexModule ??= import("katex");
        return katexModule.then(({ default: katex }) => {
          try {
            token.formula = katex.renderToString(token.text, {
              displayMode: token.display,
              trust: false,
              maxExpand: 200,
              maxSize: 10,
            });
          } catch {
            // 无效公式保留原始定界符，方便对照源码。
          }
        });
      }
      if (token.type !== "code") return;
      const name = token.lang?.trim().split(/\s+/, 1)[0];
      if (!name || !token.text || token.text.length > codeBudget) return;
      codeBudget -= token.text.length;
      highlighter ??= Promise.all([
        import("@codemirror/language"),
        import("@codemirror/language-data"),
        import("@lezer/highlight"),
      ]);
      return highlight(token, name, highlighter);
    },
  });
  return { html: await parser.parse(source), formulas };
}

async function highlight(
  token: Tokens.Code | Tokens.Generic,
  name: string,
  highlighter: Promise<HighlighterModules>,
): Promise<void> {
  try {
    const [{ LanguageDescription }, { languages }, { classHighlighter, highlightTree }] =
      await highlighter;
    const description = LanguageDescription.matchLanguageName(languages, name, false);
    if (!description) return;
    const { language } = await description.load();
    const text = token.text;
    let html = "";
    let offset = 0;
    highlightTree(language.parser.parse(text), classHighlighter, (from, to, classes) => {
      html += escapeCode(text.slice(offset, from));
      html += `<span class="${classes}">${escapeCode(text.slice(from, to))}</span>`;
      offset = to;
    });
    token.text = html + escapeCode(text.slice(offset));
    token.escaped = true;
  } catch {
    // 语言包加载或解析失败时由 marked 按普通代码块转义。
  }
}
