import assert from "node:assert/strict";
import test from "node:test";
import {
  formatConnectionError,
  isConnectionNotActiveError,
  localizeConnectionError,
} from "../src/services/ipc/errors.ts";
import zhCN from "../src/i18n/locales/zh-CN.ts";
import enUS from "../src/i18n/locales/en-US.ts";

test("formatConnectionError normalizes ConnectionError/TerminalApiError shapes and fallbacks", () => {
  const cases: Array<[unknown, string, string, boolean]> = [
    [
      '{"code":"connection_not_active","detail":"gone","retryable":false}',
      "connection_not_active",
      "gone",
      false,
    ],
    [
      '{"errorCode":"INVALID_REQUEST","message":"bad","detail":null}',
      "invalid_request",
      "bad",
      false,
    ],
    [
      new Error(
        '{"errorCode":"INTERNAL_ERROR","message":"boom","recoverable":true,"args":{"portName":"COM1"}}',
      ),
      "internal_error",
      "boom",
      true,
    ],
    [
      { code: "SSH_AUTH_REJECTED", detail: "denied", retryable: true },
      "ssh_auth_rejected",
      "denied",
      true,
    ],
    ["connection refused", "unknown", "connection refused", false],
    ["   \n  ", "unknown", "   \n  ", false],
  ];
  for (const [input, code, detail, recoverable] of cases) {
    const formatted = formatConnectionError(input);
    assert.deepEqual(
      [formatted.code, formatted.detail, formatted.recoverable],
      [code, detail, recoverable],
    );
  }
  assert.ok(zhCN.connectionErrors.internal_error && enUS.connectionErrors.internal_error);
  const formattedInternal = formatConnectionError(cases[2][0]);
  assert.deepEqual(formattedInternal.args, { portName: "COM1" });
  assert.equal(formatConnectionError(cases[1][0]).recoverable, false);
  assert.deepEqual(formatConnectionError(null), {
    title: "",
    message: "",
    detail: "",
    code: "unknown",
    recoverable: false,
  });
  assert.equal(formatConnectionError(42).message, "42");
});

test("formatConnectionError caches results and isConnectionNotActiveError accepts key aliases", () => {
  const formatted = formatConnectionError(
    new Error('{"code":"SSH_AUTH_REJECTED","detail":"denied"}'),
  );
  assert.equal(formatConnectionError(formatted), formatted);
  const inactive = [
    '{"code":"connection_not_active","detail":"gone"}',
    '{"errorCode":"CONNECTION_NOT_ACTIVE"}',
    { code: "CONNECTION_NOT_ACTIVE" },
    formatConnectionError({ code: "connection_not_active" }),
  ];
  for (const value of inactive) assert.equal(isConnectionNotActiveError(value), true);
  assert.equal(isConnectionNotActiveError('{"code":"INVALID_REQUEST"}'), false);
  assert.equal(isConnectionNotActiveError("connection is not active"), false);
});

test("localizeConnectionError localizes known codes and honors localizeUnknown:false", () => {
  const t = (key: string, args?: Record<string, unknown>) =>
    args?.port ? `${key}:${args.port}` : key;
  const te = (key: string) =>
    key === "connectionErrors.ssh_connect_timeout" || key === "connectionErrors.unknown";
  assert.equal(
    localizeConnectionError(t, te, {
      code: "SSH_CONNECT_TIMEOUT",
      args: { port: 22 },
      detail: "raw",
    }),
    "connectionErrors.ssh_connect_timeout:22",
  );
  assert.equal(
    localizeConnectionError(t, te, { code: "UNLISTED_CODE", detail: "raw detail" }),
    "raw detail",
  );
  assert.equal(localizeConnectionError(t, te, null), "");
  assert.equal(
    localizeConnectionError(
      () => "",
      () => true,
      "socket closed",
      { localizeUnknown: false },
    ),
    "socket closed",
  );
  assert.equal(
    localizeConnectionError(
      (key) => key,
      () => true,
      "socket closed",
    ),
    "connectionErrors.unknown",
  );
});
