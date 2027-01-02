import { createLogger } from "../utils/logger.ts";
import { createServiceRunner } from "./ipc/serviceRunner.ts";

export interface NetworkInterfaceInfo {
  name: string;
  ip: string;
  isLoopback: boolean;
}

export interface ProxyConfig {
  bindIp: string;
  port: number;
  running: boolean;
}

export interface ProxyStats {
  uploadBytesTotal: number;
  downloadBytesTotal: number;
  uploadBytesPerSec: number;
  downloadBytesPerSec: number;
}

const proxyLogger = createLogger("frontend.proxy.service");

const runProxyRequest = createServiceRunner({
  logger: proxyLogger,
  module: "proxy",
});

export function getProxyConfig(): Promise<ProxyConfig> {
  return runProxyRequest<ProxyConfig>("get_proxy_config", undefined, {
    action: "proxy.config.get",
    level: "debug",
    successLevel: "debug",
  });
}

export function getProxyStats(): Promise<ProxyStats> {
  return runProxyRequest<ProxyStats>("get_proxy_stats", undefined, {
    action: "proxy.stats.get",
    level: "debug",
    successLevel: "debug",
  });
}

export function getNetworkInterfaces(): Promise<NetworkInterfaceInfo[]> {
  return runProxyRequest<NetworkInterfaceInfo[]>("get_network_interfaces", undefined, {
    action: "proxy.interfaces.get",
    level: "debug",
    successLevel: "debug",
  });
}

export function startProxy(port: number, bindIp: string): Promise<ProxyConfig> {
  return runProxyRequest<ProxyConfig>(
    "start_proxy",
    { port, bindIp },
    {
      action: "proxy.start",
      context: { port, bindIp },
      summarizePayload: () => ({ port, bindIp }),
    },
  );
}

export function stopProxy(): Promise<ProxyConfig> {
  return runProxyRequest<ProxyConfig>("stop_proxy", undefined, {
    action: "proxy.stop",
    level: "warn",
    successLevel: "info",
  });
}

export function updateProxyPort(newPort: number): Promise<ProxyConfig> {
  return runProxyRequest<ProxyConfig>(
    "update_port",
    { newPort },
    {
      action: "proxy.port.update",
      context: { port: newPort },
      summarizePayload: () => ({ newPort }),
    },
  );
}

export function setProxyBindIp(bindIp: string): Promise<ProxyConfig> {
  return runProxyRequest<ProxyConfig>(
    "set_proxy_bind_ip",
    { bindIp },
    {
      action: "proxy.bind_ip.set",
      context: { bindIp },
      summarizePayload: () => ({ bindIp }),
    },
  );
}
