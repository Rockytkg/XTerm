// 全局样式在 index.css 中通过原生 @import 集中内联，@layer 层序声明固定在首行，
// 组件不再各自副作用导入全局样式片段，避免异步 chunk 改变同层规则先后顺序。
import "./styles/index.css";
import "virtual:uno.css";
import { createErrorReporter } from "./utils/errorReporter.ts";
import { createApp } from "vue";
import { createPinia } from "pinia";
import App from "./App.vue";
import { i18n } from "./i18n/index.ts";
import { router } from "./router/index.ts";
import {
  initializePreferences,
  syncWindowBackgroundColor,
} from "./composables/useAppPreferences.ts";
import { createLogger } from "./utils/logger.ts";
import { noop } from "./utils/noop.ts";
import { getLogLevel } from "./services/logging.ts";
import { revealMainWindow } from "./services/system.ts";
import { prepareAndRevealMainWindow } from "./utils/mainWindowStartup.ts";
import { showFatalErrorOverlay } from "./utils/fatalErrorOverlay.ts";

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
