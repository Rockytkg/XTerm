import assert from "node:assert/strict";
import test from "node:test";
import {
  formatConnectionError,
  isConnectionNotActiveError,
  localizeConnectionError,
} from "../src/services/ipc/errors.ts";
import zhCN from "../src/i18n/locales/zh-CN.ts";
import enUS from "../src/i18n/locales/en-US.ts";

test("formatConnectionError reads the ConnectionError JSON contract", () => {
  const formatted = formatConnectionError(
    '{"code":"connection_not_active","detail":"connection is not active","retryable":false}',
  );

  assert.equal(formatted.code, "connection_not_active");
  assert.equal(formatted.detail, "connection is not active");
  assert.equal(formatted.recoverable, false);
});

test("formatConnectionError normalizes uppercase codes and falls back detail", () => {
  const formatted = formatConnectionError(
    '{"errorCode":"INVALID_REQUEST","message":"bad input","recoverable":false,"detail":null}',
  );

  assert.equal(formatted.code, "invalid_request");
  assert.equal(formatted.message, "bad input");
  assert.equal(formatted.detail, "bad input");
  assert.equal(formatted.recoverable, false);
});

test("formatConnectionError supports TerminalApiError keys in Error.message JSON", () => {
  const error = new Error(
    '{"errorCode":"INTERNAL_ERROR","message":"boom","recoverable":true,"args":{"portName":"COM1"}}',
  );
  const formatted = formatConnectionError(error);

  assert.equal(formatted.code, "internal_error");
  assert.equal(formatted.message, "boom");
  assert.equal(formatted.detail, "boom");
  assert.equal(formatted.recoverable, true);
  assert.deepEqual(formatted.args, { portName: "COM1" });
  assert.ok(zhCN.connectionErrors[formatted.code]);
  assert.ok(enUS.connectionErrors[formatted.code]);
});

test("formatConnectionError supports ConnectionError retryable key and object errors", () => {
  const formatted = formatConnectionError({
    code: "SSH_AUTH_REJECTED",
    detail: "denied",
    retryable: true,
  });

  assert.equal(formatted.code, "ssh_auth_rejected");
  assert.equal(formatted.detail, "denied");
  assert.equal(formatted.recoverable, true);
});

test("formatConnectionError falls back to unknown code and bare string detail", () => {
  const formatted = formatConnectionError("connection refused");

  assert.equal(formatted.code, "unknown");
  assert.equal(formatted.message, "connection refused");
  assert.equal(formatted.detail, "connection refused");
  assert.equal(formatted.recoverable, false);
  assert.equal(formatted.args, undefined);
});

test("formatConnectionError returns fallback for empty input", () => {
  assert.deepEqual(formatConnectionError(null), {
    title: "",
    message: "",
    detail: "",
    code: "unknown",
    recoverable: false,
  });
});

test("isConnectionNotActiveError accepts lowercase and uppercase forms and key aliases", () => {
  assert.equal(
    isConnectionNotActiveError('{"code":"connection_not_active","detail":"gone"}'),
    true,
  );
  assert.equal(
    isConnectionNotActiveError('{"errorCode":"CONNECTION_NOT_ACTIVE","message":"gone"}'),
    true,
  );
  assert.equal(isConnectionNotActiveError({ code: "CONNECTION_NOT_ACTIVE" }), true);
  assert.equal(isConnectionNotActiveError('{"code":"INVALID_REQUEST"}'), false);
  assert.equal(isConnectionNotActiveError("connection is not active"), false);
});

test("localizeConnectionError 命中词条时带参数本地化，未命中回退 detail", () => {
  const t = (key: string, args?: Record<string, unknown>) =>
    args?.port ? `${key}:${args.port}` : key;
  const te = (key: string) => key === "connectionErrors.ssh_connect_timeout";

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
});

test("localizeConnectionError 的 localizeUnknown:false 模式跳过 unknown 词条并保留原始诊断", () => {
  const t = (key: string) => key;
  const te = () => true;

  assert.equal(
    localizeConnectionError(t, te, "socket closed", { localizeUnknown: false }),
    "socket closed",
  );
  assert.equal(localizeConnectionError(t, te, "socket closed"), "connectionErrors.unknown");
});

test("formatConnectionError 缓存归一化对象，重复传入命中同一引用", () => {
  const formatted = formatConnectionError(
    new Error('{"code":"SSH_AUTH_REJECTED","detail":"denied"}'),
  );
  assert.equal(formatConnectionError(formatted), formatted);
  const active = formatConnectionError({ code: "connection_not_active" });
  assert.equal(isConnectionNotActiveError(active), true);
  assert.equal(formatConnectionError(active), active);
});

test("tryParseJson 跳过纯空白字符串，按原文回退 detail", () => {
  const formatted = formatConnectionError("   \n  ");
  assert.equal(formatted.code, "unknown");
  assert.equal(formatted.detail, "   \n  ");
});
