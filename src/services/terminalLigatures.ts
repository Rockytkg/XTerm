import { createLogger } from "../utils/logger.ts";
import { invokeIpc } from "./ipc/core.ts";
import { createKeyedCache } from "./ipc/singleFlight.ts";

const logger = createLogger("frontend.terminal.ligatures");

export interface LigatureResolveOptions {
  fontFamily: string;
  candidates?: string[];
}

const ligatureCache = createKeyedCache<string, string[] | null>({
  onError: (error) => {
    logger.warn("resolve.failed", error);
    return null;
  },
});

export function parseFontFamilies(fontFamily: string | null | undefined): string[] {
  const families: string[] = [];
  let current = "";
  let quote = "";
  let escaped = false;

  for (const character of String(fontFamily || "")) {
    if (escaped) {
      current += character;
      escaped = false;
    } else if (character === "\\") {
      escaped = true;
    } else if (quote) {
      if (character === quote) quote = "";
      else current += character;
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === ",") {
      addFamily(families, current);
      current = "";
    } else {
      current += character;
    }
  }
  if (escaped) current += "\\";
  addFamily(families, current);
  return families;
}

function addFamily(families: string[], family: string): void {
  const normalized = family.trim().replace(/\s+/gu, " ");
  if (normalized) families.push(normalized);
}

export function resolveTerminalLigatures({
  fontFamily,
  candidates,
}: LigatureResolveOptions): Promise<string[] | null> {
  const families = parseFontFamilies(fontFamily);
  if (!families.length || !candidates?.length) return Promise.resolve(null);

  const key = JSON.stringify([families, candidates]);
  return ligatureCache.get(key, () =>
    invokeIpc<string[] | null>("font_ligatures_resolve", {
      request: { families, candidates },
    }),
  );
}
