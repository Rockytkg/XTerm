const ALLOWED_URL_SCHEMES = new Set(["http", "https", "mailto"]);
const SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;

function hasControlChars(text) {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}
const SAFE_ID_RE = /^[\w\u0080-\uFFFF-][\w\u0080-\uFFFF.:-]{0,127}$/u;

function decodeSafe(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

export function plainTokenText(tokens) {
  let out = "";
  for (const token of tokens || []) {
    if (token.tokens?.length) out += plainTokenText(token.tokens);
    else if (typeof token.text === "string") out += token.text.replace(/<[^>]*>/g, "");
  }
  return out;
}

export function createHeadingSlugger() {
  const nextSuffix = new Map();
  return {
    slug(text) {
      const base =
        String(text || "")
          .trim()
          .toLowerCase()
          .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "")
          .replace(/\s+/g, "-") || "section";
      let candidate = base;
      let index = nextSuffix.get(base) ?? 1;
      while (nextSuffix.has(candidate)) candidate = `${base}-${index++}`;
      nextSuffix.set(base, index);
      if (candidate !== base) nextSuffix.set(candidate, 1);
      return candidate;
    },
  };
}

export function isSafeElementId(id) {
  return SAFE_ID_RE.test(id);
}

export function classifyMarkdownHref(rawHref) {
  const href = String(rawHref || "").trim();
  if (!href || href.length > 8192) return { type: "blocked" };
  if (href.startsWith("#")) return { type: "anchor", fragment: decodeSafe(href.slice(1)) };
  if (href.startsWith("//")) return { type: "external", url: `https:${href}` };

  const scheme = SCHEME_RE.exec(href)?.[1]?.toLowerCase();
  if (scheme) {
    if (ALLOWED_URL_SCHEMES.has(scheme) && !hasControlChars(href)) {
      return { type: "external", url: href };
    }
    return { type: "blocked" };
  }

  const hashIndex = href.indexOf("#");
  const rawPath = (hashIndex >= 0 ? href.slice(0, hashIndex) : href).split("?", 1)[0];
  const fragment = hashIndex >= 0 ? decodeSafe(href.slice(hashIndex + 1)) : "";
  if (!rawPath) return fragment ? { type: "anchor", fragment } : { type: "blocked" };
  return { type: "relative", path: decodeSafe(rawPath), fragment };
}

// 仅放行远端本地路径（含相对路径与服务端绝对路径），外部 URL 与 data:/file: 等协议一律拦截。
export function relativeImagePath(rawSrc) {
  const src = String(rawSrc || "").trim();
  if (!src || src.length > 2048 || src.startsWith("//") || src.startsWith("\\")) return null;
  if (SCHEME_RE.test(src) || hasControlChars(src)) return null;
  const clean = src.split(/[?#]/, 1)[0];
  return clean ? decodeSafe(clean) : null;
}

export function resolveRelativePath(filePath, targetPath) {
  const target = String(targetPath || "").trim();
  const base = target.startsWith("/")
    ? []
    : String(filePath || "")
        .split("/")
        .slice(0, -1);
  const stack = [];
  for (const segment of [...base, ...target.split("/")]) {
    if (!segment || segment === ".") continue;
    if (segment === "..") stack.pop();
    else stack.push(segment);
  }
  return "/" + stack.join("/");
}

export function cleanImageDimension(value) {
  const text = String(value ?? "").trim();
  if (!/^\d{1,4}$/.test(text)) return "";
  const num = Number(text);
  return num >= 1 && num <= 2000 ? String(num) : "";
}
