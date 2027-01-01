import { invokeIpc } from "../../../../services/ipc/core.js";

const cmd = (name) => (request) => invokeIpc(name, { request }, { level: "info" });

export function registerDragPaths(paths) {
  return invokeIpc("trzsz_register_drag_paths", { paths }, { level: "info" });
}

export const chooseUploadEntries = cmd("trzsz_choose_upload_entries");
export const chooseDownloadDirectory = cmd("trzsz_choose_download_directory");
export const listDirectory = (entryId) =>
  invokeIpc("trzsz_list_directory", { request: { entryId } }, { level: "info" });
export const readFileChunk = cmd("trzsz_read_file_chunk");
export const ensureDirectory = cmd("trzsz_ensure_directory");
export const beginDownload = cmd("trzsz_begin_download");
export const writeDownloadChunk = cmd("trzsz_write_download_chunk");
export const finishDownload = ({ transferId, aborted = false }) =>
  invokeIpc("trzsz_finish_download", { request: { transferId, aborted } }, { level: "info" });
export const finishUploadChecksum = (entryId) =>
  invokeIpc("trzsz_finish_upload_checksum", { request: { entryId } }, { level: "info" });
export const getDownloadChecksum = (checksumId) =>
  invokeIpc("trzsz_get_download_checksum", { request: { checksumId } }, { level: "info" });
