import assert from "node:assert/strict";
import test from "node:test";
import enUS from "../src/i18n/locales/en-US.ts";
import zhCN from "../src/i18n/locales/zh-CN.ts";

test("connection error summaries exclude raw detail and keep field placeholders", () => {
  for (const locale of [zhCN, enUS]) {
    assert.equal(
      Object.values(locale.connectionErrors).some((s) => s.includes("{detail}")),
      false,
    );
    assert.equal(locale.connectionErrors.serial_port_not_found.includes("{portName}"), true);
  }
});
