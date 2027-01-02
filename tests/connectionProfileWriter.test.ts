import assert from "node:assert/strict";
import test from "node:test";
import { createConnectionProfileWriter } from "../src/services/connectionProfileWriter.ts";
import type { ConnectionProfile } from "../src/stores/connectionTypes.ts";

const P_BASE = {
  id: "conn-1",
  protocol: "ssh",
  name: "lab",
  host: "10.0.0.1",
  port: "22",
  user: "root",
  options: { terminalType: "xterm-256color" },
  details: { protocol: "ssh", authMethod: "password", viewOnly: false },
};
const profile = (overrides: Partial<ConnectionProfile> = {}): ConnectionProfile =>
  ({ ...P_BASE, ...overrides }) as ConnectionProfile;

test("idle queue starts first fetch synchronously and serializes writers without losing fields", async () => {
  let stored = profile({ options: { terminalType: "xterm-256color", runtimeMetrics: false } });
  let fetches = 0;
  let activeTasks = 0;
  let maxConcurrentTasks = 0;

  const writer = createConnectionProfileWriter({
    fetchProfile: async () => (fetches++, structuredClone(stored)),
    saveProfile: async (_id, next) => {
      maxConcurrentTasks = Math.max(maxConcurrentTasks, ++activeTasks);
      await new Promise((resolve) => setTimeout(resolve, 5));
      stored = next;
      activeTasks -= 1;
    },
  });

  const p1 = writer.updateProfileById("conn-1", async (current) => {
    await new Promise((resolve) => setTimeout(resolve, 15));
    return {
      ...current,
      user: "alice",
      details: { ...current.details, savedCredentialId: "cred-1" },
    };
  });
  assert.equal(fetches, 1);
  const p2 = writer.updateConnectionOptions("conn-1", {
    terminalType: "vt100",
    runtimeMetrics: true,
  });
  assert.equal(fetches, 1, "第二个任务必须等第一个 PUT 完成后再读取档案");

  assert.deepEqual(await Promise.all([p1, p2]), [true, true]);
  assert.equal(maxConcurrentTasks, 1);
  const { user, details, options } = stored;
  assert.deepEqual(
    [user, details.savedCredentialId, options.terminalType, options.runtimeMetrics],
    ["alice", "cred-1", "vt100", true],
  );
});

test("failed write reconciles and rethrows without poisoning subsequent queued writes", async () => {
  let stored = profile();
  let reconciles = 0;
  const firstGate = Promise.withResolvers<void>();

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

  const failing = writer.updateProfileById("conn-1", (c) => ({ ...c, user: "bad" }), {
    reconcileOnError: true,
  });
  const queued = writer.updateConnectionOptions("conn-1", { encoding: "utf-8" });

  firstGate.resolve();
  await assert.rejects(failing, /backend rejected/);
  assert.equal(reconciles, 1);
  assert.equal(await queued, true);
  assert.equal(await writer.updateConnectionOptions("conn-1", { terminalType: "screen" }), true);
  assert.deepEqual([stored.options.encoding, stored.options.terminalType], ["utf-8", "screen"]);
});

test("failed updateConnectionOptions refreshes catalog and reapplies optimistic patches while newer tasks remain", async () => {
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
  assert.deepEqual([inMemory.terminalType, inMemory.encoding], ["screen", "utf-8"]);
});
