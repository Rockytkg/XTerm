import assert from "node:assert/strict";
import test from "node:test";
import { CONNECTION_PROTOCOLS, isRdpProtocol } from "../src/utils/connectionProtocols.ts";
import {
  buildConnectionProfile,
  createProtocolDraft,
} from "../src/components/connection-dialog/connectionDialogModel.ts";
import { mergeConnectionProfileOptions } from "../src/utils/connectionProfileOptions.ts";

test("rdp 草稿默认值与 profile 构建/恢复往返一致（空 domain 不写入 details）", () => {
  assert.ok(CONNECTION_PROTOCOLS.includes("rdp") && isRdpProtocol("RDP") && !isRdpProtocol("vnc"));
  const defaultDraft = createProtocolDraft("rdp");
  assert.deepEqual(
    [
      defaultDraft.port,
      defaultDraft.authMethod,
      defaultDraft.scaleMode,
      defaultDraft.clipboardSync,
    ],
    [3389, "password", "fit", true],
  );
  const form = {
    name: "desktop",
    host: "rdp.example.com",
    port: "3390",
    user: "admin",
    authMethod: "password",
    domain: "CORP",
    scaleMode: "none",
    clipboardSync: true,
    resizeSession: true,
  };
  const profile = buildConnectionProfile({
    id: "conn-1",
    protocol: "rdp",
    form,
    savedCredentialId: "cred-9",
  });
  for (const key of ["domain", "scaleMode", "clipboardSync", "resizeSession"] as const) {
    assert.equal(profile.details?.[key], form[key], key);
  }
  assert.equal(profile.details?.savedCredentialId, "cred-9");
  const restored = createProtocolDraft("rdp", profile);
  for (const key of ["domain", "scaleMode", "clipboardSync", "resizeSession"] as const) {
    assert.equal(restored[key], form[key], key);
  }
  assert.equal(restored.host, form.host);
  assert.equal(restored.port, form.port);
  assert.equal(restored.savedCredentialId, "cred-9");
  const noDomain = buildConnectionProfile({
    id: "c2",
    protocol: "rdp",
    form: { ...form, domain: "  " },
  });
  assert.equal("domain" in noDomain.details, false);
});

test("侧边栏 rdp 开关合并进 details 而非 options，删除 undefined 项且不修改原 profile", () => {
  const profile = {
    id: "conn-1",
    protocol: "rdp",
    options: { terminalHighlightEnabled: true },
    details: { protocol: "rdp", domain: "CORP", scaleMode: "fit", clipboardSync: true },
  };
  const merged = mergeConnectionProfileOptions(profile, {
    rdpDomain: "LAB",
    rdpScaleMode: "clip",
    rdpClipboardSync: undefined,
  });
  assert.deepEqual(merged.details, { protocol: "rdp", domain: "LAB", scaleMode: "clip" });
  assert.deepEqual(merged.options, { terminalHighlightEnabled: true });
  assert.equal(profile.details.domain, "CORP");
});
