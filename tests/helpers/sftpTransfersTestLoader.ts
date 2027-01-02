import type { ResolveHook } from "node:module";

const DEDICATED_MOCK = "./sftpTransfersTestMocks.ts";

function mockUrl(bare: string): string | null {
  if (bare.endsWith("/services/sftp")) return "./mockSftpService.ts";
  if (
    bare.endsWith("/events/terminalEventBus") ||
    bare.endsWith("/utils/schedulers") ||
    bare.endsWith("/useToasts")
  ) {
    return DEDICATED_MOCK;
  }
  return null;
}

export const resolve: ResolveHook = async (specifier, context, nextResolve) => {
  const replacement = mockUrl(specifier.replace(/\.(js|ts)$/, ""));
  if (replacement) {
    return {
      url: new globalThis.URL(replacement, import.meta.url).href,
      shortCircuit: true,
    };
  }
  return nextResolve(specifier, context);
};
