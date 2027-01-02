import assert from "node:assert/strict";
import test from "node:test";
import {
  SCRIPT_RUN_STATUS,
  startScript,
  setScriptPaused,
  scriptRuns,
  stopScript,
} from "../src/services/scripting/scriptRunner.ts";
import { createOutputFilter } from "../src/services/scripting/scriptOutput.ts";
import {
  publishTerminalOutput,
  registerRecordingBridge,
  registerScriptBridge,
  registerSessionControlBridge,
} from "../src/services/scripting/bridges.ts";
import {
  requestScriptPrompt,
  resolveScriptPrompt,
  scriptPrompt,
} from "../src/services/scripting/scriptPromptController.ts";
import { i18n } from "../src/i18n/index.ts";
import { captureScriptConsole } from "./helpers/scriptConsoleCapture.ts";

const runScript = (...args: Parameters<typeof startScript>) => startScript(...args).finished;

const TARGET = "test-session";

// 模拟 ScriptBridgeAddon 的测试桩：记录 send 的文本，提供输出订阅。
function createFakeBridge() {
  const listeners = new Set<(data: string) => void>();
  return {
    sent: [] as string[],
    bufferText: "",
    send(data: string) {
      this.sent.push(data);
      return true;
    },
    getScreenText: () => "",
    getBufferText() {
      return this.bufferText;
    },
    getBufferLines() {
      const text = this.bufferText.replace(/\n+$/, "");
      return text ? text.split("\n") : [];
    },
    notifyOutput(data: string) {
      for (const listener of [...listeners]) listener(data);
    },
    onOutput(listener: (data: string) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

// 模拟会话记录控制器的测试桩：start 返回值决定"用户选路 / 取消"。
function createFakeRecording(startResult = "/tmp/recording.txt") {
  return {
    active: false,
    path: "",
    async start() {
      if (!startResult) return "";
      this.active = true;
      this.path = startResult;
      return this.path;
    },
    async stop() {
      this.active = false;
      const path = this.path;
      this.path = "";
      return path;
    },
    isActive() {
      return this.active;
    },
  };
}

// 模拟会话控制桥的测试桩：记录入参，redetect 返回可断言的固定结果。
function createFakeSessionControl() {
  return {
    calls: [] as unknown[][],
    redetectResult: { serialPort: "COM3", baudRate: 115200, confirmed: true },
    redetectError: null as Error | null,
    async redetectBaudRate(frontendSessionId: string) {
      this.calls.push(["redetectBaudRate", frontendSessionId]);
      if (this.redetectError) throw this.redetectError;
      return this.redetectResult;
    },
  };
}

let bridge: ReturnType<typeof createFakeBridge> = null!;
let unregister: (() => void) | null = null;
let consoleCapture: ReturnType<typeof captureScriptConsole> = null!;

function setup() {
  consoleCapture = captureScriptConsole();
  bridge = createFakeBridge();
  unregister = registerScriptBridge(TARGET, bridge);
}

function teardown() {
  // 只恢复 console 方法；保留 capture 供 teardown 之后的断言读取（与 run 对象生命周期一致）。
  consoleCapture?.restore();
  unregister?.();
  unregister = null;
  bridge = null!;
}

function testContext(overrides: Record<string, unknown> = {}) {
  return {
    targetSessionId: TARGET,
    targetLabel: "Test",
    ...overrides,
  };
}

function latestRun() {
  return scriptRuns.value[0];
}

test("createOutputFilter removes CSI/OSC/ESC sequences across chunks", () => {
  const filter = createOutputFilter();
  assert.equal(filter("\x1b[1mhello\x1b[0m world"), "hello world");
  assert.equal(filter("\x1b]0;title"), "");
  assert.equal(filter("\x07done"), "done");
  assert.equal(filter("plain"), "plain");
  assert.equal(filter(""), "");
});

test("send routes text through the script bridge (simulated user input)", async () => {
  setup();
  const run = await runScript(
    {
      id: "s0",
      name: "send-via-bridge",
      code: `await xterm.send("system-view"); await xterm.sendLine("sysname SW1");`,
    },
    testContext(),
  );
  const sent = [...bridge.sent];
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.DONE);
  assert.deepEqual(sent, ["system-view", "sysname SW1\r"]);
});

test("waitFor resolves on matching string output", async () => {
  setup();
  const runPromise = runScript(
    {
      id: "s1",
      name: "wait-string",
      code: `const matched = await xterm.waitFor("[SW1]", 2000); xterm.log("matched", matched);`,
    },
    testContext(),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  publishTerminalOutput(TARGET, "sysname sw1\r\n[SW1]");
  const run = await runPromise;
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.DONE);
  assert.equal(consoleCapture.lines[0], "matched [SW1]");
});

test("waitFor matches ansi-wrapped prompts after stripping", async () => {
  setup();
  const runPromise = runScript(
    {
      id: "s2",
      name: "wait-ansi",
      code: `await xterm.waitFor("#", 2000);`,
    },
    testContext(),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  publishTerminalOutput(TARGET, "\x1b[1mSW1#\x1b[0m");
  const run = await runPromise;
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.DONE);
});

test("waitFor consumes matched output so stale prompts do not re-match", async () => {
  setup();
  const runPromise = runScript(
    {
      id: "s3",
      name: "wait-consume",
      code: `
        await xterm.waitFor(">", 2000);
        const second = await xterm.waitFor(">", 2000);
        xterm.log("second", second);
      `,
    },
    testContext(),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  publishTerminalOutput(TARGET, "SW1>");
  await new Promise((resolve) => setTimeout(resolve, 50));
  // 第二次 waitFor 必须等到新的输出，而不是复用已消费的 ">"。
  assert.equal(latestRun().status, SCRIPT_RUN_STATUS.RUNNING);
  publishTerminalOutput(TARGET, "again>");
  const run = await runPromise;
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.DONE);
});

test("waitFor supports RegExp patterns", async () => {
  setup();
  const runPromise = runScript(
    {
      id: "s4",
      name: "wait-regex",
      code: `const m = await xterm.waitFor(/vlan\\s+\\d+/, 2000); xterm.log(m);`,
    },
    testContext(),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  publishTerminalOutput(TARGET, "create vlan 100 done");
  const run = await runPromise;
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.DONE);
  assert.equal(consoleCapture.lines[0], "vlan 100");
});

test("terminal output observer errors fail only the script run", async () => {
  setup();
  const runPromise = runScript(
    {
      id: "s4b",
      name: "output-observer-error",
      code: `
        class FragileRegExp extends RegExp {
          reads = 0;
          get flags() {
            if (this.reads++ > 0) throw new Error("pattern inspection failed");
            return super.flags;
          }
        }
        await xterm.waitFor(new FragileRegExp("ready"), 2000);
      `,
    },
    testContext(),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.doesNotThrow(() => publishTerminalOutput(TARGET, "ready"));
  const run = await runPromise;
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.ERROR);
  assert.equal(run.error, "pattern inspection failed");
});

test("waitFor timeout fails the run with an i18n default message", async () => {
  setup();
  const run = await runScript(
    {
      id: "s5",
      name: "wait-timeout",
      code: `await xterm.waitFor("never-shows-up", 50);`,
    },
    testContext(),
  );
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.ERROR);
  assert.match(run.error, /超时|timed out/i);
  assert.match(run.error, /never-shows-up/);
});

test("waitFor timeout supports a custom error message", async () => {
  setup();
  const run = await runScript(
    {
      id: "s5b",
      name: "wait-timeout-custom",
      code: `await xterm.waitFor("never", 50, "未等到登录提示符");`,
    },
    testContext(),
  );
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.ERROR);
  assert.equal(run.error, "未等到登录提示符");
});

