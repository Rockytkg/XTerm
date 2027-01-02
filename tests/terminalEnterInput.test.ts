import assert from "node:assert/strict";
import test from "node:test";
import {
  buildConnectionProfile,
  createProtocolDraft,
} from "../src/components/connection-dialog/connectionDialogModel.ts";
import { mergeConnectionProfileOptions } from "../src/utils/connectionProfileOptions.ts";
import { resolveTerminalEnterInput } from "../src/utils/terminal/inputRouting.ts";
import { TELNET_ENTER_SENDS } from "../src/utils/terminalSessionOptions.ts";

test("telnetEnterSends 草稿默认 CR、profile 省略 CR 存 CRLF，白名单补丁可写入与清除", () => {
  assert.equal(createProtocolDraft("telnet").telnetEnterSends, TELNET_ENTER_SENDS.CR);
  assert.equal(createProtocolDraft("ssh").telnetEnterSends, TELNET_ENTER_SENDS.CR);
  const base = {
    id: "conn-1",
    protocol: "telnet" as const,
    savedCredentialId: "",
    form: { name: "switch", host: "192.0.2.1", port: 23 },
  };
  const cr = buildConnectionProfile({
    ...base,
    form: { ...base.form, telnetEnterSends: TELNET_ENTER_SENDS.CR },
  });
  assert.equal(cr.options.telnetEnterSends, undefined);
  const crlf = buildConnectionProfile({
    ...base,
    form: { ...base.form, telnetEnterSends: TELNET_ENTER_SENDS.CRLF },
  });
  assert.equal(crlf.options.telnetEnterSends, TELNET_ENTER_SENDS.CRLF);
  const updated = mergeConnectionProfileOptions(
    { options: { backspaceSends: "DEL" } },
    { telnetEnterSends: TELNET_ENTER_SENDS.CRLF },
  );
  assert.deepEqual(updated.options, {
    backspaceSends: "DEL",
    telnetEnterSends: TELNET_ENTER_SENDS.CRLF,
  });
  assert.deepEqual(
    mergeConnectionProfileOptions(updated, { telnetEnterSends: undefined }).options,
    { backspaceSends: "DEL" },
  );
});

test("resolveTerminalEnterInput 将 telnet/serial 换行折叠为单一链路终止符，其余协议不改写", () => {
  const crlf = { telnetEnterSends: TELNET_ENTER_SENDS.CRLF };
  const cases: Array<[string, { protocol: string; telnetEnterSends?: string }, string]> = [
    ["\r", { protocol: "telnet" }, "\r\0"],
    ["\r", { protocol: "telnet", telnetEnterSends: TELNET_ENTER_SENDS.CR }, "\r\0"],
    ["\r", { protocol: "telnet", telnetEnterSends: "AUTO" }, "\r\0"],
    ["\r", { protocol: "telnet", ...crlf }, "\r"],
    ["\r", { protocol: "ssh", telnetEnterSends: TELNET_ENTER_SENDS.CR }, "\r"],
    // 粘贴/快捷按钮混入的 CRLF/LF 同样只留一个终止符；已折叠结果幂等。
    ["display version\r\n", { protocol: "telnet" }, "display version\r\0"],
    ["a\rb\nc", { protocol: "telnet" }, "a\r\0b\r\0c"],
    ["x\r\0", { protocol: "telnet" }, "x\r\0"],
    ["plain", { protocol: "telnet" }, "plain"],
    // 串口无 NVT 层，统一折叠为单 CR 并剥掉已有 NUL。
    ["display version\r\n", { protocol: "serial" }, "display version\r"],
    ["a\rb\nc", { protocol: "serial" }, "a\rb\rc"],
    ["x\r\0", { protocol: "serial" }, "x\r"],
    ["\r", { protocol: "serial" }, "\r"],
  ];
  for (const [input, connection, expected] of cases) {
    assert.equal(
      resolveTerminalEnterInput(input, connection),
      expected,
      `${input} ${JSON.stringify(connection)}`,
    );
  }
});
