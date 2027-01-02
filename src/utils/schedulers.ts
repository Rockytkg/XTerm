export function createDebounced<A extends unknown[]>(
  callback: (...args: A) => void,
  delayMs: number,
) {
  let timer = 0;
  let lastArgs: A = [] as unknown as A;

  function cancel() {
    window.clearTimeout(timer);
    timer = 0;
  }

  function schedule(...args: A) {
    lastArgs = args;
    cancel();
    timer = window.setTimeout(() => {
      timer = 0;
      callback(...lastArgs);
    }, delayMs);
  }

  schedule.cancel = cancel;
  return schedule;
}

export function createRafThrottle<A extends unknown[]>(callback: (...args: A) => void) {
  let frame = 0;
  let lastArgs: A = [] as unknown as A;

  function cancel() {
    if (frame) {
      window.cancelAnimationFrame(frame);
      frame = 0;
    }
  }

  function schedule(...args: A) {
    lastArgs = args;
    if (frame) return;
    frame = window.requestAnimationFrame(() => {
      frame = 0;
      callback(...lastArgs);
    });
  }

  schedule.cancel = cancel;
  schedule.flush = () => {
    if (!frame) return;
    cancel();
    callback(...lastArgs);
  };
  return schedule;
}

// 写入无法撤回，只保留等待中的最后一次更新。cancel 不影响已经交给系统的写入。
export function createLatestWriter<T>(write: (value: T) => unknown | Promise<unknown>) {
  let running = false;
  let pending: T | undefined;

  async function schedule(value: T) {
    pending = value;
    if (running) return;
    running = true;
    try {
      while (pending !== undefined) {
        const next = pending;
        pending = undefined;
        await write(next);
      }
    } finally {
      running = false;
    }
  }

  schedule.cancel = () => {
    pending = undefined;
  };
  return schedule;
}
