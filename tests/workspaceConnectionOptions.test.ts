import assert from "node:assert/strict";
import test from "node:test";
import { computed } from "vue";
import { createWorkspaceConnectionCatalog } from "../src/stores/workspaceConnectionCatalog.ts";
import {
  buildConnectionProfile,
  createProtocolDraft,
} from "../src/components/connection-dialog/connectionDialogModel.ts";
import type { BuildConnectionProfileInput } from "../src/components/connection-dialog/connectionDialogModel.ts";

test("SSH legacy algorithms are opt-in and round-trip through the connection dialog", () => {
  const base: BuildConnectionProfileInput = {
    id: "profile-ssh",
    protocol: "ssh",
    savedCredentialId: "",
    form: {
      ...createProtocolDraft("ssh"),
      name: "legacy router",
      host: "192.0.2.10",
      port: 22,
      user: "admin",
    },
  };
  assert.equal(createProtocolDraft("ssh").sshAllowLegacyAlgorithms, false);
  assert.equal(buildConnectionProfile(base).options.sshAllowLegacyAlgorithms, undefined);

  const enabled = buildConnectionProfile({
    ...base,
    form: { ...base.form, sshAllowLegacyAlgorithms: true },
  });
  assert.equal(enabled.options.sshAllowLegacyAlgorithms, true);
  assert.equal(createProtocolDraft("ssh", enabled).sshAllowLegacyAlgorithms, true);
});

test("catalog isolates per-record reactivity, external records and duplicate temp ids", () => {
  const catalog = createWorkspaceConnectionCatalog();
  catalog.setProfiles([{ id: "a" }, { id: "b" }]);
  let reads = 0;
  const session = computed(() => {
    reads++;
    return catalog.getConnection("a");
  });
  const initial = session.value;

  catalog.patchRecord("b", { name: "changed" });
  const listBefore = catalog.profileConnections.value;
  assert.equal(catalog.upsertExternal({ id: "temp" }), true);
  assert.strictEqual(catalog.profileConnections.value, listBefore);
  assert.strictEqual(session.value, initial);
  assert.equal(reads, 1);
  assert.equal(catalog.upsertExternal({ id: "a" }), false);
  catalog.removeExternal("a");
  assert.strictEqual(session.value, initial);

  catalog.setProfiles([{ id: "temp" }, { id: "temp" }]);
  assert.equal(catalog.getConnection("temp")!.external, false);
  assert.equal(catalog.connections.value.length, 1);
});

test("reorder rollback preserves edits and ignores missing and duplicate IDs", () => {
  const catalog = createWorkspaceConnectionCatalog();
  catalog.setProfiles([{ id: "a" }, { id: "b" }, { id: "c" }]);
  const change = catalog.reorderProfiles(["b", "gone", "b"])!;
  assert.deepEqual(change.next, ["b", "a", "c"]);
  catalog.patchRecord("a", { name: "new" });
  catalog.removeProfile("c");
  catalog.reorderProfiles(change.previous);
  assert.deepEqual(
    catalog.profileConnections.value.map(({ id }) => id),
    ["a", "b"],
  );
  assert.equal(catalog.getConnection("a")!.name, "new");
  assert.equal(catalog.reorderProfiles(["a"]), null);
});
