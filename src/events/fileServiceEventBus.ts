import { listen } from "@tauri-apps/api/event";
import { createLogger } from "../utils/logger.ts";
import { createEventBridge } from "../utils/eventBridge.ts";

const logger = createLogger("frontend.file_service.events");

export interface FileServiceTransferEvent {
  transferId?: string;
  [key: string]: any;
}

export interface FileServiceConfigEvent {
  [key: string]: any;
}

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
