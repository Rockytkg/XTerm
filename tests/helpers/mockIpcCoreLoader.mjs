export async function resolve(specifier, context, nextResolve) {
  if (specifier.endsWith("/ipc/core") || specifier.endsWith("/ipc/core.js")) {
    return {
      url: new globalThis.URL("./mockIpcCore.mjs", import.meta.url).href,
      shortCircuit: true,
    };
  }
  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    if (error?.code === "ERR_MODULE_NOT_FOUND" && !/\.[a-z0-9]+$/i.test(specifier)) {
      return nextResolve(`${specifier}.js`, context);
    }
    if (error?.code === "ERR_UNSUPPORTED_DIR_IMPORT") {
      return nextResolve(`${specifier}/index.js`, context);
    }
    throw error;
  }
}
