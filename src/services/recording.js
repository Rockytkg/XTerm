import { createLogger } from "../utils/logger";
import { createServiceRunner } from "./ipc/serviceRunner";

const recordingLogger = createLogger("frontend.recording.service");

const runRecordingRequest = createServiceRunner({
  logger: recordingLogger,
  module: "recording",
});

export function chooseSessionRecordingFile(request) {
  return runRecordingRequest("session_recording_choose_file", { request });
}

export function appendSessionRecording(request) {
  // 追加内容为大段终端文本，日志默认摘要在 core 截断前仍可能含片段，故只记录长度。
  return runRecordingRequest(
    "session_recording_append",
    { request },
    {
      summarizePayload: (payload) => ({
        path: payload?.request?.path,
        dataLength: payload?.request?.data?.length ?? 0,
      }),
    },
  );
}