test("caught API timeouts expose an error code and do not fail the run", async () => {
  setup();
  const run = await runScript(
    {
      id: "s5-timeout-caught",
      name: "caught-timeout",
      code: `
        const hit = await xterm.expect(/never/, 20, "catchable timeout").catch((error) => {
          xterm.log(error.name, error.code);
          return null;
        });
        xterm.log("continued", hit === null);
      `,
    },
    testContext(),
  );
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.DONE);
  assert.equal(consoleCapture.lines[0], "ScriptWaitTimeoutError SCRIPT_WAIT_TIMEOUT");
  assert.equal(consoleCapture.lines[1], "continued true");
});

test("an unawaited terminal promise remains managed and reports its rejection", async () => {
  setup();
  const run = await runScript(
    {
      id: "s5c",
      name: "forgotten-await",
      code: `xterm.waitFor("never", 30, "forgotten wait failed");`,
    },
    testContext(),
  );
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.ERROR);
  assert.equal(run.error, "forgotten wait failed");
});

test("read collects output during the window", async () => {
  setup();
  const runPromise = runScript(
    {
      id: "s6",
      name: "read-window",
      code: `const text = await xterm.read(120); xterm.log(text);`,
    },
    testContext(),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  publishTerminalOutput(TARGET, "line-one\r\n");
  publishTerminalOutput(TARGET, "line-two\r\n");
  const run = await runPromise;
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.DONE);
  assert.equal(consoleCapture.lines[0], "line-one\r\nline-two\r\n");
});

