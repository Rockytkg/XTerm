interface LiteralPatternMatch {
  patternIndex: number;
  text: string;
}

interface MatcherNode {
  next: Map<string, MatcherNode>;
  best: LiteralPatternMatch | null;
  fail: MatcherNode | null;
}

export interface LiteralMatcher {
  root: MatcherNode;
  maxLength: number;
}

export interface LiteralMatchResult extends LiteralPatternMatch {
  index: number;
  groups: string[];
}

// 同一结束位置只保留最长匹配，它的起点最早。重复模式保留首次注册的索引。
export function buildLiteralMatcher(patterns: readonly unknown[]): LiteralMatcher | null {
  const root: MatcherNode = { next: new Map(), best: null, fail: null };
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
      let fallback = node.fail ?? root;
      while (fallback !== root && !fallback.next.has(char)) fallback = fallback.fail ?? root;
      child.fail = fallback.next.get(char) ?? root;
      child.best ??= child.fail.best;
      queue.push(child);
    }
  }
  return { root, maxLength };
}

export function matchLiteralPatterns(
  buffer: string,
  { root, maxLength }: LiteralMatcher,
  offset = 0,
): LiteralMatchResult | null {
  let node = root;
  let best: LiteralPatternMatch | null = null;
  let index = Infinity;
  for (let i = offset; i < buffer.length; i++) {
    const char = buffer[i];
    while (node !== root && !node.next.has(char)) node = node.fail ?? root;
    node = node.next.get(char) ?? root;
    if (node.best) {
      const start = i + 1 - node.best.text.length;
      if (
        start < index ||
        (start === index && (!best || node.best.patternIndex < best.patternIndex))
      ) {
        index = start;
        best = node.best;
      }
    }
    // 后续即使命中最长模式，起点也会晚于当前结果。
    if (i + 1 >= index + maxLength) break;
  }
  return best ? { ...best, index, groups: [] } : null;
}
