import assert from "node:assert/strict";
import test from "node:test";
import { createHostKeyPromptController } from "../src/stores/hostKeyPromptController.ts";

test("host-key prompts require the open request session identity", () => {
  const controller = createHostKeyPromptController();

  assert.equal(controller.setPrompt({ connectionId: "connection-1" }), false);
  assert.equal(controller.hostKeyPrompt.value, null);

  assert.equal(
    controller.setPrompt({
      connectionId: "connection-1",
      sessionId: "pending-session-1",
      fingerprint: "SHA256:test",
    }),
    true,
  );
  assert.equal(controller.hostKeyPrompt.value!.sessionId, "pending-session-1");
});

test("parallel host key prompts survive cancellation of a queued session", () => {
  const controller = createHostKeyPromptController();
  for (const sessionId of ["one", "two", "three"]) {
    controller.setPrompt({ connectionId: "server", sessionId });
  }
  assert.equal(controller.cancelPromptForConnection("server", "two"), true);
  assert.equal(controller.answerPrompt("once")!.prompt.sessionId, "one");
  assert.equal(controller.answerPrompt("cancel")!.prompt.sessionId, "three");
  assert.equal(controller.hostKeyPrompt.value, null);
});
