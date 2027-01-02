// 会话键盘输入面（xterm、RDP、VNC）的注册表，供壳层按后端会话 ID 直接寻址。
// 同一 sessionId 重复注册时后注册的 surface 覆盖旧项，避免 Set 扫描命中待卸载的旧输入面。
export interface SessionInputSurfaceRegistration {
  // 后端会话 ID（可随重连变化的 getter）；仅作寻址键，不改变对外回调结构。
  sessionId: () => string | null | undefined;
  focus: (options?: { force?: boolean }) => boolean;
  isForeground: () => boolean;
}

const surfaces = new Map<string, SessionInputSurfaceRegistration>();

export function registerSessionInputSurface(entry: SessionInputSurfaceRegistration): () => void {
  surfaces.set(String(entry.sessionId() || ""), entry);
  return () => {
    for (const [key, current] of surfaces) {
      if (current === entry) surfaces.delete(key);
    }
  };
}

export function focusSessionInputSurface(sessionId: string): boolean {
  const direct = surfaces.get(sessionId);
  if (direct && direct.sessionId() === sessionId) return direct.focus();
  // 注册后 sessionId getter 漂移或同键覆盖时按当前 sessionId 精确匹配。
  for (const entry of surfaces.values()) {
    if (entry.sessionId() === sessionId) return entry.focus();
  }
  return false;
}

// 前台 surface 由 isForeground 唯一判定，保持弱/强恢复参数透传。
export function focusForegroundSessionInput(options?: { force?: boolean }): boolean {
  for (const entry of surfaces.values()) {
    if (entry.isForeground()) return entry.focus(options);
  }
  return false;
}
