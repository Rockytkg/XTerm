import type { IDisposable, ITerminalAddon, Terminal } from "@xterm/xterm";
const FIT_SETTLE_MS = 48;
const FONT_METRICS_SETTLE_MS = 80;
const BACKEND_RESIZE_DEBOUNCE_MS = 96;

function parseSize(
  style: { getPropertyValue: (name: string) => string },
  propertyName: string,
): number {
  return Number.parseInt(style.getPropertyValue(propertyName), 10) || 0;
}

function readMountContentSize(mount: HTMLElement) {
  const style = window.getComputedStyle(mount);
  const paddingHorizontal = parseSize(style, "padding-left") + parseSize(style, "padding-right");
  const paddingVertical = parseSize(style, "padding-top") + parseSize(style, "padding-bottom");
  // 内容内缩（terminal.scss 的 .terminal-mount）：mount 不设 padding 以保持
  // 滚动条贴边，文字经偏移 .xterm-screen 内缩，几何计算须同步扣除该 inset，
  // 否则偏移后末行/末列会溢出可视区。
  const insetHorizontal = 2 * parseSize(style, "--terminal-mount-inset-inline");
  const insetVertical = 2 * parseSize(style, "--terminal-mount-inset-block");

  return {
    width: Math.max(0, mount.clientWidth - paddingHorizontal - insetHorizontal),
    height: Math.max(0, mount.clientHeight - paddingVertical - insetVertical),
  };
}

function proposeGeometry(terminal: Terminal, mount: HTMLElement) {
  if (!terminal?.element) return undefined;
  // Xterm 6 已把渲染尺寸作为公开 API 暴露；读取 `_core._renderService` 绕过了库契约，
  // 渲染器实现一变就会失效。
  const cellWidth = terminal.dimensions?.css?.cell?.width ?? 0;
  const cellHeight = terminal.dimensions?.css?.cell?.height ?? 0;
  if (cellWidth === 0 || cellHeight === 0) return undefined;

  const mountSize = readMountContentSize(mount);
  if (mountSize.width === 0 || mountSize.height === 0) return undefined;

  return {
    cols: Math.max(2, Math.floor(mountSize.width / cellWidth)),
    rows: Math.max(1, Math.floor(mountSize.height / cellHeight)),
  };
}

interface ResizeEntryLike {
  contentRect: { width: number; height: number };
  borderBoxSize?:
    | ReadonlyArray<{ inlineSize: number; blockSize: number }>
    | { inlineSize: number; blockSize: number };
}

function readResizeObserverEntrySize(entry?: ResizeEntryLike | null): {
  width: number;
  height: number;
} {
  if (!entry) return { width: 0, height: 0 };

  const borderBox = entry.borderBoxSize;
  const box = Array.isArray(borderBox)
    ? borderBox[0]
    : (borderBox as { inlineSize: number; blockSize: number } | undefined);
  if (box) {
    return {
      width: Math.round(box.inlineSize),
      height: Math.round(box.blockSize),
    };
  }

  return {
    width: Math.round(entry.contentRect.width),
    height: Math.round(entry.contentRect.height),
  };
}

export interface TerminalResizeAddonOptions {
  getMount: () => HTMLElement | null | undefined;
  getSessionId: () => string | null | undefined;
  onFrontendResize: (payload: {
    cols: number;
    rows: number;
    widthPx: number;
    heightPx: number;
  }) => unknown;
  onBackendResize: (size: {
    sessionId: string;
    cols: number;
    rows: number;
    widthPx: number;
    heightPx: number;
  }) => unknown;
  canSyncBackend?: () => boolean;
  isEnabled?: () => boolean;
  isDisposed?: () => boolean;
}

export class TerminalResizeAddon implements ITerminalAddon {
  _getMount: TerminalResizeAddonOptions["getMount"];
  _getSessionId: TerminalResizeAddonOptions["getSessionId"];
  _onFrontendResize: TerminalResizeAddonOptions["onFrontendResize"];
  _onBackendResize: TerminalResizeAddonOptions["onBackendResize"];
  _canSyncBackend: () => boolean;
  _isEnabled: () => boolean;
  _isDisposed: () => boolean;
  _terminal: Terminal | null = null;
  _resizeDisposable: IDisposable | null = null;
  _resizeObserver: ResizeObserver | null = null;
  _observedMount: HTMLElement | null = null;
  _fitTimer: ReturnType<typeof setTimeout> | undefined;
  _fitFrame: number | undefined;
  _pendingFitForce = false;
  _pendingPixelBackendSync = false;
  _pendingFontMetricsTimer: ReturnType<typeof setTimeout> | undefined;
  _backendResizeTimer: ReturnType<typeof setTimeout> | undefined;
  _pendingBackendSize: { sessionId: string; cols: number; rows: number } | null = null;
  _lastObservedSize = { width: 0, height: 0 };
  _lastProposedGeometry = { cols: 0, rows: 0 };
  _lastSyncedBackendSize = { sessionId: "", cols: 0, rows: 0, widthPx: 0, heightPx: 0 };

