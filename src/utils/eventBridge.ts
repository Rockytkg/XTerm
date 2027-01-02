import { normalizeUnsubscribe, type Unsubscribe } from "../services/nativeEvents.ts";

interface EventBridgeLogger {
  error(...args: unknown[]): void;
}

interface EventBridgeOptions<TPayload> {
  eventName: string;
  logName: string;
  logger: EventBridgeLogger;
  subscribe: (
    eventName: string,
    handler: (event: { payload?: TPayload }) => void,
  ) => Unsubscribe | Promise<Unsubscribe>;
}

// 多观察者共享单个原生监听的事件桥：先登记订阅再启动原生桥接防观察空窗，
// 末订阅退订时停桥；停桥发生在原生 listen 在途时会通过轮次标记作废迟到结果。
export function createEventBridge<TPayload = unknown>({
  eventName,
  logName,
  logger,
  subscribe,
}: EventBridgeOptions<TPayload>): (handler: (payload: TPayload) => void) => Promise<Unsubscribe> {
  let subscriptions: ReadonlyArray<{ handler: (payload: TPayload) => void }> = [];
  let startPromise: Promise<void> | null = null;
  let stopBridge: Unsubscribe | null = null;
  let generation = 0;

  function dispatch(payload: TPayload): void {
    for (const subscription of subscriptions) {
      try {
        subscription.handler(payload);
      } catch (error) {
        logger.error(`${logName}.listener.failed`, error);
      }
    }
  }

  function start(): Promise<void> {
    if (startPromise) return startPromise;
    const gen = ++generation;

    let rawSubscription: Unsubscribe | Promise<Unsubscribe>;
    try {
      rawSubscription = subscribe(eventName, (event) => {
        if (gen === generation) dispatch(event?.payload as TPayload);
      });
    } catch (error) {
      rawSubscription = Promise.reject(error);
    }

    const releaseErrors = (error: unknown) => logger.error(`${logName}.bridge.stop.failed`, error);
    startPromise = Promise.resolve(rawSubscription).then(
      (unlisten) => {
        const release = normalizeUnsubscribe(unlisten, releaseErrors);
        if (gen !== generation) {
          release();
          return;
        }
        stopBridge = release;
      },
      (error: unknown) => {
        if (gen === generation) startPromise = null;
        throw error;
      },
    );
    return startPromise;
  }

  function stop(): void {
    if (subscriptions.length > 0 || !startPromise) return;
    generation += 1;
    startPromise = null;
    const release = stopBridge;
    stopBridge = null;
    release?.();
  }

  return async function observe(handler: (payload: TPayload) => void): Promise<Unsubscribe> {
    if (typeof handler !== "function") {
      throw new TypeError(`${logName} observer must be a function`);
    }

    const subscription = { handler };
    subscriptions = [...subscriptions, subscription];
    try {
      await start();
    } catch (error) {
      subscriptions = subscriptions.filter((item) => item !== subscription);
      stop();
      throw error;
    }

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      subscriptions = subscriptions.filter((item) => item !== subscription);
      stop();
    };
  };
}
