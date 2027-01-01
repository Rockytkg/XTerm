// 会话键盘输入面（xterm、RDP、VNC）的注册表，供壳层按会话 ID 直接寻址，不借道脚本插件桥。
const surfaces = new Set();

export function registerSessionInputSurface(entry) {
  surfaces.add(entry);
  return () => {
    surfaces.delete(entry);
  };
}

export function focusSessionInputSurface(sessionId) {
  for (const entry of surfaces) {
    if (entry.sessionId() === sessionId) return entry.focus();
  }
  return false;
}

export function focusForegroundSessionInput(options) {
  for (const entry of surfaces) {
    if (entry.isForeground()) return entry.focus(options);
  }
  return false;
}
