import assert from "node:assert/strict";
import test from "node:test";
import {
  buildScriptHeader,
  compareScriptVersions,
  parseScriptMetadata,
} from "../src/services/scripting/scriptMetadata.ts";

const SAMPLE = `// ==XTermScript==
// @name        交换机开局
// @author      liushicong
// @homepage    https://example.com/u/me
// @description 批量开局配置
// @version     1.2.3
// @updateURL   https://example.com/script.js
// ==/XTermScript==

await xterm.sendLine("system-view");
`;

test("parseScriptMetadata parses fields, tolerates BOM/CRLF/case and stops at body or malformed marker", () => {
  const meta = parseScriptMetadata(SAMPLE);
  assert.deepEqual(meta, {
    name: "交换机开局",
    author: "liushicong",
    homepage: "https://example.com/u/me",
    description: "批量开局配置",
    version: "1.2.3",
    updateUrl: "https://example.com/script.js",
  });
  const compact =
    "\uFEFF//==XTermScript==\r\n//@name 交换机\r\n//  ==/XTermScript==\r\n// @name wrong";
  assert.equal(parseScriptMetadata(compact).name, "交换机");
  assert.equal(parseScriptMetadata(compact.split("//  ==")[0]).name, "");
  assert.deepEqual(
    parseScriptMetadata(SAMPLE.replace("==/XTermScript==", "==XTermScript==")),
    parseScriptMetadata(""),
  );
  assert.deepEqual(parseScriptMetadata(`await xterm.sleep(1);`), parseScriptMetadata(""));

  const empty = parseScriptMetadata("");
  const parse = (fields: string) =>
    parseScriptMetadata(`// ==XTermScript==\n${fields}\n// ==/XTermScript==`);
  assert.deepEqual(parse("// @version 2\n// @author\n// @NAME demo"), {
    ...empty,
    name: "demo",
    version: "2",
  });
  assert.deepEqual(parse("// @name   \n// @version 2"), empty);
  assert.deepEqual(parse("// @name demo\nrun();\n// @version 2"), empty);
});

test("buildScriptHeader round-trips fields, defaults version and skips empties", () => {
  assert.deepEqual(
    parseScriptMetadata(buildScriptHeader(parseScriptMetadata(SAMPLE))),
    parseScriptMetadata(SAMPLE),
  );
  const minimal = buildScriptHeader({ name: "demo" });
  assert.match(minimal, /@name\s+demo/);
  assert.match(minimal, /@version\s+1\.0\.0/);
  assert.equal(minimal.includes("@author"), false);
});

test("compareScriptVersions orders dotted numeric versions", () => {
  assert.equal(compareScriptVersions("1.10.0", "1.2.9"), 1);
  assert.equal(compareScriptVersions("1.2.0", "1.2"), 0);
  assert.equal(compareScriptVersions("0.9", "1.0"), -1);
  assert.equal(compareScriptVersions("", "0.0.1"), -1);
});
