import { createLogger } from "../utils/logger.ts";
import { createServiceRunner } from "./ipc/serviceRunner.ts";

export interface PathSettings {
  installDir: string;
  dataDir: string;
  logDir: string;
  logsDir?: string;
  [key: string]: any;
}

const pathSettingsLogger = createLogger("frontend.paths.service");

const runPathRequest = createServiceRunner({
  logger: pathSettingsLogger,
  module: "paths",
});

export function getPathSettings(): Promise<PathSettings> {
  return runPathRequest("path_settings_get", undefined, {
    action: "path_settings.get",
    level: "debug",
    successLevel: "debug",
  });
}

export function setPathSettings(settings: PathSettings): Promise<PathSettings> {
  return runPathRequest(
    "path_settings_set",
    { settings },
    {
      action: "path_settings.set",
      summarizePayload: () => ({
        dataDir: settings?.dataDir,
        logsDir: settings?.logDir ?? settings?.logsDir,
      }),
    },
  );
}

export function chooseDirectory(defaultPath = "", title = ""): Promise<string | null> {
  return runPathRequest<string | null>(
    "path_settings_choose_directory",
    {
      request: {
        defaultPath,
        title,
      },
    },
    {
      action: "path_settings.choose_directory",
      summarizePayload: () => ({
        defaultPath,
        title,
      }),
    },
  );
}
