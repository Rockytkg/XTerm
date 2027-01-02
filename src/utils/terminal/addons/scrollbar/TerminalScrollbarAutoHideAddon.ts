import type { IDisposable, ITerminalAddon, Terminal } from "@xterm/xterm";

const DEFAULT_IDLE_TIMEOUT_MS = 1200;
const HIDDEN_CLASS = "xterm-addon-scrollbar-idle-hidden";

function normalizeIdleTimeout(value: unknown): number {
  const timeout = Number(value);
  return Number.isFinite(timeout) ? Math.max(0, Math.round(timeout)) : DEFAULT_IDLE_TIMEOUT_MS;
}

function pressKey(event: Event): number | string {
  const pointerId = (event as PointerEvent).pointerId;
  return typeof pointerId === "number" ? pointerId : "mouse";
}

/**
 * 仅基于 xterm.js 的公开 DOM 实现闲置隐藏，不访问其私有服务。状态保存在终端根节点上，
 * 因为 xterm.js 每次改变滚动条可见性都会重写滚动条节点的 className。
 *
 * “闲置”不只是“没有事件”：按住指针不动时即使没有活动到达根节点，也必须保持滚动条可见。
 * 选区拖拽会移出元素边界，而 xterm 滚动条滑块静止时也持有指针捕获，因此单独跟踪按下状态，
 * 并在 window 上监听释放（指针可能在元素外松开）。
 */
export class TerminalScrollbarAutoHideAddon implements ITerminalAddon {
  _idleTimeout: number;
  _terminalElement: HTMLElement | null = null;
  _releaseTarget: EventTarget | null = null;
  _hideTimer: ReturnType<typeof setTimeout> | undefined;
  _lastActivityAt = 0;
  _isHidden = false;
  _pressedPointers = new Set<number | string>();
  _activityEvents: string[] = [];
  _pressStartEvents: string[] = [];
  _pressEndEvents: string[] = [];
  _activityHandler: EventListener | null = null;
  _pressStartHandler: EventListener | null = null;
  _pressEndHandler: EventListener | null = null;
  _windowBlurHandler: EventListener | null = null;
  _scrollDisposable: IDisposable | null = null;

  constructor({ idleTimeout = DEFAULT_IDLE_TIMEOUT_MS }: { idleTimeout?: number } = {}) {
    this._idleTimeout = normalizeIdleTimeout(idleTimeout);
  }

  activate(terminal: Terminal) {
    this._terminalElement = terminal?.element || null;

    // addon 在 terminal.open() 之后加载；若未来 xterm.js 激活时未暴露根节点则安全退出。
    if (!this._terminalElement) return;

    const activityHandler: EventListener = (event) => {
      this._reconcilePressedPointers(event);
      this._revealAndScheduleHide();
    };
    const pressStartHandler: EventListener = (event) => {
      this._pressedPointers.add(pressKey(event));
      this._revealAndScheduleHide();
    };
    const pressEndHandler: EventListener = (event) => {
      if (!this._pressedPointers.delete(pressKey(event))) return;
      if (this._pressedPointers.size === 0) this._revealAndScheduleHide();
    };
    const windowBlurHandler: EventListener = () => {
      if (this._pressedPointers.size === 0) return;
      this._pressedPointers.clear();
      this._scheduleHide();
    };
    this._activityHandler = activityHandler;
    this._pressStartHandler = pressStartHandler;
    this._pressEndHandler = pressEndHandler;
    this._windowBlurHandler = windowBlurHandler;

    // Pointer Events 统一鼠标/手写笔/触摸，鼠标回退仅用于不支持它的旧 WebView。
    // 活动与按下监听各选一族：现代 WebView 同时注册 pointermove 与 mousemove 会重复触发。
    const supportsPointerEvents = typeof PointerEvent !== "undefined";
    this._activityEvents = [
      supportsPointerEvents ? "pointermove" : "mousemove",
      "wheel",
      "mousedown",
      "click",
    ];
    for (const eventName of this._activityEvents) {
      this._terminalElement.addEventListener(eventName, activityHandler, {
        capture: true,
        passive: true,
      });
    }

    this._pressStartEvents = supportsPointerEvents ? ["pointerdown"] : ["mousedown"];
    this._pressEndEvents = supportsPointerEvents ? ["pointerup", "pointercancel"] : ["mouseup"];
    for (const eventName of this._pressStartEvents) {
      this._terminalElement.addEventListener(eventName, pressStartHandler, {
        capture: true,
        passive: true,
      });
    }
    this._releaseTarget = this._terminalElement.ownerDocument?.defaultView || this._terminalElement;
    for (const eventName of this._pressEndEvents) {
      this._releaseTarget.addEventListener(eventName, pressEndHandler, {
        capture: true,
        passive: true,
      });
    }
    this._releaseTarget.addEventListener("blur", windowBlurHandler, true);

    // 内容滚动（拖滚动条、键盘滚动、触摸惯性）也是活动，即使没有 DOM 事件到达终端根节点。
    this._scrollDisposable =
      typeof terminal?.onScroll === "function"
        ? terminal.onScroll(() => this._revealAndScheduleHide())
        : null;

    this._revealAndScheduleHide();
  }

