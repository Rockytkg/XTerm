import { computed, onScopeDispose } from "vue";
import { useI18n } from "vue-i18n";
import { createResourceList } from "../services/resourceList";
import { useToasts } from "./useToasts";
import {
  exportTerminalHighlightScheme,
  importTerminalHighlightSchemes,
} from "../services/highlightSchemes";
import { createLogger } from "../utils/logger";
import { normalizeHighlightMatchType } from "../utils/terminalPanelHelpers";
import { createRuntimeId } from "../utils/runtimeIds";
import { TERMINAL_THEME_NAMES } from "../utils/terminalColors";

const logger = createLogger("frontend.terminal.highlight_schemes");

const DEFAULT_RULE_COLOR = "#fbbf24";

const highlights = createResourceList({
  resource: "highlightSchemes",
  normalize: (scheme) =>
    scheme?.id && Array.isArray(scheme.themes) && Array.isArray(scheme.rules) ? scheme : null,
  onLoadError: (error) => logger.error("load.failed", error),
  onPersistError: (error) => logger.error("save.failed", error),
});

export function useTerminalHighlightSchemes() {
  void highlights.load();
  return highlights.items;
}

export function useHighlightSchemes() {
  const { t } = useI18n();
  const items = useTerminalHighlightSchemes();
  onScopeDispose(highlights.flushPendingPersist);
  const { showToast } = useToasts();

  const schemes = computed({
    get: () => items.value,
    set: (value) => {
      items.value = value;
      highlights.schedulePersist();
    },
  });

  const terminalThemeOptions = computed(() =>
    TERMINAL_THEME_NAMES.map((value) => ({
      label: t(`settings.terminal.themes.${value}`),
      value,
    })),
  );

  function editRules(id, edit) {
    const index = schemes.value.findIndex((scheme) => scheme.id === id);
    if (index < 0) return false;
    const scheme = schemes.value[index];
    const rules = Array.isArray(scheme.rules) ? scheme.rules.slice() : [];
    if (edit(rules) === false) return false;
    const next = schemes.value.slice();
    next[index] = { ...scheme, rules };
    schemes.value = next;
    return true;
  }

  function createUniqueSchemeName() {
    const baseName = t("settings.terminal.highlightNewScheme");
    const usedNames = new Set(
      schemes.value.map((scheme) => String(scheme.name || "").trim()).filter(Boolean),
    );
    if (!usedNames.has(baseName)) return baseName;
    let index = 2;
    while (usedNames.has(`${baseName}(${index})`)) {
      index += 1;
    }
    return `${baseName}(${index})`;
  }

  function addScheme({ name, themes } = {}) {
    const id = createRuntimeId();
    const finalName = String(name || "").trim() || createUniqueSchemeName();
    updateScheme(id, { name: finalName, themes }, true);
    showToast({
      type: "success",
      title: t("notifications.highlightSchemeCreated", { name: finalName }),
    });
    return id;
  }

  async function importSchemes(droppedPath = null) {
    try {
      const imported = await importTerminalHighlightSchemes(droppedPath);
      if (!imported) return;
      items.value = [...items.value, ...imported];
      await highlights.persistNow();
      showToast({ type: "success", title: t("notifications.highlightSchemesImported") });
    } catch (error) {
      logger.error("highlight-schemes.import.failed", error);
      showToast({
        type: "error",
        title: t("notifications.highlightSchemesImportFailed"),
        message: String(error),
      });
    }
  }

  async function exportScheme(schemeId) {
    try {
      const scheme = schemes.value.find((item) => item.id === schemeId);
      if (!scheme) return;
      const savedPath = await exportTerminalHighlightScheme(scheme);
      if (!savedPath) return;
      showToast({ type: "success", title: t("notifications.highlightSchemesExported") });
    } catch (error) {
      logger.error("highlight-schemes.export.failed", error);
      showToast({
        type: "error",
        title: t("notifications.highlightSchemesExportFailed"),
        message: String(error),
      });
    }
  }

  function removeScheme(id) {
    const removed = schemes.value.find((scheme) => scheme.id === id);
    const removedName = removed && (removed.name || t("settings.terminal.highlightUntitled"));
    if (removed) schemes.value = schemes.value.filter((scheme) => scheme.id !== id);
    showToast({
      type: removedName ? "success" : "error",
      title: removedName
        ? t("notifications.highlightSchemeDeleted", { name: removedName })
        : t("notifications.highlightSchemeDeleteFailed"),
    });
  }

  function updateScheme(id, { name, themes }, create = false) {
    const index = schemes.value.findIndex((scheme) => scheme.id === id);
    if (!create && index < 0) return;
    const wanted = new Set(Array.isArray(themes) ? themes : []);
    const next = schemes.value.map((scheme, i) => {
      if (i === index) return { ...scheme, name, themes: [...wanted] };
      if (!scheme.themes?.some((theme) => wanted.has(theme))) return scheme;
      return { ...scheme, themes: scheme.themes.filter((theme) => !wanted.has(theme)) };
    });
    if (create) next.push({ id, name, themes: [...wanted], rules: [] });
    schemes.value = next;
  }

  function addRule(id) {
    editRules(id, (rules) => {
      rules.push({
        matchType: "text",
        pattern: "",
        caseSensitive: false,
        effect: "foreground",
        color: DEFAULT_RULE_COLOR,
      });
    });
  }

  function removeRule(id, ruleIndex) {
    const removed = editRules(id, (rules) => {
      if (!Number.isInteger(ruleIndex) || !rules[ruleIndex]) return false;
      rules.splice(ruleIndex, 1);
    });
    showToast({
      type: removed ? "success" : "error",
      title: t(
        removed ? "notifications.highlightRuleDeleted" : "notifications.highlightRuleDeleteFailed",
      ),
    });
  }

  function updateRule(id, ruleIndex, patch) {
    editRules(id, (rules) => {
      const rule = rules[ruleIndex];
      if (!rule || Object.keys(patch).every((key) => rule[key] === patch[key])) return false;
      rules[ruleIndex] = { ...rule, ...patch };
    });
  }

  function setRuleEffect(id, ruleIndex, effect) {
    updateRule(id, ruleIndex, { effect: effect === "background" ? "background" : "foreground" });
  }

  function setRuleMatchType(id, ruleIndex, matchType) {
    updateRule(id, ruleIndex, { matchType: matchType === "regex" ? "regex" : "text" });
  }

  function normalizeHexInput(value) {
    const color = String(value || "").trim();
    return /^#[0-9a-fA-F]{6}$/.test(color) ? color.toLowerCase() : "";
  }

  function setRuleColor(id, ruleIndex, value) {
    const color = normalizeHexInput(value);
    if (!color) return;
    updateRule(id, ruleIndex, { color });
  }

  function normalizeHighlightEffect(rule) {
    return rule?.effect === "background" ? "background" : "foreground";
  }

  function getRuleColor(rule) {
    return rule.color || DEFAULT_RULE_COLOR;
  }

  function getPatternPlaceholder(rule) {
    return t(
      normalizeHighlightMatchType(rule?.matchType) === "text"
        ? "settings.terminal.highlightTextPatternPlaceholder"
        : "settings.terminal.highlightRegexPatternPlaceholder",
    );
  }

  function getContrastText(hex) {
    const value = normalizeHexInput(hex);
    if (!value) return "#ffffff";
    const r = parseInt(value.slice(1, 3), 16);
    const g = parseInt(value.slice(3, 5), 16);
    const b = parseInt(value.slice(5, 7), 16);
    const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    return luminance > 0.6 ? "#1f2430" : "#ffffff";
  }

  function getRulePreviewText(rule) {
    const pattern = String(rule?.pattern || "").trim();
    return pattern || t("settings.terminal.highlightPreviewSample");
  }

  function getRulePreviewStyle(rule) {
    const color = getRuleColor(rule);
    if (normalizeHighlightEffect(rule) === "background") {
      return { backgroundColor: color, color: getContrastText(color), borderColor: color };
    }
    return { color };
  }

  return {
    schemes,
    writable: highlights.writable,
    loadError: highlights.loadError,
    terminalThemeOptions,
    addScheme,
    importSchemes,
    exportScheme,
    removeScheme,
    updateScheme,
    addRule,
    removeRule,
    updateRule,
    setRuleEffect,
    setRuleMatchType,
    setRuleColor,
    normalizeHighlightEffect,
    getRuleColor,
    getPatternPlaceholder,
    getRulePreviewText,
    getRulePreviewStyle,
  };
}
