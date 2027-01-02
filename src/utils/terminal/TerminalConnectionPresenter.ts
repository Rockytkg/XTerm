export interface TerminalConnectionPresenterOptions {
  resetViewport?: () => void;
  getState?: () => { status?: string; phase?: string | null } | null | undefined;
  handleStatus?: (status: string, phase: string | null) => void;
  onConnecting?: () => void;
  resetStatus?: () => void;
}

export class TerminalConnectionPresenter {
  resetViewport?: () => void;
  getState?: () => { status?: string; phase?: string | null } | null | undefined;
  handleStatus?: (status: string, phase: string | null) => void;
  onConnecting?: () => void;
  resetStatus?: () => void;

  constructor({
    resetViewport,
    getState,
    handleStatus,
    onConnecting,
    resetStatus,
  }: TerminalConnectionPresenterOptions) {
    this.resetViewport = resetViewport;
    this.getState = getState;
    this.handleStatus = handleStatus;
    this.onConnecting = onConnecting;
    this.resetStatus = resetStatus;
  }

  replay() {
    const state = this.getState?.() || {};
    const status = state.status || "idle";
    this.handleStatus?.(status, state.phase || null);
    if (status === "connecting") this.onConnecting?.();
  }

  reset({
    preserveViewport = false,
    replay = false,
  }: { preserveViewport?: boolean; replay?: boolean } = {}) {
    // 解除绑定时队列里可能还有断开提示。只有重建视口时才一起丢弃输出和状态指纹。
    if (preserveViewport) return;
    this.resetViewport?.();
    this.resetStatus?.();
    if (replay) this.replay();
  }
}
