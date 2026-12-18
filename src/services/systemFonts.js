import { invokeIpc } from "./ipc/core";

export function listSystemFonts() {
  return invokeIpc("system_fonts_list");
}
