// 只保留命中位置，导航时创建一个 Range，避免为日志中的每次命中插入 DOM。
export function documentSearch(container, updateMatches) {
  const doc = container.ownerDocument;
  let previous = "";
  let matches = [];
  let index = 0;
  let truncated = false;
  return (query, direction) => {
    const selection = doc.getSelection();
    if (container.contains(selection.anchorNode)) selection.removeAllRanges();
    if (previous !== query) {
      previous = query;
      matches = [];
      truncated = false;
      index = 0;
      if (query) {
        const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
        const walker = doc.createTreeWalker(container, NodeFilter.SHOW_TEXT);
        let previousCode;
        nodes: for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (
            node.parentElement.localName === "style" ||
            node.parentElement.namespaceURI === "http://www.w3.org/1998/Math/MathML"
          )
            continue;
          // 同一代码块的高亮片段合并搜索，保留原始节点供 Range 定位。
          const code = node.parentElement.closest("pre > code");
          if (code && previousCode === code) continue;
          previousCode = code;
          const text = code ? code.textContent : node.data;
          for (const match of text.matchAll(pattern)) {
            // 限制高频单字符在大日志中的索引占用。
            if (matches.length === 10000) {
              truncated = true;
              break nodes;
            }
            matches.push({ node, code, offset: match.index });
          }
        }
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
        const end = start + part.length;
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
    selection.removeAllRanges();
    selection.addRange(range);
    if (code) {
      const rect = range.getBoundingClientRect();
      const bounds = code.getBoundingClientRect();
      if (rect.left < bounds.left || rect.right > bounds.right) {
        code.scrollLeft += rect.left - bounds.left - bounds.width / 2;
      }
    }
    const rect = range.getBoundingClientRect();
    const viewport = container.getBoundingClientRect();
    container.scrollBy(
      rect.left - viewport.left - viewport.width / 2,
      rect.top - viewport.top - viewport.height / 2,
    );
  };
}
