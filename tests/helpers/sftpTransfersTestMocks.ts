type TransferListener = (payload: any) => void;

interface RafTask {
  (...args: any[]): void;
  cancel: () => void;
  flush: () => void;
}

interface DebouncedTask {
  (...args: any[]): void;
  cancel: () => void;
}

export const TERMINAL_EVENTS = Object.freeze({
  SFTP_TRANSFER_PROGRESS: "sftp.transfer_progress",
});

export const sftpTransfersTestState = {
  listeners: new Set<TransferListener>(),
  observeCalls: 0,
  rafFlushes: new Set<() => void>(),
  debouncedFlushes: new Set<() => void>(),
  toasts: [] as Array<Record<string, any>>,
};

export function resetSftpTransfersTestState() {
  sftpTransfersTestState.listeners.clear();
  sftpTransfersTestState.observeCalls = 0;
  sftpTransfersTestState.rafFlushes.clear();
  sftpTransfersTestState.debouncedFlushes.clear();
  sftpTransfersTestState.toasts.length = 0;
}

export async function observeTerminalEvent(_type: string, handler: TransferListener) {
  sftpTransfersTestState.observeCalls += 1;
  sftpTransfersTestState.listeners.add(handler);
  return () => sftpTransfersTestState.listeners.delete(handler);
}

export function emitSftpTransferProgress(payload: unknown) {
  for (const listener of [...sftpTransfersTestState.listeners]) listener(payload);
}

export function flushSftpTransferFrames() {
  for (const flush of [...sftpTransfersTestState.rafFlushes]) flush();
}

export function showToast(options: Record<string, any>) {
  sftpTransfersTestState.toasts.push(options);
  return sftpTransfersTestState.toasts.length;
}

export function createRafThrottle(callback: (...args: any[]) => void) {
  let frame = false;
  let lastArgs: any[] = [];

  function schedule(...args: any[]) {
    lastArgs = args;
    if (frame) return;
    frame = true;
    sftpTransfersTestState.rafFlushes.add(task.flush);
  }

  const task: RafTask = Object.assign(schedule, {
    cancel: () => {
      frame = false;
      sftpTransfersTestState.rafFlushes.delete(task.flush);
    },
    flush: () => {
      if (!frame) return;
      frame = false;
      sftpTransfersTestState.rafFlushes.delete(task.flush);
      callback(...lastArgs);
    },
  });
  return task;
}

export function flushSftpTransferDebounces() {
  for (const flush of [...sftpTransfersTestState.debouncedFlushes]) flush();
}

export function createDebounced(callback: (...args: any[]) => void) {
  function flush() {
    sftpTransfersTestState.debouncedFlushes.delete(flush);
    callback();
  }

  function schedule() {
    sftpTransfersTestState.debouncedFlushes.delete(flush);
    sftpTransfersTestState.debouncedFlushes.add(flush);
  }

  const task: DebouncedTask = Object.assign(schedule, {
    cancel: () => {
      sftpTransfersTestState.debouncedFlushes.delete(flush);
    },
  });
  return task;
}
