export interface ScriptRuntimeConsole {
  log: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

export interface ScriptRuntimeRunState {
  aborted?: boolean;
}

interface TaskTracker {
  <U>(task: U | PromiseLike<U>): ScriptTaskPromise<U>;
}

interface RuntimeTimer {
  callback: (...args: unknown[]) => unknown;
  args: unknown[];
  repeat: boolean;
  delay: number;
  remaining: number;
  deadline?: number;
  handle?: ReturnType<typeof globalThis.setTimeout>;
}

// await/then/catch 会消费子类 Promise 的 then；原生 Promise 的 await 则不会经过可覆写方法。
// 利用这一差异，运行时只对脚本未消费的拒绝执行 fail，已捕获的 API 超时可以正常继续。
export class ScriptTaskPromise<T = unknown> extends Promise<T> {
  consumerHandled: boolean;
  tracker: TaskTracker | null;

  constructor(
    executor: (
      resolve: (value: T | PromiseLike<T>) => void,
      reject: (reason?: unknown) => void,
    ) => void,
    tracker: TaskTracker | null = null,
  ) {
    super(executor);
    this.consumerHandled = false;
    this.tracker = tracker;
  }

  // Promise.prototype.then/catch/finally 会通过 species 构造器创建子 Promise；
  // 这里改为返回原生 Promise 并显式交给运行时跟踪，使整条链仍受空闲屏障约束。
  static get [Symbol.species]() {
    return Promise;
  }

