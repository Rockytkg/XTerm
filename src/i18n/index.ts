import { createI18n } from "vue-i18n";
import zhCN from "./locales/zh-CN.ts";
import enUS from "./locales/en-US.ts";

const DEFAULT_LOCALE = "zh-CN";

const languageConfigs = [
  { label: "简体中文", value: "zh-CN", messages: zhCN },
  { label: "English", value: "en-US", messages: enUS },
];

export const languageOptions = languageConfigs.map(({ label, value }) => ({ label, value }));

export const i18n = createI18n({
  legacy: false,
  globalInjection: false,
  locale: DEFAULT_LOCALE,
  fallbackLocale: "en-US",
  messages: Object.fromEntries(languageConfigs.map(({ value, messages }) => [value, messages])),
});

export function resolveLocale(locale: unknown): string {
  if (typeof locale !== "string") return DEFAULT_LOCALE;
  const normalizedLocale = locale.trim().replace(/^["']|["']$/g, "");
  return languageConfigs.some((config) => config.value === normalizedLocale)
    ? normalizedLocale
    : DEFAULT_LOCALE;
}

export function commitLocale(locale: unknown): string {
  const resolved = resolveLocale(locale);
  i18n.global.locale.value = resolved;
  document.documentElement.lang = resolved;
  return resolved;
}
