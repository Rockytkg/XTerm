interface PendingServiceRequest {
  command: string;
  payload: unknown;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
}

export const serviceRunnerState = {
  calls: [] as string[],
  pending: [] as PendingServiceRequest[],
};

export function resetServiceRunnerState() {
  serviceRunnerState.calls.length = 0;
  serviceRunnerState.pending.length = 0;
}

export function createServiceRunner() {
  return (command: string, payload?: unknown) => {
    serviceRunnerState.calls.push(command);
    return new Promise((resolve, reject) => {
      serviceRunnerState.pending.push({ command, payload, reject, resolve });
    });
  };
}

export function resolveNext(command: string, value?: unknown) {
  const index = serviceRunnerState.pending.findIndex((entry) => entry.command === command);
  if (index < 0) throw new Error(`no pending request for ${command}`);
  const [entry] = serviceRunnerState.pending.splice(index, 1);
  entry.resolve(value);
}

export function rejectNext(command: string, error: unknown) {
  const index = serviceRunnerState.pending.findIndex((entry) => entry.command === command);
  if (index < 0) throw new Error(`no pending request for ${command}`);
  const [entry] = serviceRunnerState.pending.splice(index, 1);
  entry.reject(error);
}
