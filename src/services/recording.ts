import { createLogger } from "../utils/logger.ts";
import { createServiceRunner } from "./ipc/serviceRunner.ts";

const recordingLogger = createLogger("frontend.recording.service");

const runRecordingRequest = createServiceRunner({
  logger: recordingLogger,
  module: "recording",
});

export interface RecordingFileDialogRequest {
  defaultFileName?: string;
  title?: string;
  textFilesLabel?: string;
  allFilesLabel?: string;
  [key: string]: unknown;
}

export interface RecordingAppendRequest {
  path: string;
  data: string;
}

export function chooseSessionRecordingFile(request: RecordingFileDialogRequest): Promise<string> {
  return runRecordingRequest<string>("session_recording_choose_file", { request });
}

export function appendSessionRecording(request: RecordingAppendRequest): Promise<unknown> {
  // 追加内容为大段终端文本，只记录路径与长度，不记录正文。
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
