import { createLogger } from "../utils/logger.ts";
import { createServiceRunner } from "./ipc/serviceRunner.ts";

const fileServiceLogger = createLogger("frontend.file_service.service");

const runFileServiceRequest = createServiceRunner({
  logger: fileServiceLogger,
  module: "file_service",
});

export interface FileServiceConfig {
  protocol: string;
  bindIp: string;
  port: number;
  sharedDir: string;
  username: string;
  // 口令不明文持有：只记录后端是否已配置（新快照契约的 passwordSet）。
  passwordSet: boolean;
  running: boolean;
}

interface FileServiceStartOptions {
  protocol: string;
  bindIp: string;
  sharedDir?: string;
}

export function getFileServiceConfig(): Promise<FileServiceConfig> {
  return runFileServiceRequest<FileServiceConfig>("get_config", undefined, {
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
}: FileServiceStartOptions): Promise<FileServiceConfig> {
  return runFileServiceRequest<FileServiceConfig>(
    "start_file_service",
    { protocol, bindIp, sharedDir },
    {
      action: `file_service.${protocol}.start`,
      context: { protocol, bindIp },
      summarizePayload: () => ({ protocol, bindIp, sharedDir }),
    },
  );
}

export function stopFileService(): Promise<FileServiceConfig> {
  return runFileServiceRequest<FileServiceConfig>("stop", undefined, {
    action: "file_service.stop",
    level: "warn",
    successLevel: "info",
  });
}

export function setFileServiceBindIp(bindIp: string): Promise<FileServiceConfig> {
  return runFileServiceRequest<FileServiceConfig>(
    "set_bind_ip",
    { bindIp },
    {
      action: "file_service.bind_ip.set",
      context: { bindIp },
      summarizePayload: () => ({ bindIp }),
    },
  );
}

export function setFileServiceSharedDir(sharedDir: string): Promise<FileServiceConfig> {
  return runFileServiceRequest<FileServiceConfig>(
    "set_shared_dir",
    { sharedDir },
    {
      action: "file_service.shared_dir.set",
      summarizePayload: () => ({ sharedDir }),
    },
  );
}

export function setFileServiceCredentials(username: string): Promise<FileServiceConfig> {
  return runFileServiceRequest<FileServiceConfig>(
    "set_credentials",
    { username },
    {
      action: "file_service.credentials.set",
      summarizePayload: () => ({ username }),
    },
  );
}

export function setFileServicePassword(password: string): Promise<FileServiceConfig> {
  return runFileServiceRequest<FileServiceConfig>(
    "file_service_set_password",
    { password },
    {
      action: "file_service.password.set",
      // 口令本身不进日志，只记录是否非空。
      summarizePayload: () => ({ passwordConfigured: Boolean(password) }),
    },
  );
}
