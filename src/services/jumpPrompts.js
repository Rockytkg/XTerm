import { listen } from "@tauri-apps/api/event";
import { invokeIpc } from "./ipc/core.js";

export async function listenForJumpPrompts(add, remove) {
  const close = await listen("ssh-jump-close", ({ payload }) => remove(payload));
  try {
    const open = await listen("ssh-jump-prompt", ({ payload }) => add(payload));
    return () => {
      open();
      close();
    };
  } catch (error) {
    close();
    throw error;
  }
}

export function answerJump(token, answer) {
  return invokeIpc("ssh_jump_answer", { token, answer }, { level: "info" });
}
