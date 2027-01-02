import assert from "node:assert/strict";
import test from "node:test";
import { createThemeTransitionRunner } from "../src/services/themeTransition.ts";

const SWITCHING = "theme-switching";
const RADIAL = "theme-transition-running";
const FADE = "theme-fade-running";
const flushAsync = () => new Promise((resolve) => setTimeout(resolve, 0));

function makeFakeVt() {
  const ready = Promise.withResolvers<void>();
  const updateCallbackDone = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  return {
    ready: ready.promise,
    updateCallbackDone: updateCallbackDone.promise,
    finished: finished.promise,
    skipCount: 0,
    skipTransition() {
      this.skipCount += 1;
      const abort = new DOMException("aborted", "AbortError");
      ready.reject(abort);
      updateCallbackDone.reject(abort);
      finished.resolve();
    },
    settle() {
      ready.resolve();
      updateCallbackDone.resolve();
      finished.resolve();
    },
  };
}

function createHarness({ useFade = true, isMotion = true, launchMode = "ok" } = {}) {
  const classes = new Set<string>();
  const props = new Map<string, string>();
  const root = {
    offsetHeight: 100,
    classList: {
      add: (...names: string[]) => names.forEach((n) => classes.add(n)),
      remove: (...names: string[]) => names.forEach((n) => classes.delete(n)),
    },
    style: { setProperty: (k: string, v: string) => props.set(k, v) },
  };
  const launched: Array<ReturnType<typeof makeFakeVt>> = [];
  const appliedModes: string[] = [];
  let signature = "light";
  const runner = createThemeTransitionRunner({
    getRoot: () => root,
    applyTheme: () => appliedModes.push(signature),
    getSignature: () => signature,
    isMotion: () => isMotion,
    useFade: () => useFade,
    startViewTransition:
      launchMode === "null"
        ? () => null
        : (cb) => {
            const vt = makeFakeVt();
            launched.push(vt);
            cb();
            return vt;
          },
  });
  return {
    runner,
    classes,
    props,
    launched,
    appliedModes,
    setSignature: (s: string) => {
      signature = s;
    },
    triggerDark() {
      runner.setOrigin({
        currentTarget: {
          getBoundingClientRect: () => ({ left: 100, width: 100, top: 50, height: 100 }),
        },
      });
      signature = "dark";
      runner.request();
    },
  };
}

test("初始原子应用清理抑制类，相同签名不变，无动效或 View Transition 不可用时原子写入", async () => {
  const h = createHarness();
  h.runner.applyInitial();
  h.runner.request();
  assert.deepEqual([h.classes.size, h.launched.length, h.appliedModes], [0, 0, ["light"]]);

  for (const harness of [
    createHarness({ isMotion: false }),
    createHarness({ launchMode: "null" }),
  ]) {
    harness.runner.applyInitial();
    harness.setSignature("dark");
    harness.runner.request();
    await flushAsync();
    assert.deepEqual(
      [harness.launched.length, harness.appliedModes, harness.classes.size],
      [0, ["light", "dark"], 0],
    );
  }
});

test("淡入与径向过渡写入模式类/原点百分比并在结束后清理，多轮可重复运行", async (t) => {
  globalThis.innerWidth = 1000;
  globalThis.innerHeight = 500;
  t.after(() => {
    delete (globalThis as { innerWidth?: number }).innerWidth;
    delete (globalThis as { innerHeight?: number }).innerHeight;
  });
  for (const [useFade, modeClass] of [
    [true, FADE],
    [false, RADIAL],
  ] as const) {
    const h = createHarness({ useFade });
    h.runner.applyInitial();
    h.triggerDark();
    assert.ok(h.classes.has(SWITCHING) && h.classes.has(modeClass));
    assert.equal(h.classes.has(useFade ? RADIAL : FADE), false);
    if (!useFade) {
      assert.equal(h.props.get("--theme-transition-x"), "15%");
      assert.equal(h.props.get("--theme-transition-y"), "20%");
    }
    h.launched[0].settle();
    await flushAsync();
    assert.equal(h.classes.size, 0);

    h.setSignature("light");
    h.runner.request();
    assert.deepEqual([h.launched.length, h.classes.has(modeClass)], [2, true]);
    h.launched[1].settle();
    await flushAsync();
    assert.deepEqual(h.appliedModes, ["light", "dark", "light"]);
    assert.equal(h.classes.size, 0);
  }
});

test("连击合并为串行循环，skip 导致的 AbortError 拒绝不产生 unhandledrejection", async (t) => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);
  process.on("unhandledRejection", onRejection);
  t.after(() => process.off("unhandledRejection", onRejection));

  const h = createHarness({ useFade: true });
  h.runner.applyInitial();
  h.triggerDark();
  h.setSignature("light");
  h.runner.request();
  h.setSignature("auto-light");
  h.runner.request();
  assert.ok(h.launched[0].skipCount >= 1);
  await flushAsync();
  assert.equal(h.launched.length, 2);
  h.launched[1].settle();
  await flushAsync();
  await flushAsync();
  assert.deepEqual(h.appliedModes, ["light", "dark", "auto-light"]);
  assert.equal(h.classes.size, 0);
  assert.deepEqual(rejections, []);
});
