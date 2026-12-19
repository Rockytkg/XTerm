import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";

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
  return invoke("ssh_jump_answer", { token, answer });
}