  constructor({
    getMount,
    getSessionId,
    onFrontendResize,
    onBackendResize,
    canSyncBackend,
    isEnabled,
    isDisposed,
  }: TerminalResizeAddonOptions) {
    this._getMount = getMount;
    this._getSessionId = getSessionId;
    this._onFrontendResize = onFrontendResize;
    this._onBackendResize = onBackendResize;
    this._canSyncBackend = canSyncBackend || (() => true);
    this._isEnabled = isEnabled || (() => true);
    this._isDisposed = isDisposed || (() => false);
  }

  activate(terminal: Terminal) {
    this._terminal = terminal;
    this._resizeDisposable = terminal.onResize((size) => {
      this._handleTerminalResize(size);
    });
    this._resizeObserver = new ResizeObserver((entries) => {
      const nextSize = readResizeObserverEntrySize(entries[0]);
      this.handleObservedResize(nextSize);
    });
  }

  dispose() {
    this.reset();
    this._resizeDisposable?.dispose?.();
    this._resizeDisposable = null;
    this._resizeObserver?.disconnect?.();
    this._resizeObserver = null;
    this._observedMount = null;
    this._terminal = null;
  }

  observe() {
    const mount = this._getMount();
    if (!this._resizeObserver) return;
    if (!mount || !this._isEnabled()) {
      this._cancelFitScheduling();
      this._cancelBackendSync();
      this._lastObservedSize = { width: 0, height: 0 };
      if (this._observedMount) this._resizeObserver.disconnect();
      this._observedMount = null;
      return;
    }
    if (this._observedMount === mount) return;
    this._resizeObserver.disconnect();
    // 首次观察通知即使尺寸不变也会触发。复用当前测量值，避免切换后再排两次 fit。
    this._lastObservedSize = readResizeObserverEntrySize({
      contentRect: mount.getBoundingClientRect(),
    });
    this._resizeObserver.observe(mount);
    this._observedMount = mount;
  }

  fitIfNeeded({ force = false }: { force?: boolean } = {}) {
    const terminal = this._terminal;
    const mount = this._getMount();
    if (!terminal || !mount || !this._isEnabled()) {
      return false;
    }

    const geometry = proposeGeometry(terminal, mount);
    if (!geometry) {
      return false;
    }

    const unchanged =
      geometry.cols === this._lastProposedGeometry.cols &&
      geometry.rows === this._lastProposedGeometry.rows &&
      geometry.cols === terminal.cols &&
      geometry.rows === terminal.rows;

    if (!force && unchanged) {
      return false;
    }

    this._lastProposedGeometry = geometry;
    terminal.resize(geometry.cols, geometry.rows);
    return true;
  }

  scheduleFit({ immediate = false, force = false }: { immediate?: boolean; force?: boolean } = {}) {
    if (this._isDisposed() || !this._isEnabled()) return;

    this._pendingFitForce = this._pendingFitForce || force;

    if (immediate) {
      clearTimeout(this._fitTimer);
      if (this._fitFrame !== undefined) cancelAnimationFrame(this._fitFrame);
      this._fitFrame = requestAnimationFrame(() => this._flushFit());
      return;
    }

    if (!this._fitFrame) {
      this._fitFrame = requestAnimationFrame(() => this._flushFit());
    }

    clearTimeout(this._fitTimer);
    this._fitTimer = setTimeout(() => {
      this._fitTimer = undefined;
      if (this._isDisposed() || !this._isEnabled()) return;
      if (!this._fitFrame) {
        this._fitFrame = requestAnimationFrame(() => this._flushFit());
      }
    }, FIT_SETTLE_MS);
  }

  scheduleFontMetricsRefit() {
    this._lastProposedGeometry = { cols: 0, rows: 0 };
    if (this._isDisposed() || !this._isEnabled()) return;
    this.scheduleFit({ immediate: true, force: true });

    if (document.fonts?.ready) {
      document.fonts.ready.then(() => {
        if (!this._isDisposed()) {
          this.scheduleFit({ immediate: true, force: true });
        }
      });
    }

    clearTimeout(this._pendingFontMetricsTimer);
    this._pendingFontMetricsTimer = setTimeout(() => {
      this._pendingFontMetricsTimer = undefined;
      if (!this._isDisposed()) {
        this.scheduleFit({ immediate: true, force: true });
      }
    }, FONT_METRICS_SETTLE_MS);
  }

  handleObservedResize(size: { width: number; height: number }) {
    if (!this._isEnabled()) return;
    if (size.width <= 0 || size.height <= 0) {
      this._lastObservedSize = size;
      return;
    }

    if (
      size.width === this._lastObservedSize.width &&
      size.height === this._lastObservedSize.height
    ) {
      return;
    }

    this._lastObservedSize = size;
    // 仅像素级的后端同步只在挂载容器尺寸变化时才合理。计划重排也可能源于渲染器/DOM
    // 状态变化（如滚动条闲置样式），cols/rows 未变时不能因此调整远端 PTY 尺寸。
    this._pendingPixelBackendSync = true;
    this.scheduleFit();
  }

