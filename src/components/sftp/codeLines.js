// 只根据文本行数生成行号文本，不修改 <code> 内部任何节点，保证代码原文与高亮 DOM 原样保留。
// 忽略末尾连续换行，避免 <pre> 尾部换行与行号栏产生错位；行号间以单个 \n 分隔，按相同行高逐行对齐。
export function buildLineNumbers(text) {
  const normalized = (text || "")
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .replace(/\n+$/, "");
  const count = normalized ? normalized.split("\n").length : 1;
  const numbers = Array.from({ length: count }, (_, index) => String(index + 1)).join("\n");
  return { numbers, count, digits: String(count).length };
}
