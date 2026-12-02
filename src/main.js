import { createApp, nextTick } from "vue";
import { createPinia } from "pinia";
import App from "./App.vue";
import { i18n } from "./i18n";
import { router } from "./router";
import { initializePreferences, syncWindowBackgroundColor } from "./composables/useAppPreferences";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { createLogger } from "./utils/logger";
import { noop } from "./utils/noop";
import { isWebKitGtkUserAgent } from "./utils/platform";
import { getLogLevel } from "./services/logging";
import { showFatalErrorOverlay } from "./utils/fatalErrorOverlay";
import Prism from "prismjs";
import "virtual:uno.css";
import "./styles.scss";

// prismjs 的语言组件（prism-c/typescript 等）以自由变量引用全局 Prism，而打包后
// prismjs 核心走模块导出、不自动挂全局；组件代码还可能随早期 chunk 先于任何预览
// 组件求值，因此必须在入口模块就完成赋值，否则文本/代码预览抛
// ReferenceError: Prism is not defined。
window.Prism ??= Prism;

const logger = createLogger("frontend.startup");
const startupSplash = document.getElementById("startup-splash");

// WebKitGTK（Linux webview）存在若干渲染/合成差异（如 backdrop-filter 走
// CPU 模糊导致掉帧），尽早打上标记让 compat-webkitgtk.scss 在首帧前生效。
if (isWebKitGtkUserAgent(navigator.userAgent)) {
  document.documentElement.dataset.webview = "webkitgtk";
}

const FONT_LOAD_TIMEOUT_MS = 3000;
const STYLE_READY_TIMEOUT_MS = 2500;
const STYLE_PROBE_INTERVAL_MS = 32;
// 首屏门控总超时。initializePreferences（偏好 IPC）与 router.isReady（首屏路由
// 懒加载 chunk）任一方悬挂都会让窗口永远停在 visible:false，用户只能看到
// “点了没反应”。正常路径远低于 1s，8s 已覆盖慢盘冷启动等极端情况；超时后放弃
// 门控、直接显窗并弹 fatal overlay，比无限等待更可恢复。
const STARTUP_GATE_TIMEOUT_MS = 8000;

function nextAnimationFrame() {
  return new Promise((resolve) => requestAnimationFrame(resolve));
}

/**
 * 启动样式门控。dev 模式下 CSS 由 JS 模块在运行期注入，Linux 的
 * WebKitGTK 注入与样式解析明显更慢：Vue 挂载完成 ≠ 全局样式已生效，
 * 直接显示窗口会看到约 1s 的无样式内容（FOUC）。以 styles.scss 经
 * :root 继承到 body 的字体族计算值作为“全局样式已应用”的哨兵——
 * 哨兵与 --font-sans 栈耦合，改字体栈时需同步这里的探针。
 */
function globalStylesApplied() {
  return getComputedStyle(document.body).fontFamily.includes("Ubuntu");
}

async function waitForGlobalStyles() {
  const deadline = performance.now() + STYLE_READY_TIMEOUT_MS;
  while (!globalStylesApplied() && performance.now() < deadline) {
    await new Promise((resolve) => window.setTimeout(resolve, STYLE_PROBE_INTERVAL_MS));
  }
}

function describeFatalError(error) {
  if (!error) return "";
  if (error instanceof Error) return error.stack || error.message;
  return String(error);
}

let windowErrorHandlersInstalled = false;

/**
 * 全局错误兜底：Vue 渲染/生命周期错误与同步脚本错误视为致命错误，
 * 除日志上报外弹出原生 DOM 浮层提供“重新加载”出口，避免白屏无反馈。
 * 未处理的 Promise 拒绝多为瞬时 IPC 失败，只记录日志，不打断界面。
 */
function installGlobalErrorHandlers(app) {
  app.config.errorHandler = (error, _instance, info) => {
    logger.error("fatal.vue", { error: describeFatalError(error), info });
    showFatalErrorOverlay(describeFatalError(error));
  };
  if (windowErrorHandlersInstalled) return;
  windowErrorHandlersInstalled = true;
  window.addEventListener("error", (event) => {
    logger.error("fatal.window", event.error || event.message);
    showFatalErrorOverlay(describeFatalError(event.error || event.message));
  });
  window.addEventListener("unhandledrejection", (event) => {
    logger.error("unhandledrejection", event.reason);
  });
}

async function waitForDocumentFonts() {
  if (!document.fonts?.ready) return;

  let timeoutId;
  try {
    await Promise.race([
      document.fonts.ready,
      new Promise((resolve) => {
        timeoutId = window.setTimeout(resolve, FONT_LOAD_TIMEOUT_MS);
      }),
    ]);
  } finally {
    window.clearTimeout(timeoutId);
  }
}

async function showMainWindow() {
  try {
    await invoke("reveal_main_window");
    // The native reveal is queued on Tao's event loop. Keep the opaque splash
    // for one compositor frame so the first visible frame is already settled.
    await nextAnimationFrame();
  } catch (error) {
    logger.error("window.show.failed", error);
    // A command failure should not leave the app permanently hidden. This is
    // only a failure fallback; the normal path has exactly one reveal owner.
    await getCurrentWindow()
      .show()
      .catch((fallbackError) => {
        logger.error("window.show.fallback.failed", fallbackError);
      });
    // The fallback uses the queued Tauri window API. Keep the opaque splash
    // until that show request has had a chance to reach the compositor too.
    await nextAnimationFrame();
  } finally {
    startupSplash?.remove();
  }
}

// 首屏门控的关键路径：偏好水合 + 应用挂载 + 首屏路由就绪（含懒加载 chunk）。
// 单独成函数以便在 mountMainWindow 里整体套上 STARTUP_GATE_TIMEOUT_MS 兜底。
async function runStartupGate() {
  try {
    await initializePreferences();
  } catch (error) {
    logger.error("preferences.initialize.failed", error);
  }

  const app = createApp(App).use(createPinia()).use(i18n).use(router);
  installGlobalErrorHandlers(app);
  app.mount("#app");

  await router.isReady();
}

async function mountMainWindow() {
  // 启动即同步后端持久化的日志级别，避免生产模式前端门控与后端漂移；
  // 失败不阻塞启动（保持默认级别）。
  getLogLevel().catch(noop);

  // 门控链路自身没有上限：Promise.race 套总超时，超时或失败都只记录日志、
  // 继续走显窗流程，并弹 fatal overlay 给用户“重新加载”出口。字体/样式等待
  // 已有各自上限，无需包进来。
  let startupGateTimer;
  let startupGateTimedOut = false;
  try {
    await Promise.race([
      runStartupGate(),
      new Promise((_, reject) => {
        startupGateTimer = window.setTimeout(() => {
          startupGateTimedOut = true;
          reject(new Error(`startup gate exceeded ${STARTUP_GATE_TIMEOUT_MS}ms`));
        }, STARTUP_GATE_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    logger.error(startupGateTimedOut ? "startup.gate.timeout" : "startup.gate.failed", error);
    showFatalErrorOverlay(describeFatalError(error));
  } finally {
    window.clearTimeout(startupGateTimer);
  }

  await nextTick();
  await waitForDocumentFonts();
  await waitForGlobalStyles();
  // 样式门控后 body 背景已是主题值，补一次窗口背景同步（hydrate 阶段的
  // 同步因样式未就绪被跳过）。
  syncWindowBackgroundColor();
  await nextAnimationFrame();
  await showMainWindow();
}

mountMainWindow();
