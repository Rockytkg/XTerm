// 脚本头元数据（油猴 ==UserScript== 风格）：脚本代码即唯一事实来源，
// 名称/作者/主页/备注/版本/更新地址都从 ==XTermScript== 头块解析，
// 新建时按模板生成，导入/编辑后重新解析同步。

export interface ScriptMetadata {
  name: string;
  author: string;
  homepage: string;
  description: string;
  version: string;
  updateUrl: string;
}

const SCRIPT_HEADER_OPEN = "// ==XTermScript==";
const SCRIPT_HEADER_CLOSE = "// ==/XTermScript==";

const HEADER_MARKER = /^==\s*(\/?)XTermScript\s*==$/i;
const HEADER_FIELD = /^@([a-z]+)\s+(.+)$/i;
const EMPTY_SCRIPT_METADATA: Readonly<ScriptMetadata> = Object.freeze({
  name: "",
  author: "",
  homepage: "",
  description: "",
  version: "",
  updateUrl: "",
});
const HEADER_KEYS: ReadonlyMap<string, keyof ScriptMetadata> = new Map(
  (Object.keys(EMPTY_SCRIPT_METADATA) as Array<keyof ScriptMetadata>).map((key) => [
    key.toLowerCase(),
    key,
  ]),
);

export function parseScriptMetadata(code: unknown): ScriptMetadata {
  const metadata: ScriptMetadata = { ...EMPTY_SCRIPT_METADATA };
  let inHeader = false;
  // 只扫描头部注释，遇到正文立即停止，避免把脚本里的示例当作元数据。
  for (const [raw] of String(code ?? "").matchAll(/[^\r\n\u2028\u2029]+/g)) {
    const line = raw.trim();
    if (!line) continue;
    if (!line.startsWith("//")) break;
    const comment = line.slice(2).trimStart();
    const marker = HEADER_MARKER.exec(comment);
    if (!inHeader) {
      inHeader = marker?.[1] === "";
      continue;
    }
    if (marker) {
      if (marker[1] && metadata.name) return metadata;
      break;
    }
    const field = HEADER_FIELD.exec(comment);
    if (!field) continue;
    const key = HEADER_KEYS.get(field[1].toLowerCase());
    if (key) metadata[key] = field[2];
  }
  return { ...EMPTY_SCRIPT_METADATA };
}

export function buildScriptHeader(metadata: Partial<ScriptMetadata> = {}): string {
  const lines = [SCRIPT_HEADER_OPEN];
  const push = (key: string, value: unknown) => {
    const text = String(value || "").trim();
    if (text) lines.push(`// @${key.padEnd(11)} ${text}`);
  };
  push("name", metadata.name);
  push("author", metadata.author);
  push("homepage", metadata.homepage);
  push("description", metadata.description);
  push("version", metadata.version || "1.0.0");
  push("updateURL", metadata.updateUrl);
  lines.push(SCRIPT_HEADER_CLOSE);
  return lines.join("\n");
}

// 宽松的数字段版本比较：1.10.0 > 1.2.9；无法解析的段按 0 处理。
export function compareScriptVersions(a: unknown, b: unknown): number {
  const toParts = (value: unknown) =>
    String(value || "")
      .split(".")
      .map((part) => {
        const num = Number.parseInt(part, 10);
        return Number.isFinite(num) ? num : 0;
      });
  const left = toParts(a);
  const right = toParts(b);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (left[i] || 0) - (right[i] || 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}
