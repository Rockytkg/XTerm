import assert from "node:assert/strict";
import test from "node:test";
import { createErrorReporter, errorMessage } from "../src/utils/errorReporter.ts";

test("repeated failures dedupe within 2s per key and survive clock rollback", () => {
  let time = 0;
  const logs: Array<Record<string, unknown>> = [];
  const report = createErrorReporter(
    (_, data) => logs.push(data),
    () => {},
    () => time,
  );
  for (const component of ["A", "A", "B"]) report("vue", "failed", { component });
  time = 2100;
  report("vue", "failed", { component: "A" });
  assert.deepEqual(
    logs.map((log) => log.suppressed),
    [0, 0, 1],
  );

  time = 10000;
  report("window", "rollback");
  time = 10;
  report("window", "rollback");
  assert.equal(logs.at(-1)?.suppressed, 0);
});

test("fatal feedback survives broken logging, cyclic/throwing context and redacts credentials", () => {
  const shown: string[] = [];
  const report = createErrorReporter(
    () => {
      throw Error();
    },
    (text) => shown.push(text),
  );
  const context: Record<string, unknown> = {
    component: "Editor",
    get route() {
      throw Error();
    },
  };
  context.self = context;
  report(
    "vue",
    {
      get message() {
        throw Error();
      },
    },
    context,
    false,
  );
  report("vue", "failed", context);
  report("window", "ssh://user:secret@host?token=secret");
  assert.equal(shown.length, 2);
  assert.match(shown[0], /Editor/);
  assert.doesNotMatch(shown[1], /secret/);
});

test("errorMessage extracts readable messages without [object Object]", () => {
  assert.equal(errorMessage(new Error("boom")), "boom");
  assert.equal(errorMessage({ message: "ipc failed" }), "ipc failed");
  assert.equal(errorMessage("plain"), "plain");
  assert.equal(errorMessage(null, "未知错误"), "未知错误");
  assert.equal(errorMessage(new Error("")), "Error");
  assert.equal(errorMessage({}, "回退"), "回退");
});
