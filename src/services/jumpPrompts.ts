import { listen } from "@tauri-apps/api/event";
import { createDisposerGroup, type Unsubscribe } from "./nativeEvents.ts";
import { invokeIpc } from "./ipc/core.ts";

export type JumpPrompt =
  | {
      token: number;
      index: number;
      host: string;
      port: number;
      algorithm: string;
      fingerprint: string;
      changed: boolean;
    }
  | {
      token: number;
      index: number;
      host: string;
      port: number;
      user: string;
      authMethod: string;
      missing: boolean;
      invalidKey?: boolean;
    };

export type JumpAnswer =
  | { mode: "cancel" | "once" | "save" }
  | { mode: "password"; username: string; password: string }
  | { mode: "key"; username: string; privateKey: string; passphrase: string };

export function listenForJumpPrompts(
  add: (prompt: JumpPrompt) => void,
  remove: (token: number) => void,
): Promise<Unsubscribe> {
  const group = createDisposerGroup();
  return (async () => {
    try {
      await Promise.all([
        group.track(listen<number>("ssh-jump-close", ({ payload }) => remove(payload))),
        group.track(listen<JumpPrompt>("ssh-jump-prompt", ({ payload }) => add(payload))),
      ]);
      return group.dispose;
    } catch (error) {
      group.dispose();
      throw error;
    }
  })();
}

export function answerJump(token: number, answer: JumpAnswer): Promise<unknown> {
  return invokeIpc("ssh_jump_answer", { token, answer }, { level: "info" });
}
