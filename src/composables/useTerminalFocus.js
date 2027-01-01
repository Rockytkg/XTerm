import { useSessionInputFocus } from "./useSessionInputFocus.js";

export function useTerminalFocus({
  getTerminal,
  isForeground,
  searchOpen,
  isConnected,
  frontendSessionId,
}) {
  return useSessionInputFocus({
    getElement: () => getTerminal()?.textarea,
    focusElement: () => getTerminal()?.focus(),
    isForeground,
    isBlocked: () => !!searchOpen?.value,
    isConnected,
    sessionId: frontendSessionId,
  });
}
