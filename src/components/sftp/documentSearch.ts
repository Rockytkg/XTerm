export interface DocumentSearchMatches {
  current: number;
  total: number | string;
}

interface SearchMatch {
  node: Node;
  code: Element | null;
  offset: number;
}

// 只保留命中位置，导航时创建一个 Range，避免为日志中的每次命中插入 DOM。
export function documentSearch(
  container: HTMLElement,
  updateMatches: (matches: DocumentSearchMatches) => void,
): (query: string, direction: number) => void {
  const doc = container.ownerDocument;
  let previous = "";
  let matches: SearchMatch[] = [];
  let index = 0;
  let truncated = false;
  return (query: string, direction: number) => {
    const selection = doc.getSelection();
    if (selection && container.contains(selection.anchorNode)) selection.removeAllRanges();
    if (previous !== query) {
      previous = query;
      matches = [];
      truncated = false;
      index = 0;
      if (query) {
        const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
        const walker = doc.createTreeWalker(container, NodeFilter.SHOW_TEXT);
        let previousCode: Element | null | undefined;
        nodes: for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (
            node.parentElement?.localName === "style" ||
            node.parentElement?.namespaceURI === "http://www.w3.org/1998/Math/MathML"
          )
            continue;
          // 同一代码块的高亮片段合并搜索，保留原始节点供 Range 定位。
          const code =
            node.parentElement?.closest("pre > code, .code-gutter, .code-block-header") ?? null;
          if (code && code.localName !== "code") continue;
          if (code && previousCode === code) continue;
          previousCode = code;
          const text = code ? code.textContent : (node as CharacterData).data;
          for (const match of text.matchAll(pattern)) {
            // 限制高频单字符在大日志中的索引占用。
            if (matches.length === 10000) {
              truncated = true;
              break nodes;
            }
            matches.push({ node, code, offset: match.index ?? 0 });
          }
        }
        if (direction < 0 && matches.length) index = matches.length - 1;
      }
    } else if (matches.length) {
      index = (index + direction + matches.length) % matches.length;
    }
    updateMatches({
      current: matches.length ? index + 1 : 0,
      total: truncated ? "10000+" : matches.length,
    });
    if (!matches.length) return;
    const { node, code, offset } = matches[index];
    const range = doc.createRange();
    if (code) {
      const walker = doc.createTreeWalker(code, NodeFilter.SHOW_TEXT);
      let start = 0;
      for (let part = walker.nextNode(); part; part = walker.nextNode()) {
        const end = start + (part as CharacterData).length;
        if (start <= offset && offset < end) range.setStart(part, offset - start);
        if (end >= offset + query.length) {
          range.setEnd(part, offset + query.length - start);
          break;
        }
        start = end;
      }
    } else {
      range.setStart(node, offset);
      range.setEnd(node, offset + query.length);
    }
    if (!selection) return;
    selection.removeAllRanges();
    selection.addRange(range);
    // 由内向外只滚动会遮挡命中的滚动容器（如限高代码块与外层预览面板），
    // 已可见时不滚动；左侧留足行号栏宽度，避免横向定位后命中被吸左行号遮住。
    const target = code || node.parentElement;
    for (let el = target; el; el = el.parentElement) {
      const horizontal = el.scrollWidth > el.clientWidth;
      const vertical = el.scrollHeight > el.clientHeight;
      if (!horizontal && !vertical) {
        if (el === container) break;
        continue;
      }
      const rect = range.getBoundingClientRect();
      const bounds = el.getBoundingClientRect();
      let dx = 0;
      let dy = 0;
      if (horizontal) {
        const firstChild = el.firstElementChild as HTMLElement | null;
        const inset = el.classList.contains("code-scroll")
          ? (firstChild?.offsetWidth ?? 0) + 8
          : 16;
        if (rect.left < bounds.left + inset) dx = rect.left - bounds.left - inset;
        else if (rect.right > bounds.right - 32) dx = rect.right - bounds.right + 32;
      }
      if (vertical) {
        if (rect.top < bounds.top + 16) dy = rect.top - bounds.top - 24;
        else if (rect.bottom > bounds.bottom - 16) dy = rect.bottom - bounds.bottom + 24;
      }
      if (dx || dy) el.scrollBy(dx, dy);
      if (el === container) break;
    }
  };
}