test("sleep and log complete the run", async () => {
  setup();
  const run = await runScript(
    {
      id: "s7",
      name: "sleep-log",
      code: `await xterm.sleep(10); xterm.log("done", { ok: true });`,
    },
    testContext(),
  );
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.DONE);
  assert.equal(consoleCapture.lines[0], 'done {"ok":true}');
});

test("sleep and read clamp negative durations instead of hanging forever", async () => {
  setup();
  const run = await runScript(
    {
      id: "s7d",
      name: "negative-durations",
      code: `await xterm.sleep(-500); const text = await xterm.read(-100); xterm.log("ok", JSON.stringify(text));`,
    },
    testContext(),
  );
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.DONE);
  assert.equal(consoleCapture.lines[0], 'ok ""');
});

test("standard JavaScript language and Promise features remain available", async () => {
  setup();
  const run = await runScript(
    {
      id: "s7b",
      name: "full-js",
      code: `
        class Counter { constructor(value) { this.value = value; } double() { return this.value * 2; } }
        const values = new Map([["answer", new Counter(21)]]);
        const result = await Promise.resolve(values.get("answer").double());
        console.log({ result });
      `,
    },
    testContext(),
  );
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.DONE);
  assert.equal(consoleCapture.lines[0], '{"result":42}');
});

test("crt compatibility alias is not exposed", async () => {
  setup();
  const run = await runScript(
    {
      id: "s7c",
      name: "no-crt-alias",
      code: `if (typeof crt !== "undefined") throw new Error("crt alias still exists");`,
    },
    testContext(),
  );
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.DONE);
});

test("stopScript rejects pending waits and marks the run stopped", async () => {
  setup();
  const runPromise = runScript(
    {
      id: "s8",
      name: "stop-pending",
      code: `await xterm.waitFor("never", 0);`,
    },
    testContext(),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(stopScript(latestRun().runId), true);
  const run = await runPromise;
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.STOPPED);
});

test("stopScript still stops a running script evicted from the run history", async () => {
  setup();
  const runPromise = runScript(
    {
      id: "s8c",
      name: "stop-evicted",
      code: `await xterm.waitFor("never", 0);`,
    },
    testContext(),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  const evicted = latestRun();
  // 模拟 MAX_RUN_HISTORY 截断：记录被挤出列表，但运行与停止句柄仍在。
  scriptRuns.value = scriptRuns.value.filter((item) => item.runId !== evicted.runId);
  assert.equal(stopScript(evicted.runId), true);
  const run = await runPromise;
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.STOPPED);
});

test("stopScript returns false for unknown run ids", () => {
  assert.equal(stopScript("no-such-run"), false);
});

test("stopping a script removes its active prompt and releases the promise", async () => {
  setup();
  const runPromise = runScript(
    {
      id: "s8b",
      name: "stop-prompt",
      code: `await xterm.input("Enter a value");`,
    },
    testContext(),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(scriptPrompt.value?.message, "Enter a value");
  assert.equal(stopScript(latestRun().runId), true);
  const run = await runPromise;
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.STOPPED);
  assert.equal(scriptPrompt.value, null);
});

