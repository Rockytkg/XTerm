import { invokeIpc } from "./core";

/**
 * 生成 service 模块共用的请求包装：把模块 logger 与 module 上下文一次性交给
 * invokeIpc 绑定，避免重复 withContext。默认请求与成功日志均为 info，调用方
 * 显式传 level 时成功日志默认沿用同一级别。
 */
export function createServiceRunner({ logger, module }) {
  return function runServiceRequest(command, payload, options = {}) {
    return invokeIpc(command, payload, {
      scope: logger,
      context: { module, ...(options.context || {}) },
      action: options.action || command,
      requestId: options.requestId,
      level: options.level || "info",
      successLevel: options.successLevel || options.level || "info",
      failureLevel: options.failureLevel,
      summarizePayload: options.summarizePayload,
      summarizeResult: options.summarizeResult,
    });
  };
}
