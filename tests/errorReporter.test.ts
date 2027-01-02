import test from "node:test";
import assert from "node:assert/strict";
import { createErrorReporter, errorMessage } from "../src/utils/errorReporter.ts";

test("repeated failures are counted separately for each component", () => {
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
});

test("fatal feedback survives broken logging and excludes credentials", () => {
  const shown: string[] = [];
  const report = createErrorReporter(
    () => {
      throw Error();
    },
    (text) => shown.push(text),
  );
  report(
    "promise",
    {
      get message() {
        throw Error();
      },
    },
    {},
    false,
  );
  report("window", "ssh://user:secret@host?token=secret");
  assert.equal(shown.length, 1);
  assert.doesNotMatch(shown[0], /secret/);
});

test("cyclic context and throwing getters do not suppress fatal feedback", () => {
  const shown: string[] = [];
  const context: Record<string, unknown> = {
    component: "Editor",
    get route() {
      throw Error();
    },
  };
  context.self = context;
  const report = createErrorReporter(
    () => {},
    (text) => shown.push(text),
  );
  report("vue", "failed", context, false);
  report("vue", "failed", context);
  assert.equal(shown.length, 1);
  assert.match(shown[0], /Editor/);
});

test("clock rollback cannot silence repeated failures indefinitely", () => {
  let time = 10000;
  const shown: string[] = [];
  const report = createErrorReporter(
    () => {},
    (text) => shown.push(text),
    () => time,
  );
  report("window", "failed");
  time = 10;
  report("window", "failed");
  assert.equal(shown.length, 2);
});

test("errorMessage extracts readable messages without falling back to [object Object]", () => {
  assert.equal(errorMessage(new Error("boom")), "boom");
  assert.equal(errorMessage({ message: "ipc failed" }), "ipc failed");
  assert.equal(errorMessage("plain"), "plain");
  assert.equal(errorMessage(null, "未知错误"), "未知错误");
  assert.equal(errorMessage(new Error("")), "Error");
  assert.equal(errorMessage({}, "回退"), "回退");
});
