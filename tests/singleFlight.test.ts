import assert from "node:assert/strict";
import test from "node:test";
import {
  createCachedPromise,
  createKeyedCache,
  createSingleFlight,
} from "../src/services/ipc/singleFlight.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("createSingleFlight 同步发起任务并在完成后释放 in-flight", async () => {
  let calls = 0;
  const gate = deferred<string>();
  const single = createSingleFlight(() => {
    calls += 1;
    return gate.promise;
  });

  const first = single();
  const second = single();
  assert.equal(first, second);
  assert.equal(calls, 1);

  gate.resolve("ok");
  assert.equal(await first, "ok");
  assert.notEqual(single(), first);
});

test("createCachedPromise 成功保留缓存、失败清空缓存并支持手动 clear", async () => {
  let calls = 0;
  let failNext = false;
  const cached = createCachedPromise(async () => {
    calls += 1;
    if (failNext) throw new Error("boom");
    return calls;
  });

  const first = cached();
  assert.equal(cached(), first);
  assert.equal(await first, 1);
  assert.equal(await cached(), 1);
  assert.equal(calls, 1);

  cached.clear();
  failNext = true;
  await assert.rejects(cached(), /boom/);
  failNext = false;
  assert.equal(await cached(), 3);
});

test("createKeyedCache 按键缓存并在失败时删除对应键、提供降级值", async () => {
  const calls: string[] = [];
  const cached = createKeyedCache<string, string>({
    onError: (error) => `fallback:${(error as Error).message}`,
  });

  const loadA = () => {
    calls.push("a");
    return Promise.resolve("A");
  };
  assert.equal(await cached.get("a", loadA), "A");
  assert.equal(await cached.get("a", loadA), "A");
  assert.deepEqual(calls, ["a"]);

  let fail = true;
  const flaky = () => {
    calls.push("b");
    return fail ? Promise.reject(new Error("io")) : Promise.resolve("B");
  };
  assert.equal(await cached.get("b", flaky), "fallback:io");
  fail = false;
  assert.equal(await cached.get("b", flaky), "B");
  assert.deepEqual(calls, ["a", "b", "b"]);
});