  queueBackendSync(
    size: { cols: number; rows: number } | null = null,
    { immediate = false }: { immediate?: boolean } = {},
  ) {
    const terminal = this._terminal;
    const sessionId = this._getSessionId();
    if (!terminal || !sessionId || !this._canSyncBackend()) return;

    const nextSize = size ?? { cols: terminal.cols, rows: terminal.rows };
    if (!nextSize?.cols || !nextSize?.rows) return;
    this._pendingBackendSize = {
      sessionId,
      cols: nextSize.cols,
      rows: nextSize.rows,
    };

    if (immediate) {
      this._flushBackendSync();
      return;
    }

    clearTimeout(this._backendResizeTimer);
    this._backendResizeTimer = setTimeout(
      () => this._flushBackendSync(),
      BACKEND_RESIZE_DEBOUNCE_MS,
    );
  }

  _cancelBackendSync() {
    clearTimeout(this._backendResizeTimer);
    this._backendResizeTimer = undefined;
    this._pendingBackendSize = null;
  }

  resetBackendSyncState() {
    this._cancelBackendSync();
    this._lastSyncedBackendSize = { sessionId: "", cols: 0, rows: 0, widthPx: 0, heightPx: 0 };
  }

  reset() {
    this._cancelFitScheduling();
    clearTimeout(this._pendingFontMetricsTimer);
    this._pendingFontMetricsTimer = undefined;
    this._lastObservedSize = { width: 0, height: 0 };
    this._lastProposedGeometry = { cols: 0, rows: 0 };
    this.resetBackendSyncState();
  }

  _hasObservedSize() {
    return this._lastObservedSize.width > 0 && this._lastObservedSize.height > 0;
  }

  _cancelFitScheduling() {
    clearTimeout(this._fitTimer);
    this._fitTimer = undefined;
    if (this._fitFrame !== undefined) cancelAnimationFrame(this._fitFrame);
    this._fitFrame = undefined;
    this._pendingFitForce = false;
    this._pendingPixelBackendSync = false;
  }

  _readPixelSize() {
    if (this._hasObservedSize()) {
      return {
        widthPx: this._lastObservedSize.width,
        heightPx: this._lastObservedSize.height,
      };
    }

    const mount = this._getMount();
    if (!mount) {
      return { widthPx: 0, heightPx: 0 };
    }

    const rect = mount.getBoundingClientRect();
    return {
      widthPx: Math.max(0, Math.round(rect.width)),
      heightPx: Math.max(0, Math.round(rect.height)),
    };
  }

  _flushFit() {
    this._fitFrame = undefined;
    const force = this._pendingFitForce;
    const syncPixels = this._pendingPixelBackendSync;
    this._pendingFitForce = false;
    this._pendingPixelBackendSync = false;
    this.fitIfNeeded({ force });
    if (syncPixels) {
      this.queueBackendSync(null);
    }
  }

  _syncBackendSize(size: { sessionId?: string; cols: number; rows: number } | null = null) {
    const terminal = this._terminal;
    const sessionId = this._getSessionId();
    if (size && size.sessionId !== sessionId) return;
    if (!terminal || !sessionId || !this._canSyncBackend()) return;

    const nextSize = size ?? { cols: terminal.cols, rows: terminal.rows };
    if (!nextSize?.cols || !nextSize?.rows) return;

    const snapshot = {
      sessionId,
      cols: nextSize.cols,
      rows: nextSize.rows,
      ...this._readPixelSize(),
    };

    const unchanged =
      snapshot.sessionId === this._lastSyncedBackendSize.sessionId &&
      snapshot.cols === this._lastSyncedBackendSize.cols &&
      snapshot.rows === this._lastSyncedBackendSize.rows &&
      snapshot.widthPx === this._lastSyncedBackendSize.widthPx &&
      snapshot.heightPx === this._lastSyncedBackendSize.heightPx;

    if (unchanged) {
      return;
    }

    if (this._onBackendResize(snapshot) === false) return;
    this._lastSyncedBackendSize = snapshot;
  }

  _flushBackendSync() {
    clearTimeout(this._backendResizeTimer);
    this._backendResizeTimer = undefined;
    if (!this._pendingBackendSize) return;
    const nextSize = this._pendingBackendSize;
    this._pendingBackendSize = null;
    this._syncBackendSize(nextSize);
  }

  _handleTerminalResize(size: { cols: number; rows: number }) {
    const payload = {
      ...size,
      ...this._readPixelSize(),
    };
    this._onFrontendResize(payload);
    this.queueBackendSync(size);
  }
}
