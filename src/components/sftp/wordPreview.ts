// Word 的页面样式、字体和页边距需要独立的文档环境，避免被应用的 CSS reset 覆盖。
// 保留同源读取以支持搜索，禁用脚本、表单、外部资源和导航入口。
export async function openWord(
  container: HTMLElement,
  file: Blob,
  kind: string,
  signal: AbortSignal,
  focusSearch: (event: KeyboardEvent) => void,
  fileName: string,
): Promise<{ pages: HTMLElement; viewport: HTMLElement }> {
  const frame = document.createElement("iframe");
  frame.setAttribute("aria-label", fileName);
  frame.sandbox = "allow-same-origin";
  frame.style.cssText = "width:100%;height:100%;border:none;display:block";
  const uiFontFamily = getComputedStyle(document.documentElement).fontFamily;
  frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:">
    <style>
      html { overflow:hidden }
      body { margin:0; overflow:auto; height:100vh; font-family:${uiFontFamily} }
      main { width:max-content; margin:auto; }
      .msdoc-root { width:816px; margin:16px; background:white; color:black; }
      .docx-wrapper { padding:16px!important; background:transparent!important }
    </style><body><div id="styles"></div><main></main></body>`;
  await new Promise<void>((resolve, reject) => {
    const abortError = () => signal.reason ?? new Error("Preview aborted");
    const onAbort = () => {
      frame.onload = null;
      frame.remove();
      reject(abortError());
    };
    frame.onload = () => {
      signal.removeEventListener("abort", onAbort);
      frame.onload = null;
      resolve();
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    container.append(frame);
  });
  signal.throwIfAborted();
  const doc = frame.contentDocument;
  const pages = doc?.querySelector<HTMLElement>("main");
  if (!doc || !pages) throw signal.reason ?? new Error("Preview aborted");
  if (kind === "docx") {
    const { renderAsync } = await import("docx-preview");
    signal.throwIfAborted();
    await renderAsync(file, pages, doc.getElementById("styles") ?? undefined, {
      renderAltChunks: false,
      ignoreLastRenderedPageBreak: false,
      useBase64URL: true,
      experimental: true,
    });
  } else {
    const { parseMsDocToHtml, mountMsDoc } = await import("@file-viewer/doc");
    signal.throwIfAborted();
    const rendered = await parseMsDocToHtml(file);
    signal.throwIfAborted();
    mountMsDoc(pages, rendered);
  }
  signal.throwIfAborted();
  for (const link of pages.querySelectorAll("a")) link.removeAttribute("href");
  doc.addEventListener("keydown", focusSearch, { signal });
  return { pages, viewport: doc.body };
}
