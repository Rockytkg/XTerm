type EventBusHandler = (payload: any) => void;

// 订阅关系变动时才复制数组，emit 直接遍历快照：既无逐次派发分配，也保持派发中退订不影响本轮语义。
export function createEventBus({
  logger,
}: { logger?: { error?: (...args: unknown[]) => void } } = {}) {
  const listeners = new Map<string, readonly EventBusHandler[]>();

  function on(type: string, handler: EventBusHandler) {
    const current = listeners.get(type) ?? [];
    listeners.set(type, [...current, handler]);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const latest = listeners.get(type);
      if (!latest) return;
      const next = latest.filter((item) => item !== handler);
      if (next.length) listeners.set(type, next);
      else listeners.delete(type);
    };
  }

  function emit(type: string, payload?: unknown): number {
    const current = listeners.get(type);
    if (!current?.length) return 0;
    for (const handler of current) {
      try {
        handler(payload);
      } catch (error) {
        logger?.error?.("eventBus listener failed:", type, error);
      }
    }
    return current.length;
  }

  return { emit, on };
}
