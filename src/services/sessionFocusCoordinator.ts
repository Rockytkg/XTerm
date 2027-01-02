import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauri } from "@tauri-apps/api/core";
import { isVisibleFocusTarget } from "../utils/focusTarget.ts";
import { normalizeUnsubscribe } from "./nativeEvents.ts";
import type { Unsubscribe } from "./nativeEvents.ts";

export interface SessionFocusElement {
  ownerDocument?: Document | null;
  contains?(node: unknown): boolean;
  focus?(options?: FocusOptions): void;
  blur?(): void;
}

export interface SessionFocusOptions {
  force?: boolean;
}

export interface SessionInputSurfaceSpec {
  sessionId?: () => string | null | undefined;
  getElement: () => SessionFocusElement | null | undefined;
  focusElement?: (el: SessionFocusElement) => unknown;
  isForeground: () => boolean;
  isBlocked?: () => boolean;
  isConnected?: () => boolean;
  isModalOpen?: () => boolean;
  isVisible?: (el: SessionFocusElement) => boolean;
  isFocused?: (el: SessionFocusElement) => boolean;
  onWindowBlur?: () => void;
}

type SurfaceEntry = Required<Omit<SessionInputSurfaceSpec, "sessionId" | "onWindowBlur">> &
  Pick<SessionInputSurfaceSpec, "sessionId" | "onWindowBlur"> & {
    prevForeground: boolean;
    prevConnected: boolean;
    pending: "strong" | "weak" | null;
  };

type FocusAttempt = "focused" | "retry" | "yielded";
type NativeFocusSubscription = (onChange: (focused: boolean) => void) => Unsubscribe;

interface SessionFocusCoordinatorOptions {
  win?: Window | null;
  doc?: Document | null;
  subscribeNativeFocus?: NativeFocusSubscription;
}

function defaultSubscribeNativeFocus(onChange: (focused: boolean) => void): Unsubscribe {
  if (!isTauri()) return () => {};
  return normalizeUnsubscribe(
    Promise.resolve().then(() =>
      getCurrentWindow().onFocusChanged((event) => onChange(event.payload)),
    ),
  );
}

function isWithin(input: SessionFocusElement, node: unknown): boolean {
  return Boolean(node && (node === input || input.contains?.(node)));
}

function isBodyOrHtml(doc: Document | undefined, target: unknown): boolean {
  return Boolean(doc && (target === doc.body || target === doc.documentElement));
}

