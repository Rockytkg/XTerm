// 只根据文本行数生成行号文本，不修改 <code> 内部任何节点，保证代码原文与高亮 DOM 原样保留。
// 忽略末尾连续换行，避免 <pre> 尾部换行与行号栏产生错位；行号间以单个 \n 分隔，按相同行高逐行对齐。
export function buildLineNumbers(text = "") {
  let end = text.length;
  while (end && (text[end - 1] === "\n" || text[end - 1] === "\r")) end--;

  let count = 1;
  for (let i = 0; i < end; i++) {
    if (text[i] === "\n" || (text[i] === "\r" && text[i + 1] !== "\n")) count++;
  }
  return Array.from({ length: count }, (_, index) => index + 1).join("\n");
}
