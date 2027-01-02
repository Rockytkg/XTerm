import { invokeIpc } from "./ipc/core.ts";

export interface SerialPortInfo {
  name: string;
  [key: string]: any;
}

export function openDevTools(): Promise<unknown> {
  return invokeIpc("open_devtools");
}

export function setWindowBackgroundColor({
  r,
  g,
  b,
}: {
  r: number;
  g: number;
  b: number;
}): Promise<unknown> {
  return invokeIpc("window_background_color_set", { r, g, b });
}

export function openExternalUrl(url: string): Promise<unknown> {
  return invokeIpc("plugin:opener|open_url", { url });
}

export function revealMainWindow(): Promise<unknown> {
  return invokeIpc("reveal_main_window");
}

export function listSerialPorts(): Promise<SerialPortInfo[]> {
  return invokeIpc<SerialPortInfo[]>("serial_list_ports", undefined, { level: "debug" });
}
