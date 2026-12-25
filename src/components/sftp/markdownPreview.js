import { Marked } from "marked";

function escapeCode(text) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

// 由 marked 分词，避免在行内代码、围栏代码和转义美元符号中匹配公式。
function mathExtension(block, formulas) {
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

const ALIGN_VALUES = new Set(["left", "center", "right"]);

export async function renderMarkdown(source) {
  // 限制语法解析和生成的 DOM 规模，大段日志仍可按原文阅读。
  let codeBudget = 100000;
  let mathBudget = 30000;
  const formulas = [];
  let katexModule;
  let highlighter;
  const parser = new Marked({
    extensions: source.includes("$")
      ? [mathExtension(true, formulas), mathExtension(false, formulas)]
      : [],
    async: true,
    renderer: {
      // DOMPurify 不放行 align 属性和表单元素，表格对齐与任务勾选改用受限 class 表达；
      // 外部图片不加载（安全策略），但用占位文本保留 alt 信息而非静默消失。
      tablecell(token) {
        const tag = token.header ? "th" : "td";
        const alignClass = ALIGN_VALUES.has(token.align) ? ` class="align-${token.align}"` : "";
        return `<${tag}${alignClass}>${this.parser.parseInline(token.tokens)}</${tag}>\n`;
      },
      checkbox(token) {
        const classes = token.checked ? "task-checkbox task-checked" : "task-checkbox";
        return `<span class="${classes}"></span> `;
      },
      image(token) {
        return `<span class="image-note">[${escapeCode(token.text || "")}]</span>`;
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

async function highlight(token, name, highlighter) {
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
