import { onScopeDispose, shallowRef } from "vue";
import { listSystemFonts } from "../services/systemFonts.ts";
import { createLogger } from "../utils/logger.ts";

const logger = createLogger("frontend.system_fonts.service");
const collator = new Intl.Collator(undefined, { numeric: true });
const INITIAL_FONTS = ["monospace"];
const FONT_CACHE_TTL_MS = 5 * 60 * 1000;
let cachedFonts: string[] | undefined;
let cachedAt = 0;
let pending: Promise<string[]> | undefined;

// TTL 内复用排序结果，重叠请求单飞合并；force 供手动刷新跳过 TTL。
function loadFonts(force: boolean): Promise<string[]> {
  if (!force && cachedFonts && Date.now() - cachedAt < FONT_CACHE_TTL_MS) {
    return Promise.resolve(cachedFonts);
  }
  pending ??= listSystemFonts()
    .then((names) => {
      const unique = new Set(names);
      unique.add("monospace");
      cachedFonts = [...unique].sort((a, b) => collator.compare(a, b));
      cachedAt = Date.now();
      return cachedFonts;
    })
    .finally(() => {
      pending = undefined;
    });
  return pending;
}

export function useSystemFonts() {
  const fonts = shallowRef<string[]>(cachedFonts || INITIAL_FONTS);
  let generation = 0;

  async function load(force: boolean) {
    const request = ++generation;
    try {
      const names = await loadFonts(force);
      if (request !== generation) return;
      fonts.value = names;
    } catch (error) {
      if (request === generation) logger.warn("system-fonts.list.failed", error);
    }
  }

  async function setOpen(open: boolean) {
    if (!open) {
      generation++;
      return;
    }
    await load(false);
  }

  async function refresh() {
    await load(true);
  }

  onScopeDispose(() => {
    generation++;
  });
  return { fonts, setOpen, refresh };
}
