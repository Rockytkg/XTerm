import assert from "node:assert/strict";
import test from "node:test";
import { createThemeTransitionRunner } from "../src/services/themeTransition.ts";

const THEME_SWITCHING_CLASS = "theme-switching";
const THEME_RADIAL_CLASS = "theme-transition-running";
const THEME_FADE_CLASS = "theme-fade-running";

function createHarness({
  useFade = true,
  isMotion = true,
  launchMode = "ok",
}: { useFade?: boolean; isMotion?: boolean; launchMode?: string } = {}) {
  const classes = new Set<string>();
  const props = new Map<string, string>();
  const root = {
    offsetHeight: 100,
    classList: {
      add: (...names: string[]) => names.forEach((n) => classes.add(n)),
      remove: (...names: string[]) => names.forEach((n) => classes.delete(n)),
    },
    style: {
      setProperty: (k: string, v: string) => props.set(k, v),
      removeProperty: (k: string) => props.delete(k),
    },
  };
  const launched: Array<ReturnType<typeof makeFakeVt>> = [];
  const appliedModes: string[] = [];
  let signature = "light";

  function makeFakeVt() {
    let resReady: () => void;
    let rejReady: (reason?: unknown) => void;
    let resUpdate: () => void;
    let rejUpdate: (reason?: unknown) => void;
    let resFinish: () => void;
    const ready = new Promise<void>((r, j) => {
      resReady = r;
      rejReady = j;
    });
    const updateCallbackDone = new Promise<void>((r, j) => {
      resUpdate = r;
      rejUpdate = j;
    });
    const finished = new Promise<void>((r) => {
      resFinish = r;
    });
    const vt = {
      ready,
      updateCallbackDone,
      finished,
      skipCount: 0,
      skipTransition() {
        this.skipCount += 1;
        rejReady(new DOMException("aborted", "AbortError"));
        rejUpdate(new DOMException("aborted", "AbortError"));
        resFinish();
      },
      settle() {
        resReady();
        resUpdate();
        resFinish();
      },
    };
    return vt;
  }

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
    root,
    classes,
    props,
    launched,
    appliedModes,
    setSignature: (s: string) => {
      signature = s;
    },
    getSignature: () => signature,
  };
}

const flushAsync = () => new Promise((resolve) => setTimeout(resolve, 0));

test("初始原子应用清理抑制类，相同签名变更不触发动画", () => {
  const h = createHarness();
  h.runner.applyInitial();
  assert.deepEqual(h.classes.size, 0);
  assert.deepEqual(h.appliedModes, ["light"]);

  h.runner.request();
  assert.equal(h.launched.length, 0);
  assert.deepEqual(h.appliedModes, ["light"]);
});

test("正常过渡使用注入的模式类并在结束后清理，根样式写入径向原点百分比", async (t) => {
  const prevW = globalThis.innerWidth;
  const prevH = globalThis.innerHeight;
  globalThis.innerWidth = 1000;
  globalThis.innerHeight = 500;
  t.after(() => {
    if (prevW === undefined) delete (globalThis as { innerWidth?: number }).innerWidth;
    else globalThis.innerWidth = prevW;
    if (prevH === undefined) delete (globalThis as { innerHeight?: number }).innerHeight;
    else globalThis.innerHeight = prevH;
  });
  const fade = createHarness({ useFade: true });
  fade.runner.applyInitial();
  fade.runner.setOrigin({
    currentTarget: {
      getBoundingClientRect: () => ({ left: 100, width: 100, top: 50, height: 100 }),
    },
  });
  fade.setSignature("dark");
  fade.runner.request();
  assert.equal(fade.classes.has(THEME_SWITCHING_CLASS), true);
  assert.equal(fade.classes.has(THEME_FADE_CLASS), true);
  assert.equal(fade.classes.has(THEME_RADIAL_CLASS), false);
  assert.deepEqual(fade.appliedModes, ["light", "dark"]);
  fade.launched[0].settle();
  await flushAsync();
  assert.equal(fade.classes.size, 0);

  const radial = createHarness({ useFade: false });
  radial.runner.applyInitial();
  radial.runner.setOrigin({
    currentTarget: {
      getBoundingClientRect: () => ({ left: 100, width: 100, top: 50, height: 100 }),
    },
  });
  radial.setSignature("dark");
  radial.runner.request();
  assert.equal(radial.classes.has(THEME_RADIAL_CLASS), true);
  assert.equal(radial.props.get("--theme-transition-x"), "15%");
  assert.equal(radial.props.get("--theme-transition-y"), "20%");
  radial.launched[0].settle();
  await flushAsync();
  assert.equal(radial.classes.size, 0);
});

test("连击合并为串行循环，skip 导致的 AbortError 拒绝不产生 unhandledrejection", async (t) => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);
  process.on("unhandledRejection", onRejection);
  t.after(() => process.off("unhandledRejection", onRejection));

  const h = createHarness({ useFade: true });
  h.runner.applyInitial();
  h.setSignature("dark");
  h.runner.request();
  assert.equal(h.launched.length, 1);

  h.setSignature("light");
  h.runner.request();
  h.setSignature("auto-light");
  h.runner.request();
  assert.equal(h.launched[0].skipCount >= 1, true);

  // 等第一组 allSettled 完成后循环自动消费最新目标启动第二轮
  await flushAsync();
  assert.equal(h.launched.length, 2);
  h.launched[1].settle();
  await flushAsync();
  await flushAsync();

  assert.deepEqual(h.appliedModes, ["light", "dark", "auto-light"]);
  assert.equal(h.classes.size, 0);
  assert.deepEqual(rejections, []);
});

test("无动效偏好或 View Transition 不可用时退化为无过渡原子写入", async () => {
  const noMotion = createHarness({ isMotion: false });
  noMotion.runner.applyInitial();
  noMotion.setSignature("dark");
  noMotion.runner.request();
  await flushAsync();
  assert.equal(noMotion.launched.length, 0);
  assert.deepEqual(noMotion.appliedModes, ["light", "dark"]);
  assert.equal(noMotion.classes.size, 0);

  const noSvt = createHarness({ launchMode: "null" });
  noSvt.runner.applyInitial();
  noSvt.setSignature("dark");
  noSvt.runner.request();
  await flushAsync();
  assert.deepEqual(noSvt.appliedModes, ["light", "dark"]);
  assert.equal(noSvt.classes.size, 0);
});

test("同一执行器连续多轮独立过渡均能启动并正常收尾", async () => {
  const h = createHarness({ useFade: true });
  h.runner.applyInitial();
  h.setSignature("dark");
  h.runner.request();
  h.launched[0].settle();
  await flushAsync();
  assert.equal(h.classes.size, 0);

  h.setSignature("light");
  h.runner.request();
  assert.equal(h.launched.length, 2);
  assert.equal(h.classes.has(THEME_FADE_CLASS), true);
  h.launched[1].settle();
  await flushAsync();
  assert.equal(h.classes.size, 0);
  assert.deepEqual(h.appliedModes, ["light", "dark", "light"]);
});
