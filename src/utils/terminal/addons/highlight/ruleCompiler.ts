const MATCH_TEXT = "text";
const INDEX_OF_RULE_LIMIT = 2;
const PREFIX_SCAN_RULE_LIMIT = 8;
const PREFIX_SCAN_TOTAL_LENGTH_LIMIT = 96;

export interface HighlightRule {
  matchType?: string;
  pattern?: string;
  regex?: RegExp;
  caseSensitive?: boolean;
  foregroundColor?: string;
  backgroundColor?: string;
  effect?: string;
  priority?: number;
  [key: string]: any;
}

interface CompiledRule extends HighlightRule {
  priority: number;
}

interface MatchItem {
  index: number;
  length: number;
  rule: CompiledRule;
}

interface LowercaseOffsets {
  startOffsets: number[];
  endOffsets: number[];
}

interface LiteralRuleEntry {
  pattern: string;
  rule: CompiledRule;
}

interface AcPayload {
  length: number;
  rule: CompiledRule;
}

interface AcNode {
  next: Map<string, number>;
  fail: number;
  suffix: number;
  out: AcPayload[];
}

interface LiteralMatcher {
  search(text: string, output: MatchHeap, offsets?: LowercaseOffsets | null): void;
}

// 每条规则的命中按位置递增。堆顶保留当前最差命中，后续更晚的命中可直接跳过。
class MatchHeap {
  limit: number;
  items: MatchItem[];

  constructor(limit: number) {
    this.limit = limit;
    this.items = [];
  }

  add(index: number, length: number, rule: CompiledRule): boolean {
    const items = this.items;
    if (items.length < this.limit) {
      let child = items.length;
      const match = { index, length, rule };
      while (child > 0) {
        const parent = (child - 1) >> 1;
        if (compareMatches(items[parent], match) >= 0) break;
        items[child] = items[parent];
        child = parent;
      }
      items[child] = match;
      return true;
    }

    const worst = items[0];
    if (index > worst.index) return false;
    if (
      index === worst.index &&
      (length < worst.length ||
        (length === worst.length && (rule.priority ?? 0) >= (worst.rule.priority ?? 0)))
    ) {
      return false;
    }
    worst.index = index;
    worst.length = length;
    worst.rule = rule;
    let parent = 0;
    while (parent * 2 + 1 < items.length) {
      let child = parent * 2 + 1;
      if (child + 1 < items.length && compareMatches(items[child], items[child + 1]) < 0) {
        child += 1;
      }
      if (compareMatches(worst, items[child]) >= 0) break;
      items[parent] = items[child];
      parent = child;
    }
    items[parent] = worst;
    return true;
  }
}

function compareMatches(left: MatchItem, right: MatchItem): number {
  return (
    left.index - right.index ||
    right.length - left.length ||
    (left.rule?.priority ?? 0) - (right.rule?.priority ?? 0)
  );
}

function createLowercaseOffsetMap(
  text: string,
  lowercasedText: string,
): LowercaseOffsets | null | undefined {
  if (text.length === lowercasedText.length) return undefined;

  const startOffsets: number[] = new Array(lowercasedText.length);
  const endOffsets: number[] = new Array(lowercasedText.length);
  let originalOffset = 0;
  let lowercaseOffset = 0;
  for (const character of text) {
    const lowercased = character.toLocaleLowerCase();
    const originalEnd = originalOffset + character.length;
    for (let index = 0; index < lowercased.length; index += 1) {
      if (lowercaseOffset + index >= lowercasedText.length) return null;
      startOffsets[lowercaseOffset + index] = originalOffset;
      endOffsets[lowercaseOffset + index] = originalEnd;
    }
    lowercaseOffset += lowercased.length;
    originalOffset = originalEnd;
  }
  if (lowercaseOffset !== lowercasedText.length) return null;
  return { startOffsets, endOffsets };
}

function addLiteral(
  output: MatchHeap,
  offsets: LowercaseOffsets | null | undefined,
  index: number,
  length: number,
  rule: CompiledRule,
): boolean {
  if (!offsets) return output.add(index, length, rule);
  const start = offsets.startOffsets[index];
  return output.add(start, offsets.endOffsets[index + length - 1] - start, rule);
}

function buildAhoCorasickNodes(
  patterns: Array<{ pattern?: string; payload: AcPayload }>,
): AcNode[] {
  const nodes: AcNode[] = [{ next: new Map(), fail: 0, suffix: 0, out: [] }];

  function addPattern(pattern: string, payload: AcPayload) {
    let state = 0;
    for (let i = 0; i < pattern.length; i += 1) {
      const ch = pattern[i];
      const next = nodes[state].next.get(ch);
      if (next !== undefined) {
        state = next;
        continue;
      }
      const id = nodes.length;
      nodes.push({ next: new Map(), fail: 0, suffix: 0, out: [] });
      nodes[state].next.set(ch, id);
      state = id;
    }
    nodes[state].out.push(payload);
  }

  for (const p of patterns) {
    if (p?.pattern) addPattern(p.pattern, p.payload);
  }

  const queue: number[] = [];
  for (const [, next] of nodes[0].next) {
    nodes[next].fail = 0;
    queue.push(next);
  }
  for (let qi = 0; qi < queue.length; qi += 1) {
    const r = queue[qi];
    for (const [ch, s] of nodes[r].next) {
      queue.push(s);
      let f = nodes[r].fail;
      while (f && !nodes[f].next.has(ch)) f = nodes[f].fail;
      const fallback = nodes[f].next.get(ch);
      nodes[s].fail = fallback !== undefined ? fallback : 0;
      // 只链接最近的终结节点，避免嵌套后缀反复复制输出列表。
      const fail = nodes[s].fail;
      nodes[s].suffix = nodes[fail].out.length ? fail : nodes[fail].suffix;
    }
  }

  return nodes;
}

