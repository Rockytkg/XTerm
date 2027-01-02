import assert from "node:assert/strict";
import test from "node:test";
import {
  SCRIPT_RUN_STATUS,
  setScriptPaused,
  startScript,
  stopScript,
  scriptRuns,
} from "../src/services/scripting/scriptRunner.ts";
import {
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
import { createFakeBridge, settle, withScriptSession } from "./helpers/scriptTestHarness.ts";

test("fails fast for missing target, missing bridge, syntax errors and unknown stop ids", async () => {
  assert.equal(stopScript("no-such-run"), false);
  assert.equal(
    (await startScript({ code: "" }, { targetSessionId: "" }).finished).status,
    SCRIPT_RUN_STATUS.ERROR,
  );
  const noBridge = await startScript(
    { code: `await xterm.sendLine("x");` },
    { targetSessionId: "none" },
  ).finished;
  assert.deepEqual(
    [noBridge.status, noBridge.error],
    [SCRIPT_RUN_STATUS.ERROR, i18n.global.t("scripts.errors.targetUnavailable")],
  );
  await withScriptSession(async ({ run }) => {
    const syntax = await run("if (");
    assert.equal(syntax.status, SCRIPT_RUN_STATUS.ERROR);
    assert.match(syntax.error, /syntax|unexpected|token/i);
  });
});

test("send, sleep clamping and plain JS run through the bridge", async () => {
  await withScriptSession(async ({ run, bridge, lines }) => {
    const result = await run(`
      await xterm.send("system-view"); await xterm.sendLine("sysname SW1"); await xterm.sleep(-500);
      const empty = await xterm.read(-100);
      if (typeof crt !== "undefined") throw new Error("crt alias still exists");
      xterm.log("done", new Map([["answer", 42]]).get("answer"), JSON.stringify(empty));
    `);
    assert.equal(result.status, SCRIPT_RUN_STATUS.DONE, result.error);
    assert.deepEqual(bridge.sent, ["system-view", "sysname SW1\r"]);
    assert.deepEqual(lines, ['done 42 ""']);
  });
});

test("waitFor strips ANSI, consumes matches, supports regex and rejects timeouts with codes", async () => {
  await withScriptSession(async ({ run, feed, lines }) => {
    const pending = run(`
      xterm.log(await xterm.waitFor("[SW1]", 1000));
      xterm.log(await xterm.waitFor(/vlan\\s+\\d+/, 1000));
      await xterm.waitFor(">", 1000);
      xterm.log(await xterm.waitFor(">", 1000));
    `);
    await feed(["\x1b[1m[SW1]\x1b[0m\r\n", "vlan 100 done>", ">"]);
    const result = await pending;
    assert.equal(result.status, SCRIPT_RUN_STATUS.DONE, result.error);
    assert.deepEqual(lines, ["[SW1]", "vlan 100", ">"]);

    const timeoutResult = await run(`
      const messages = [];
      await xterm.waitFor("never-shows-up", 20).catch((e) => messages.push(e.code, e.name, e.message));
      await xterm.waitFor("never", 20, "自定义超时").catch((e) => messages.push(e.message));
      xterm.log(messages.join("|"));
    `);
    assert.equal(timeoutResult.status, SCRIPT_RUN_STATUS.DONE, timeoutResult.error);
    assert.match(
      lines[3],
      /^SCRIPT_WAIT_TIMEOUT\|ScriptWaitTimeoutError\|.*never-shows-up\|自定义超时$/,
    );
  });
});

test("unawaited promises and timer/microtask/observer errors fail the run, cleared timers release it", async () => {
  await withScriptSession(async ({ run, publish }) => {
    const forgotten = await run(`xterm.waitFor("never", 30, "forgotten wait failed");`);
    assert.deepEqual(
      [forgotten.status, forgotten.error],
      [SCRIPT_RUN_STATUS.ERROR, "forgotten wait failed"],
    );

    const cases: Array<[string, string, boolean?]> = [
      [`setTimeout(() => { throw new Error("timer exploded"); }, 5);`, "timer exploded"],
      [`queueMicrotask(() => { throw new Error("microtask exploded"); });`, "microtask exploded"],
      [
        `class R extends RegExp { reads = 0; get flags() { if (this.reads++ > 0) throw new Error("pattern inspection failed"); return super.flags; } }
         await xterm.waitFor(new R("ready"), 2000);`,
        "pattern inspection failed",
        true,
      ],
    ];
    for (const [code, error, feedReady] of cases) {
      const pending = run(code);
      if (feedReady) {
        await settle();
        assert.doesNotThrow(() => publish("ready"));
      }
      const result = await pending;
      assert.deepEqual([result.status, result.error], [SCRIPT_RUN_STATUS.ERROR, error]);
    }
    assert.equal(
      (await run(`const t = setInterval(() => clearInterval(t), 5);`)).status,
      SCRIPT_RUN_STATUS.DONE,
    );
  });

  const unregister = registerScriptBridge(
    "broken-bridge",
    Object.assign(createFakeBridge(), {
      onOutput() {
        throw new Error("bridge subscription failed");
      },
    }),
  );
  try {
    const failed = await startScript(
      { code: `console.log(1);` },
      { targetSessionId: "broken-bridge" },
    ).finished;
    assert.deepEqual(
      [failed.status, failed.error],
      [SCRIPT_RUN_STATUS.ERROR, "bridge subscription failed"],
    );
  } finally {
    unregister();
  }
});

test("stopScript rejects waits and prompts, even after run history eviction", async () => {
  await withScriptSession(async ({ start }) => {
    const pending = start(`await xterm.waitFor("never", 0);`);
    await settle();
    const { runId } = pending.run;
    scriptRuns.value = scriptRuns.value.filter((item) => item.runId !== runId);
    assert.equal(stopScript(runId), true);
    assert.equal((await pending.finished).status, SCRIPT_RUN_STATUS.STOPPED);

    const promptRun = start(`await xterm.input("Enter a value");`);
    await settle();
    assert.equal(scriptPrompt.value?.message, "Enter a value");
    assert.equal(stopScript(promptRun.run.runId), true);
    assert.deepEqual(
      [(await promptRun.finished).status, scriptPrompt.value],
      [SCRIPT_RUN_STATUS.STOPPED, null],
    );
  });
});

test("stale dialog events cannot resolve the next queued script prompt", async () => {
  const first = requestScriptPrompt({ kind: "input", runId: "prompt-a" });
  const firstId = scriptPrompt.value!.requestId;
  const second = requestScriptPrompt({ kind: "input", runId: "prompt-b" });
  assert.deepEqual([resolveScriptPrompt("first", firstId), await first], [true, "first"]);
  const secondId = scriptPrompt.value!.requestId;
  assert.notEqual(secondId, firstId);
  assert.equal(resolveScriptPrompt("stale", firstId), false);
  assert.equal(resolveScriptPrompt("second", secondId), true);
  assert.deepEqual([await second, scriptPrompt.value], ["second", null]);
});

test("getBuffer and searchBuffer scan existing lines safely", async () => {
  await withScriptSession(async ({ run, bridge, lines }) => {
    bridge.bufferText = "foo\nbar foo\nerror: second\nfoo";
    const result = await run(`
      const byRegex = xterm.searchBuffer(/foo/g);
      let invalid = ""; try { xterm.searchBuffer(42); } catch (e) { invalid = e.message; }
      xterm.log(JSON.stringify({ all: xterm.getBuffer(), byRegex, invalid }));
    `);
    assert.equal(result.status, SCRIPT_RUN_STATUS.DONE, result.error);
    const logged = JSON.parse(lines[0]);
    assert.equal(logged.all, bridge.bufferText);
    assert.deepEqual(
      logged.byRegex.matches.map((m: { line: number }) => m.line),
      [1, 2, 4],
    );
    assert.match(logged.invalid, /string or RegExp/);
  });
});

function fakeRecording(startResult = "/tmp/recording.txt") {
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

test("recording APIs honor user save dialog authorization and availability", async () => {
  await withScriptSession(async ({ run, lines }) => {
    const missing = await run(`await xterm.startRecording();`);
    assert.equal(missing.status, SCRIPT_RUN_STATUS.ERROR);
    assert.match(missing.error, new RegExp(i18n.global.t("scripts.errors.recordingUnavailable")));

    const unregisterOk = registerRecordingBridge(fakeRecording());
    const ok = await run(`
      xterm.log("started", await xterm.startRecording(), xterm.isRecording());
      xterm.log("stopped", await xterm.stopRecording(), xterm.isRecording());
    `);
    unregisterOk();
    assert.equal(ok.status, SCRIPT_RUN_STATUS.DONE, ok.error);
    assert.deepEqual(lines, [
      "started /tmp/recording.txt true",
      "stopped /tmp/recording.txt false",
    ]);

    const unregisterCancel = registerRecordingBridge(fakeRecording(""));
    const cancelled = await run(`await xterm.startRecording(); xterm.log("never");`);
    unregisterCancel();
    assert.deepEqual([cancelled.status, lines.length], [SCRIPT_RUN_STATUS.STOPPED, 2]);
  });
});

test("redetectBaudRate enforces session capabilities and bridge errors", async () => {
  const serialContext = {
    sessionInfo: { protocol: "serial", capabilities: { serialBaudDetection: true } },
  };
  await withScriptSession(async ({ run, target, lines }) => {
    const unavailable = await run(`await xterm.redetectBaudRate();`, serialContext);
    assert.equal(unavailable.status, SCRIPT_RUN_STATUS.ERROR);
    assert.match(
      unavailable.error,
      new RegExp(i18n.global.t("scripts.errors.sessionControlUnavailable")),
    );

    const calls: unknown[][] = [];
    const control = {
      fail: false,
      async redetectBaudRate(sessionId: string) {
        calls.push(["redetect", sessionId]);
        if (this.fail) throw new Error("no usable baud rate");
        return { serialPort: "COM3", baudRate: 115200, confirmed: true };
      },
    };
    const unregister = registerSessionControlBridge(control);
    try {
      const ok = await run(
        `const r = await xterm.redetectBaudRate(); xterm.log(r.serialPort, r.baudRate, r.confirmed, xterm.session.capabilities.serialBaudDetection, xterm.session.username);`,
        { sessionInfo: { ...serialContext.sessionInfo, username: "operator" } },
      );
      assert.deepEqual(
        [ok.status, lines[0]],
        [SCRIPT_RUN_STATUS.DONE, "COM3 115200 true true operator"],
      );
      control.fail = true;
      const failed = await run(`await xterm.redetectBaudRate();`, serialContext);
      assert.deepEqual(
        [failed.status, failed.error],
        [SCRIPT_RUN_STATUS.ERROR, "no usable baud rate"],
      );
      const unsupported = await run(`await xterm.redetectBaudRate();`, {
        sessionInfo: { protocol: "ssh", capabilities: {} },
      });
      assert.deepEqual(
        [unsupported.status, unsupported.error.includes("serialBaudDetection")],
        [SCRIPT_RUN_STATUS.ERROR, true],
      );
      assert.deepEqual(calls, [
        ["redetect", target],
        ["redetect", target],
      ]);
    } finally {
      unregister();
    }
  });
});

test("runs for one session execute serially, queued runs cancel and full queue rejects", async () => {
  await withScriptSession(async ({ start, bridge }) => {
    const first = start(
      `await xterm.send("first:start"); await xterm.sleep(30); await xterm.send("first:end");`,
    );
    const cancelled = start(`await xterm.send("cancelled");`);
    const third = start(`await xterm.send("third");`);
    assert.equal(cancelled.run.status, SCRIPT_RUN_STATUS.QUEUED);
    assert.equal(stopScript(cancelled.run.runId), true);
    const results = await Promise.all([first.finished, cancelled.finished, third.finished]);
    assert.deepEqual(
      results.map((r) => r.status),
      [SCRIPT_RUN_STATUS.DONE, SCRIPT_RUN_STATUS.STOPPED, SCRIPT_RUN_STATUS.DONE],
    );
    assert.deepEqual(bridge.sent, ["first:start", "first:end", "third"]);

    const running = start(`await xterm.sleep(10000);`);
    await settle(10);
    assert.equal(running.run.status, SCRIPT_RUN_STATUS.RUNNING);
    const queued = Array.from({ length: 21 }, () => start(`await xterm.sleep(10);`));
    assert.ok(queued.slice(0, 20).every((item) => item.run.status === SCRIPT_RUN_STATUS.QUEUED));
    assert.deepEqual(
      [queued[20].run.status, queued[20].run.error],
      [SCRIPT_RUN_STATUS.ERROR, i18n.global.t("scripts.errors.queueFull")],
    );
    assert.equal(stopScript(running.run.runId), true);
    for (const item of queued.slice(0, 20)) assert.equal(stopScript(item.run.runId), true);
    const settled = await Promise.all([running.finished, ...queued.map((item) => item.finished)]);
    assert.ok(settled.slice(0, 21).every((run) => run.status === SCRIPT_RUN_STATUS.STOPPED));
    assert.equal(settled[21].status, SCRIPT_RUN_STATUS.ERROR);
  });
});

test("active runs stay in history beyond the run limit", async () => {
  const scriptIds = new Set<string>();
  const unregisterBridges: Array<() => void> = [];
  const pending = [];
  try {
    for (let index = 0; index < 51; index++) {
      const sessionId = `history-session-${index}`;
      const scriptId = `history-script-${index}`;
      scriptIds.add(scriptId);
      unregisterBridges.push(registerScriptBridge(sessionId, createFakeBridge()));
      pending.push(
        startScript(
          { id: scriptId, code: `await xterm.sleep(10000);` },
          { targetSessionId: sessionId },
        ).finished,
      );
    }
    await settle(10);
    const active = scriptRuns.value.filter(
      (r) => scriptIds.has(r.scriptId) && r.status === SCRIPT_RUN_STATUS.RUNNING,
    );
    assert.equal(active.length, 51);
  } finally {
    for (const run of scriptRuns.value) {
      if (scriptIds.has(run.scriptId)) stopScript(run.runId);
    }
    await Promise.allSettled(pending);
    for (const unregister of unregisterBridges) unregister();
  }
});

test("pause preserves wait deadlines and timers and releases queue when stopped", async () => {
  await withScriptSession(async ({ start, bridge }) => {
    const first = start(`
      const timer = setInterval(() => { clearInterval(timer); xterm.send("timer"); }, 25);
      await xterm.waitFor("ready", 40);
      await xterm.send("received");
    `);
    assert.equal(setScriptPaused(first.run.runId, true), true);
    assert.equal(first.run.status, SCRIPT_RUN_STATUS.PAUSED);
    await new Promise((resolve) => setTimeout(resolve, 70));
    bridge.notifyOutput("ready");
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(bridge.sent, []);

    const second = start(`await xterm.send("next");`);
    assert.equal(setScriptPaused(second.run.runId, true), false);
    assert.equal(second.run.status, SCRIPT_RUN_STATUS.QUEUED);
    assert.equal(stopScript(first.run.runId), true);
    assert.deepEqual(
      [(await first.finished).status, (await second.finished).status],
      [SCRIPT_RUN_STATUS.STOPPED, SCRIPT_RUN_STATUS.DONE],
    );
    assert.deepEqual(bridge.sent, ["next"]);
    assert.equal(setScriptPaused(first.run.runId, true), false);
  });
});

test("paused runCommand defers automatic pagination until resumed", async () => {
  await withScriptSession(async ({ start, bridge }) => {
    const { run, finished } = start(
      `await xterm.runCommand("dir", { prompt: "ready", more: "more", timeoutMs: 500 });`,
    );
    setScriptPaused(run.runId, true);
    bridge.notifyOutput("page one more");
    await settle(5);
    assert.deepEqual(bridge.sent, ["dir\r"]);
    setScriptPaused(run.runId, false);
    await settle(5);
    assert.deepEqual(bridge.sent, ["dir\r", " "]);
    bridge.notifyOutput("page two ready");
    assert.equal((await finished).status, SCRIPT_RUN_STATUS.DONE);
  });
});
