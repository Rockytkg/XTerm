// 同一结束位置只保留最长匹配，它的起点最早。重复模式保留首次注册的索引。
export function buildLiteralMatcher(patterns) {
  const root = { next: new Map(), best: null };
  let maxLength = 0;
  for (const [patternIndex, text] of patterns.entries()) {
    if (typeof text !== "string") continue;
    if (!text) return null;
    maxLength = Math.max(maxLength, text.length);
    let node = root;
    for (let i = 0; i < text.length; i++) {
      let child = node.next.get(text[i]);
      if (!child) {
        child = { next: new Map(), best: null, fail: root };
        node.next.set(text[i], child);
      }
      node = child;
    }
    node.best ??= { patternIndex, text };
  }
  if (!maxLength) return null;

  const queue = [...root.next.values()];
  for (const node of queue) {
    for (const [char, child] of node.next) {
      let fallback = node.fail;
      while (fallback !== root && !fallback.next.has(char)) fallback = fallback.fail;
      child.fail = fallback.next.get(char) ?? root;
      child.best ??= child.fail.best;
      queue.push(child);
    }
  }
  return { root, maxLength };
}

export function matchLiteralPatterns(buffer, { root, maxLength }, offset = 0) {
  let node = root;
  let best = null;
  let index = Infinity;
  for (let i = offset; i < buffer.length; i++) {
    const char = buffer[i];
    while (node !== root && !node.next.has(char)) node = node.fail;
    node = node.next.get(char) ?? root;
    if (node.best) {
      const start = i + 1 - node.best.text.length;
      if (start < index || (start === index && node.best.patternIndex < best.patternIndex)) {
        index = start;
        best = node.best;
      }
    }
    // 后续即使命中最长模式，起点也会晚于当前结果。
    if (i + 1 >= index + maxLength) break;
  }
  return best && { ...best, index, groups: [] };
}