test("stale dialog events cannot resolve the next queued script prompt", async () => {
  const first = requestScriptPrompt({ kind: "input", runId: "prompt-a" });
  const firstRequestId = scriptPrompt.value!.requestId;
  const second = requestScriptPrompt({ kind: "input", runId: "prompt-b" });

  assert.equal(resolveScriptPrompt("first", firstRequestId), true);
  assert.equal(await first, "first");
  const secondRequestId = scriptPrompt.value!.requestId;
  assert.notEqual(secondRequestId, firstRequestId);
  assert.equal(resolveScriptPrompt("stale", firstRequestId), false);
  assert.equal(scriptPrompt.value!.requestId, secondRequestId);
  assert.equal(resolveScriptPrompt("second", secondRequestId), true);
  assert.equal(await second, "second");
  assert.equal(scriptPrompt.value, null);
});

test("run fails fast when the target session has no script bridge", async () => {
  const run = await runScript(
    {
      id: "s9",
      name: "no-bridge",
      code: `await xterm.sendLine("system-view");`,
    },
    testContext(),
  );
  assert.equal(run.status, SCRIPT_RUN_STATUS.ERROR);
  assert.match(run.error, new RegExp(i18n.global.t("scripts.errors.targetUnavailable")));
});

test("syntax errors fail before script execution", async () => {
  setup();
  const run = await runScript(
    { id: "syntax-error", name: "syntax-error", code: "if (" },
    testContext(),
  );
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.ERROR);
  assert.match(run.error, /syntax|unexpected|token/i);
});

test("runScript rejects runs without a target session", async () => {
  const run = await runScript(
    { id: "s10", name: "no-target", code: "" },
    testContext({ targetSessionId: "" }),
  );
  assert.equal(run.status, SCRIPT_RUN_STATUS.ERROR);
});

test("errors thrown by asynchronous timer callbacks are captured", async () => {
  setup();
  const run = await runScript(
    {
      id: "s11",
      name: "timer-error",
      code: `setTimeout(() => { throw new Error("timer exploded"); }, 5);`,
    },
    testContext(),
  );
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.ERROR);
  assert.equal(run.error, "timer exploded");
});

test("microtask errors are captured by the script runtime", async () => {
  setup();
  const run = await runScript(
    {
      id: "s11b",
      name: "microtask-error",
      code: `queueMicrotask(() => { throw new Error("microtask exploded"); });`,
    },
    testContext(),
  );
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.ERROR);
  assert.equal(run.error, "microtask exploded");
});

test("cleared intervals release the event-driven runtime without polling", async () => {
  setup();
  const run = await runScript(
    {
      id: "s11c",
      name: "interval-cleanup",
      code: `const timer = setInterval(() => clearInterval(timer), 5);`,
    },
    testContext(),
  );
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.DONE);
});

test("runtime setup errors are returned as failed runs instead of escaping", async () => {
  const brokenBridge = createFakeBridge();
  brokenBridge.onOutput = () => {
    throw new Error("bridge subscription failed");
  };
  const unregisterBroken = registerScriptBridge(TARGET, brokenBridge);
  const run = await runScript(
    { id: "s12", name: "setup-error", code: `console.log("never runs");` },
    testContext(),
  );
  unregisterBroken();
  assert.equal(run.status, SCRIPT_RUN_STATUS.ERROR);
  assert.equal(run.error, "bridge subscription failed");
});

test("getBuffer returns the existing terminal buffer text", async () => {
  setup();
  bridge.bufferText = "line one\nline two\nline three";
  const run = await runScript(
    {
      id: "s13",
      name: "get-buffer",
      code: `xterm.log(xterm.getBuffer());`,
    },
    testContext(),
  );
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.DONE);
  assert.equal(consoleCapture.lines[0], "line one\nline two\nline three");
});

test("searchBuffer finds substring and regex matches with line numbers", async () => {
  setup();
  bridge.bufferText = "alpha\nerror: first\nbeta\nerror: second";
  const run = await runScript(
    {
      id: "s14",
      name: "search-buffer",
      code: `
        const byText = xterm.searchBuffer("error");
        xterm.log("text", byText.count, byText.matches[0].line, byText.matches[1].line);
        const byRegex = xterm.searchBuffer(/^error: second$/);
        xterm.log("regex", byRegex.count, byRegex.matches[0].text);
        const none = xterm.searchBuffer("missing");
        xterm.log("none", none.count, none.matches.length);
      `,
    },
    testContext(),
  );
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.DONE);
  assert.equal(consoleCapture.lines[0], "text 2 2 4");
  assert.equal(consoleCapture.lines[1], "regex 1 error: second");
  assert.equal(consoleCapture.lines[2], "none 0 0");
});

