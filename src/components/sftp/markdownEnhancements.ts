import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { createLogger } from "../../utils/logger.ts";
import { buildLineNumbers } from "./codeLines.ts";
import {
  classifyMarkdownHref,
  relativeImagePath,
  resolveRelativePath,
} from "./markdownResources.ts";

const logger = createLogger("frontend.sftp.markdownPreview");

type Translate = (key: string) => string;

export interface EnhanceMarkdownOptions {
  t?: Translate;
  signal?: AbortSignal;
  loadImage?: (path: string) => string | null | undefined | Promise<string | null | undefined>;
  filePath?: string;
  onOpenRelative?: (path: string) => unknown;
  onOpenExternal?: (url: string) => unknown;
}

const COPY_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';
const CHECK_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';

function createCodeHeader(
  language: string,
  getCodeText: () => string,
  { t, signal }: { t: Translate; signal?: AbortSignal },
) {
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
  let resetTimer: ReturnType<typeof setTimeout> | undefined;
  const render = (copied: boolean) => {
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

function createImagePlaceholder(img: HTMLImageElement, src: string | undefined, t: Translate) {
  const placeholder = document.createElement("span");
  placeholder.className = "image-note";
  placeholder.textContent = img.getAttribute?.("alt") || t("sftp.preview.image");
  if (src) placeholder.title = src;
  return placeholder;
}

function enhanceImages(
  root: HTMLElement,
  {
    loadImage,
    signal,
    t,
  }: { loadImage?: EnhanceMarkdownOptions["loadImage"]; signal?: AbortSignal; t: Translate },
) {
  const images = root.querySelectorAll("img");
  if (!images.length) return;
  const observer = new IntersectionObserver(
    (entries) => {
      for (const { target, isIntersecting } of entries) {
        if (!isIntersecting || signal?.aborted) continue;
        observer.unobserve(target);
        load(target as HTMLImageElement);
      }
    },
    { root: root.parentElement, rootMargin: "400px 0px" },
  );
  signal?.addEventListener("abort", () => observer.disconnect(), { once: true });
  for (const img of images) {
    if (loadImage && relativeImagePath(img.dataset.src)) {
      observer.observe(img);
    } else {
      img.replaceWith(createImagePlaceholder(img, img.dataset.src, t));
    }
  }

  async function load(img: HTMLImageElement) {
    const src = img.dataset.src;
    delete img.dataset.src;
    const fallback = () => {
      if (!signal?.aborted) img.replaceWith(createImagePlaceholder(img, src, t));
    };
    try {
      const path = relativeImagePath(src);
      const url = loadImage && path ? await loadImage(path) : null;
      if (signal?.aborted) return;
      if (!url?.startsWith("blob:")) return fallback();
      img.decoding = "async";
      img.addEventListener("error", fallback, { once: true });
      img.src = url;
    } catch {
      fallback();
    }
  }
}

function scrollToFragment(root: HTMLElement, fragment?: string) {
  if (!fragment) {
    root.parentElement?.scrollTo?.({ top: 0, behavior: "smooth" });
    return;
  }
  const target = root.querySelector(`#${CSS.escape(fragment)}`);
  if (!target) return;
  // 折叠块内的锚点目标先展开祖先 <details>，否则滚动不可见。
  for (
    let el: HTMLElement | null = target as HTMLElement;
    el && el !== root;
    el = el.parentElement
  ) {
    if (el.localName === "details") (el as HTMLDetailsElement).open = true;
  }
  target.scrollIntoView?.({ block: "start", behavior: "smooth" });
}

function bindLinks(
  root: HTMLElement,
  {
    filePath,
    onOpenRelative,
    onOpenExternal,
    signal,
  }: Pick<EnhanceMarkdownOptions, "filePath" | "onOpenRelative" | "onOpenExternal" | "signal">,
) {
  const normalizedFilePath = filePath ? resolveRelativePath("/", filePath) : "";

  root.addEventListener(
    "click",
    (event) => {
      const link = (event.target as Element | null)?.closest?.("a[href]");
      if (!link || (root.contains && !root.contains(link))) return;
      // 所有链接点击都拦截默认行为，避免 WebView 自身跳转离开应用。
      event.preventDefault();
      const target = classifyMarkdownHref(link.getAttribute("href"));

      if (target.type === "anchor") {
        scrollToFragment(root, target.fragment);
      } else if (target.type === "external") {
        Promise.resolve()
          .then(() => onOpenExternal?.(target.url))
          .catch((error) => logger.warn("markdown.link_open_failed", error));
      } else if (target.type === "relative") {
        const resolved = resolveRelativePath(filePath, target.path);
        if (normalizedFilePath && resolved === normalizedFilePath) {
          scrollToFragment(root, target.fragment);
          return;
        }
        Promise.resolve()
          .then(() => onOpenRelative?.(resolved))
          .catch((error) => logger.warn("markdown.file_open_failed", error));
      }
    },
    { signal },
  );

  root.addEventListener(
    "auxclick",
    (event) => {
      const target = (event.target as Element | null)?.closest?.("a");
      if (target) event.preventDefault();
    },
    { signal },
  );
}

// 在 DOMPurify 清洗与规范化之后用原生 DOM 增强，无需把按钮、滚动容器加入文档白名单。
// <code> 及其内部高亮节点原样移动、不拆不建：行号放在同级独立 gutter 文本里，
// 复制 textContent 与手动选中都拿到完整原文，也不会因行重建丢失换行或特殊节点。
export function enhanceMarkdownContent(
  root: HTMLElement,
  {
    t = (key: string) => key,
    signal,
    loadImage,
    filePath,
    onOpenRelative,
    onOpenExternal,
  }: EnhanceMarkdownOptions = {},
) {
  enhanceImages(root, { loadImage, signal, t });
  bindLinks(root, { filePath, onOpenRelative, onOpenExternal, signal });

  for (const table of root.querySelectorAll("table")) {
    const wrapper = document.createElement("div");
    wrapper.className = "markdown-table-wrap";
    table.replaceWith(wrapper);
    wrapper.append(table);
  }

  for (const pre of root.querySelectorAll("pre")) {
    const code = pre.querySelector("code") ?? pre;

    const wrapper = document.createElement("div");
    wrapper.className = "markdown-code-block";

    const header = createCodeHeader(pre.dataset.language || "text", () => code.textContent, {
      t,
      signal,
    });
    const scroller = document.createElement("div");
    scroller.className = "code-scroll";
    const gutter = document.createElement("span");
    gutter.className = "code-gutter";
    gutter.setAttribute("aria-hidden", "true");
    gutter.textContent = buildLineNumbers(code.textContent);

    pre.replaceWith(wrapper);
    wrapper.append(header, scroller);
    scroller.append(gutter, pre);
  }
}
