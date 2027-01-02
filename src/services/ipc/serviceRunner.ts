import { invokeIpc, type IpcLogger, type IpcRequestOptions } from "./core.ts";

interface ServiceRunnerConfig {
  logger: IpcLogger;
  module: string;
  defaults?: IpcRequestOptions;
}

type ServiceRequestRunner = <T = unknown>(
  command: string,
  payload?: object | undefined,
  options?: IpcRequestOptions,
) => Promise<T>;

/**
 * 生成 service 模块共用的请求包装：把模块 logger 与 module 上下文一次性交给
 * invokeIpc 绑定，避免重复 withContext。默认请求与成功日志均为 info，调用方
 * 显式传 level 时成功日志默认沿用同一级别。
 */
export function createServiceRunner({
  logger,
  module,
  defaults,
}: ServiceRunnerConfig): ServiceRequestRunner {
  return function runServiceRequest<T = unknown>(
    command: string,
    payload?: object | undefined,
    options?: IpcRequestOptions,
  ): Promise<T> {
    const level = options?.level ?? defaults?.level ?? "info";
    const hasExtraContext = Boolean(defaults?.context || options?.context);
    return invokeIpc<T>(command, payload, {
      ...defaults,
      ...options,
      scope: logger,
      context: hasExtraContext ? { ...defaults?.context, module, ...options?.context } : { module },
      action: options?.action || defaults?.action || command,
      level,
      successLevel: options?.successLevel ?? defaults?.successLevel ?? level,
    });
  };
}
