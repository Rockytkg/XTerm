import { onScopeDispose, shallowRef } from "vue";
import { listSystemFonts } from "../services/systemFonts.ts";
import { createLogger } from "../utils/logger.ts";

const logger = createLogger("frontend.system_fonts.service");
const collator = new Intl.Collator(undefined, { numeric: true });
let pending: Promise<string[]> | undefined;

// 仅合并重叠的系统调用，完成后立即释放请求。
function enumerateFonts() {
  pending ??= listSystemFonts().finally(() => {
    pending = undefined;
  });
  return pending;
}

export function useSystemFonts() {
  const fonts = shallowRef<string[]>([]);
  let generation = 0;

  function clear() {
    generation++;
    fonts.value = [];
  }

  async function setOpen(open: boolean) {
    if (!open) {
      clear();
      return;
    }
    const request = ++generation;
    fonts.value = ["monospace"];
    try {
      const names = await enumerateFonts();
      if (request !== generation) return;
      const unique = new Set(names);
      unique.add("monospace");
      fonts.value = [...unique].sort((a, b) => collator.compare(a, b));
    } catch (error) {
      if (request === generation) logger.warn("system-fonts.list.failed", error);
    }
  }

  onScopeDispose(clear);
  return { fonts, setOpen };
}
