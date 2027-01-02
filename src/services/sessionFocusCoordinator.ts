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
  getVisibilityTarget?: () => Element | null | undefined;
  focusElement?: (el: SessionFocusElement) => unknown;
  isForeground: () => boolean;
  isBlocked?: () => boolean;
  isConnected?: () => boolean;
  isModalOpen?: () => boolean;
  isVisible?: (el: SessionFocusElement) => boolean;
  isFocused?: (el: SessionFocusElement) => boolean;
  onWindowBlur?: () => void;
}

type SurfaceEntry = Required<
  Omit<SessionInputSurfaceSpec, "sessionId" | "onWindowBlur" | "getVisibilityTarget">
> &
  Pick<SessionInputSurfaceSpec, "sessionId" | "onWindowBlur" | "getVisibilityTarget"> & {
    prevForeground: boolean;
    prevConnected: boolean;
  };

type FocusIntentTarget =
  | { kind: "entry"; entry: SurfaceEntry }
  | { kind: "session"; sessionId: string }
  | { kind: "foreground" };

// 键盘焦点在窗口内是单槽资源：同一时刻只保留一份待交付意图，后到的强意图覆盖旧意图。
interface FocusIntent {
  target: FocusIntentTarget;
  strength: "strong" | "weak";
}

type FocusAttempt = "focused" | "retry" | "yielded";
type NativeFocusSubscription = (onChange: (focused: boolean) => void) => Unsubscribe;
type VisibilityObserver = Pick<IntersectionObserver, "observe" | "unobserve" | "disconnect">;

