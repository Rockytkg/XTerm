// 会话键盘输入面（xterm、RDP、VNC）的注册表，供壳层按后端会话 ID 直接寻址。
// 按注册项身份增删，避免 sessionId 变化或空值键碰撞导致旧项残留/覆盖。
interface SessionInputSurfaceRegistration {
  sessionId: () => string | null | undefined;
  focus: (options?: { force?: boolean }) => boolean;
  isForeground: () => boolean;
}

const surfaces = new Set<SessionInputSurfaceRegistration>();

export function registerSessionInputSurface(entry: SessionInputSurfaceRegistration): () => void {
  surfaces.add(entry);
  return () => {
    surfaces.delete(entry);
  };
}

export function focusSessionInputSurface(sessionId: string): boolean {
  // 同一前端会话重复挂载时后注册项优先。
  let match: SessionInputSurfaceRegistration | null = null;
  for (const entry of surfaces) {
    if (entry.sessionId() === sessionId) match = entry;
  }
  return match ? match.focus() : false;
}

// 前台 surface 由 isForeground 唯一判定，保持弱/强恢复参数透传。
export function focusForegroundSessionInput(options?: { force?: boolean }): boolean {
  for (const entry of surfaces) {
    if (entry.isForeground()) return entry.focus(options);
  }
  return false;
}
