import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { nextTick } from "vue";
import { i18n, languageOptions } from "../src/i18n/index.ts";

register("./helpers/mockIpcCoreLoader.ts", import.meta.url);
const { ipcCoreState, resolveNext, invokeIpc } = await import("./helpers/mockIpcCore.ts");
const { initializePreferences, preferences, useAppPreferences } =
  await import("../src/composables/useAppPreferences.ts");

test("language options have matching keys and interpolation parameters", () => {
  function signature(messages: Record<string, any>): Record<string, any> {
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
  const classes = new Set<string>();
  const root: {
    lang: string;
    dataset: Record<string, string | undefined>;
    style: { removeProperty(): void; setProperty(): void; [key: string]: any };
    classList: { add(...names: string[]): void; remove(...names: string[]): void };
  } = {
    lang: "",
    dataset: {},
    style: { removeProperty() {}, setProperty() {} },
    classList: {
      add: (...names: string[]) => names.forEach((n) => classes.add(n)),
      remove: (...names: string[]) => names.forEach((n) => classes.delete(n)),
    },
  };
  globalThis.document = { documentElement: root } as unknown as Document;
  let save: (() => void) | null = null;
  globalThis.window = {
    __TAURI_INTERNALS__: { invoke: invokeIpc },
    setTimeout(callback: () => void) {
      save = callback;
      return 1;
    },
    clearTimeout() {
      save = null;
    },
  } as unknown as Window & typeof globalThis;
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
  (save as (() => void) | null)?.();
  await Promise.resolve();
  assert.deepEqual(ipcCoreState.calls.at(-1)?.payload, { key: "locale", value: "zh-CN" });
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
  assert.equal(classes.has("theme-switching"), false);
  assert.equal(save, null);
  assert.equal(ipcCoreState.calls.length, 3);

  // View Transition 分支：回调前保持旧 DOM 主题，回调内原子换肤，动画结束后清理类
  let runCallback: (() => unknown) | undefined;
  let finishTransition: (() => void) | undefined;
  const finished = new Promise<void>((resolve) => {
    finishTransition = resolve;
  });
  document.startViewTransition = ((cb: () => unknown) => {
    runCallback = cb;
    return { finished };
  }) as unknown as typeof document.startViewTransition;
  preferences.theme = "light";
  assert.equal(root.dataset.theme, "dark");
  assert.equal(typeof runCallback, "function");
  assert.equal(classes.has("theme-transition-running"), true);
  await runCallback?.();
  assert.equal(root.dataset.theme, "light");
  assert.equal(classes.has("theme-switching"), true);
  finishTransition?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(classes.size, 0);
  assert.equal(root.style["--theme-transition-x"], undefined);
  delete (document as { startViewTransition?: Document["startViewTransition"] })
    .startViewTransition;
});
