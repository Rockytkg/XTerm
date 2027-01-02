import assert from "node:assert/strict";
import test from "node:test";
import xterm from "@xterm/xterm";
import {
  buildConnectionProfile,
  createProtocolDraft,
} from "../src/components/connection-dialog/connectionDialogModel.ts";
import type { BuildConnectionProfileInput } from "../src/components/connection-dialog/connectionDialogModel.ts";
import { createTerminalKeyHandler } from "../src/utils/terminal/createTerminalKeyHandler.ts";
import type { TerminalKeyHandlerOptions } from "../src/utils/terminal/createTerminalKeyHandler.ts";
import { BACKSPACE_SENDS } from "../src/utils/terminalSessionOptions.ts";

test("all protocols default to BS backspace", () => {
  assert.equal(createProtocolDraft("serial").backspaceSends, BACKSPACE_SENDS.BS);
  assert.equal(createProtocolDraft("telnet").backspaceSends, BACKSPACE_SENDS.BS);
  assert.equal(createProtocolDraft("ssh").backspaceSends, BACKSPACE_SENDS.BS);
});

test("profiles omit the BS default and persist explicit DEL", () => {
  const base: BuildConnectionProfileInput = {
    id: "conn-1",
    protocol: "serial",
    savedCredentialId: "",
    form: {
      name: "switch",
      serialPort: "COM3",
      baudRate: "9600",
      dataBits: 8,
      flowControl: "none",
      parity: "none",
      stopBits: 1,
      terminalType: "xterm-256color",
      encoding: "auto",
    },
  };
  const defaultProfile = buildConnectionProfile({
    ...base,
    form: { ...base.form, backspaceSends: BACKSPACE_SENDS.BS },
  });
  assert.equal(defaultProfile.options.backspaceSends, undefined);

  const delProfile = buildConnectionProfile({
    ...base,
    form: { ...base.form, backspaceSends: BACKSPACE_SENDS.DEL },
  });
  assert.equal(delProfile.options.backspaceSends, BACKSPACE_SENDS.DEL);
});

test("xterm 按键入口实时读取退格设置，组合输入和修饰键不发送 BS", (t) => {
  const terminal = new xterm.Terminal();
  t.after(() => terminal.dispose());
  const data: string[] = [];
  terminal.onData((value) => data.push(value));
  let useBs = true;
  const handler = createTerminalKeyHandler({
    useBsBackspace: () => useBs,
    sendInput: (value: string) => terminal.input(value),
    hasSelection: () => false,
    copySelection: assert.fail,
    pasteClipboard: assert.fail,
    openSearch: assert.fail,
    searchShortcut: () => "Ctrl+F",
  } as unknown as TerminalKeyHandlerOptions);
  const event = {
    type: "keydown",
    key: "Backspace",
    preventDefault: assert.fail,
    stopPropagation: assert.fail,
  } as unknown as KeyboardEvent;
  assert.equal(handler({ ...event, isComposing: true }), true);
  assert.equal(handler({ ...event, keyCode: 229 }), true);
  for (const modifier of ["altKey", "ctrlKey", "metaKey"]) {
    assert.equal(handler({ ...event, [modifier]: true }), true);
  }
  assert.equal(handler({ ...event, type: "keyup" }), true);
  assert.deepEqual(data, []);
  const calls: string[] = [];
  assert.equal(
    handler({
      ...event,
      preventDefault: () => calls.push("prevent"),
      stopPropagation: () => calls.push("stop"),
    }),
    false,
  );
  assert.deepEqual(calls, ["prevent", "stop"]);
  useBs = false;
  assert.equal(handler(event), true);
  assert.deepEqual(data, ["\x08"]);
  assert.equal(
    handler({ ...event, key: "c", ctrlKey: true, preventDefault() {}, stopPropagation() {} }),
    false,
  );
  assert.deepEqual(data, ["\x08", "\x03"]);
});
