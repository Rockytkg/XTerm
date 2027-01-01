import { invokeDebugIpc, invokeIpc } from "./ipc/core";

export function openDevTools() {
  return invokeIpc("open_devtools");
}

export function setWindowBackgroundColor({ r, g, b }) {
  return invokeIpc("window_background_color_set", { r, g, b });
}

export function revealMainWindow() {
  return invokeIpc("reveal_main_window");
}

export function listSerialPorts() {
  return invokeDebugIpc("serial_list_ports");
}
