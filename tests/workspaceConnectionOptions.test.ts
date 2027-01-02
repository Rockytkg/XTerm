import assert from "node:assert/strict";
import test from "node:test";
import { computed } from "vue";
import { createWorkspaceConnectionCatalog } from "../src/stores/workspaceConnectionCatalog.ts";
import {
  buildConnectionProfile,
  createProtocolDraft,
} from "../src/components/connection-dialog/connectionDialogModel.ts";
import type { BuildConnectionProfileInput } from "../src/components/connection-dialog/connectionDialogModel.ts";
import { mergeConnectionProfileOptions } from "../src/utils/connectionProfileOptions.ts";

test("connection option patches preserve the full profile shape", () => {
  const profile = {
    id: "profile-1",
    protocol: "ssh",
    name: "router",
    host: "192.0.2.1",
    user: "admin",
    options: { terminalType: "xterm-256color", backspaceSends: "del" },
    details: { protocol: "ssh", authMethod: "password" },
  };

  const updated = mergeConnectionProfileOptions(profile, {
    terminalType: "vt100",
    encoding: "gbk",
  }) as typeof profile;

  assert.deepEqual(updated.options, {
    terminalType: "vt100",
    backspaceSends: "del",
    encoding: "gbk",
  });
  assert.strictEqual(updated.details, profile.details);
  assert.equal(updated.host, profile.host);
});

test("undefined option patches remove defaults before persistence", () => {
  const updated = mergeConnectionProfileOptions(
    { options: { encoding: "gbk", terminalMorePromptCleanup: true } },
    { encoding: undefined },
  );

  assert.deepEqual(updated.options, { terminalMorePromptCleanup: true });
});

test("catalog patches immediately update projected connection values", () => {
  const catalog = createWorkspaceConnectionCatalog();
  catalog.setProfiles([{ id: "profile-1", terminalType: "xterm-256color" }]);
  const terminalType = computed(() => catalog.profileConnections.value[0]?.terminalType);

  assert.equal(terminalType.value, "xterm-256color");
  assert.equal(catalog.patchRecord("profile-1", { terminalType: "vt100" }), true);
  assert.equal(terminalType.value, "vt100");
});

test("SSH legacy algorithms are opt-in and round-trip through the connection dialog", () => {
  const base: BuildConnectionProfileInput = {
    id: "profile-ssh",
    protocol: "ssh",
    savedCredentialId: "",
    form: {
      name: "legacy router",
      host: "192.0.2.10",
      port: 22,
      user: "admin",
      terminalType: "xterm-256color",
      encoding: "auto",
      backspaceSends: "BS",
    },
  };

  assert.equal(createProtocolDraft("ssh").sshAllowLegacyAlgorithms, false);
  const defaultProfile = buildConnectionProfile({
    ...base,
    form: { ...base.form, sshAllowLegacyAlgorithms: false },
  });
  assert.equal(defaultProfile.options.sshAllowLegacyAlgorithms, undefined);

  const enabledProfile = buildConnectionProfile({
    ...base,
    form: { ...base.form, sshAllowLegacyAlgorithms: true },
  });
  assert.equal(enabledProfile.options.sshAllowLegacyAlgorithms, true);
  assert.equal(createProtocolDraft("ssh", enabledProfile).sshAllowLegacyAlgorithms, true);

  const cleared = mergeConnectionProfileOptions(enabledProfile, {
    sshAllowLegacyAlgorithms: undefined,
  });
  assert.equal("sshAllowLegacyAlgorithms" in cleared.options, false);
});

test("catalog tracks individual records and isolates transient connections", () => {
  const catalog = createWorkspaceConnectionCatalog();
  catalog.setProfiles([{ id: "a" }, { id: "b" }]);
  let reads = 0;
  const session = computed(() => {
    reads++;
    return catalog.getConnection("a");
  });
  const initial = session.value;
  catalog.patchRecord("b", { name: "changed" });
  const profiles = catalog.profileConnections.value;
  catalog.upsertExternal({ id: "temp" });
  assert.strictEqual(catalog.profileConnections.value, profiles);
  assert.strictEqual(session.value, initial);
  assert.equal(reads, 1);
  assert.equal(catalog.upsertExternal({ id: "a" }), false);
  catalog.removeExternal("a");
  assert.strictEqual(session.value, initial);
  catalog.setProfiles([{ id: "temp" }, { id: "temp" }]);
  assert.equal(session.value, null);
  assert.equal(catalog.connections.value.length, 1);
  assert.equal(catalog.getConnection("temp")!.external, false);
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

test("setProfiles keeps unchanged record and list references to avoid cascading renders", () => {
  const catalog = createWorkspaceConnectionCatalog();
  catalog.setProfiles([{ id: "p1", name: "one", protocol: "ssh" }]);
  const firstRecord = catalog.getConnection("p1");
  const firstList = catalog.profileConnections.value;

  catalog.setProfiles([{ id: "p1", name: "one", protocol: "ssh" }]);
  assert.strictEqual(catalog.getConnection("p1"), firstRecord);
  assert.strictEqual(catalog.profileConnections.value, firstList);

  catalog.patchRecord("p1", { name: "one" });
  assert.strictEqual(catalog.getConnection("p1"), firstRecord);
});
