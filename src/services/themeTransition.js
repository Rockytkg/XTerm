import { motionEnabled } from "../utils/motion/index.js";
import { isLinuxWebKitPlatform } from "../utils/platform.js";

const THEME_SWITCHING_CLASS = "theme-switching";
const THEME_RADIAL_CLASS = "theme-transition-running";
const THEME_FADE_CLASS = "theme-fade-running";

function defaultStartViewTransition(cb) {
  const doc = globalThis.document;
  return typeof doc?.startViewTransition === "function" ? doc.startViewTransition(cb) : null;
}

// 主题过渡执行器：单一串行循环消费主题变更。连击时先 skip 当前 ViewTransition，
// 循环按顺序 await 每组 promise 的 allSettled（天然不拒绝），最终收敛到最新签名。
// 抑制类只在循环开始加、finally 移除一次，无代际令牌和多处清理分支。
export function createThemeTransitionRunner({
  getRoot = () => globalThis.document?.documentElement,
  applyTheme,
  getSignature,
  isMotion = motionEnabled,
  useFade = isLinuxWebKitPlatform,
  startViewTransition = defaultStartViewTransition,
}) {
  let running = false;
  let requested = false;
  let activeTransition = null;
  let appliedSignature = null;

  function applyNow() {
    applyTheme();
    const root = getRoot();
    if (root) void root.offsetHeight;
    appliedSignature = getSignature();
  }

  function applyInitial() {
    const root = getRoot();
    root?.classList.add(THEME_SWITCHING_CLASS);
    try {
      applyNow();
    } finally {
      root?.classList.remove(THEME_SWITCHING_CLASS);
    }
  }

  function setOrigin(event) {
    const root = getRoot();
    const rect = (event?.currentTarget ?? event?.target)?.getBoundingClientRect?.();
    if (!root || !rect) return;
    const width = globalThis.innerWidth || 1;
    const height = globalThis.innerHeight || 1;
    // 百分比相对参考盒解析，规避部分 WebView 物理像素与 CSS 像素混用导致的圆心偏移；
    // 原点作为常驻根变量保留，仅在径向动画激活时被 keyframes 引用（未设置时回退 50%）。
    root.style.setProperty(
      "--theme-transition-x",
      `${(100 * (rect.left + rect.width / 2)) / width}%`,
    );
    root.style.setProperty(
      "--theme-transition-y",
      `${(100 * (rect.top + rect.height / 2)) / height}%`,
    );
  }

  function request() {
    activeTransition?.skipTransition?.();
    if (getSignature() === appliedSignature) return;
    requested = true;
    if (running) return;
    running = true;
    void runLoop();
  }

  async function runLoop() {
    const root = getRoot();
    const modeClass = useFade() ? THEME_FADE_CLASS : THEME_RADIAL_CLASS;
    root?.classList.add(THEME_SWITCHING_CLASS, modeClass);
    try {
      while (requested) {
        requested = false;
        if (!isMotion()) {
          applyNow();
          continue;
        }

        let transition = null;
        try {
          transition = startViewTransition(() => applyNow());
        } catch {
          transition = null;
        }
        if (!transition) {
          applyNow();
          continue;
        }

        activeTransition = transition;
        await Promise.allSettled(
          [transition.ready, transition.updateCallbackDone, transition.finished].filter(Boolean),
        );
        activeTransition = null;
      }
    } finally {
      activeTransition = null;
      running = false;
      requested = false;
      root?.classList.remove(THEME_SWITCHING_CLASS, modeClass);
    }
  }

  return { applyInitial, request, setOrigin };
}
