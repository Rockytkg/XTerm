import { createLogger } from "../utils/logger.ts";

const logger = createLogger("frontend.workspace.config_mutator");

/**
 * 配置写事务串行队列：串行执行 mutation → applyConfig，失败时拉取 reconcile 快照回滚
 * 再抛给调用方；用 revision/pending 计数阻止 hydrate 和外部推送回写在途变更。
 */
export function createConfigMutator<TSnapshot, TApplied = TSnapshot>({
  applyConfig,
  reconcile,
  scope,
}: {
  applyConfig: (snapshot: TSnapshot) => TApplied;
  reconcile: () => Promise<unknown>;
  scope: string;
}) {
  let configRevision = 0;
  let mutationChain: Promise<unknown> = Promise.resolve();
  let pendingMutations = 0;

  function currentRevision(): number {
    return configRevision;
  }

  function isStale(revision: number): boolean {
    return revision !== configRevision || pendingMutations > 0;
  }

  // 外部事件只在无本地写事务时推进 revision，调用方据此落状态，避免覆盖在途变更。
  function beginExternalUpdate(): boolean {
    if (pendingMutations > 0) return false;
    configRevision += 1;
    return true;
  }

  function mutate(operation: () => Promise<TSnapshot>): Promise<TApplied> {
    configRevision += 1;
    pendingMutations += 1;
    const run = async (): Promise<TApplied> => {
      try {
        return applyConfig(await operation());
      } catch (error) {
        try {
          await reconcile();
        } catch (refreshError) {
          logger.error(`${scope}.reconcile.failed`, refreshError);
        }
        throw error;
      } finally {
        pendingMutations -= 1;
      }
    };
    const result = mutationChain.then(run, run);
    mutationChain = result.catch(() => undefined);
    return result;
  }

  return { beginExternalUpdate, currentRevision, isStale, mutate };
}
