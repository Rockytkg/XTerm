import { createErrorReporter } from "./utils/errorReporter.js";
import { createApp } from "vue";
import { createPinia } from "pinia";
import App from "./App.vue";
import { i18n } from "./i18n";
import { router } from "./router";
import { initializePreferences, syncWindowBackgroundColor } from "./composables/useAppPreferences";
import { createLogger } from "./utils/logger";
import { noop } from "./utils/noop";
import { getLogLevel } from "./services/logging";
import { revealMainWindow } from "./services/system";
import { prepareAndRevealMainWindow } from "./utils/mainWindowStartup";
import { showFatalErrorOverlay } from "./utils/fatalErrorOverlay";
// styles.scss 必须先于 uno.css 注入：由其顶部的 @layer 顺序声明一次性锁定各层先后，
// 避免 uno.css 顶部的 @layer utilities 引用把 utilities 提前为首个声明的层。
import "./styles.scss";
import "virtual:uno.css";

const logger = createLogger("frontend.startup");

const report = createErrorReporter(
  (source, details) => logger.error(source, details),
  showFatalErrorOverlay,
);

window.addEventListener("error", (event) => {
  report("fatal.window", event.error ?? event.message, {
    file: event.filename?.split(/[?#]/)[0].split("/").pop(),
    line: event.lineno,
    column: event.colno,
  });
});
window.addEventListener("unhandledrejection", (event) => {
  report("unhandledrejection", event.reason, {}, false);
});
router.onError((error, to) => report("router.failed", error, { route: String(to?.name ?? "") }));

async function runStartupGate() {
  try {
    await initializePreferences();
  } catch (error) {
    logger.error("preferences.initialize.failed", error);
  }

  const app = createApp(App).use(createPinia()).use(i18n);
  app.config.errorHandler = (error, instance, info) => {
    report("fatal.vue", error, {
      component: instance?.$options?.name ?? instance?.$options?.__name,
      info,
      route: String(router.currentRoute.value.name ?? ""),
    });
  };
  app.use(router);
  app.mount("#app");

  await router.isReady();
}

async function start() {
  const outcome = await prepareAndRevealMainWindow({
    runGate: runStartupGate,
    onGateError: (timedOut, error) =>
      report(timedOut ? "startup.gate.timeout" : "startup.gate.failed", error),
    syncWindowBackground: syncWindowBackgroundColor,
    revealWindow: revealMainWindow,
  });

  if (outcome.backgroundError) {
    logger.warn("window.background_color.sync.failed", outcome.backgroundError);
  }
  if (outcome.revealError) {
    logger.error("window.show.failed", outcome.revealError);
  }

  // 日志级别同步不阻塞首屏显窗；失败保持默认 error 级别。
  getLogLevel().catch(noop);
}

void start();
