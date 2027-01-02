import { createLogger } from "../utils/logger.ts";
import { createServiceRunner } from "./ipc/serviceRunner.ts";

const fileServiceLogger = createLogger("frontend.file_service.service");

const runFileServiceRequest = createServiceRunner({
  logger: fileServiceLogger,
  module: "file_service",
});

export interface FileServiceStartOptions {
  protocol: string;
  bindIp: string;
  sharedDir?: string;
}

export function getFileServiceConfig(): Promise<Record<string, any>> {
  return runFileServiceRequest("get_config", undefined, {
    action: "file_service.config.get",
    level: "debug",
    successLevel: "debug",
  });
}

export function chooseSharedDirectory(defaultPath = "", title = ""): Promise<string | null> {
  return runFileServiceRequest<string | null>(
    "choose_shared_directory",
    { request: { defaultPath, title } },
    {
      action: "file_service.shared_dir.choose",
      level: "debug",
      successLevel: "debug",
    },
  );
}

export function startFileService({
  protocol,
  bindIp,
  sharedDir,
}: FileServiceStartOptions): Promise<unknown> {
  return runFileServiceRequest(
    "start_file_service",
    { protocol, bindIp, sharedDir },
    {
      action: `file_service.${protocol}.start`,
      context: { protocol, bindIp },
      summarizePayload: () => ({ protocol, bindIp, sharedDir }),
    },
  );
}

export function stopFileService(): Promise<unknown> {
  return runFileServiceRequest("stop", undefined, {
    action: "file_service.stop",
    level: "warn",
    successLevel: "info",
  });
}

export function setFileServiceBindIp(bindIp: string): Promise<unknown> {
  return runFileServiceRequest(
    "set_bind_ip",
    { bindIp },
    {
      action: "file_service.bind_ip.set",
      context: { bindIp },
      summarizePayload: () => ({ bindIp }),
    },
  );
}

export function setFileServiceSharedDir(sharedDir: string): Promise<unknown> {
  return runFileServiceRequest(
    "set_shared_dir",
    { sharedDir },
    {
      action: "file_service.shared_dir.set",
      summarizePayload: () => ({ sharedDir }),
    },
  );
}

export function setFileServiceCredentials(username: string): Promise<unknown> {
  return runFileServiceRequest(
    "set_credentials",
    { username },
    {
      action: "file_service.credentials.set",
      summarizePayload: () => ({ username }),
    },
  );
}

export function setFileServicePassword(password: string): Promise<unknown> {
  return runFileServiceRequest(
    "file_service_set_password",
    { password },
    {
      action: "file_service.password.set",
      // 口令本身不进日志，只记录是否非空。
      summarizePayload: () => ({ passwordConfigured: Boolean(password) }),
    },
  );
}
