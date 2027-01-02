const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function codeUnitBudget(value: unknown): number {
  return Math.max(0, Math.floor(Number(value) || 0));
}

export function* graphemeSegments(value: unknown): Generator<string, void, unknown> {
  const text = String(value ?? "");
  for (const { segment } of graphemeSegmenter.segment(text)) yield segment;
}

export function sliceGraphemePrefix(value: unknown, maxCodeUnits: unknown): string {
  const text = String(value ?? "");
  const limit = codeUnitBudget(maxCodeUnits);
  if (text.length <= limit) return text;

  let end = 0;
  for (const segment of graphemeSegments(text)) {
    if (end + segment.length > limit) break;
    end += segment.length;
  }
  return text.slice(0, end);
}

function suffixBoundary(text: string, target: number, contextChars: number): number | null {
  const windowStart = Math.max(0, target - contextChars);
  let offset = windowStart;
  let first = true;
  for (const { segment } of graphemeSegmenter.segment(text.slice(windowStart))) {
    const end = offset + segment.length;
    if (end <= target) {
      offset = end;
      first = false;
      continue;
    }
    // 窗口首段可能从截断的组合序列中间开始，左扩窗口重算以确认真实边界。
    if (first && windowStart > 0) return null;
    return offset >= target ? offset : end;
  }
  return text.length;
}

export function sliceGraphemeSuffix(value: unknown, maxCodeUnits: unknown): string {
  const text = String(value ?? "");
  const limit = codeUnitBudget(maxCodeUnits);
  if (text.length <= limit) return text;

  const target = text.length - limit;
  // Segmenter 迭代器按需推进，64 码元回看窗口通常只处理几十个字符而非整段缓冲。
  const safeStart =
    suffixBoundary(text, target, 64) ??
    suffixBoundary(text, target, 8192) ??
    suffixBoundary(text, target, target) ??
    target;
  return text.slice(safeStart);
}
