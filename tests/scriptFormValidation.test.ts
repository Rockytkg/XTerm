import assert from "node:assert/strict";
import test from "node:test";
import { validateScriptFields } from "../src/services/scripting/formValidation.ts";

test("validateScriptFields checks required, builtin url/email/phone/number and skips switches/optional empties", () => {
  const fields = [
    { key: "hostname", required: true },
    { key: "url", type: "url" },
    { key: "email", type: "email" },
    { key: "phone", type: "phone" },
    { key: "count", type: "number" },
    { key: "save", type: "switch", required: true },
    { key: "optEmail", type: "email" },
  ];
  assert.deepEqual(
    validateScriptFields(fields, {
      hostname: "  ",
      url: "https://example.com/x",
      email: "ops@example.com",
      phone: "13800138000",
      count: "24",
      save: false,
      optEmail: "",
    }),
    { hostname: "required" },
  );
  assert.deepEqual(
    validateScriptFields(fields, {
      hostname: "sw1",
      url: "ftp://example.com",
      email: "not-an-email",
      phone: "12345",
      count: "1e999",
      save: false,
    }),
    { url: "invalidUrl", email: "invalidEmail", phone: "invalidPhone", count: "invalidNumber" },
  );
  for (const badUrl of ["example", "ftp://example.com", "not-a-url", ""]) {
    const errors = validateScriptFields([{ key: "u", type: "url", required: badUrl === "" }], {
      u: badUrl,
    });
    assert.deepEqual(errors, badUrl === "" ? { u: "required" } : { u: "invalidUrl" });
  }
});

test("custom patterns work with RegExp or string without sticky lastIndex state", () => {
  const pattern = /abc/g;
  const fields = [
    { key: "name", pattern },
    { key: "code", pattern: "^[A-Z]{2}$" },
  ];
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(validateScriptFields(fields, { name: "abc", code: "ab" }), {
      code: "patternMismatch",
    });
    assert.deepEqual(validateScriptFields(fields, { name: "x", code: "AB" }), {
      name: "patternMismatch",
    });
  }
  assert.equal(pattern.lastIndex, 0);
});
