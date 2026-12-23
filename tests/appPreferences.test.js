import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { nextTick } from "vue";
import { i18n, languageOptions } from "../src/i18n/index.js";

register("./helpers/mockIpcCoreLoader.mjs", import.meta.url);
const { ipcCoreState, resolveNext, invokeIpc } = await import("./helpers/mockIpcCore.mjs");
const { initializePreferences, preferences, useAppPreferences } =
  await import("../src/composables/useAppPreferences.js");

test("language options have matching keys and interpolation parameters", () => {
  function signature(messages) {
    return Object.fromEntries(
      Object.entries(messages).map(([key, value]) => [
        key,
        typeof value === "string" ? [...new Set(value.match(/\{\w+\}/g))].sort() : signature(value),
      ]),
    );
  }
  const [first, ...others] = languageOptions.map(({ value }) =>
    signature(i18n.global.getLocaleMessage(value)),
  );
  for (const other of others) assert.deepEqual(other, first);
});

test("preferences hydrate once, coalesce locale edits and reset after pending writes", async () => {
  const root = { dataset: {}, style: { removeProperty() {}, setProperty() {} } };
  globalThis.document = { documentElement: root };
  let save;
  globalThis.window = {
    __TAURI_INTERNALS__: { invoke: invokeIpc },
    setTimeout(callback) {
      save = callback;
      return 1;
    },
    clearTimeout() {
      save = null;
    },
  };
  const ready = initializePreferences();
  assert.equal(initializePreferences(), ready);
  resolveNext("preferences_get", { locale: '"en-US"', theme: "light" });
  await ready;
  assert.equal(root.lang, "en-US");
  assert.equal(preferences.locale, "en-US");
  assert.equal(ipcCoreState.calls.length, 1);
  preferences.locale = "zh-CN";
  preferences.locale = "en-US";
  preferences.locale = "invalid";
  await nextTick();
  assert.equal(root.lang, "zh-CN");
  assert.equal(i18n.global.locale.value, "zh-CN");
  assert.equal(preferences.locale, "zh-CN");
  save();
  await Promise.resolve();
  assert.deepEqual(ipcCoreState.calls.at(-1).payload, { key: "locale", value: "zh-CN" });
  const { resetPreferences } = useAppPreferences();
  const reset = resetPreferences();
  assert.equal(resetPreferences(), reset);
  assert.equal(ipcCoreState.calls.length, 2);
  resolveNext("setting_set");
  await new Promise((resolve) => setImmediate(resolve));
  resolveNext("preferences_reset", { locale: "en-US", theme: "dark" });
  await reset;
  await nextTick();
  assert.equal(root.lang, "en-US");
  assert.equal(root.dataset.theme, "dark");
  assert.equal(save, null);
  assert.equal(ipcCoreState.calls.length, 3);
});
