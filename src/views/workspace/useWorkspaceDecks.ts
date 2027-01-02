import type { Ref } from "vue";
import { computed } from "vue";
import { useRoute } from "vue-router";
import { useTerminalHighlightSchemes } from "../../composables/useHighlightSchemes.ts";
import type { ProjectedSession } from "../../stores/connectionTypes.ts";
import { connectionCan } from "../../utils/connectionCapabilities.ts";
import type { HighlightRuleInput } from "../../utils/terminal/highlightRules.ts";

export interface TerminalHighlightScheme {
  id?: string;
  name?: string;
  themes?: string[];
  rules?: HighlightRuleInput[];
}

export interface TerminalPanelOptionValues {
  terminalFontSize: number;
  terminalFontFamily: string;
  terminalLineHeight: number;
  terminalScrollback: number;
  terminalCursorBlink: boolean;
  terminalCursorStyle: string;
  terminalCursorInactiveStyle: string;
  terminalCursorWidth: number;
  terminalScrollSensitivity: number;
  terminalFastScrollSensitivity: number;
  terminalSmoothScrollDuration: number;
  terminalAltClickMovesCursor: boolean;
  terminalRightClickSelectsWord: boolean;
  terminalScrollOnUserInput: boolean;
  terminalScrollOnEraseInDisplay: boolean;
  terminalDrawBoldTextInBrightColors: boolean;
  terminalMinimumContrastRatio: number;
  terminalCustomGlyphs: boolean;
  terminalRescaleOverlappingGlyphs: boolean;
  terminalMacOptionIsMeta: boolean;
  terminalMacOptionClickForcesSelection: boolean;
  terminalTheme: string;
  terminalWebgl: boolean;
  terminalTrzsz: boolean;
  transferDragUpload: boolean;
  transferDirectoryUpload: boolean;
  transferMaxChunkSize: number;
  transferDragInitTimeout: number;
  terminalSearchShortcut: string;
  terminalHighlightSchemes: TerminalHighlightScheme[];
}

export interface UseWorkspaceDecksOptions {
  activeConnectionInfo: Readonly<Ref<ProjectedSession | null>>;
  activeTab: Readonly<Ref<string>>;
  isDark: Readonly<Ref<boolean>>;
  preferences: Readonly<Ref<Record<string, any>>>;
}

export function useWorkspaceDecks({
  activeConnectionInfo,
  activeTab,
  isDark,
  preferences,
}: UseWorkspaceDecksOptions) {
  const schemes = useTerminalHighlightSchemes();
  const activeConnectionId = computed(() => activeConnectionInfo.value?.id || "");
  // KeepAlive 缓存期间也会创建新面板，必须等路由返回工作区后才激活。
  const route = useRoute();
  const foregroundSessionId = computed(() =>
    route.name === "workspace" && activeTab.value === "shell" ? activeConnectionId.value : "",
  );

  const resolvedTerminalTheme = computed(() => {
    if (!preferences.value.terminalThemeFollowApp) return preferences.value.terminalTheme;
    return isDark.value
      ? preferences.value.terminalThemeDark
      : preferences.value.terminalThemeLight;
  });

  const terminalOptions = computed<TerminalPanelOptionValues>(() => ({
    terminalFontSize: preferences.value.terminalFontSize,
    terminalFontFamily: preferences.value.terminalFontFamily,
    terminalLineHeight: preferences.value.terminalLineHeight,
    terminalScrollback: preferences.value.terminalScrollback,
    terminalCursorBlink: preferences.value.terminalCursorBlink,
    terminalCursorStyle: preferences.value.terminalCursorStyle,
    terminalCursorInactiveStyle: preferences.value.terminalCursorInactiveStyle,
    terminalCursorWidth: preferences.value.terminalCursorWidth,
    terminalScrollSensitivity: preferences.value.terminalScrollSensitivity,
    terminalFastScrollSensitivity: preferences.value.terminalFastScrollSensitivity,
    terminalSmoothScrollDuration: preferences.value.terminalSmoothScrollDuration,
    terminalAltClickMovesCursor: preferences.value.terminalAltClickMovesCursor,
    terminalRightClickSelectsWord: preferences.value.terminalRightClickSelectsWord,
    terminalScrollOnUserInput: preferences.value.terminalScrollOnUserInput,
    terminalScrollOnEraseInDisplay: preferences.value.terminalScrollOnEraseInDisplay,
    terminalDrawBoldTextInBrightColors: preferences.value.terminalDrawBoldTextInBrightColors,
    terminalMinimumContrastRatio: preferences.value.terminalMinimumContrastRatio,
    terminalCustomGlyphs: preferences.value.terminalCustomGlyphs,
    terminalRescaleOverlappingGlyphs: preferences.value.terminalRescaleOverlappingGlyphs,
    terminalMacOptionIsMeta: preferences.value.terminalMacOptionIsMeta,
    terminalMacOptionClickForcesSelection: preferences.value.terminalMacOptionClickForcesSelection,
    terminalTheme: resolvedTerminalTheme.value,
    terminalWebgl: preferences.value.terminalWebgl,
    terminalTrzsz: preferences.value.terminalTrzsz,
    transferDragUpload: preferences.value.transferDragUpload,
    transferDirectoryUpload: preferences.value.transferDirectoryUpload,
    transferMaxChunkSize: preferences.value.transferMaxChunkSize,
    transferDragInitTimeout: preferences.value.transferDragInitTimeout,
    terminalSearchShortcut: preferences.value.terminalSearchShortcut,
    terminalHighlightSchemes: schemes.value,
  }));

  const sftpConnection = computed(() => {
    const session = activeConnectionInfo.value;
    if (!session || activeTab.value !== "sftp" || !connectionCan(session, "sftp")) return null;
    return { ...session, id: session.connectionId };
  });

  return {
    activeConnectionId,
    sftpConnection,
    foregroundSessionId,
    terminalOptions,
  };
}
