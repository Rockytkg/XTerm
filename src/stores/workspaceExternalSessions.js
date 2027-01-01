import { startDeepLinkHandler } from "../composables/useDeepLinkHandler";
import { resolveConnectionFromUri } from "../services/deepLink";
import { router } from "../router";
import { createLogger } from "../utils/logger";

const logger = createLogger("frontend.workspace.external_sessions");

export function createWorkspaceExternalSessionController({ connectTo, upsertExternalConnection }) {
  let stopDeepLinkHandler = null;
  let startPromise = null;
  let generation = 0;

  function startDeepLinks() {
    if (stopDeepLinkHandler) return Promise.resolve();
    if (startPromise) return startPromise;
    const attempt = ++generation;
    const isCurrent = () => generation === attempt;
    const promise = startDeepLinkHandler((uri) => {
      if (isCurrent()) void openDeepLink(uri, isCurrent);
    })
      .then((stop) => {
        // 初始化尚未完成 store 已销毁或已开始新一轮启动：立即释放本次监听。
        if (!isCurrent()) {
          stop();
          return;
        }
        stopDeepLinkHandler = stop;
      })
      .finally(() => {
        if (startPromise === promise) startPromise = null;
      });
    startPromise = promise;
    return promise;
  }

  function stopDeepLinks() {
    // HMR/store 重建时必须先解绑，否则 onOpenUrl 会重复注册。
    generation += 1;
    stopDeepLinkHandler?.();
    stopDeepLinkHandler = null;
  }

  async function openDeepLink(uri, isCurrent = () => true) {
    try {
      const result = await resolveConnectionFromUri(uri);
      if (isCurrent()) integrateExternalOpen(result);
    } catch (error) {
      logger.error("deeplink.open.failed", { uri, error });
    }
  }

  function integrateExternalOpen(result) {
    const connectionId = result?.connectionId;
    if (!connectionId) {
      logger.warn("external_open.missing_connection_id", {
        awaiting: result?.awaiting || null,
      });
      return false;
    }

    const connection = normalizeExternalConnection(result);
    upsertExternalConnection(connection);
    connectTo(connectionId);
    navigateToWorkspace();

    logger.info("external_open.integrated", {
      connectionId,
      protocol: connection.protocol,
    });
    return true;
  }

  function normalizeExternalConnection(result) {
    const endpoint = result?.endpoint ?? {};
    const protocol = endpoint.protocol || result?.protocol || "ssh";
    const host = endpoint.host || "";
    const port = endpoint.port;
    const user = endpoint.user || "";

    return {
      id: result.connectionId,
      protocol,
      host,
      port: port != null ? String(port) : undefined,
      user,
      name: result?.name || formatEndpointName({ user, host, port }),
      authMethod: undefined,
      savedCredentialId: undefined,
      encoding: undefined,
      realtimeEncodingDetection: undefined,
      terminalType: undefined,
      backspaceSends: undefined,
      terminalHighlightEnabled: undefined,
      serialQuickAutoBaud: undefined,
      dataBits: undefined,
      flowControl: undefined,
      parity: undefined,
      stopBits: undefined,
      jumpHosts: undefined,
    };
  }

  function navigateToWorkspace() {
    if (router.currentRoute.value.name === "workspace") return;
    router.push({ name: "workspace" }).catch((error) => {
      logger.warn("external_open.navigate_failed", error);
    });
  }

  return {
    startDeepLinks,
    stopDeepLinks,
  };
}

function formatEndpointName({ user, host, port }) {
  const authority = [user, host].filter(Boolean).join("@");
  return authority ? authority + (port ? `:${port}` : "") : "External session";
}
