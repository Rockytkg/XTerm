import { onBeforeUnmount, onMounted, ref } from "vue";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { createDisposerGroup } from "../services/nativeEvents.ts";
import { createLogger } from "../utils/logger.ts";

const logger = createLogger("frontend.window.controller");

type ShellWindow = ReturnType<typeof getCurrentWindow>;

export function useTauriWindowController() {
  const isWindowMaximized = ref(false);
  const disposers = createDisposerGroup();
  let shellWindow: ShellWindow | null = null;
  let maximizeRefreshTimer: ReturnType<typeof setTimeout> | null = null;

  function clearMaximizeTimer(): void {
    if (maximizeRefreshTimer !== null) {
      clearTimeout(maximizeRefreshTimer);
      maximizeRefreshTimer = null;
    }
  }

  function scheduleMaximizeRefresh(delayMs: number): void {
    clearMaximizeTimer();
    maximizeRefreshTimer = setTimeout(() => {
      maximizeRefreshTimer = null;
      if (disposers.isDisposed()) return;
      void refreshWindowMaximized();
    }, delayMs);
  }

  function getShellWindow(): ShellWindow | null {
    if (shellWindow) return shellWindow;
    try {
      shellWindow = getCurrentWindow();
      return shellWindow;
    } catch (error) {
      logger.error("window.access.failed", error);
      return null;
    }
  }

  async function refreshWindowMaximized(): Promise<void> {
    const currentWindow = getShellWindow();
    if (!currentWindow || disposers.isDisposed()) return;

    try {
      const maximized = await currentWindow.isMaximized();
      if (!disposers.isDisposed()) isWindowMaximized.value = maximized;
    } catch (error) {
      logger.error("window.maximized-state.read.failed", error);
    }
  }

  function minimizeWindow(): void {
    const currentWindow = getShellWindow();
    if (!currentWindow) return;
    currentWindow.minimize().catch((error: unknown) => {
      logger.error("window.minimize.failed", error);
    });
  }

  async function toggleWindowMaximize(): Promise<void> {
    const currentWindow = getShellWindow();
    if (!currentWindow) return;

    try {
      // 修改前立即读取原生状态：Windows 吸附/还原手势后，即使响应式状态尚未收到 resize 事件，
      // 标题栏按钮行为也能保持正确。
      const maximized = await currentWindow.isMaximized();
      if (maximized) {
        await currentWindow.unmaximize();
      } else {
        await currentWindow.maximize();
      }
    } catch (error) {
      logger.error("window.maximize.toggle.failed", error);
    } finally {
      if (!disposers.isDisposed()) {
        scheduleMaximizeRefresh(180);
      }
    }
  }

  function closeWindow(): void {
    const currentWindow = getShellWindow();
    if (!currentWindow) return;
    currentWindow.close().catch((error: unknown) => {
      logger.error("window.close.failed", error);
    });
  }

  onMounted(async () => {
    const currentWindow = getShellWindow();
    if (!currentWindow) return;

    await refreshWindowMaximized();
    if (disposers.isDisposed()) return;
    // OS 途径（Win+方向键、拖拽吸附）的最大化/还原不经过 toggleWindowMaximize，
    // 监听 resize 保持标题栏按钮状态同步；防抖避免拖拽缩放期间密集 IPC。
    try {
      await disposers.track(
        currentWindow.onResized(() => {
          if (disposers.isDisposed()) return;
          scheduleMaximizeRefresh(150);
        }),
      );
    } catch (error) {
      logger.error("window.resize.subscribe.failed", error);
    }
  });

  onBeforeUnmount(() => {
    disposers.dispose();
    clearMaximizeTimer();
  });

  return {
    closeWindow,
    isWindowMaximized,
    minimizeWindow,
    toggleWindowMaximize,
  };
}
