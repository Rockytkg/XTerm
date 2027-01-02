import assert from "node:assert/strict";
import test from "node:test";
import { compileScript } from "../src/services/scripting/scriptSyntax.ts";
import { formatScriptWithCursor } from "../src/services/scripting/scriptFormatter.ts";

test("compileScript rejects invalid syntax and passes the xterm API", async () => {
  assert.throws(() => compileScript("if ("), SyntaxError);
  const calls: string[] = [];
  await compileScript(`await xterm.sendLine("show version");`)({
    sendLine: async (value: string) => {
      calls.push(value);
    },
  });
  assert.deepEqual(calls, ["show version"]);
});

test("script formatting preserves top-level await and maps the editor cursor", async () => {
  const source = `const value={command:"show version"};await xterm.sendLine(value.command)`;
  const { formatted } = await formatScriptWithCursor(source, 0);
  assert.equal(
    formatted,
    `const value = { command: "show version" };\nawait xterm.sendLine(value.command);\n`,
  );

  const cursorSource = `const value={command:"show version"};`;
  const result = await formatScriptWithCursor(cursorSource, cursorSource.indexOf("command"));
  assert.equal(result.formatted, `const value = { command: "show version" };\n`);
  assert.ok(result.formatted.slice(result.cursorOffset).startsWith("command"));
});