test("searchBuffer rejects invalid pattern types", async () => {
  setup();
  const run = await runScript(
    {
      id: "s14b",
      name: "search-buffer-invalid",
      code: `xterm.searchBuffer(42);`,
    },
    testContext(),
  );
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.ERROR);
  assert.match(run.error, /string or RegExp/);
});

test("startRecording/stopRecording drive the session recording bridge", async () => {
  setup();
  const recording = createFakeRecording();
  const unregisterRecording = registerRecordingBridge(recording);
  const run = await runScript(
    {
      id: "s15",
      name: "recording",
      code: `
        const path = await xterm.startRecording();
        xterm.log("started", path, xterm.isRecording());
        const stopped = await xterm.stopRecording();
        xterm.log("stopped", stopped, xterm.isRecording());
      `,
    },
    testContext(),
  );
  unregisterRecording();
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.DONE);
  assert.equal(consoleCapture.lines[0], "started /tmp/recording.txt true");
  assert.equal(consoleCapture.lines[1], "stopped /tmp/recording.txt false");
});

test("canceling the recording save dialog stops the script run", async () => {
  setup();
  const recording = createFakeRecording("");
  const unregisterRecording = registerRecordingBridge(recording);
  const run = await runScript(
    {
      id: "s15b",
      name: "recording-cancel",
      code: `await xterm.startRecording(); xterm.log("never reached");`,
    },
    testContext(),
  );
  unregisterRecording();
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.STOPPED);
  assert.equal(consoleCapture.lines.length, 0);
});

test("recording api fails fast when no recording controller is registered", async () => {
  setup();
  const run = await runScript(
    {
      id: "s15c",
      name: "recording-unavailable",
      code: `await xterm.startRecording();`,
    },
    testContext(),
  );
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.ERROR);
  assert.match(run.error, new RegExp(i18n.global.t("scripts.errors.recordingUnavailable")));
});

test("redetectBaudRate returns the session control bridge result", async () => {
  setup();
  const control = createFakeSessionControl();
  const unregisterControl = registerSessionControlBridge(control);
  const run = await runScript(
    {
      id: "s16",
      name: "redetect-baud",
      code: `const r = await xterm.redetectBaudRate(); xterm.log("redetect", r.serialPort, r.baudRate, r.confirmed);`,
    },
    testContext({
      sessionInfo: { protocol: "serial", capabilities: { serialBaudDetection: true } },
    }),
  );
  unregisterControl();
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.DONE);
  assert.deepEqual(control.calls, [["redetectBaudRate", TARGET]]);
  assert.equal(consoleCapture.lines[0], "redetect COM3 115200 true");
});

test("redetectBaudRate bridge failure fails the script run", async () => {
  setup();
  const control = createFakeSessionControl();
  control.redetectError = new Error("no usable baud rate");
  const unregisterControl = registerSessionControlBridge(control);
  const run = await runScript(
    {
      id: "s16b",
      name: "redetect-baud-failure",
      code: `await xterm.redetectBaudRate();`,
    },
    testContext({
      sessionInfo: { protocol: "serial", capabilities: { serialBaudDetection: true } },
    }),
  );
  unregisterControl();
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.ERROR);
  assert.equal(run.error, "no usable baud rate");
});

test("redetectBaudRate rejects sessions without the advertised capability", async () => {
  setup();
  const control = createFakeSessionControl();
  const unregisterControl = registerSessionControlBridge(control);
  const run = await runScript(
    {
      id: "s16c",
      name: "redetect-baud-unsupported",
      code: `await xterm.redetectBaudRate();`,
    },
    testContext({ sessionInfo: { protocol: "ssh", capabilities: {} } }),
  );
  unregisterControl();
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.ERROR);
  assert.match(run.error, /serialBaudDetection/);
  assert.deepEqual(control.calls, []);
});

test("session capabilities are available to scripts without exposing credentials", async () => {
  setup();
  const run = await runScript(
    {
      id: "s16e",
      name: "session-capabilities",
      code: `xterm.log(xterm.session.capabilities.serialBaudDetection, xterm.session.username);`,
    },
    testContext({
      sessionInfo: {
        protocol: "serial",
        username: "operator",
        capabilities: { serialBaudDetection: true },
      },
    }),
  );
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.DONE);
  assert.equal(consoleCapture.lines[0], "true operator");
});

