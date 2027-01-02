import { listen } from "@tauri-apps/api/event";
import { createLogger } from "../utils/logger.ts";
import { createEventBridge } from "../utils/eventBridge.ts";
import type { FileServiceConfig } from "../services/fileService.ts";

const logger = createLogger("frontend.file_service.events");

export interface FileServiceTransferEvent {
  transferId?: string;
  name?: string;
  direction?: string;
  peer?: string;
  transferred?: number;
  total?: number;
  startedAtMs?: number;
  updatedAtMs?: number;
  done?: boolean;
  error?: string | null;
}

type FileServiceConfigEvent = Partial<FileServiceConfig>;

export const observeFileTransfers = createEventBridge<FileServiceTransferEvent>({
  eventName: "file-transfer",
  logName: "file_service.transfer",
  logger,
  subscribe: listen,
});
export const observeFileServiceConfig = createEventBridge<FileServiceConfigEvent>({
  eventName: "file-service-config",
  logName: "file_service.config",
  logger,
  subscribe: listen,
});
