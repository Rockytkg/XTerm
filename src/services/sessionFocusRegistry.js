import { createLogger } from "../utils/logger.js";

const logger = createLogger("frontend.session.focus");

// 会话键盘输入面（xterm、RDP、VNC）的统一焦点注册表。
// UI 直接按前端会话 ID 寻址，不再借道脚本插件桥（插件加载/重建间隙不会丢焦点请求）。
const surfaces = new Map();

export function registerSessionInputSurface(idGetter, entry) {
  const resolveId = typeof idGetter === "function" ? idGetter : () => idGetter;
  const record = { ...entry, idGetter: resolveId };
  surfaces.set(record, record);
  return () => {
    surfaces.delete(record);
  };
}

function findSurfaceById(sessionId) {
  if (!sessionId) return null;
  for (const record of surfaces.values()) {
    try {
      if (record.idGetter() === sessionId) return record;
    } catch {
      // 会话上下文尚未就绪时跳过该项。
    }
  }
  return null;
}

export function hasSessionInputSurface(sessionId) {
  return findSurfaceById(sessionId) !== null;
}

export function focusSessionInputSurface(sessionId, options = {}) {
  const record = findSurfaceById(sessionId);
  if (!record) return false;
  try {
    return record.focus(options) !== false;
  } catch (error) {
    logger.debug("session.focus.failed", { sessionId, error });
    return false;
  }
}

export function focusForegroundSessionInput(options = { recover: true }) {
  for (const record of surfaces.values()) {
    try {
      if (record.isForeground()) {
        return focusSessionInputSurface(record.idGetter(), options);
      }
    } catch {
      // 忽略已销毁组件的陈旧回调。
    }
  }
  return false;
}
