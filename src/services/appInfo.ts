import { invokeIpc } from "./ipc/core.ts";
import { createCachedPromise } from "./ipc/singleFlight.ts";

export interface AppMetadata {
  version: string;
  author: string;
  author_url: string;
  license: string;
  license_url: string;
  repository_url: string;
  issues_url: string;
}

// 应用元数据是编译期常量，一次运行内不会变化：缓存同一份 Promise，关于页
// 重复进入不再走 IPC；失败时清空缓存，下次调用可重试。
export const getAppMetadata = createCachedPromise(() => invokeIpc<AppMetadata>("app_metadata"));

export function restartApp(): Promise<unknown> {
  return invokeIpc("app_restart");
}
