import type { ResolveHook } from "node:module";

const TARGETS = ["/services/sftp"];

export const resolve: ResolveHook = async (specifier, context, nextResolve) => {
  const bare = specifier.replace(/\.(js|ts)$/, "");
  if (TARGETS.some((suffix) => bare.endsWith(suffix))) {
    return {
      url: new globalThis.URL("./mockSftpService.ts", import.meta.url).href,
      shortCircuit: true,
    };
  }
  return nextResolve(specifier, context);
};
