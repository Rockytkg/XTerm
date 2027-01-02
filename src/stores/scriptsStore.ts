import { onScopeDispose, ref } from "vue";
import type { Ref } from "vue";
import { defineStore } from "pinia";
import { createLogger } from "../utils/logger.ts";
import { createRuntimeId } from "../utils/runtimeIds.ts";
import { getSetting, setPreference } from "../services/preferences.ts";
import { createResourceList } from "../services/resourceList.ts";
import { fetchScriptText } from "../services/scripting/scriptFileLoader.ts";
import { DEFAULT_SCRIPT_BODY } from "../services/scripting/scriptTemplate.ts";
import {
  buildScriptHeader,
  compareScriptVersions,
  parseScriptMetadata,
} from "../services/scripting/scriptMetadata.ts";

const scriptsLogger = createLogger("frontend.scripting.store");

const AUTHOR_PROFILE_SETTING_KEY = "scriptAuthorProfile";
const UPDATE_INTERVAL_SETTING_KEY = "scriptUpdateIntervalHours";
const DEFAULT_UPDATE_INTERVAL_HOURS = 24;

export type ScriptItem = {
  id: string;
  code: string;
  name: string;
  author: string;
  homepage: string;
  description: string;
  version: string;
  updateUrl: string;
  updateAvailableVersion: string;
  createdAt: number;
  updatedAt: number;
};

export type ScriptMetadataDraft = {
  name?: string;
  author?: string;
  homepage?: string;
  description?: string;
  version?: string;
  updateUrl?: string;
};

type RawScriptInput = {
  id?: unknown;
  name?: unknown;
  code?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  updateAvailableVersion?: unknown;
};

