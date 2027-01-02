import {
  TerminalSessionRuntimeController,
  TERMINAL_SESSION_RUNTIME_EVENTS,
} from "../utils/terminal/TerminalSessionRuntimeController.ts";
import type { TerminalSessionRuntimeOptions } from "../utils/terminal/TerminalSessionRuntimeController.ts";

export function useTerminalSessionRuntime({
  onSessionData,
  ...options
}: TerminalSessionRuntimeOptions & { onSessionData: (payload: any) => void }) {
  const controller = new TerminalSessionRuntimeController(options);
  const stopSessionData = controller.on(
    TERMINAL_SESSION_RUNTIME_EVENTS.SESSION_DATA,
    onSessionData,
  );

  return {
    controller,
    dispose() {
      stopSessionData?.();
    },
  };
}
