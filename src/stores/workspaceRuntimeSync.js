import { CONNECTION_EVENT } from "./connectionStateMachine.js";
import { capabilitiesCan } from "../utils/connectionCapabilities.js";

export function applyOpenResponseMetadata({
  dispatchConnectionEvent,
  response,
  sessionId = "",
  sessionRegistry,
}) {
  if (!sessionId || sessionRegistry.getBackendSessionId(sessionId) !== response?.sessionId) return;

  if (capabilitiesCan(response?.capabilities, "serialBaudDetection")) {
    dispatchConnectionEvent(sessionId, {
      type: CONNECTION_EVENT.SERIAL_METADATA_RECEIVED,
      payload: response,
    });
  }

  sessionRegistry.setConnectionCapabilities(sessionId, response?.capabilities || null);
  sessionRegistry.setSessionVncBridge(sessionId, response?.vncBridge || null);
  sessionRegistry.setSessionRdpBridge(sessionId, response?.rdpBridge || null);
}