function normalizeScript(raw: RawScriptInput | null | undefined): ScriptItem | null {
  if (!raw || typeof raw !== "object") return null;
  const code = typeof raw.code === "string" ? raw.code : "";
  const header = parseScriptMetadata(code);
  const name = (header.name || String(raw.name || "")).trim();
  if (!name && !code.trim()) return null;
  return {
    id: String(raw.id || createRuntimeId()),
    code,
    ...header,
    name,
    updateAvailableVersion: header.updateUrl ? String(raw.updateAvailableVersion || "") : "",
    createdAt: Number(raw.createdAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || Date.now(),
  };
}

type ScriptUpdateCheckResult =
  | { status: "no-url" }
  | { status: "no-version" }
  | { status: "stale" }
  | { status: "available"; version: string }
  | { status: "latest" }
  | { status: "error"; error: string };

export const useScriptsStore = defineStore("scripts", () => {
  const scriptsPersistence = createResourceList({
    resource: "scripts",
    normalize: normalizeScript,
    onLoadError: (error: unknown) => scriptsLogger.warn("failed to load user scripts:", error),
    onPersistError: (error: unknown) =>
      scriptsLogger.warn("failed to persist user scripts:", error),
    afterLoad: () => Promise.all([loadAuthorProfile(), loadUpdateInterval()]),
    // 仅首次加载后静默检查一轮，不阻塞界面；此后改间隔只重排定时器。
    onLoaded: () => scheduleUpdateChecks({ immediate: true }),
  });
  const scripts = scriptsPersistence.items as Ref<ScriptItem[]>;
  const loaded = scriptsPersistence.loaded as Ref<boolean>;
  const authorProfile = ref({ author: "", homepage: "" });
  const updateIntervalHours = ref(DEFAULT_UPDATE_INTERVAL_HOURS);
  const updateChecking = ref(false);
  let updateTimer: ReturnType<typeof setInterval> | null = null;
  let updateCheckPromise: Promise<{
    checked: number;
    available: number;
    errors: number;
  }> | null = null;

  async function loadAuthorProfile(): Promise<void> {
    try {
      const raw = await getSetting(AUTHOR_PROFILE_SETTING_KEY);
      if (raw) {
        const parsed = JSON.parse(String(raw));
        authorProfile.value = {
          author: String(parsed?.author || ""),
          homepage: String(parsed?.homepage || ""),
        };
      }
    } catch (error) {
      scriptsLogger.warn("failed to load script author profile:", error);
    }
  }

  function saveAuthorProfile(profile: { author?: string; homepage?: string } = {}) {
    authorProfile.value = {
      author: String(profile?.author || ""),
      homepage: String(profile?.homepage || ""),
    };
    return setPreference(AUTHOR_PROFILE_SETTING_KEY, JSON.stringify(authorProfile.value)).catch(
      (error: unknown) => scriptsLogger.warn("failed to save script author profile:", error),
    );
  }

  async function loadUpdateInterval(): Promise<void> {
    try {
      const raw = await getSetting(UPDATE_INTERVAL_SETTING_KEY);
      if (raw !== null && raw !== undefined && raw !== "") {
        const hours = Number(raw);
        if (Number.isFinite(hours) && hours >= 0) updateIntervalHours.value = hours;
      }
    } catch (error) {
      scriptsLogger.warn("failed to load script update interval:", error);
    }
  }

  function setUpdateInterval(hours: unknown) {
    const next = Number(hours);
    updateIntervalHours.value = Number.isFinite(next) && next >= 0 ? next : 0;
    scheduleUpdateChecks();
    return setPreference(UPDATE_INTERVAL_SETTING_KEY, String(updateIntervalHours.value)).catch(
      (error: unknown) => scriptsLogger.warn("failed to save script update interval:", error),
    );
  }

  function scheduleUpdateChecks({ immediate = false }: { immediate?: boolean } = {}) {
    if (updateTimer) {
      clearInterval(updateTimer);
      updateTimer = null;
    }
    if (updateIntervalHours.value <= 0) return;
    updateTimer = setInterval(
      () => void checkAllUpdates(),
      updateIntervalHours.value * 3600 * 1000,
    );
    if (immediate) void checkAllUpdates();
  }

  onScopeDispose(() => {
    if (updateTimer) {
      clearInterval(updateTimer);
      updateTimer = null;
    }
    scriptsPersistence.flushPendingPersist();
  });

  function replaceScript(
    id: string,
    updater: (script: ScriptItem) => Partial<ScriptItem>,
  ): ScriptItem | null {
    const index = scripts.value.findIndex((script) => script.id === id);
    if (index < 0) return null;
    const current = scripts.value[index];
    const next = normalizeScript({
      ...updater(current),
      id,
      updatedAt: Date.now(),
    });
    if (!next) return null;
    scripts.value[index] = next;
    scriptsPersistence.schedulePersist();
    return next;
  }

  function patchScriptState(id: string, patch: Partial<ScriptItem>): ScriptItem | null {
    const index = scripts.value.findIndex((script) => script.id === id);
    if (index < 0) return null;
    const next = { ...scripts.value[index], ...patch };
    scripts.value[index] = next;
    scriptsPersistence.schedulePersist();
    return next;
  }

  function insertScript(code: string, name = ""): ScriptItem | null {
    const script = normalizeScript({ code, name });
    if (!script) return null;
    scripts.value = [script, ...scripts.value];
    scriptsPersistence.schedulePersist();
    return script;
  }

  function createScript(metadata: ScriptMetadataDraft = {}) {
    return insertScript(`${buildScriptHeader(metadata)}\n\n${DEFAULT_SCRIPT_BODY}`);
  }

  function importScript(fileName: string, code: string) {
    return insertScript(code, String(fileName || "").replace(/\.js$/i, ""));
  }

  function updateScript(id: string, patch: Partial<ScriptItem>) {
    return replaceScript(id, (script) => ({
      id,
      name: script.name,
      createdAt: script.createdAt,
      ...patch,
    }));
  }

  function removeScript(id: string) {
    scripts.value = scripts.value.filter((script) => script.id !== id);
    scriptsPersistence.schedulePersist();
  }

  function getScript(id: string): ScriptItem | null {
    return scripts.value.find((script) => script.id === id) || null;
  }

  // 油猴式更新检测：拉 @updateURL 的内容，比较 @version。
  async function checkScriptUpdate(
    script: ScriptItem | null | undefined,
  ): Promise<ScriptUpdateCheckResult> {
    if (!script?.updateUrl) return { status: "no-url" };
    try {
      const remoteCode = (await fetchScriptText(script.updateUrl)) as string;
      const remote = parseScriptMetadata(remoteCode);
      if (!remote.version) return { status: "no-version" };
      const current = getScript(script.id);
      if (!current || current.updateUrl !== script.updateUrl) return { status: "stale" };
      if (compareScriptVersions(remote.version, current.version) > 0) {
        if (current.updateAvailableVersion !== remote.version) {
          patchScriptState(current.id, { updateAvailableVersion: remote.version });
        }
        return { status: "available", version: remote.version };
      }
      if (current.updateAvailableVersion) {
        patchScriptState(current.id, { updateAvailableVersion: "" });
      }
      return { status: "latest" };
    } catch (error) {
      scriptsLogger.warn("script update check failed:", error);
      return { status: "error", error: String(error) };
    }
  }

  function checkAllUpdates() {
    if (updateCheckPromise) return updateCheckPromise;
    updateChecking.value = true;
    updateCheckPromise = (async () => {
      const targets = scripts.value.filter((script) => script.updateUrl);
      const results = await Promise.all(targets.map((script) => checkScriptUpdate(script)));
      return {
        checked: targets.length,
        available: results.filter((result) => result.status === "available").length,
        errors: results.filter((result) => result.status === "error").length,
      };
    })().finally(() => {
      updateChecking.value = false;
      updateCheckPromise = null;
    });
    return updateCheckPromise;
  }

  // 应用更新：重新拉取远程代码并整体替换（createdAt 保留，头块版本随代码更新）。
  async function applyScriptUpdate(id: string) {
    const script = getScript(id);
    if (!script?.updateUrl) throw new Error("script has no update url");
    const updateUrl = script.updateUrl;
    const remoteCode = (await fetchScriptText(updateUrl)) as string;
    const current = getScript(id);
    if (!current || current.updateUrl !== updateUrl || current.code !== script.code) {
      throw new Error("script changed while the update was downloading");
    }
    const remote = parseScriptMetadata(remoteCode);
    if (!remote.version || compareScriptVersions(remote.version, current.version) <= 0) {
      throw new Error("downloaded script has no newer version");
    }
    return replaceScript(id, (latest) => ({
      ...latest,
      code: remoteCode,
      updateAvailableVersion: "",
    }));
  }

  return {
    applyScriptUpdate,
    authorProfile,
    checkAllUpdates,
    createScript,
    getScript,
    importScript,
    loadScripts: scriptsPersistence.load,
    loaded,
    loadError: scriptsPersistence.loadError,
    writable: scriptsPersistence.writable,
    persistNow: scriptsPersistence.persistNow,
    removeScript,
    saveAuthorProfile,
    scripts,
    setUpdateInterval,
    updateChecking,
    updateIntervalHours,
    updateScript,
  };
});
