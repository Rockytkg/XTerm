import assert from "node:assert/strict";
import test from "node:test";
import { createConnectionProfileWriter } from "../src/services/connectionProfileWriter.ts";
import type { ConnectionProfile } from "../src/stores/connectionTypes.ts";

function profile(overrides = {}): ConnectionProfile {
  return {
    id: "conn-1",
    protocol: "ssh",
    name: "lab",
    host: "10.0.0.1",
    port: "22",
    user: "root",
    options: { terminalType: "xterm-256color" },
    details: { protocol: "ssh", authMethod: "password", viewOnly: false },
    ...overrides,
  };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("idle queue starts first fetch synchronously and serializes concurrent writers without losing fields", async () => {
  let stored = profile({ options: { terminalType: "xterm-256color", runtimeMetrics: false } });
  const events: string[] = [];
  let activeTasks = 0;
  let maxConcurrentTasks = 0;

  const writer = createConnectionProfileWriter({
    fetchProfile: async (id) => {
      events.push(`fetch:${id}`);
      return structuredClone(stored);
    },
    saveProfile: async (_id, next) => {
      activeTasks += 1;
      maxConcurrentTasks = Math.max(maxConcurrentTasks, activeTasks);
      events.push(`put:start:${JSON.stringify(next.options)}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      stored = next;
      activeTasks -= 1;
      events.push("put:end");
    },
  });

  // 第一个 mutator 模拟凭证流异步处理（如先建凭证再写 profile），第二个是侧边栏 options 开关。
  const p1 = writer.updateProfileById("conn-1", async (current) => {
    await new Promise((resolve) => setTimeout(resolve, 15));
    return {
      ...current,
      user: "alice",
      details: { ...current.details, savedCredentialId: "cred-1" },
    };
  });
  assert.deepEqual(events, ["fetch:conn-1"]);

  const p2 = writer.updateConnectionOptions("conn-1", {
    terminalType: "vt100",
    runtimeMetrics: true,
  });
  assert.deepEqual(events, ["fetch:conn-1"], "第二个任务必须等第一个 PUT 完成后再读取档案");

  assert.deepEqual(await Promise.all([p1, p2]), [true, true]);
  assert.equal(maxConcurrentTasks, 1);
  // 后写入的 options 开关不能覆盖先写入的凭证字段（后写覆盖先写竞态已消除）。
  assert.equal(stored.user, "alice");
  assert.equal(stored.details.savedCredentialId, "cred-1");
  assert.equal(stored.options.terminalType, "vt100");
  assert.equal(stored.options.runtimeMetrics, true);
});

test("updateConnectionOptions applies optimistic patches and maps VNC detail switches", async () => {
  let stored = profile({
    protocol: "vnc",
    details: { protocol: "vnc", authMethod: "password", viewOnly: false },
  });
  const catalogPatches: Array<Record<string, unknown>> = [];
  const writer = createConnectionProfileWriter({
    fetchProfile: async () => structuredClone(stored),
    saveProfile: async (_id, next) => {
      stored = next;
    },
    patchCatalog: (_id, patch) => catalogPatches.push(patch),
  });

  await writer.updateConnectionOptions("conn-1", { vncViewOnly: true, runtimeMetrics: false });
  assert.equal(catalogPatches.length, 1);
  assert.deepEqual(catalogPatches[0], { vncViewOnly: true, runtimeMetrics: false });
  assert.equal(stored.details.viewOnly, true);
  assert.equal(stored.options.runtimeMetrics, false);
});

test("failed write reconciles and rethrows without poisoning subsequent queued writes", async () => {
  let stored = profile();
  let reconciles = 0;
  const firstGate = deferred();

  const writer = createConnectionProfileWriter({
    fetchProfile: async () => structuredClone(stored),
    saveProfile: async (_id, next) => {
      if (next.user === "bad") {
        await firstGate.promise;
        throw new Error("backend rejected");
      }
      stored = next;
    },
    refreshList: async () => {
      reconciles += 1;
    },
  });

  const failing = writer.updateProfileById("conn-1", (current) => ({ ...current, user: "bad" }), {
    reconcileOnError: true,
  });
  const queued = writer.updateConnectionOptions("conn-1", { encoding: "utf-8" });

  firstGate.resolve();
  await assert.rejects(failing, /backend rejected/);
  assert.equal(reconciles, 1);
  assert.deepEqual(await queued, true);
  assert.equal(stored.options.encoding, "utf-8");

  // 队列尾清理完毕后再次写入仍可正常发起。
  const after = await writer.updateConnectionOptions("conn-1", { terminalType: "screen" });
  assert.equal(after, true);
  assert.equal(stored.options.terminalType, "screen");
  assert.equal(stored.options.encoding, "utf-8");
});

test("failed updateConnectionOptions refreshes catalog and reapplies accumulated optimistic patches while newer tasks remain", async () => {
  let stored = profile({ options: {} });
  let inMemory: Record<string, unknown> = { ...stored };
  let failFirstPut = true;
  const writer = createConnectionProfileWriter({
    fetchProfile: async () => structuredClone(stored),
    saveProfile: async (_id, next) => {
      if (failFirstPut) {
        failFirstPut = false;
        throw new Error("offline");
      }
      stored = next;
    },
    refreshList: async () => {
      inMemory = { ...stored };
    },
    patchCatalog: (_id, patch) => {
      inMemory = { ...inMemory, ...patch };
    },
  });

  const first = writer.updateConnectionOptions("conn-1", { encoding: "utf-8" });
  const second = writer.updateConnectionOptions("conn-1", { terminalType: "screen" });

  await assert.rejects(first, /offline/);
  await second;
  assert.equal(stored.options.terminalType, "screen");
  assert.equal(inMemory.terminalType, "screen");
  assert.equal(
    inMemory.encoding,
    "utf-8",
    "后一个仍在队列/执行中的乐观补丁不被 reconcile 快照冲掉",
  );
});
