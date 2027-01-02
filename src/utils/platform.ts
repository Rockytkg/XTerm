/**
 * 平台检测：macOS（Tauri WKWebView）以 Cmd（metaKey）为主修饰键，
 * Windows/Linux 以 Ctrl（ctrlKey）为主。node 测试环境没有 navigator，
 * 所有函数在无 navigator 时按非 mac 处理。
 */

// 抽成可注入 UA 的纯函数便于测试；WKWebView 桌面 UA 含 "Macintosh"。
export function isMacUserAgent(userAgent: unknown): boolean {
  return /Mac|iPhone|iPad/.test(String(userAgent || ""));
}

// Linux WebKitGTK（wry/Tauri）UA 形如 AppleWebKit/605.1.15 ... Safari，不含 Chrome；
// macOS WKWebView 含 Macintosh 不含 X11/Linux，Chromium/Electron 含 Chrome。
export function isLinuxWebKitUserAgent(userAgent: unknown): boolean {
  const ua = String(userAgent || "");
  return /Linux|X11/.test(ua) && /AppleWebKit/.test(ua) && !/Chrome|Chromium|Edg\//.test(ua);
}

export function isLinuxWebKitPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return isLinuxWebKitUserAgent(navigator.userAgent);
}

export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const dataPlatform = (navigator as Navigator & { userAgentData?: { platform?: string } })
    .userAgentData?.platform;
  if (typeof dataPlatform === "string" && dataPlatform) return dataPlatform === "macOS";
  return isMacUserAgent(navigator.userAgent);
}

// 主修饰键：mac 认 Cmd（metaKey），其余平台认 Ctrl（ctrlKey）。
export function isPrimaryModifier(
  event: { metaKey?: boolean; ctrlKey?: boolean } | null | undefined,
): boolean {
  return isMacPlatform() ? !!event?.metaKey : !!event?.ctrlKey;
}