  dispose() {
    this._clearHideTimer();
    const element = this._terminalElement;
    if (element) {
      if (this._activityHandler) {
        for (const eventName of this._activityEvents) {
          element.removeEventListener(eventName, this._activityHandler, true);
        }
      }
      if (this._pressStartHandler) {
        for (const eventName of this._pressStartEvents) {
          element.removeEventListener(eventName, this._pressStartHandler, true);
        }
      }
    }
    if (this._releaseTarget && this._pressEndHandler && this._windowBlurHandler) {
      for (const eventName of this._pressEndEvents) {
        this._releaseTarget.removeEventListener(eventName, this._pressEndHandler, true);
      }
      this._releaseTarget.removeEventListener("blur", this._windowBlurHandler, true);
    }
    this._scrollDisposable?.dispose();
    this._scrollDisposable = null;
    this._pressedPointers.clear();
    if (this._isHidden) {
      this._terminalElement?.classList?.remove(HIDDEN_CLASS);
      this._isHidden = false;
    }
    this._activityHandler = null;
    this._pressStartHandler = null;
    this._pressEndHandler = null;
    this._windowBlurHandler = null;
    this._activityEvents = [];
    this._pressStartEvents = [];
    this._pressEndEvents = [];
    this._releaseTarget = null;
    this._terminalElement = null;
  }

  _revealAndScheduleHide() {
    this._lastActivityAt = Date.now();
    if (this._isHidden) {
      this._terminalElement?.classList?.remove(HIDDEN_CLASS);
      this._isHidden = false;
    }
    this._scheduleHide();
  }

  _scheduleHide() {
    if (this._hideTimer !== undefined) return;
    this._hideTimer = setTimeout(() => this._hideWhenIdle(), this._idleTimeout);
  }

  _hideWhenIdle() {
    this._hideTimer = undefined;
    if (this._pressedPointers.size > 0) {
      // 按住不动属于静止拖拽（如在窗口外按住选区），继续轮询而不隐藏。
      this._scheduleHide();
      return;
    }
    const elapsed = Date.now() - this._lastActivityAt;
    const remaining = this._idleTimeout - elapsed;
    if (remaining > 0) {
      this._hideTimer = setTimeout(() => this._hideWhenIdle(), remaining);
      return;
    }
    if (!this._isHidden) {
      this._terminalElement?.classList?.add(HIDDEN_CLASS);
      this._isHidden = true;
    }
  }

  // 在窗口外松开指针不会派发释放事件给我们；下一次移动时按键数为 0 即说明拖拽已结束。
  _reconcilePressedPointers(event: Event) {
    if (this._pressedPointers.size === 0) return;
    if (event.type !== "pointermove" && event.type !== "mousemove") return;
    const buttons = (event as MouseEvent).buttons;
    if (typeof buttons !== "number" || buttons !== 0) return;
    this._pressedPointers.clear();
  }

  _clearHideTimer() {
    if (this._hideTimer === undefined) return;
    clearTimeout(this._hideTimer);
    this._hideTimer = undefined;
  }
}
