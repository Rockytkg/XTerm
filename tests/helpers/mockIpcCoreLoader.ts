import type { ResolveHook } from "node:module";

const TARGETS = ["/ipc/core"];

export const resolve: ResolveHook = async (specifier, context, nextResolve) => {
  const bare = specifier.replace(/\.(js|ts)$/, "");
  if (TARGETS.some((suffix) => bare.endsWith(suffix))) {
    return {
      url: new globalThis.URL("./mockIpcCore.ts", import.meta.url).href,
      shortCircuit: true,
    };
  }
  return nextResolve(specifier, context);
};
