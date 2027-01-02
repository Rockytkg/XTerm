import { getConnection as getConnectionProfile, updateConnectionProfile } from "./workspace.ts";
import { mergeConnectionProfileOptions } from "../utils/connectionProfileOptions.ts";
import type { ConnectionListItemPatch, ConnectionProfile } from "../stores/connectionTypes.ts";

export type ConnectionProfileMutator = (
  profile: ConnectionProfile,
) => ConnectionProfile | null | undefined | Promise<ConnectionProfile | null | undefined>;

export type ConnectionProfileWriter = ReturnType<typeof createConnectionProfileWriter>;

/**
 * 连接档案统一写通道：按 ConnectionId 串行执行“读取最新全量 → 变换 → PUT”，
 * 避免侧边栏选项开关与凭证保存/免询问开关并发读改写互相覆盖。
 */
export function createConnectionProfileWriter({
  fetchProfile = async (id: string) => (await getConnectionProfile(id)) as ConnectionProfile | null,
  saveProfile = async (id: string, profile: ConnectionProfile) => {
    await updateConnectionProfile(id, profile);
  },
  refreshList,
  patchCatalog,
}: {
  fetchProfile?: (id: string) => Promise<ConnectionProfile | null | undefined>;
  saveProfile?: (id: string, profile: ConnectionProfile) => Promise<unknown>;
  refreshList?: () => Promise<unknown> | unknown;
  patchCatalog?: (id: string, patch: ConnectionListItemPatch) => unknown;
} = {}) {
  const queues = new Map<string, Promise<unknown>>();
  const optimisticPatches = new Map<string, ConnectionListItemPatch>();

  function enqueue<T>(
    id: string,
    execute: () => Promise<T>,
    { reconcileOnError = false, hasOptimisticPatch = false } = {},
  ): Promise<T> {
    const task = async (): Promise<T> => {
      try {
        return await execute();
      } catch (error) {
        if (reconcileOnError && refreshList) {
          try {
            await refreshList();
          } catch {
            // 刷新失败不掩盖原始写入错误。
          }
        }
        if (hasOptimisticPatch && queues.get(id) !== result) {
          const merged = optimisticPatches.get(id);
          if (merged) patchCatalog?.(id, merged);
        }
        throw error;
      }
    };
    const previous = queues.get(id);
    // 队列空闲时同步启动任务，确保首个读取请求在调用栈内发出；忙时挂到前一个任务收尾之后。
    const result: Promise<T> = previous ? previous.then(task, task) : task();
    queues.set(id, result);
    const cleanup = () => {
      if (queues.get(id) === result) {
        queues.delete(id);
        optimisticPatches.delete(id);
      }
    };
    result.then(cleanup, cleanup);
    return result;
  }

  function updateProfileById(
    id: string,
    mutator: ConnectionProfileMutator,
    { reconcileOnError = false }: { reconcileOnError?: boolean } = {},
  ): Promise<boolean> {
    if (!id) return Promise.resolve(false);
    return enqueue(
      id,
      async () => {
        const profile = await fetchProfile(id);
        if (!profile) throw new Error(`Connection '${id}' not found`);
        const next = await mutator(profile);
        if (!next) return false;
        await saveProfile(id, next);
        return true;
      },
      { reconcileOnError },
    );
  }

  function updateConnectionOptions(id: string, patch: ConnectionListItemPatch): Promise<boolean> {
    if (!id) return Promise.resolve(false);
    if (patchCatalog) {
      optimisticPatches.set(id, { ...(optimisticPatches.get(id) || {}), ...patch });
      patchCatalog(id, patch);
    }
    return enqueue(
      id,
      async () => {
        const profile = await fetchProfile(id);
        if (!profile) throw new Error(`Connection '${id}' not found`);
        const next = mergeConnectionProfileOptions(profile, patch) as ConnectionProfile;
        await saveProfile(id, next);
        return true;
      },
      { reconcileOnError: true, hasOptimisticPatch: Boolean(patchCatalog) },
    );
  }

  return { updateConnectionOptions, updateProfileById };
}
