import assert from "node:assert/strict";
import test from "node:test";
import { formatConnectionError, isConnectionNotActiveError } from "../src/services/ipc/errors.js";
import zhCN from "../src/i18n/locales/zh-CN.js";
import enUS from "../src/i18n/locales/en-US.js";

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
