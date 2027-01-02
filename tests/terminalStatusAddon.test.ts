import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";

import unicode11Package from "@xterm/addon-unicode11";
import xtermPackage from "@xterm/xterm";
import type { Terminal as XTermTerminal } from "@xterm/xterm";

import { remainingTerminalText } from "../src/utils/terminalOutputPayload.ts";
import { TerminalStatusAddon } from "../src/utils/terminal/addons/status/TerminalStatusAddon.ts";
import type { TerminalStatusAddonOptions } from "../src/utils/terminal/addons/status/TerminalStatusAddon.ts";

const { Unicode11Addon } = unicode11Package;
const { Terminal } = xtermPackage;

const ERASE_TWO = `\r${"\x1b[1A\x1b[2K".repeat(2)}`;
const PALETTE = { boot: "#000002", error: "#000001", hint: "#000003", success: "#000004" };

function visibleLines(terminal: XTermTerminal) {
  return Array.from({ length: terminal.buffer.active.length }, (_, index) =>
    terminal.buffer.active.getLine(index)?.translateToString(true),
  ).filter(Boolean);
}

function createRealStatusAddon(
  t: TestContext,
  {
    cols = 12,
    host = "example.com",
    protocol = "ssh",
  }: { cols?: number; host?: string; protocol?: string } = {},
) {
  const terminal = new Terminal({ allowProposedApi: true, cols, rows: 16 });
  terminal.loadAddon(new Unicode11Addon());
  terminal.unicode.activeVersion = "11";
  const translations: Record<string, string> = {
    "terminal.connectionConnected": "Connected",
    "terminal.connectionConnectingSsh": "Connecting",
    "terminal.connectionFailed": "Failed",
  };
  const pendingWrites: Promise<unknown>[] = [];
  const flush = () => Promise.all(pendingWrites);
  const addon = new TerminalStatusAddon({
    getConnection: () => ({ host, port: 22, protocol }),
    getDetectedBaudRate: () => 0,
    getFailureDetail: () => "connection refused",
    getFailureLabel: () => "Network error",
    getPalette: () => PALETTE,
    getStatusDetail: () => "closed",
    queueWrite: (data) =>
      void pendingWrites.push(new Promise<void>((resolve) => terminal.write(data, resolve))),
    t: (key: string) => translations[key] || key,
  });
  addon.activate(terminal);
  t.after(async () => {
    await flush();
    addon.dispose();
    terminal.dispose();
  });
  return {
    terminal,
    translations,
    release: async () => {
      addon.release();
      await flush();
    },
    lines: () => visibleLines(terminal),
    write: async (status: string, detail?: string) => {
      addon.write(status, detail);
      await flush();
    },
  };
}

function createStatusAddon(
  t: TestContext,
  overrides: Partial<TerminalStatusAddonOptions> & { cursorX?: number } = {},
) {
  const { cursorX = 0, ...optionOverrides } = overrides;
  const writes: string[] = [];
  const addon = new TerminalStatusAddon({
    getConnection: () => ({ host: "example.com", port: 22, protocol: "ssh" }),
    getDetectedBaudRate: () => 0,
    getFailureDetail: () => "connection refused",
    getFailureLabel: () => "Network error",
    getPalette: () => PALETTE,
    getStatusDetail: () => "closed",
    queueWrite: (data) => void writes.push(data),
    t: (key: string) => key,
    ...optionOverrides,
  });
  addon.activate({ buffer: { active: { cursorX } } } as unknown as XTermTerminal);
  t.after(() => addon.dispose());
  return { addon, writes };
}

test("失败横幅先换行；connecting 被 connected/failed 整段擦除；进度 release 后可重绘；失败未变重放幂等", (t) => {
  for (const cursorX of [0, 5]) {
    const { addon, writes } = createStatusAddon(t, { cursorX });
    addon.write("failed", "connection refused");
    assert.ok(writes.length === 1 && writes[0].startsWith("\r\n"));
  }
  for (const [next, expected] of [
    ["connected", "terminal.connectionConnected"],
    ["failed", "terminal.connectionFailed"],
  ] as const) {
    const { addon, writes } = createStatusAddon(t);
    addon.write("connecting");
    addon.write(next, "connection refused");
    assert.equal(writes.length, 2);
    assert.ok(writes[1].startsWith(ERASE_TWO) && writes[1].includes(expected));
    assert.equal(writes[1].includes("example.com"), false);
  }
  const progress = createStatusAddon(t);
  progress.addon.write("connecting");
  progress.addon.release();
  assert.equal(progress.writes[1], ERASE_TWO);
  progress.addon.write("connecting");
  assert.equal(progress.writes.length, 3);
  const failure = createStatusAddon(t);
  failure.addon.write("failed", "connection refused");
  failure.addon.write("failed", "connection refused");
  assert.equal(failure.writes.length, 1);
});

