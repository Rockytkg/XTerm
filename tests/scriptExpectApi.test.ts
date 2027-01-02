import assert from "node:assert/strict";
import test from "node:test";
import { SCRIPT_RUN_STATUS, scriptRuns } from "../src/services/scripting/scriptRunner.ts";
import { withScriptSession } from "./helpers/scriptTestHarness.ts";

const DONE = SCRIPT_RUN_STATUS.DONE;
const ERROR = SCRIPT_RUN_STATUS.ERROR;

test("expect returns text, groups and before, consumes matches and handles string patterns", async () => {
  await withScriptSession(async ({ run, feed, publish, lines }) => {
    const groupsRun = run(`
      const hit = await xterm.expect(/uptime is (\\d+) days/, 2000);
      xterm.log(JSON.stringify({ text: hit.text, days: hit.groups[0], before: hit.before }));
      const literal = await xterm.expect("END", 2000);
      xterm.log(literal.text, literal.groups.length, JSON.stringify(literal.before));
    `);
    await feed(["display version\r\nSystem uptime is 25 days, 3 hoursEND"]);
    assert.equal((await groupsRun).status, DONE);
    assert.deepEqual(JSON.parse(lines[0]), {
      text: "uptime is 25 days",
      days: "25",
      before: "display version\r\nSystem ",
    });
    assert.equal(lines[1], 'END 0 ", 3 hours"');

    const consumeRun = run(`
      const first = await xterm.expect(">", 2000);
      const second = await xterm.expect(">", 2000);
      xterm.log(JSON.stringify({ first: first.before, second: second.before }));
    `);
    await new Promise((resolve) => setTimeout(resolve, 20));
    publish("SW1>");
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(scriptRuns.value[0]?.status, SCRIPT_RUN_STATUS.RUNNING);
    publish("vlan 100\r\n[SW1]>");
    assert.equal((await consumeRun).status, DONE);
    assert.deepEqual(JSON.parse(lines[2]), { first: "SW1", second: "vlan 100\r\n[SW1]" });
  });
});

test("expect and expectAny reject invalid patterns without hanging", async () => {
  await withScriptSession(async ({ run, lines }) => {
    const result = await run(`
      const messages = [];
      const fns = [() => xterm.expect(42), () => xterm.expectAny(["ok", 42]), () => xterm.expectAny([]), () => xterm.waitForAny(["ok", 42])];
      for (const fn of fns) { try { await fn(); messages.push("NO_ERROR"); } catch (e) { messages.push(e.message); } }
      xterm.log(JSON.stringify(messages));
    `);
    assert.equal(result.status, DONE, result.error);
    const messages = JSON.parse(lines[0]);
    assert.match(messages[0], /string or RegExp/);
    for (const message of messages.slice(1)) assert.match(message, /strings or RegExps/);
  });
});

test("expectAny/waitForAny pick earliest match on ties, preserve regex flags and report index", async () => {
  await withScriptSession(async ({ run, feed, lines }) => {
    const pending = run(`
      const a = await xterm.expectAny(["[SW1]", /(Error|Failed): (.*)/], 2000);
      xterm.log(JSON.stringify([a.index, a.text, a.groups[1]]));
      const b = await xterm.expectAny(["beta", "alpha", /a/], 2000);
      xterm.log(b.index, b.text);
      xterm.log((await xterm.expectAny(["device-ready", "ready"], 2000)).index);
      xterm.log(await xterm.waitForAny(["prompt>", /error:\\s*(\\w+)/i], 2000));
      xterm.log(await xterm.waitForAny(["beta", /a/], 2000));
    `);
    await feed([
      "sysname\r\nError: duplicate hostname",
      "xxbeta-alpha",
      "device-ready>",
      "ERROR: Timeout",
      "xxbeta-alpha",
    ]);
    const result = await pending;
    assert.equal(result.status, DONE, result.error);
    assert.deepEqual(lines, [
      '[1,"Error: duplicate hostname","duplicate hostname"]',
      "0 beta",
      "0",
      "ERROR: Timeout",
      "beta",
    ]);
  });
});

test("press maps named keys and backspace mode and rejects unknown keys without sending", async () => {
  await withScriptSession(async ({ run, bridge }) => {
    const result = await run(
      `await xterm.press("ctrl+c"); await xterm.press("ENTER"); await xterm.press("esc");
       await xterm.press("up"); await xterm.press("f5"); await xterm.press("ctrl-Z"); await xterm.press("backspace");`,
      { sessionInfo: { backspaceSends: "BS" } },
    );
    assert.equal(result.status, DONE, result.error);
    assert.deepEqual(bridge.sent, ["\x03", "\r", "\x1b", "\x1b[A", "\x1b[15~", "\x1a", "\x08"]);
    const unknown = await run(`await xterm.press("win+shift+s");`);
    assert.equal(unknown.status, ERROR);
    assert.match(unknown.error, /ctrl\+<letter>|named key/);
    assert.equal(bridge.sent.length, 7);
  });
});

