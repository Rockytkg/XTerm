/**
 * CSS 颜色解析工具。getComputedStyle 对 oklch() 声明保留函数形式序列化，
 * 需要数值颜色的消费方（cytoscape、Tauri 窗口背景色）在此统一转换。
 */

function clampChannel(value: number): number {
  return Math.min(255, Math.max(0, Math.round(value)));
}

function oklchToRgb(value: string): { r: number; g: number; b: number } | null {
  const match = value.match(
    /oklch\(\s*([\d.]+)%?\s+([\d.]+)\s+([\d.]+)(?:deg)?(?:\s*\/\s*([\d.]+)%?)?\s*\)/i,
  );
  if (!match) return null;
  const lightness = Number(match[1]) > 1 ? Number(match[1]) / 100 : Number(match[1]);
  const chroma = Number(match[2]);
  const hue = (Number(match[3]) * Math.PI) / 180;
  const a = chroma * Math.cos(hue);
  const b = chroma * Math.sin(hue);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  // OKLCH 线性 sRGB 转非线性编码后再量化到 0-255，alpha 通道由上层单独处理。
  return {
    r: gammaEncode(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    g: gammaEncode(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    b: gammaEncode(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  };
}

function gammaEncode(channel: number): number {
  const linear = channel <= 0.0031308 ? 12.92 * channel : 1.055 * channel ** (1 / 2.4) - 0.055;
  return clampChannel(linear * 255);
}

function hexToRgb(hex: string): { r: number; g: number; b: number } | null {
  const match = hex.match(/^#([0-9a-f]{6})$/i);
  if (!match) return null;
  const value = Number.parseInt(match[1], 16);
  return { r: (value >> 16) & 0xff, g: (value >> 8) & 0xff, b: value & 0xff };
}

/**
 * 把计算后的 CSS 颜色（oklch()/rgb()/rgba()/#rrggbb）解析为 { r, g, b }
 * （0-255 整数）。透明色与无法解析的输入返回 null——调用方据此跳过
 * 同步（例如全局样式尚未加载时 body 背景仍是 transparent）。
 */
export function cssColorToRgb(value: unknown): { r: number; g: number; b: number } | null {
  const text = String(value || "").trim();
  if (!text || text === "transparent") return null;

  if (text.startsWith("oklch(")) return oklchToRgb(text);

  const rgbMatch = text.match(
    /^rgba?\(\s*(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)(?:\s*[/,]\s*([\d.]+%?))?\s*\)$/i,
  );
  if (rgbMatch) {
    const alpha = rgbMatch[4];
    if (alpha !== undefined) {
      const numeric = alpha.endsWith("%") ? Number.parseFloat(alpha) / 100 : Number(alpha);
      if (numeric === 0) return null;
    }
    return {
      r: clampChannel(Number(rgbMatch[1])),
      g: clampChannel(Number(rgbMatch[2])),
      b: clampChannel(Number(rgbMatch[3])),
    };
  }

  if (text.startsWith("#")) return hexToRgb(text);
  return null;
}