test("lifecycle 横幅 release 后同状态重放（含 locale 切换）幂等忽略，不吞后续进度或不同状态", (t) => {
  const translations: Record<string, string> = { "terminal.connectionConnected": "Connected" };
  const first = createStatusAddon(t, { t: (key) => translations[key] || key });
  first.addon.write("connected");
  first.addon.release();
  translations["terminal.connectionConnected"] = "已连接";
  first.addon.write("connected");
  assert.equal(first.writes.length, 1);
  first.addon.write("connecting");
  assert.equal(first.writes.length, 2);
  const second = createStatusAddon(t);
  second.addon.write("connected");
  second.addon.release();
  second.addon.write("closed", "bye");
  assert.ok(second.writes.length === 2 && second.writes[1].includes("terminal.connectionClosed"));
});

test("串口自动波特率检测值、动态 failureLabel 替换失败块、本地化标签与原始详情分行", (t) => {
  const serial = createStatusAddon(t, {
    getConnection: () => ({ protocol: "serial", baudRate: "auto" }),
    getDetectedBaudRate: () => 115200,
    t: (key, args) => (key === "terminal.serialAutoBaudDetected" ? `using ${args?.baudRate}` : key),
  });
  serial.addon.write("connected");
  assert.match(serial.writes[0], /using 115200/);
  let label = "";
  const dynamic = createStatusAddon(t, {
    getConnection: () => ({ host: "example.com", port: 23, protocol: "telnet" }),
    getFailureDetail: () => "Telnet negotiation failed",
    getFailureLabel: () => label,
  });
  dynamic.addon.write("failed", "Telnet negotiation failed");
  label = "The terminal session failed to start";
  dynamic.addon.write("failed", "Telnet negotiation failed");
  assert.equal(dynamic.writes.length, 2);
  assert.ok(dynamic.writes[1].startsWith(ERASE_TWO));
  assert.ok(dynamic.writes[1].includes("The terminal session failed to start"));
  assert.ok(dynamic.writes[1].includes("Telnet negotiation failed"));
  const failure = createStatusAddon(t);
  failure.addon.write("failed", "port=auto");
  assert.ok(
    failure.writes[0].includes("Network error\x1b[0m\r\n") &&
      failure.writes[0].includes("port=auto"),
  );
});

test("窄列下 ASCII 进度被完整替换、软换行 CJK 进度 release 擦除", async (t) => {
  const ascii = createRealStatusAddon(t, { host: "ascii-host-with-a-long-name.example.com" });
  await ascii.write("connecting");
  assert.ok(ascii.lines().length > 2);
  await ascii.write("connected");
  assert.deepEqual(ascii.lines(), ["Connected"]);
  const cjk = createRealStatusAddon(t, { host: "数据中心节点-这是一个需要多行显示的终端主机名" });
  await cjk.write("connecting");
  assert.ok(cjk.lines().length > 2);
  await cjk.release();
  assert.deepEqual(cjk.lines(), []);
});

test("失败详情变化替换软换行、resize 重算行数、首列偏移、内嵌 CR/LF 计数替换", async (t) => {
  const fail = createRealStatusAddon(t, { cols: 20 });
  await fail.write("failed", "first-detail-that-wraps-over-several-terminal-rows");
  await fail.write("failed", "replacement");
  assert.deepEqual(fail.lines(), ["Failed", "Network error", "replacement"]);
  const resizeCase = createRealStatusAddon(t, {
    cols: 60,
    host: "resize-host-with-a-long-name.example.com",
  });
  await resizeCase.write("connecting");
  assert.deepEqual(resizeCase.lines(), [
    "Connecting",
    "SSH resize-host-with-a-long-name.example.com:22",
  ]);
  resizeCase.terminal.resize(10, 16);
  await resizeCase.write("connected");
  assert.deepEqual(resizeCase.lines(), ["Connected"]);
  const offset = createRealStatusAddon(t, { cols: 10 });
  await new Promise<void>((resolve) => offset.terminal.write("12345", resolve));
  await offset.write("connected");
  offset.translations["terminal.connectionConnected"] = "OK";
  await offset.write("connected");
  assert.deepEqual(offset.lines(), ["OK"]);
  const crlf = createRealStatusAddon(t, { cols: 40 });
  await crlf.write("failed", "alpha\r\nbravo\rcharlie\ndelta");
  assert.deepEqual(crlf.lines(), ["Failed", "Network error", "alpha", "bravo", "charlie", "delta"]);
  await crlf.write("failed", "done");
  assert.deepEqual(crlf.lines(), ["Failed", "Network error", "done"]);
});

test("Telnet final text 无换行时在 close 横幅前只出现一次", async (t) => {
  const telnet = createRealStatusAddon(t, { cols: 80, protocol: "telnet" });
  telnet.translations["terminal.connectionClosed"] = "Disconnected";
  await telnet.write("connected");
  await telnet.release();
  telnet.terminal.write("通知");
  telnet.terminal.write(
    remainingTerminalText(
      { sessionId: "s", data: "通知已结束", startOffset: 0, endOffset: 15 },
      "s",
      6,
    ),
  );
  await telnet.write("closed");
  assert.deepEqual(telnet.lines(), ["Connected", "通知已结束", "Disconnected", "closed"]);
});
