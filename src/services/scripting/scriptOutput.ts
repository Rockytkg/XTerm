// 每次运行独立保留解析状态，跨块的控制串只记录状态，不缓存内容。
export function createOutputFilter(): (data: unknown) => string {
  let state = "text";
  return (data) => {
    const text = String(data ?? "");
    let result = "";
    let index = 0;
    while (index < text.length) {
      if (state === "text") {
        const escape = text.indexOf("\x1b", index);
        if (escape < 0) return result + text.slice(index);
        result += text.slice(index, escape);
        index = escape + 1;
        state = "escape";
        continue;
      }
      const char = text[index++];
      if (char === "\x18" || char === "\x1a") {
        state = "text";
      } else if (state === "osc" || state === "oscEscape") {
        if (char === "\x07" || char === "\x9c" || (state === "oscEscape" && char === "\\")) {
          state = "text";
        } else {
          state = char === "\x1b" ? "oscEscape" : "osc";
        }
      } else if (char === "\x1b") {
        state = "escape";
      } else if (state === "escape" && char === "[") {
        state = "csi";
      } else if (state === "escape" && char === "]") {
        state = "osc";
      } else if (char >= " " && char <= "/") {
        if (state === "escape") state = "intermediate";
      } else if (state === "csi" && char >= "0" && char <= "?") {
        continue;
      } else {
        if (char < " " || char > "~") index--;
        state = "text";
      }
    }
    return result;
  };
}
