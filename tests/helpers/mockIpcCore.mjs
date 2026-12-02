export const ipcCoreState = {
  calls: [],
  pending: [],
};

export function resetIpcCoreState() {
  ipcCoreState.calls.length = 0;
  ipcCoreState.pending.length = 0;
}

function record(command, payload) {
  ipcCoreState.calls.push({ command, payload });
  return new Promise((resolve, reject) => {
    ipcCoreState.pending.push({ command, resolve, reject });
  });
}

export function invokeIpc(command, payload) {
  return record(command, payload);
}

export function invokeDetailedIpc(command, payload) {
  return record(command, payload);
}

export function invokeLoggedIpc(command, payload) {
  return record(command, payload);
}

export function invokeDebugIpc(command, payload) {
  return record(command, payload);
}

export function resolveNext(command, value) {
  const index = ipcCoreState.pending.findIndex((entry) => entry.command === command);
  if (index < 0) throw new Error(`no pending request for ${command}`);
  const [{ resolve }] = ipcCoreState.pending.splice(index, 1);
  resolve(value);
}

export function rejectNext(command, error) {
  const index = ipcCoreState.pending.findIndex((entry) => entry.command === command);
  if (index < 0) throw new Error(`no pending request for ${command}`);
  const [{ reject }] = ipcCoreState.pending.splice(index, 1);
  reject(error);
}