  override then<TResult1 = T, TResult2 = never>(
    onFulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null,
    onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    if (typeof onRejected === "function") this.consumerHandled = true;
    const child = super.then(onFulfilled, onRejected);
    return this.tracker ? this.tracker(child) : child;
  }
}

// 脚本运行时作用域：托管定时器/微任务/后台 Promise 与 console，
// 让脚本体内的"零散异步"也被追踪——后台工作未结束不算完成，回调抛错会终止运行。
// 纯逻辑、无框架依赖：主线程（runner/直连执行）与 Web Worker（scriptWorker）共用。
export function createScriptRuntime(
  run: ScriptRuntimeRunState,
  scriptConsole: ScriptRuntimeConsole,
) {
  const timers = new Map<number, RuntimeTimer>();
  let nextTimer = 0;
  let resume: (() => void) | null = null;
  let paused: Promise<void> | null = null;
  const backgroundTasks = new Set<ScriptTaskPromise<unknown>>();
  let rejectFailure: ((reason?: unknown) => void) | null = null;
  let idlePromise: Promise<void> = Promise.resolve();
  let resolveIdle: (() => void) | null = null;
  let idleCheckScheduled = false;
  let settled = false;

  const failure = new Promise<never>((_, reject) => {
    rejectFailure = reject;
  });

  function fail(error: unknown): void {
    if (settled) return;
    settled = true;
    rejectFailure?.(error instanceof Error ? error : new Error(String(error || "script failed")));
  }

  function activeWorkCount(): number {
    return timers.size + backgroundTasks.size;
  }

  function markBusy(): void {
    if (resolveIdle) return;
    idlePromise = new Promise<void>((resolve) => {
      resolveIdle = resolve;
    });
  }

  function notifyIdle(): void {
    if (activeWorkCount() || !resolveIdle || idleCheckScheduled) return;
    // Promise 后续回调作为微任务执行；推迟到微任务再判定空闲，
    // 让当前回调及其触发的后续回调有机会先登记新的受管任务。
    idleCheckScheduled = true;
    globalThis.queueMicrotask(() => {
      idleCheckScheduled = false;
      if (activeWorkCount() || !resolveIdle) return;
      const resolve = resolveIdle;
      resolveIdle = null;
      resolve();
    });
  }

  function trackTask<U>(task: U | PromiseLike<U>): ScriptTaskPromise<U> {
    const promise = new ScriptTaskPromise<U>((resolve, reject) => {
      // 合并已跟踪的 Promise 时绕过被重写的 then：运行时自身的处理器
      // 不应算作脚本消费了错误，也不应为同一任务再创建受管链子 Promise。
      const source: Promise<U> =
        task instanceof ScriptTaskPromise
          ? new globalThis.Promise<U>((settle, fail) =>
              globalThis.Promise.prototype.then.call(task, settle, fail),
            )
          : globalThis.Promise.resolve(task);
      source.then(resolve, reject);
    }, trackTask);
    markBusy();
    backgroundTasks.add(promise);
    // 绕过 consumerHandled 标记：这两个处理器只属于运行时自身，不代表脚本处理了错误。
    Promise.prototype.then.call(promise, null, (error: unknown) => {
      if (!promise.consumerHandled) fail(error);
    });
    const cleanup = () => {
      backgroundTasks.delete(promise);
      notifyIdle();
    };
    Promise.prototype.then.call(promise, cleanup, cleanup);
    return promise;
  }

  function invokeCallback(callback: (...args: unknown[]) => unknown, args: unknown[]): void {
    if (run.aborted) return;
    try {
      trackTask(callback(...args));
    } catch (error) {
      fail(error);
    }
  }

  // 脚本持有稳定的数字句柄，暂停时仅撤销底层定时器，恢复后接着走剩余时间。
  function armTimer(id: number, timer: RuntimeTimer): void {
    timer.deadline = performance.now() + timer.remaining;
    timer.handle = globalThis.setTimeout(() => {
      if (timer.repeat) {
        timer.remaining = timer.delay;
        armTimer(id, timer);
      } else {
        timers.delete(id);
      }
      invokeCallback(timer.callback, timer.args);
      notifyIdle();
    }, timer.remaining);
  }

  function schedule(
    repeat: boolean,
    callback: (...args: unknown[]) => unknown,
    delay?: unknown,
    ...args: unknown[]
  ): number {
    if (typeof callback !== "function")
      throw new TypeError(`${repeat ? "setInterval" : "setTimeout"} callback must be a function`);
    const duration = Math.max(0, Number(delay) || 0);
    const id = ++nextTimer;
    const timer: RuntimeTimer = {
      callback,
      args,
      repeat,
      delay: duration,
      remaining: duration,
    };
    markBusy();
    timers.set(id, timer);
    if (!paused) armTimer(id, timer);
    return id;
  }

  function cancelTimer(id: unknown): void {
    if (typeof id !== "number") return;
    const timer = timers.get(id);
    if (!timer) return;
    globalThis.clearTimeout(timer.handle);
    timers.delete(id);
    notifyIdle();
  }

  function setPaused(value: boolean): void {
    if (Boolean(paused) === value || settled) return;
    if (value) {
      paused = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const now = performance.now();
      for (const timer of timers.values()) {
        globalThis.clearTimeout(timer.handle);
        timer.remaining = Math.max(0, (timer.deadline ?? now) - now);
      }
    } else {
      for (const [id, timer] of timers) armTimer(id, timer);
      paused = null;
      resume?.();
      resume = null;
    }
  }

  function runtimeQueueMicrotask(callback: () => unknown): void {
    if (typeof callback !== "function")
      throw new TypeError("queueMicrotask callback must be a function");
    trackTask(
      new Promise<unknown>((resolve, reject) => {
        globalThis.queueMicrotask(() => {
          if (run.aborted) {
            resolve(undefined);
            return;
          }
          try {
            Promise.resolve(callback()).then(resolve, reject);
          } catch (error) {
            reject(error);
          }
        });
      }),
    );
  }

  function createRuntimePromise(
    executor: (resolve: (value: unknown) => void, reject: (reason?: unknown) => void) => void,
  ): ScriptTaskPromise<unknown> {
    if (!new.target) {
      throw new TypeError("Promise constructor cannot be invoked without 'new'");
    }
    if (typeof executor !== "function") {
      throw new TypeError("Promise resolver is not a function");
    }
    return trackTask(new globalThis.Promise<unknown>(executor));
  }

  type PromiseStaticMethod = "all" | "allSettled" | "any" | "race" | "reject" | "resolve";

  function createPromiseStatic(method: PromiseStaticMethod) {
    return (...args: unknown[]) =>
      trackTask(
        (globalThis.Promise[method] as (...callArgs: unknown[]) => Promise<unknown>)(...args),
      );
  }

  const runtimePromise = Object.assign(createRuntimePromise, {
    prototype: globalThis.Promise.prototype,
    all: createPromiseStatic("all"),
    allSettled: createPromiseStatic("allSettled"),
    any: createPromiseStatic("any"),
    race: createPromiseStatic("race"),
    reject: createPromiseStatic("reject"),
    resolve: createPromiseStatic("resolve"),
  });
  const runtimePromiseWithExtras: typeof runtimePromise & {
    withResolvers?: () => {
      promise: ScriptTaskPromise<unknown>;
      resolve: (value: unknown) => void;
      reject: (reason?: unknown) => void;
    };
  } = runtimePromise;
  const nativePromise: PromiseConstructor & {
    withResolvers?: unknown;
  } = globalThis.Promise;
  if (typeof nativePromise.withResolvers === "function") {
    runtimePromiseWithExtras.withResolvers = () => {
      let resolve: ((value: unknown) => void) | null = null;
      let reject: ((reason?: unknown) => void) | null = null;
      const promise = createRuntimePromise((resolveValue, rejectValue) => {
        resolve = resolveValue;
        reject = rejectValue;
      });
      return { promise, resolve: resolve!, reject: reject! };
    };
  }

  function waitForBackgroundWork(): Promise<void> {
    return idlePromise;
  }

  function dispose(): void {
    settled = true;
    for (const timer of timers.values()) globalThis.clearTimeout(timer.handle);
    timers.clear();
    paused = null;
    resume?.();
    backgroundTasks.clear();
    resolveIdle?.();
    resolveIdle = null;
  }

  const runtimeConsole = new Proxy(Object.create(null), {
    get(_, property) {
      if (property === "log" || property === "info" || property === "debug") {
        return (...args: unknown[]) => scriptConsole.log(...args);
      }
      if (property === "warn") return (...args: unknown[]) => scriptConsole.warn(...args);
      if (property === "error") return (...args: unknown[]) => scriptConsole.error(...args);
      const native: unknown = Reflect.get(globalThis.console, property);
      return typeof native === "function" ? native.bind(globalThis.console) : native;
    },
  });

  return {
    dispose,
    fail,
    failure,
    setPaused,
    get paused() {
      return paused;
    },
    scope: {
      console: runtimeConsole,
      setTimeout: schedule.bind(null, false),
      clearTimeout: cancelTimer,
      setInterval: schedule.bind(null, true),
      clearInterval: cancelTimer,
      queueMicrotask: runtimeQueueMicrotask,
      Promise: runtimePromiseWithExtras,
    },
    trackTask,
    waitForBackgroundWork,
  };
}

export type ScriptRuntime = ReturnType<typeof createScriptRuntime>;
