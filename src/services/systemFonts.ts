import { invokeIpc } from "./ipc/core.ts";

export function listSystemFonts(): Promise<string[]> {
  return invokeIpc<string[]>("system_fonts_list");
}
