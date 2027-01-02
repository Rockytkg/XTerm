import { createLogger } from "../utils/logger.ts";
import { createServiceRunner } from "./ipc/serviceRunner.ts";

const preferencesLogger = createLogger("frontend.preferences.service");

const runPreferenceRequest = createServiceRunner({
  logger: preferencesLogger,
  module: "preferences",
});

export function getPreferences(): Promise<Record<string, any>> {
  return runPreferenceRequest("preferences_get", undefined, {
    action: "preferences.get",
    level: "debug",
    successLevel: "debug",
  });
}

export function getSetting(key: string): Promise<any> {
  return runPreferenceRequest(
    "setting_get",
    { key },
    {
      action: "preferences.setting_get",
      level: "debug",
      successLevel: "debug",
      context: { settingKey: key },
    },
  );
}

export function setPreference(key: string, value: unknown): Promise<unknown> {
  return runPreferenceRequest(
    "setting_set",
    { key, value },
    {
      action: "preferences.setting_set",
      context: { settingKey: key },
      summarizePayload: () => ({
        key,
        value,
      }),
    },
  );
}

export function resetPreferencesStore(): Promise<unknown> {
  return runPreferenceRequest("preferences_reset", undefined, {
    action: "preferences.reset",
    level: "warn",
    successLevel: "info",
  });
}

export function migrateData(): Promise<unknown> {
  return runPreferenceRequest("migrate_data", undefined, {
    action: "preferences.migrate",
  });
}