test("session control api fails fast when no session control bridge is registered", async () => {
  setup();
  const run = await runScript(
    {
      id: "s16d",
      name: "session-control-unavailable",
      code: `await xterm.redetectBaudRate();`,
    },
    testContext({
      sessionInfo: { protocol: "serial", capabilities: { serialBaudDetection: true } },
    }),
  );
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.ERROR);
  assert.match(run.error, new RegExp(i18n.global.t("scripts.errors.sessionControlUnavailable")));
});

test("active runs stay in history when the run limit is exceeded", async () => {
  const unregisterBridges = [];
  const runPromises = [];
  const scriptIds = new Set();
  try {
    for (let index = 0; index < 51; index += 1) {
      const sessionId = `history-session-${index}`;
      const scriptId = `history-script-${index}`;
      scriptIds.add(scriptId);
      unregisterBridges.push(registerScriptBridge(sessionId, createFakeBridge()));
      runPromises.push(
        runScript(
          { id: scriptId, name: scriptId, code: `await xterm.sleep(10000);` },
          { targetSessionId: sessionId, targetLabel: sessionId },
        ),
      );
    }

    await new Promise((resolve) => setTimeout(resolve, 10));
    const activeRuns = scriptRuns.value.filter(
      (run) => scriptIds.has(run.scriptId) && run.status === SCRIPT_RUN_STATUS.RUNNING,
    );
    assert.equal(activeRuns.length, 51);
  } finally {
    for (const run of scriptRuns.value) {
      if (scriptIds.has(run.scriptId)) stopScript(run.runId);
    }
    await Promise.allSettled(runPromises);
    for (const unregister of unregisterBridges) unregister();
  }
});

test("searchBuffer scans lines without changing line numbering or global regex behavior", async () => {
  setup();
  bridge.bufferText = "foo\nbar foo\nfoo\n";
  const run = await runScript(
    {
      id: "buffer-search",
      name: "buffer-search",
      code: `const result = xterm.searchBuffer(/foo/g); xterm.log(result.count, result.matches.map((item) => item.line).join(","));`,
    },
    testContext(),
  );
  teardown();
  assert.equal(run.status, SCRIPT_RUN_STATUS.DONE);
  assert.equal(consoleCapture.lines[0], "3 1,2,3");
});

test("scripts for one session execute serially in request order", async () => {
  setup();
  const firstPromise = runScript(
    {
      id: "queue-first",
      name: "queue-first",
      code: `await xterm.send("first:start"); await xterm.sleep(40); await xterm.send("first:end");`,
    },
    testContext(),
  );
  const secondPromise = runScript(
    {
      id: "queue-second",
      name: "queue-second",
      code: `await xterm.send("second");`,
    },
    testContext(),
  );

  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(bridge.sent, ["first:start"]);
  assert.equal(
    scriptRuns.value.find((run) => run.scriptId === "queue-second")?.status,
    SCRIPT_RUN_STATUS.QUEUED,
    "the second script must remain queued while the first script is active",
  );

  const [first, second] = await Promise.all([firstPromise, secondPromise]);
  const sent = [...bridge.sent];
  teardown();

  assert.equal(first.status, SCRIPT_RUN_STATUS.DONE);
  assert.equal(second.status, SCRIPT_RUN_STATUS.DONE);
  assert.deepEqual(sent, ["first:start", "first:end", "second"]);
});

test("a queued script can be cancelled without affecting the running script", async () => {
  setup();
  const firstPromise = runScript(
    {
      id: "cancel-queue-first",
      name: "cancel-queue-first",
      code: `await xterm.sleep(40); await xterm.send("first");`,
    },
    testContext(),
  );
  const queuedPromise = runScript(
    {
      id: "cancel-queue-second",
      name: "cancel-queue-second",
      code: `await xterm.send("second");`,
    },
    testContext(),
  );
  const queuedRun = scriptRuns.value.find((run) => run.scriptId === "cancel-queue-second");

  assert.equal(queuedRun!.status, SCRIPT_RUN_STATUS.QUEUED);
  assert.equal(stopScript(queuedRun!.runId), true);
  const cancelled = await queuedPromise;
  const first = await firstPromise;
  const sent = [...bridge.sent];
  teardown();

  assert.equal(cancelled.status, SCRIPT_RUN_STATUS.STOPPED);
  assert.equal(first.status, SCRIPT_RUN_STATUS.DONE);
  assert.deepEqual(sent, ["first"]);
});