interface SessionFocusCoordinatorOptions {
  win?: Window | null;
  doc?: Document | null;
  subscribeNativeFocus?: NativeFocusSubscription;
  createVisibilityObserver?: (
    onIntersect: (records: Pick<IntersectionObserverEntry, "target" | "isIntersecting">[]) => void,
  ) => VisibilityObserver | null;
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

function defaultCreateVisibilityObserver(
  onIntersect: (records: Pick<IntersectionObserverEntry, "target" | "isIntersecting">[]) => void,
): VisibilityObserver | null {
  if (typeof IntersectionObserver !== "function") return null;
  return new IntersectionObserver((entries) => onIntersect(entries));
}

// 会话输入面唯一焦点协调器：单一意图槽 + 全局单套监听（随首个输入面注册/末个注销启停）。
// 目标引用在交付时解析而非调用时固定，因此调用方在状态变更后同步发起意图即可，无需自行 nextTick；
// retry 意图由 Vue 状态同步、微任务合并核对（晚于当前 Vue flush）、IntersectionObserver 与窗口焦点事件共同驱动交付。
// activeInput 记录最后持有焦点的输入面，由 focusin/pointerdown 维护，不受元素 blur 早于 window blur 影响。
export function createSessionFocusCoordinator({
  win: winOverride,
  doc: docOverride,
  subscribeNativeFocus = defaultSubscribeNativeFocus,
  createVisibilityObserver = defaultCreateVisibilityObserver,
}: SessionFocusCoordinatorOptions = {}) {
  const surfaces = new Set<SurfaceEntry>();
  let intent: FocusIntent | null = null;
  let activeInput: SurfaceEntry | null = null;
  let windowFocused = true;
  let delivering = false;
  let focusSyncQueued = false;
  let observedTarget: Element | null = null;
  let abort: AbortController | null = null;
  let unlistenNative: Unsubscribe | null = null;
  let visibilityObserver: VisibilityObserver | null = null;

  function defaultIsFocused(el: SessionFocusElement): boolean {
    return isWithin(el, el.ownerDocument?.activeElement);
  }

  function resolveTarget(target: FocusIntentTarget): SurfaceEntry | null {
    if (target.kind === "entry") return surfaces.has(target.entry) ? target.entry : null;
    let match: SurfaceEntry | null = null;
    for (const entry of surfaces) {
      const hit =
        target.kind === "session"
          ? Boolean(entry.sessionId && entry.sessionId() === target.sessionId)
          : entry.isForeground();
      if (hit) match = entry;
    }
    return match;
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
    if (!surfaces.has(entry) || entry.isModalOpen() || entry.isBlocked()) return "yielded";
    // 非前台可能是 props 尚未提交的暂态：保留意图等待同步，但绝不把焦点交给后台输入面。
    if (!entry.isForeground()) return "retry";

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

  function syncObservation(): void {
    let target: Element | null = null;
    if (intent && visibilityObserver) {
      const entry = resolveTarget(intent.target);
      if (entry) {
        target =
          entry.getVisibilityTarget?.() || (entry.getElement() as Element | undefined) || null;
      }
    }
    if (observedTarget === target) return;
    if (observedTarget) visibilityObserver?.unobserve(observedTarget);
    observedTarget = target;
    if (target) visibilityObserver?.observe(target);
  }

  function deliverIntent(): void {
    if (!delivering && intent) {
      delivering = true;
      try {
        const entry = resolveTarget(intent.target);
        if (!entry) {
          // entry 注销即作废；session/foreground 目标尚未注册则继续等待注册事件。
          if (intent.target.kind === "entry") intent = null;
        } else if (attemptFocus(entry, intent.strength === "strong") !== "retry") {
          intent = null;
        }
      } finally {
        delivering = false;
      }
    }
    syncObservation();
  }

  function scheduleDeliver(): void {
    if (focusSyncQueued || !surfaces.size) return;
    focusSyncQueued = true;
    queueMicrotask(() => {
      focusSyncQueued = false;
      deliverIntent();
    });
  }

  function setIntent(target: FocusIntentTarget, strength: "strong" | "weak"): void {
    if (strength === "weak" && intent?.strength === "strong") return;
    intent = { target, strength };
    deliverIntent();
    scheduleDeliver();
  }

  function clearIntentForEntry(entry: SurfaceEntry): void {
    if (!intent) return;
    if (
      intent.target.kind === "entry"
        ? intent.target.entry === entry
        : resolveTarget(intent.target) === entry
    ) {
      intent = null;
      syncObservation();
    }
  }

  function handleIntersection(
    records: Pick<IntersectionObserverEntry, "target" | "isIntersecting">[],
  ): void {
    if (observedTarget && records.some((r) => r.isIntersecting && r.target === observedTarget)) {
      deliverIntent();
    }
  }

  function handleWindowBlur(): void {
    if (!windowFocused) return;
    windowFocused = false;
    const target = findActiveEntry();
    activeInput = null;
    if (target && target.isForeground() && !intent) {
      intent = { target: { kind: "entry", entry: target }, strength: "weak" };
    }
    syncObservation();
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
    visibilityObserver = createVisibilityObserver(handleIntersection);

    targetWin?.addEventListener("blur", handleWindowBlur, { signal });
    targetWin?.addEventListener("focus", handleWindowFocus, { signal });
    targetDoc?.addEventListener(
      "focusin",
      (event) => {
        if (isBodyOrHtml(targetDoc || undefined, event.target)) return;
        activeInput = findEntryContaining(event.target);
        if (delivering || !activeInput || !intent) return;
        // 目标输入面获得真实焦点即完成交付；用户改聚焦其它输入面则放弃旧意图。
        if (resolveTarget(intent.target) === activeInput) deliverIntent();
        else intent = null;
      },
      { signal },
    );
    targetDoc?.addEventListener(
      "pointerdown",
      (event) => {
        if (findEntryContaining(event.target)) return;
        activeInput = null;
        intent = null;
        syncObservation();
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
    visibilityObserver?.disconnect();
    visibilityObserver = null;
    observedTarget = null;
    intent = null;
    activeInput = null;
    windowFocused = true;
  }

  function focusEntry(entry: SurfaceEntry, { force = true }: SessionFocusOptions = {}): boolean {
    if (!surfaces.has(entry)) return false;
    setIntent({ kind: "entry", entry }, force ? "strong" : "weak");
    const input = entry.getElement();
    return Boolean(input && entry.isFocused(input));
  }

  function syncEntry(entry: SurfaceEntry): void {
    if (!surfaces.has(entry)) return;
    const foreground = entry.isForeground();
    const connected = entry.isConnected();
    const inputBlocked = entry.isBlocked();

    if (!foreground || inputBlocked || entry.isModalOpen()) {
      clearIntentForEntry(entry);
      if (!foreground || inputBlocked) blurIfFocused(entry);
    } else if (!entry.prevForeground) {
      // 进入前台是显式导航，覆盖导航按钮残留焦点；已在前台的连接建立仅弱恢复。
      setIntent({ kind: "entry", entry }, "strong");
    } else if (connected && !entry.prevConnected && intent === null) {
      setIntent({ kind: "entry", entry }, "weak");
    }

    entry.prevForeground = foreground;
    entry.prevConnected = connected;
    deliverIntent();
  }

  function isEntryFocused(entry: SurfaceEntry | null): boolean {
    const input = entry?.getElement();
    return Boolean(entry && input && entry.isFocused(input));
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
    };
    surfaces.add(entry);
    if (surfaces.size === 1) startGlobalListeners();
    scheduleDeliver();

    let registered = true;
    return {
      focus: (options?: SessionFocusOptions) => focusEntry(entry, options),
      sync: () => syncEntry(entry),
      unregister: () => {
        if (!registered) return;
        registered = false;
        clearIntentForEntry(entry);
        surfaces.delete(entry);
        if (activeInput === entry) activeInput = null;
        if (!surfaces.size) stopGlobalListeners();
        else syncObservation();
      },
    };
  }

  return {
    register,
    focusSessionInputSurface(sessionId: string, options?: SessionFocusOptions): boolean {
      setIntent({ kind: "session", sessionId }, options?.force === false ? "weak" : "strong");
      return isEntryFocused(resolveTarget({ kind: "session", sessionId }));
    },
    focusForegroundSessionInput(options?: SessionFocusOptions): boolean {
      setIntent({ kind: "foreground" }, options?.force === false ? "weak" : "strong");
      return isEntryFocused(resolveTarget({ kind: "foreground" }));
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
