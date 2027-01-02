import { invokeIpc } from "../../../../services/ipc/core.ts";

const cmd =
  <T = any>(name: string) =>
  (request: Record<string, unknown> = {}) =>
    invokeIpc<T>(name, { request }, { level: "info" });

export function registerDragPaths(paths: unknown) {
  return invokeIpc<any[]>("trzsz_register_drag_paths", { paths }, { level: "info" });
}

export const chooseUploadEntries = cmd("trzsz_choose_upload_entries");
export const chooseDownloadDirectory = cmd("trzsz_choose_download_directory");
export const listDirectory = (entryId: unknown) =>
  invokeIpc<any[]>("trzsz_list_directory", { request: { entryId } }, { level: "info" });
export const readFileChunk = cmd("trzsz_read_file_chunk");
export const ensureDirectory = cmd("trzsz_ensure_directory");
export const beginDownload = cmd("trzsz_begin_download");
export const writeDownloadChunk = cmd("trzsz_write_download_chunk");
export const finishDownload = ({
  transferId,
  aborted = false,
}: {
  transferId: unknown;
  aborted?: boolean;
}) =>
  invokeIpc<any>("trzsz_finish_download", { request: { transferId, aborted } }, { level: "info" });
export const finishUploadChecksum = (entryId: unknown) =>
  invokeIpc<any>("trzsz_finish_upload_checksum", { request: { entryId } }, { level: "info" });
export const getDownloadChecksum = (checksumId: unknown) =>
  invokeIpc<any>("trzsz_get_download_checksum", { request: { checksumId } }, { level: "info" });
