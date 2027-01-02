import { inject, provide } from "vue";
import type { InjectionKey } from "vue";
import type { useWorkspaceShellController } from "./useWorkspaceShellController.ts";

export type WorkspaceShellContext = ReturnType<typeof useWorkspaceShellController>;

export const workspaceShellContextKey: InjectionKey<WorkspaceShellContext> =
  Symbol("workspace-shell-context");

export function provideWorkspaceShellContext(context: WorkspaceShellContext): void {
  provide(workspaceShellContextKey, context);
}

export function useWorkspaceShellContext(): WorkspaceShellContext {
  const context = inject(workspaceShellContextKey);
  if (!context) {
    throw new Error("未找到工作区壳层上下文，请确认上层已提供 workspaceShellContext");
  }
  return context;
}
