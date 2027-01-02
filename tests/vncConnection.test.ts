import assert from "node:assert/strict";
import test from "node:test";
import { CONNECTION_PROTOCOLS, isVncProtocol } from "../src/utils/connectionProtocols.ts";
import {
  buildConnectionProfile,
  createProtocolDraft,
} from "../src/components/connection-dialog/connectionDialogModel.ts";
import { mergeConnectionProfileOptions } from "../src/utils/connectionProfileOptions.ts";

const FORM = {
  name: "desktop",
  host: "vnc.example.com",
  port: "5901",
  user: "",
  authMethod: "password",
  viewOnly: true,
  shared: false,
  quality: 3,
  compression: 8,
  scaleMode: "clip",
  clipboardSync: false,
  resizeSession: true,
};
const OPTION_KEYS = [
  "viewOnly",
  "shared",
  "quality",
  "compression",
  "scaleMode",
  "clipboardSync",
  "resizeSession",
] as const;

test("vnc 草稿默认值与 profile 构建/恢复往返一致", () => {
  assert.ok(CONNECTION_PROTOCOLS.includes("vnc") && isVncProtocol("VNC") && !isVncProtocol("ssh"));
  const defaultDraft = createProtocolDraft("vnc");
  assert.deepEqual(
    [defaultDraft.port, defaultDraft.viewOnly, defaultDraft.shared, defaultDraft.quality],
    [5900, false, true, 6],
  );
  const profile = buildConnectionProfile({
    id: "conn-1",
    protocol: "vnc",
    form: FORM,
    savedCredentialId: "cred-9",
  });
  for (const key of OPTION_KEYS) assert.equal(profile.details?.[key], FORM[key], key);
  assert.equal(profile.details?.savedCredentialId, "cred-9");
  const restored = createProtocolDraft("vnc", profile);
  for (const key of OPTION_KEYS) assert.equal(restored[key], FORM[key], key);
  assert.equal(restored.host, FORM.host);
  assert.equal(restored.savedCredentialId, "cred-9");
});

test("侧边栏 vnc 开关合并进 details 而非 options，删除 undefined 项且不修改原 profile", () => {
  const profile = {
    id: "conn-1",
    protocol: "vnc",
    options: { terminalHighlightEnabled: true },
    details: { protocol: "vnc", viewOnly: false, scaleMode: "fit", clipboardSync: true },
  };
  const merged = mergeConnectionProfileOptions(profile, {
    vncViewOnly: true,
    vncScaleMode: "clip",
    vncClipboardSync: undefined,
  });
  assert.deepEqual(merged.details, { protocol: "vnc", viewOnly: true, scaleMode: "clip" });
  assert.deepEqual(merged.options, { terminalHighlightEnabled: true });
  assert.equal(profile.details.viewOnly, false);
});
