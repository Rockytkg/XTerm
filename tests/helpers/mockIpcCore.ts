interface PendingIpc {
  command: string;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
}

export const ipcCoreState = {
  calls: [] as Array<{ command: string; payload: unknown }>,
  pending: [] as PendingIpc[],
};

export function resetIpcCoreState() {
  ipcCoreState.calls.length = 0;
  ipcCoreState.pending.length = 0;
}

function record(command: string, payload: unknown) {
  ipcCoreState.calls.push({ command, payload });
  return new Promise((resolve, reject) => {
    ipcCoreState.pending.push({ command, resolve, reject });
  });
}

export function invokeIpc(command: string, payload?: unknown) {
  return record(command, payload);
}

export function resolveNext(command: string, value?: unknown) {
  const index = ipcCoreState.pending.findIndex((entry) => entry.command === command);
  if (index < 0) throw new Error(`no pending request for ${command}`);
  const [entry] = ipcCoreState.pending.splice(index, 1);
  entry.resolve(value);
}

export function rejectNext(command: string, error: unknown) {
  const index = ipcCoreState.pending.findIndex((entry) => entry.command === command);
  if (index < 0) throw new Error(`no pending request for ${command}`);
  const [entry] = ipcCoreState.pending.splice(index, 1);
  entry.reject(error);
}