test("session exposes non-sensitive metadata and defaults omitted fields to empty strings", async () => {
  await withScriptSession(async ({ run, lines }) => {
    await run(
      `const s = xterm.session; xterm.log([s.id, s.label, s.protocol, s.host, s.port, s.username].join("|"));`,
      { sessionInfo: { protocol: "ssh", host: "10.0.0.1", port: 22, username: "admin" } },
    );
    await run(
      `xterm.log(JSON.stringify([xterm.session.protocol, xterm.session.host, xterm.session.port, xterm.session.username]));`,
    );
    assert.ok(lines[0].endsWith("|ssh|10.0.0.1|22|admin"));
    assert.equal(lines[1], '["","","",""]');
  });
});

test("expect ring-buffer truncation never splits a surrogate or grapheme cluster", async () => {
  await withScriptSession(async ({ run, feed, lines }) => {
    const runBoundary = async (aCount: number, bCount: number, expected: string) => {
      const pending = run(
        `const hit = await xterm.expect("END", 2000); xterm.log(hit.before.length, hit.before.isWellFormed(), hit.before === ${expected});`,
      );
      await feed([`${"a".repeat(aCount)}🙂${"b".repeat(bCount)}`, "END"]);
      assert.equal((await pending).status, DONE);
    };
    await runBoundary(65536, 65535, '"b".repeat(65535)');
    assert.equal(lines[0], "65535 true true");
    await runBoundary(65537, 65534, '"🙂" + "b".repeat(65534)');
    assert.equal(lines[1], "65536 true true");
  });
});

test("expectAny retries timeouts with retryInput and reports exhaustion with custom message", async () => {
  await withScriptSession(async ({ run, bridge, lines }) => {
    bridge.onSend = (data) => {
      const retries = bridge.sent.filter((value) => value === "\r").length;
      if (data === "\r" && retries === 3) setTimeout(() => bridge.notifyOutput("SW1#"), 0);
    };
    const hit = await run(`
      const hit = await xterm.expectAny([/#/], { timeout: 10, retryDelays: [1, 2, 3], message: "retry failed" });
      xterm.log(hit.text, hit.index);
    `);
    assert.equal(hit.status, DONE, hit.error);
    assert.deepEqual([bridge.sent.filter((v) => v === "\r").length, lines[0]], [3, "# 0"]);

    const exhausted = await run(
      `await xterm.expect(/never/, { timeout: 5, retryDelays: [1, 2], message: "no prompt after retries" });`,
    );
    assert.deepEqual([exhausted.status, exhausted.error], [ERROR, "no prompt after retries"]);
    assert.equal(bridge.sent.filter((v) => v === "\r").length, 5);
  });
});

test("sendAndExpect discards stale output before sending the command", async () => {
  await withScriptSession(async ({ run, bridge, lines }) => {
    bridge.onSend = (data) => {
      if (data === "show version\r")
        setTimeout(() => bridge.notifyOutput("show version\r\nfresh#"), 0);
    };
    const pending = run(
      `await xterm.sleep(30); const hit = await xterm.sendAndExpect("show version", /#/, 1000); xterm.log(hit.before);`,
    );
    setTimeout(() => bridge.notifyOutput("stale#"), 10);
    assert.equal((await pending).status, DONE);
    assert.deepEqual(lines, ["show version\r\nfresh"]);
  });
});

test("runCommand paginates combined output and stops at maxPages", async () => {
  await withScriptSession(async ({ run, bridge, lines }) => {
    let page = 0;
    bridge.onSend = (data) => {
      if (data === "dir\r") setTimeout(() => bridge.notifyOutput("dir\r\nfirst\r\n-- More --"), 0);
      else if (data === " ") {
        page += 1;
        const tail = page >= 2 ? "SW1#" : "-- More --";
        setTimeout(() => bridge.notifyOutput(`\r\npage-${page}\r\n${tail}`), 0);
      }
    };
    const result = await run(`
      const r = await xterm.runCommand("dir", { prompt: /#/, more: /More/, timeout: 100, maxPages: 2 });
      xterm.log(JSON.stringify({ pages: r.pages, text: r.text, first: r.output.includes("first"), last: r.output.includes("page-2") }));
    `);
    assert.equal(result.status, DONE, result.error);
    assert.deepEqual(JSON.parse(lines[0]), { pages: 2, text: "#", first: true, last: true });

    bridge.sent.length = 0;
    bridge.onSend = (data) => {
      if (data === "dir\r") setTimeout(() => bridge.notifyOutput("dir\r\n-- More --"), 0);
    };
    const limited = await run(
      `await xterm.runCommand("dir", { prompt: /#/, more: /More/, timeout: 100, maxPages: 0 });`,
    );
    assert.deepEqual(
      [limited.status, limited.error, bridge.sent.includes(" ")],
      [ERROR, "dir exceeded maxPages (0)", false],
    );
  });
});
