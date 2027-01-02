import assert from "node:assert/strict";
import test from "node:test";
import { compileScript } from "../src/services/scripting/scriptSyntax.ts";
import { formatScriptWithCursor } from "../src/services/scripting/scriptFormatter.ts";

test("script compilation rejects invalid syntax before execution", () => {
  assert.throws(() => compileScript("if ("), SyntaxError);
});

test("compiled scripts receive the xterm API", async () => {
  const calls: string[] = [];
  const execute = compileScript(`await xterm.sendLine("show version");`);
  await execute({ sendLine: async (value: string) => calls.push(value) });
  assert.deepEqual(calls, ["show version"]);
});

test("script formatting preserves top-level await and normalizes layout", async () => {
  const { formatted } = await formatScriptWithCursor(
    `const value={command:"show version"};await xterm.sendLine(value.command)`,
    0,
  );
  assert.equal(
    formatted,
    `const value = { command: "show version" };\nawait xterm.sendLine(value.command);\n`,
  );
});

test("script formatting maps the editor cursor", async () => {
  const source = `const value={command:"show version"};`;
  const result = await formatScriptWithCursor(source, source.indexOf("command"));
  assert.equal(result.formatted, `const value = { command: "show version" };\n`);
  assert.equal(result.formatted.slice(result.cursorOffset).startsWith("command"), true);
});