test("a full per-session queue rejects additional runs and remains cancellable", async () => {
  setup();
  const runPromises = [
    runScript(
      { id: "queue-cap-running", name: "queue-cap-running", code: `await xterm.sleep(10000);` },
      testContext(),
    ),
  ];
  for (let index = 0; index < 21; index += 1) {
    runPromises.push(
      runScript(
        { id: `queue-cap-${index}`, name: `queue-cap-${index}`, code: `await xterm.sleep(10);` },
        testContext(),
      ),
    );
  }

  const rejectedRun = scriptRuns.value.find((run) => run.scriptId === "queue-cap-20");
  assert.equal(rejectedRun!.status, SCRIPT_RUN_STATUS.ERROR);
  assert.equal(rejectedRun!.error, i18n.global.t("scripts.errors.queueFull"));

  for (const run of scriptRuns.value) {
    if (run.status === SCRIPT_RUN_STATUS.RUNNING || run.status === SCRIPT_RUN_STATUS.QUEUED) {
      stopScript(run.runId);
    }
  }
  const settled = await Promise.all(runPromises);
  teardown();

  assert.equal(settled[0].status, SCRIPT_RUN_STATUS.STOPPED);
  assert.ok(settled.slice(1, 21).every((run) => run.status === SCRIPT_RUN_STATUS.STOPPED));
  assert.equal(settled[21].status, SCRIPT_RUN_STATUS.ERROR);
});

test("pause preserves output and wait deadlines, including script timers", async (t) => {
  setup();
  t.after(teardown);
  const { run, finished } = startScript(
    {
      code: `
    const timer = setInterval(() => {clearInterval(timer); xterm.send("timer");}, 25);
    await xterm.waitFor("ready", 40);
    await xterm.send("received");
  `,
    },
    testContext(),
  );
  assert.equal(setScriptPaused(run.runId, true), true);
  assert.equal(run.status, SCRIPT_RUN_STATUS.PAUSED);
  await new Promise((resolve) => setTimeout(resolve, 70));
  bridge.notifyOutput("ready");
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(bridge.sent, []);
  assert.equal(setScriptPaused(run.runId, false), true);
  assert.equal((await finished).status, SCRIPT_RUN_STATUS.DONE);
  assert.deepEqual(bridge.sent, ["received", "timer"]);
  assert.equal(setScriptPaused(run.runId, true), false);
});

test("stopping a paused run releases its session queue without sending pending input", async (t) => {
  setup();
  t.after(teardown);
  const first = startScript(
    { code: 'await xterm.sleep(10); await xterm.send("old");' },
    testContext(),
  );
  setScriptPaused(first.run.runId, true);
  const second = startScript({ code: 'await xterm.send("next");' }, testContext());
  assert.equal(setScriptPaused(second.run.runId, true), false);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(second.run.status, SCRIPT_RUN_STATUS.QUEUED);
  assert.equal(stopScript(first.run.runId), true);
  assert.equal((await first.finished).status, SCRIPT_RUN_STATUS.STOPPED);
  assert.equal((await second.finished).status, SCRIPT_RUN_STATUS.DONE);
  assert.deepEqual(bridge.sent, ["next"]);
});

test("paused runCommand defers automatic pagination until resumed", async (t) => {
  setup();
  t.after(teardown);
  const { run, finished } = startScript(
    { code: 'await xterm.runCommand("dir", { prompt: "ready", more: "more", timeoutMs: 500 });' },
    testContext(),
  );
  setScriptPaused(run.runId, true);
  bridge.notifyOutput("page one more");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(bridge.sent, ["dir\r"]);
  setScriptPaused(run.runId, false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(bridge.sent, ["dir\r", " "]);
  bridge.notifyOutput("page two ready");
  assert.equal((await finished).status, SCRIPT_RUN_STATUS.DONE);
});
