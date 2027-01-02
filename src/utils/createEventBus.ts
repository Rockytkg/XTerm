/**
 * 通用轻量事件总线。
 *
 * 与 Tauri 的 event bridge 解耦：仅负责同一线程内的订阅/派发，
 * 不处理跨 WebView/Rust 边界的事件传输。
 */
type EventBusHandler = (payload: any) => void;

export function createEventBus({
  logger,
}: { logger?: { error?: (...args: unknown[]) => void } } = {}) {
  const listeners = new Map<string, Set<EventBusHandler>>();

  function on(type: string, handler: EventBusHandler) {
    const set = listeners.get(type) ?? new Set<EventBusHandler>();
    set.add(handler);
    listeners.set(type, set);
    return () => {
      off(type, handler);
    };
  }

  function off(type: string, handler: EventBusHandler) {
    const set = listeners.get(type);
    if (!set) return;
    set.delete(handler);
    if (set.size === 0) listeners.delete(type);
  }

  function emit(type: string, payload?: unknown) {
    const set = listeners.get(type);
    const listenerCount = set?.size ?? 0;
    if (!listenerCount || !set) return 0;
    for (const handler of [...set]) {
      try {
        handler(payload);
      } catch (error) {
        logger?.error?.("eventBus listener failed:", type, error);
      }
    }
    return listenerCount;
  }

  return { emit, on };
}
