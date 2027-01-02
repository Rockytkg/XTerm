import { createLogger } from "../../../logger.ts";
import { createServiceRunner } from "../../../../services/ipc/serviceRunner.ts";

const runTrzszRequest = createServiceRunner({
  logger: createLogger("frontend.terminal.trzsz.ipc"),
  module: "trzsz",
});

export interface TrzszEntryDescriptor {
  entryId: string;
  kind: string;
  name: string;
  size: number;
  modified?: number | null;
}

interface TrzszChunkResult {
  dataBase64: string;
  bytesRead: number;
}

interface TrzszBeginDownloadResult {
  transferId: string;
  entry: TrzszEntryDescriptor;
}

interface TrzszChecksumResult {
  checksumId: string;
  digestBase64: string;
}

export function registerDragPaths(paths: string[]): Promise<TrzszEntryDescriptor[]> {
  return runTrzszRequest("trzsz_register_drag_paths", { paths });
}

export function chooseUploadEntries(request: {
  directory?: boolean;
  title?: string;
  allFilesLabel?: string;
}): Promise<TrzszEntryDescriptor[]> {
  return runTrzszRequest("trzsz_choose_upload_entries", { request });
}

export function chooseDownloadDirectory(request: {
  title?: string;
}): Promise<TrzszEntryDescriptor | null> {
  return runTrzszRequest("trzsz_choose_download_directory", { request });
}

export function listDirectory(entryId: string): Promise<TrzszEntryDescriptor[]> {
  return runTrzszRequest("trzsz_list_directory", { request: { entryId } });
}

export function readFileChunk(request: {
  entryId: string;
  offset: number;
  length: number;
}): Promise<TrzszChunkResult> {
  return runTrzszRequest("trzsz_read_file_chunk", { request });
}

export function ensureDirectory(request: {
  directoryId: string;
  name: string;
}): Promise<TrzszEntryDescriptor> {
  return runTrzszRequest("trzsz_ensure_directory", { request });
}

export function beginDownload(request: {
  directoryId: string;
  fileName: string;
}): Promise<TrzszBeginDownloadResult> {
  return runTrzszRequest("trzsz_begin_download", { request });
}

export function writeDownloadChunk(request: {
  transferId: string;
  dataBase64: string;
}): Promise<void> {
  return runTrzszRequest("trzsz_write_download_chunk", { request });
}

export function finishDownload(request: { transferId: string; aborted?: boolean }): Promise<void> {
  return runTrzszRequest("trzsz_finish_download", {
    request: { transferId: request.transferId, aborted: request.aborted ?? false },
  });
}

export function finishUploadChecksum(entryId: string): Promise<TrzszChecksumResult> {
  return runTrzszRequest("trzsz_finish_upload_checksum", { request: { entryId } });
}

export function getDownloadChecksum(checksumId: string): Promise<TrzszChecksumResult> {
  return runTrzszRequest("trzsz_get_download_checksum", { request: { checksumId } });
}