function buildAhoCorasick(patterns: Array<{ pattern?: string; payload: AcPayload }>) {
  const nodes = buildAhoCorasickNodes(patterns);

  return {
    search(text: string, output: MatchHeap, offsets?: LowercaseOffsets | null) {
      let state = 0;
      for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];
        while (state && !nodes[state].next.has(ch)) state = nodes[state].fail;
        const next = nodes[state].next.get(ch);
        state = next !== undefined ? next : 0;
        for (let id = state; id; id = nodes[id].suffix) {
          for (const out of nodes[id].out) {
            addLiteral(output, offsets, i - out.length + 1, out.length, out.rule);
          }
        }
      }
    },
  };
}

function collectPatternMatches(
  source: string,
  pattern: string,
  rule: CompiledRule,
  output: MatchHeap,
  offsets?: LowercaseOffsets | null,
) {
  let fromIndex = 0;
  while (pattern) {
    const index = source.indexOf(pattern, fromIndex);
    if (index < 0) break;
    if (!addLiteral(output, offsets, index, pattern.length, rule) && !offsets) break;
    fromIndex = index + 1;
  }
}

class IndexOfLiteralMatcher implements LiteralMatcher {
  rules: LiteralRuleEntry[];

  constructor(rules: LiteralRuleEntry[]) {
    this.rules = rules;
  }

  search(text: string, output: MatchHeap, offsets?: LowercaseOffsets | null) {
    for (const rule of this.rules) {
      collectPatternMatches(text, rule.pattern, rule.rule, output, offsets);
    }
  }
}

class PrefixLiteralMatcher implements LiteralMatcher {
  buckets = new Map<string, LiteralRuleEntry[]>();

  constructor(rules: LiteralRuleEntry[]) {
    for (const rule of rules) {
      const firstChar = rule.pattern[0];
      const bucket = this.buckets.get(firstChar);
      if (bucket) bucket.push(rule);
      else this.buckets.set(firstChar, [rule]);
    }
    for (const bucket of this.buckets.values()) {
      bucket.sort((left, right) => right.pattern.length - left.pattern.length);
    }
  }

  search(text: string, output: MatchHeap, offsets?: LowercaseOffsets | null) {
    for (let index = 0; index < text.length; index += 1) {
      const bucket = this.buckets.get(text[index]);
      if (!bucket) continue;
      for (const rule of bucket) {
        if (!text.startsWith(rule.pattern, index)) continue;
        addLiteral(output, offsets, index, rule.pattern.length, rule.rule);
      }
    }
  }
}

class AhoCorasickLiteralMatcher implements LiteralMatcher {
  matcher: ReturnType<typeof buildAhoCorasick>;

  constructor(rules: LiteralRuleEntry[]) {
    this.matcher = buildAhoCorasick(
      rules.map((rule) => ({
        pattern: rule.pattern,
        payload: { length: rule.pattern.length, rule: rule.rule },
      })),
    );
  }

  search(text: string, output: MatchHeap, offsets?: LowercaseOffsets | null) {
    this.matcher.search(text, output, offsets);
  }
}

type CompiledRegexRule = CompiledRule & { regex: RegExp };

class RegexRuleMatcher {
  rules: CompiledRegexRule[];

  constructor(rules: CompiledRegexRule[]) {
    // 由正则引擎处理分支和可选项，手工提取前缀会漏掉合法匹配。
    this.rules = rules.map((rule) => {
      const { source, flags, global } = rule.regex;
      let options = global ? flags : flags + "g";
      if (source.includes("(") && !flags.includes("d") && "hasIndices" in RegExp.prototype) {
        options += "d";
      }
      return { ...rule, regex: new RegExp(source, options) };
    });
  }

  static #resolveMatchSpan(match: RegExpExecArray) {
    if (!match?.[0]) return null;
    const full = match[0];
    const firstCapture = match[1];
    if (!firstCapture || firstCapture.length === 0 || firstCapture.length >= full.length) {
      return { index: match.index, length: full.length };
    }
    const capture = match.indices?.[1];
    if (capture && capture[0] >= match.index && capture[1] <= match.index + full.length) {
      return { index: capture[0], length: firstCapture.length };
    }
    const relativeIndex = full.indexOf(firstCapture);
    if (relativeIndex < 0) return { index: match.index, length: full.length };
    return {
      index: match.index + relativeIndex,
      length: firstCapture.length,
    };
  }

  collect(text: string, output: MatchHeap) {
    for (const rule of this.rules) {
      rule.regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = rule.regex.exec(text))) {
        const span = RegexRuleMatcher.#resolveMatchSpan(match);
        if (span) {
          if (!output.add(span.index, span.length, rule)) break;
        } else {
          // Unicode 模式下停在代理对中间会回退到同一个空匹配。
          const unicode =
            rule.regex.unicode || (rule.regex as RegExp & { unicodeSets?: boolean }).unicodeSets;
          rule.regex.lastIndex += unicode && (text.codePointAt(match.index) ?? 0) > 0xffff ? 2 : 1;
        }
      }
    }
  }
}

