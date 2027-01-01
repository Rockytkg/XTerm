export function createEventBridge({
  eventName,
  logName,
  logger,
  subscribe,
  onStart,
  onStarted,
  onStop,
}) {
  const subscriptions = new Set();
  let startPromise = null;
  let stopBridge = null;

  function dispatch(payload) {
    for (const subscription of [...subscriptions]) {
      try {
        subscription.handler(payload);
      } catch (error) {
        logger.error(`${logName}.listener.failed`, error);
      }
    }
  }

  function start() {
    if (startPromise) return startPromise;
    onStart?.(subscriptions.size);
    startPromise = Promise.resolve(subscribe(eventName, (event) => dispatch(event?.payload)))
      .then((unlisten) => {
        stopBridge = typeof unlisten === "function" ? unlisten : null;
        onStarted?.(subscriptions.size);
      })
      .catch((error) => {
        startPromise = null;
        throw error;
      });
    return startPromise;
  }

  function stop() {
    if (subscriptions.size > 0 || !startPromise) return;
    onStop?.();
    try {
      stopBridge?.();
    } catch (error) {
      logger.error(`${logName}.bridge.stop.failed`, error);
    }
    stopBridge = null;
    startPromise = null;
  }

  return async function observe(handler) {
    if (typeof handler !== "function") {
      throw new TypeError(`${logName} observer must be a function`);
    }

    // 先登记订阅再启动原生桥接，避免订阅 Promise resolve 期间派发的事件落入观察空窗。
    const subscription = { handler };
    subscriptions.add(subscription);
    try {
      await start();
    } catch (error) {
      subscriptions.delete(subscription);
      stop();
      throw error;
    }

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      subscriptions.delete(subscription);
      stop();
    };
  };
}
