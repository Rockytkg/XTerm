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
        nodes: for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (node.parentElement.localName === "style") continue;
          for (const match of node.data.matchAll(pattern)) {
            // 限制高频单字符在大日志中的索引占用。
            if (matches.length === 10000) {
              truncated = true;
              break nodes;
            }
            matches.push({ node, offset: match.index });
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
    const { node, offset } = matches[index];
    const range = doc.createRange();
    range.setStart(node, offset);
    range.setEnd(node, offset + query.length);
    selection.removeAllRanges();
    selection.addRange(range);
    const rect = range.getBoundingClientRect();
    const viewport = container.getBoundingClientRect();
    container.scrollBy(
      rect.left - viewport.left - viewport.width / 2,
      rect.top - viewport.top - viewport.height / 2,
    );
  };
}
