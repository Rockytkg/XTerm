import { useI18n } from "vue-i18n";
import { restartApp } from "../services/appInfo.ts";
import { showToast } from "./useToasts.ts";
import { createLogger } from "../utils/logger.ts";

const logger = createLogger("frontend.settings.restart");

export function useSettingsRestart() {
  const { t } = useI18n();
  return async function restartWithFeedback() {
    try {
      await restartApp();
    } catch (error) {
      logger.error("settings.app.restart.failed", error);
      showToast({
        type: "error",
        title: t("notifications.appRestartFailed"),
        message: String(error),
      });
    }
  };
}
