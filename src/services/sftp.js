import { invokeIpc } from "./ipc/core";
import { base64ToBytes } from "../utils/base64.js";
import { asByteView } from "../utils/bytes.js";

export function closeSftpSession(connectionId, sessionId) {
  return invokeIpc(
    "sftp_close_session",
    { request: { connectionId, sessionId } },
    { level: "info" },
  );
}

export function listRemoteSftp(connectionId, sessionId, path) {
  return invokeIpc(
    "sftp_list_remote",
    { request: { connectionId, sessionId, path } },
    { level: "debug" },
  );
}

export function transferSftp(request) {
  return invokeIpc("sftp_transfer", { request }, { level: "info" });
}

export function listSftpTransfers(connectionId, sessionId) {
  return invokeIpc(
    "sftp_transfer_list",
    { request: { connectionId, sessionId } },
    { level: "info" },
  );
}

export function pauseSftpTransfer(transferId) {
  return invokeIpc("sftp_transfer_pause", { request: { transferId } }, { level: "info" });
}

export function resumeSftpTransfer(transferId) {
  return invokeIpc("sftp_transfer_resume", { request: { transferId } }, { level: "info" });
}

export function cancelSftpTransfer(transferId) {
  return invokeIpc("sftp_transfer_cancel", { request: { transferId } }, { level: "info" });
}

export function chooseSftpDownloadPath(request) {
  return invokeIpc("sftp_choose_download_path", { request }, { level: "info" });
}

export function chooseSftpUploadFiles(request) {
  return invokeIpc("sftp_choose_upload_files", { request }, { level: "info" });
}

export function deleteRemoteSftp(connectionId, sessionId, paths) {
  return invokeIpc(
    "sftp_delete",
    { request: { connectionId, sessionId, paths } },
    { level: "info" },
  );
}

export function createRemoteSftpDir(connectionId, sessionId, parentPath, name) {
  return invokeIpc(
    "sftp_create_dir",
    {
      request: { connectionId, sessionId, parentPath, name },
    },
    { level: "info" },
  );
}

export function createRemoteSftpFile(connectionId, sessionId, parentPath, name) {
  return invokeIpc(
    "sftp_create_file",
    {
      request: { connectionId, sessionId, parentPath, name },
    },
    { level: "info" },
  );
}

export function readRemoteSftpFile(connectionId, sessionId, path) {
  return invokeIpc(
    "sftp_read_file",
    { request: { connectionId, sessionId, path } },
    { level: "info" },
  );
}

// 预览 id 同时是回环资源访问令牌，禁止写入 IPC 日志。
function previewIpc(command, payload) {
  return invokeIpc(command, payload, {
    level: "debug",
    summarizePayload: () => undefined,
    summarizeResult: () => undefined,
  });
}

export function openSftpPreview(connectionId, sessionId, path, kind, mime, size) {
  return previewIpc("preview_open", {
    request: { connectionId, sessionId, path },
    kind,
    mime,
    size,
  });
}

export function closeSftpPreview(id) {
  return previewIpc("preview_close", { id });
}

export function findPreviewPage(id, query, index, backward, count) {
  return previewIpc("preview_find", { id, query, index, backward, count });
}

export function previewSheets(id) {
  return previewIpc("preview_sheets", { id });
}

export function previewWindow(id, range) {
  return previewIpc("preview_window", { id, ...range });
}

export function findPreviewCell(id, query, index) {
  return previewIpc("preview_cell_find", { id, query, index });
}

export function readPreviewPage(id, index) {
  return previewIpc("preview_page", { id, index });
}

// Tauri 原始字节响应仅在自定义协议 IPC（Windows/Linux）下为 ArrayBuffer；macOS/iOS 的
// WKWebView 只走 postMessage+JSON 通道，Raw 响应会退化为数字数组（比 base64 更差）。
// 首次读取前以空字节命令探测通道能力并缓存，不支持时回退 base64 读取。
let bytesIpcSupported;
function supportsBytesIpc() {
  // 同时打开多个预览时共享尚未完成的探测。
  bytesIpcSupported ??= Promise.resolve()
    .then(() => invokeIpc("sftp_ipc_bytes_probe", undefined, { level: "debug" }))
    .then((result) => result instanceof ArrayBuffer)
    .catch(() => false);
  return bytesIpcSupported;
}

// 预览读取：优先原始字节通道，返回 Uint8Array
export async function readRemoteSftpFileBytes(id) {
  if (!(await supportsBytesIpc())) {
    return base64ToBytes(await previewIpc("sftp_read_file_base64", { id }));
  }
  return asByteView(await previewIpc("sftp_read_file_bytes", { id }));
}

export function writeRemoteSftpFile(connectionId, sessionId, path, content) {
  return invokeIpc(
    "sftp_write_file",
    {
      request: { connectionId, sessionId, path, content },
    },
    { level: "info" },
  );
}

export function statRemoteSftpFile(connectionId, sessionId, path, sniff = true) {
  return invokeIpc(
    "sftp_stat_file",
    { request: { connectionId, sessionId, path, sniff } },
    { level: "debug" },
  );
}

export function renameRemoteSftp(
  connectionId,
  sessionId,
  fromPath,
  toParentPath,
  toName,
  conflictAction = "create",
) {
  return invokeIpc(
    "sftp_rename",
    {
      request: { connectionId, sessionId, fromPath, toParentPath, toName, conflictAction },
    },
    { level: "info" },
  );
}