// 会话输入面唯一焦点协调器：集中持有注册表与焦点所有权，全局只挂一套监听（随首个输入面注册/末个注销启停）。
// activeInput 记录失焦前最后持有焦点的输入面，由 focusin/pointerdown 维护，不受元素 blur 早于 window blur 影响；
// 原生 onFocusChanged 与 DOM window focus 两路信号统一汇入微任务合并的幂等交付，不用帧轮询或定时器兜底。
export function createSessionFocusCoordinator({
  win: winOverride,
  doc: docOverride,
  subscribeNativeFocus = defaultSubscribeNativeFocus,
}: SessionFocusCoordinatorOptions = {}) {
  const surfaces = new Set<SurfaceEntry>();
  let activeInput: SurfaceEntry | null = null;
  let windowFocused = true;
  let focusSyncQueued = false;
  let abort: AbortController | null = null;
  let unlistenNative: Unsubscribe | null = null;

  function defaultIsFocused(el: SessionFocusElement): boolean {
    return isWithin(el, el.ownerDocument?.activeElement);
  }

  function findEntryContaining(target: unknown): SurfaceEntry | null {
    if (!target) return null;
    for (const entry of surfaces) {
      const input = entry.getElement();
      if (input && isWithin(input, target)) return entry;
    }
    return null;
  }

  function findActiveEntry(): SurfaceEntry | null {
    if (activeInput) return activeInput;
    for (const entry of surfaces) {
      const input = entry.getElement();
      if (input && isWithin(input, input.ownerDocument?.activeElement)) return entry;
    }
    return null;
  }

  function blurIfFocused(entry: SurfaceEntry): void {
    const input = entry.getElement();
    if (input && isWithin(input, input.ownerDocument?.activeElement)) input.blur?.();
    if (activeInput === entry) activeInput = null;
  }

  function attemptFocus(entry: SurfaceEntry, force: boolean): FocusAttempt {
    if (!surfaces.has(entry) || !entry.isForeground() || entry.isModalOpen() || entry.isBlocked()) {
      return "yielded";
    }
    const input = entry.getElement();
    if (!input || !entry.isVisible(input)) return "retry";

    const inputDoc = input.ownerDocument || docOverride || globalThis.document;
    if (!inputDoc || (inputDoc.hasFocus && !inputDoc.hasFocus())) return "retry";

    // 原生窗口未聚焦完成时浏览器可能只改 activeElement 不发 focus 事件；保留意图等下一次事件源核对。
    if (entry.isFocused(input)) return "focused";
    if (isWithin(input, inputDoc.activeElement)) return "retry";

    const current = inputDoc.activeElement as SessionFocusElement | null;
    if (!force && current && !isBodyOrHtml(inputDoc, current) && isVisibleFocusTarget(current)) {
      return "yielded";
    }
    entry.focusElement(input);
    return entry.isFocused(input) ? "focused" : "retry";
  }

  function deliver(entry: SurfaceEntry): void {
    if (entry.pending === null) return;
    if (attemptFocus(entry, entry.pending === "strong") !== "retry") entry.pending = null;
  }

  function scheduleDeliver(): void {
    if (focusSyncQueued || !surfaces.size) return;
    focusSyncQueued = true;
    queueMicrotask(() => {
      focusSyncQueued = false;
      for (const entry of surfaces) deliver(entry);
    });
  }

  function handleWindowBlur(): void {
    if (!windowFocused) return;
    windowFocused = false;
    const target = findActiveEntry();
    activeInput = null;
    if (target && target.isForeground() && target.pending === null) target.pending = "weak";
    for (const entry of surfaces) {
      if (entry.isForeground()) entry.onWindowBlur?.();
    }
  }

  function handleWindowFocus(): void {
    windowFocused = true;
    scheduleDeliver();
  }

  function startGlobalListeners(): void {
    const targetDoc =
      docOverride ||
      globalThis.document ||
      surfaces.values().next().value?.getElement()?.ownerDocument;
    const targetWin = winOverride || targetDoc?.defaultView || globalThis.window;
    abort = new AbortController();
    const { signal } = abort;

    targetWin?.addEventListener("blur", handleWindowBlur, { signal });
    targetWin?.addEventListener("focus", handleWindowFocus, { signal });
    targetDoc?.addEventListener(
      "focusin",
      (event) => {
        if (isBodyOrHtml(targetDoc || undefined, event.target)) return;
        activeInput = findEntryContaining(event.target);
        if (activeInput) deliver(activeInput);
      },
      { signal },
    );
    targetDoc?.addEventListener(
      "pointerdown",
      (event) => {
        if (!findEntryContaining(event.target)) activeInput = null;
      },
      { signal, passive: true },
    );
    unlistenNative = subscribeNativeFocus((focused) => {
      if (focused) handleWindowFocus();
      else handleWindowBlur();
    });
  }

  function stopGlobalListeners(): void {
    abort?.abort();
    abort = null;
    unlistenNative?.();
    unlistenNative = null;
    activeInput = null;
    windowFocused = true;
  }

  function focusEntry(entry: SurfaceEntry, { force = true }: SessionFocusOptions = {}): boolean {
    const focused = attemptFocus(entry, force) === "focused";
    if (focused) entry.pending = null;
    return focused;
  }

  function syncEntry(entry: SurfaceEntry): void {
    if (!surfaces.has(entry)) return;
    const foreground = entry.isForeground();
    const connected = entry.isConnected();
    const inputBlocked = entry.isBlocked();

    if (!foreground || inputBlocked || entry.isModalOpen()) {
      entry.pending = null;
      if (!foreground || inputBlocked) blurIfFocused(entry);
    } else if (!entry.prevForeground) {
      // 进入前台是显式导航，覆盖导航按钮残留焦点；已在前台的连接建立仅弱恢复。
      entry.pending = "strong";
    } else if (connected && !entry.prevConnected && entry.pending === null) {
      entry.pending = "weak";
    }

    entry.prevForeground = foreground;
    entry.prevConnected = connected;
    deliver(entry);
  }

  function register(spec: SessionInputSurfaceSpec) {
    const entry: SurfaceEntry = {
      ...spec,
      focusElement: spec.focusElement || ((el) => el.focus?.({ preventScroll: true })),
      isBlocked: spec.isBlocked || (() => false),
      isConnected: spec.isConnected || (() => true),
      isModalOpen: spec.isModalOpen || (() => false),
      isVisible: spec.isVisible || isVisibleFocusTarget,
      isFocused: spec.isFocused || defaultIsFocused,
      prevForeground: false,
      prevConnected: spec.isConnected ? spec.isConnected() : true,
      pending: null,
    };
    surfaces.add(entry);
    if (surfaces.size === 1) startGlobalListeners();

    let registered = true;
    return {
      focus: (options?: SessionFocusOptions) => focusEntry(entry, options),
      sync: () => syncEntry(entry),
      unregister: () => {
        if (!registered) return;
        registered = false;
        surfaces.delete(entry);
        if (activeInput === entry) activeInput = null;
        if (!surfaces.size) stopGlobalListeners();
      },
    };
  }

  return {
    register,
    focusSessionInputSurface(sessionId: string, options?: SessionFocusOptions): boolean {
      let match: SurfaceEntry | null = null;
      for (const entry of surfaces) {
        if (entry.sessionId?.() === sessionId) match = entry;
      }
      return match ? focusEntry(match, options) : false;
    },
    focusForegroundSessionInput(options?: SessionFocusOptions): boolean {
      for (const entry of surfaces) {
        if (entry.isForeground()) return focusEntry(entry, options);
      }
      return false;
    },
    dispose(): void {
      surfaces.clear();
      stopGlobalListeners();
    },
  };
}

const defaultCoordinator = createSessionFocusCoordinator();

export const focusSessionInputSurface = defaultCoordinator.focusSessionInputSurface;
export const focusForegroundSessionInput = defaultCoordinator.focusForegroundSessionInput;

export const registerSessionInputSurface = defaultCoordinator.register;