export class CompiledHighlightRuleSet {
  hash: string;
  ruleCount: number;
  textMatcherCaseSensitive: LiteralMatcher | null;
  textMatcherCaseInsensitive: LiteralMatcher | null;
  regexRuleMatcher: RegexRuleMatcher;

  constructor({
    hash,
    ruleCount,
    regexRules,
    textCaseSensitive,
    textCaseInsensitive,
  }: {
    hash: string;
    ruleCount: number;
    regexRules: CompiledRegexRule[];
    textCaseSensitive: LiteralRuleEntry[];
    textCaseInsensitive: LiteralRuleEntry[];
  }) {
    this.hash = hash;
    this.ruleCount = ruleCount;
    this.textMatcherCaseSensitive = this.#buildLiteralMatcher(textCaseSensitive);
    this.textMatcherCaseInsensitive = this.#buildLiteralMatcher(textCaseInsensitive);
    this.regexRuleMatcher = new RegexRuleMatcher(regexRules);
  }

  collectMatches(text: string, limit: number): MatchItem[] {
    if (limit <= 0) return [];
    const output = new MatchHeap(limit);
    this.textMatcherCaseSensitive?.search(text, output);
    if (this.textMatcherCaseInsensitive) {
      const lower = text.toLocaleLowerCase();
      const offsets = createLowercaseOffsetMap(text, lower);
      if (offsets !== null) this.textMatcherCaseInsensitive.search(lower, output, offsets);
    }
    this.regexRuleMatcher.collect(text, output);
    return output.items.sort(compareMatches);
  }

  #buildLiteralMatcher(rules: LiteralRuleEntry[]): LiteralMatcher | null {
    if (rules.length === 0) return null;
    if (rules.length <= INDEX_OF_RULE_LIMIT) return new IndexOfLiteralMatcher(rules);

    const totalPatternLength = rules.reduce<number>((sum, rule) => sum + rule.pattern.length, 0);
    if (
      rules.length <= PREFIX_SCAN_RULE_LIMIT &&
      totalPatternLength <= PREFIX_SCAN_TOTAL_LENGTH_LIMIT
    ) {
      return new PrefixLiteralMatcher(rules);
    }

    return new AhoCorasickLiteralMatcher(rules);
  }
}

function splitTextPattern(pattern: string): string[] {
  return String(pattern || "")
    .split("|")
    .map((item) => item.trim())
    .filter(Boolean);
}

function textRuleDedupeKey(pattern: string, rule: HighlightRule): string {
  const normalizedPattern = rule.caseSensitive ? pattern : pattern.toLocaleLowerCase();
  return [
    normalizedPattern,
    rule.caseSensitive ? "cs" : "ci",
    rule.foregroundColor || "",
    rule.backgroundColor || "",
  ].join("|");
}

function expandHighlightRules(rules: HighlightRule[]): HighlightRule[] {
  if (!Array.isArray(rules)) return [];
  const expanded: HighlightRule[] = [];
  const textKeys = new Set<string>();
  for (const rule of rules) {
    if (!rule) continue;
    if (rule.matchType !== MATCH_TEXT) {
      expanded.push(rule);
      continue;
    }
    for (const pattern of splitTextPattern(String(rule.pattern || ""))) {
      const key = textRuleDedupeKey(pattern, rule);
      if (textKeys.has(key)) continue;
      textKeys.add(key);
      expanded.push({ ...rule, pattern });
    }
  }
  return expanded;
}

export function compileHighlightRuleSet(rules: HighlightRule[] = [], hash = "") {
  const compiledRules: CompiledRule[] = expandHighlightRules(rules).map((rule, index) => ({
    ...rule,
    priority: index,
  }));
  const textCaseSensitive: LiteralRuleEntry[] = [];
  const textCaseInsensitive: LiteralRuleEntry[] = [];
  const regexRules: CompiledRegexRule[] = [];

  for (const rule of compiledRules) {
    if (rule?.matchType !== MATCH_TEXT) {
      if (rule?.regex) regexRules.push({ ...rule, regex: rule.regex });
      continue;
    }

    const pattern = String(rule.pattern || "");
    if (!pattern) continue;
    if (rule.caseSensitive) textCaseSensitive.push({ pattern, rule });
    else textCaseInsensitive.push({ pattern: pattern.toLocaleLowerCase(), rule });
  }

  return new CompiledHighlightRuleSet({
    hash,
    ruleCount: compiledRules.length,
    regexRules,
    textCaseSensitive,
    textCaseInsensitive,
  });
}
