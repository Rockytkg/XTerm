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

test("parseScriptMetadata reads all header fields", () => {
  const meta = parseScriptMetadata(SAMPLE);
  assert.equal(meta.name, "交换机开局");
  assert.equal(meta.author, "liushicong");
  assert.equal(meta.homepage, "https://example.com/u/me");
  assert.equal(meta.description, "批量开局配置");
  assert.equal(meta.version, "1.2.3");
  assert.equal(meta.updateUrl, "https://example.com/script.js");
});

test("parseScriptMetadata returns empty metadata without a header", () => {
  const meta = parseScriptMetadata(`await xterm.sleep(1);`);
  assert.equal(meta.name, "");
  assert.equal(meta.version, "");
  assert.equal(meta.updateUrl, "");
});

test("buildScriptHeader always includes a version and skips empty fields", () => {
  const header = buildScriptHeader({ name: "demo" });
  assert.match(header, /@name\s+demo/);
  assert.match(header, /@version\s+1\.0\.0/);
  assert.equal(header.includes("@author"), false);
});

test("compareScriptVersions orders dotted numeric versions", () => {
  assert.equal(compareScriptVersions("1.10.0", "1.2.9"), 1);
  assert.equal(compareScriptVersions("1.2.0", "1.2"), 0);
  assert.equal(compareScriptVersions("0.9", "1.0"), -1);
  assert.equal(compareScriptVersions("", "0.0.1"), -1);
});

test("exported headers preserve every field on reimport", () => {
  const fields = parseScriptMetadata(SAMPLE);
  assert.deepEqual(parseScriptMetadata(buildScriptHeader(fields)), fields);
});

test("import accepts BOM, CRLF and compact markers, ignoring text outside the block", () => {
  const code =
    "\uFEFF//==XTermScript==\r\n//@name 交换机\r\n//  ==/XTermScript==\r\n// @name wrong";
  assert.equal(parseScriptMetadata(code).name, "交换机");
  assert.equal(parseScriptMetadata(code.split("//  ==")[0]).name, "");
});

test("a second opening marker cannot close a header", () => {
  const malformed = SAMPLE.replace("==/XTermScript==", "==XTermScript==");
  assert.deepEqual(parseScriptMetadata(malformed), parseScriptMetadata(""));
});

test("only name is required and it may come last", () => {
  const parse = (fields: string) =>
    parseScriptMetadata(`// ==XTermScript==\n${fields}\n// ==/XTermScript==`);
  const empty = parseScriptMetadata("");
  assert.deepEqual(parse("// @name demo"), { ...empty, name: "demo" });
  assert.deepEqual(parse("// @version 2\n// @author\n// @NAME demo"), {
    ...empty,
    name: "demo",
    version: "2",
  });
  assert.deepEqual(parse("// @name   \n// @version 2"), empty);
  assert.deepEqual(parse("// @name demo\nrun();\n// @version 2"), empty);
});
