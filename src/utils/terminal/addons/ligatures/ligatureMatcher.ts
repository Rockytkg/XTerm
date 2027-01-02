export const DEFAULT_LIGATURES = [
  ...new Set([
    "<--",
    "<---",
    "<<-",
    "<-",
    "->",
    "->>",
    "-->",
    "--->",
    "<==",
    "<===",
    "<<=",
    "<=",
    "=>",
    "=>>",
    "==>",
    "===>",
    ">=",
    ">>=",
    "<->",
    "<-->",
    "<--->",
    "<---->",
    "<=>",
    "<==>",
    "<===>",
    "<====>",
    "::",
    ":::",
    "<~~",
    "</",
    "</>",
    "/>",
    "~~>",
    "==",
    "!=",
    "/=",
    "~=",
    "<>",
    "===",
    "!==",
    "!===",
    "<:",
    ":=",
    "*=",
    "*+",
    "<*",
    "<*>",
    "*>",
    "<|",
    "<|>",
    "|>",
    "+*",
    "=*",
    "=:",
    ":>",
    "/*",
    "*/",
    "+++",
    "<!--",
    "<!---",
    "&&",
    "||",
    "??",
    "?.",
    "..",
    "...",
    "..<",
    "..=",
    "++",
    "--",
    "<<",
    "<<<",
    ">>",
    ">>>",
    "=~",
    "!~",
    "~>",
    "<~",
    "||>",
    "<<|",
    "|>>",
    "[|",
    "|]",
    "{|",
    "|}",
    "|-",
    "-|",
    "~-",
    "-~",
    "~~",
    "~~~",
    "##",
    "###",
    "####",
    "#{",
    "#[",
    "#=",
    "#?",
    "#_",
    "#_(",
  ]),
];

const CACHE_LIMIT = 512;

export class LigatureMatcher {
  _cache = new Map<string, Array<[number, number]>>();
  _byFirstCharacter = new Map<string, string[]>();
  _starts: RegExp | null;

  constructor(ligatures: Iterable<string>) {
    const starts = [];
    const sorted = [...ligatures].sort((a, b) => b.length - a.length);
    for (const ligature of sorted) {
      if (ligature.length < 2) continue;
      const first = ligature[0];
      if (!this._byFirstCharacter.has(first)) {
        this._byFirstCharacter.set(first, []);
        starts.push("\\u" + first.charCodeAt(0).toString(16).padStart(4, "0"));
      }
      const group = this._byFirstCharacter.get(first);
      if (group) group.push(ligature);
    }
    this._starts = starts.length ? new RegExp(`[${starts.join("")}]`, "g") : null;
  }

  findRanges(text: string): Array<[number, number]> {
    if (!this._starts || text.length < 2) return [];
    const cached = this._cache.get(text);
    if (cached) return cloneRanges(cached);

    const ranges: Array<[number, number]> = [];
    // test 跳过整段无候选字符的文本，不为每次命中分配匹配数组。
    this._starts.lastIndex = 0;
    while (this._starts.test(text)) {
      const index = this._starts.lastIndex - 1;
      const candidates = this._byFirstCharacter.get(text[index]);
      for (const ligature of candidates ?? []) {
        if (!text.startsWith(ligature, index)) continue;
        ranges.push([index, index + ligature.length]);
        this._starts.lastIndex = index + ligature.length;
        break;
      }
    }

    if (!ranges.length) return ranges;
    if (this._cache.size >= CACHE_LIMIT) {
      const oldest = this._cache.keys().next().value;
      if (oldest !== undefined) this._cache.delete(oldest);
    }
    this._cache.set(text, ranges);
    return cloneRanges(ranges);
  }
}

function cloneRanges(ranges: ReadonlyArray<readonly [number, number]>): Array<[number, number]> {
  return ranges.map(([start, end]) => [start, end]);
}
