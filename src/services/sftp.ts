import { createLogger } from "../utils/logger.ts";
import { createServiceRunner } from "./ipc/serviceRunner.ts";
import { base64ToBytes } from "../utils/base64.ts";
import { asByteView } from "../utils/bytes.ts";

export interface SftpRemoteEntry {
  name: string;
  path: string;
  kind?: string;
  size?: number;
  [key: string]: any;
}

export interface SftpListResult {
  entries: SftpRemoteEntry[];
  parent: string | null;
  path: string;
  [key: string]: any;
}

export interface SftpTransferRequest {
  connectionId: string;
  sessionId: string;
  transferId?: string;
  direction?: string;
  localPath?: string;
  remotePath?: string;
  remoteParentPath?: string;
  remoteName?: string;
  uploadConflictAction?: string;
  [key: string]: any;
}

export interface SftpBackendTransfer {
  transferId: string;
  name?: string;
  direction?: string;
  status?: string;
  total?: number;
  transferred?: number;
  error?: string | null;
  [key: string]: any;
}

export interface SftpFileStat {
  size?: number;
  modified?: number;
  mime?: string;
  [key: string]: any;
}

export interface SftpPreviewHandle {
  id: string;
  url?: string | null;
  [key: string]: any;
}

const sftpLogger = createLogger("frontend.sftp.ipc");

const runSftpRequest = createServiceRunner({
  logger: sftpLogger,
  module: "sftp",
});

// 预览 id 同时是回环资源访问令牌，禁止写入 IPC 日志。
const runPreviewRequest = createServiceRunner({
  logger: sftpLogger,
  module: "sftp.preview",
  defaults: {
    level: "debug",
    summarizePayload: () => undefined,
    summarizeResult: () => undefined,
  },
});

export function closeSftpSession(connectionId: string, sessionId: string): Promise<unknown> {
  return runSftpRequest("sftp_close_session", { request: { connectionId, sessionId } });
}

export function listRemoteSftp(
  connectionId: string,
  sessionId: string,
  path: string,
): Promise<SftpListResult> {
  return runSftpRequest(
    "sftp_list_remote",
    { request: { connectionId, sessionId, path } },
    { level: "debug" },
  );
}

export function transferSftp(request: SftpTransferRequest): Promise<string | null> {
  return runSftpRequest("sftp_transfer", { request });
}

export function listSftpTransfers(
  connectionId: string,
  sessionId: string,
): Promise<SftpBackendTransfer[]> {
  return runSftpRequest("sftp_transfer_list", { request: { connectionId, sessionId } });
}

export function pauseSftpTransfer(transferId: string): Promise<unknown> {
  return runSftpRequest("sftp_transfer_pause", { request: { transferId } });
}

export function resumeSftpTransfer(transferId: string): Promise<unknown> {
  return runSftpRequest("sftp_transfer_resume", { request: { transferId } });
}

export function cancelSftpTransfer(transferId: string): Promise<unknown> {
  return runSftpRequest("sftp_transfer_cancel", { request: { transferId } });
}

export function chooseSftpDownloadPath(request: Record<string, unknown>): Promise<string | null> {
  return runSftpRequest("sftp_choose_download_path", { request });
}

export function chooseSftpUploadFiles(request: Record<string, unknown>): Promise<string[]> {
  return runSftpRequest("sftp_choose_upload_files", { request });
}

export function deleteRemoteSftp(
  connectionId: string,
  sessionId: string,
  paths: string[],
): Promise<unknown> {
  return runSftpRequest("sftp_delete", { request: { connectionId, sessionId, paths } });
}

export function createRemoteSftpDir(
  connectionId: string,
  sessionId: string,
  parentPath: string,
  name: string,
): Promise<unknown> {
  return runSftpRequest("sftp_create_dir", {
    request: { connectionId, sessionId, parentPath, name },
  });
}

export function createRemoteSftpFile(
  connectionId: string,
  sessionId: string,
  parentPath: string,
  name: string,
): Promise<unknown> {
  return runSftpRequest("sftp_create_file", {
    request: { connectionId, sessionId, parentPath, name },
  });
}

export function readRemoteSftpFile(
  connectionId: string,
  sessionId: string,
  path: string,
): Promise<string> {
  return runSftpRequest("sftp_read_file", { request: { connectionId, sessionId, path } });
}

export function openSftpPreview(
  connectionId: string,
  sessionId: string,
  path: string,
  kind: string,
  mime: string,
  size: number,
): Promise<SftpPreviewHandle> {
  return runPreviewRequest("preview_open", {
    request: { connectionId, sessionId, path },
    kind,
    mime,
    size,
  });
}

export function closeSftpPreview(id: string): Promise<unknown> {
  return runPreviewRequest("preview_close", { id });
}

export function findPreviewPage(
  id: string,
  query: string,
  index: number,
  backward: boolean,
  count: number,
): Promise<number | null> {
  return runPreviewRequest("preview_find", { id, query, index, backward, count });
}

export function previewSheets(id: string): Promise<any> {
  return runPreviewRequest("preview_sheets", { id });
}

export function previewWindow(id: string, range: Record<string, unknown>): Promise<any[]> {
  return runPreviewRequest("preview_window", { id, ...range });
}

export function findPreviewCell(id: string, query: string, index: number): Promise<any> {
  return runPreviewRequest("preview_cell_find", { id, query, index });
}

export function readPreviewPage(id: string, index: number): Promise<any> {
  return runPreviewRequest("preview_page", { id, index });
}

// Tauri 原始字节响应仅在自定义协议 IPC（Windows/Linux）下为 ArrayBuffer；macOS/iOS 的
// WKWebView 只走 postMessage+JSON 通道，Raw 响应会退化为数字数组（比 base64 更差）。
// 首次读取前以空字节命令探测通道能力并缓存，不支持时回退 base64 读取。
let bytesIpcSupported: Promise<boolean> | undefined;
function supportsBytesIpc(): Promise<boolean> {
  // 同时打开多个预览时共享尚未完成的探测。
  bytesIpcSupported ??= Promise.resolve()
    .then(() => runSftpRequest("sftp_ipc_bytes_probe", undefined, { level: "debug" }))
    .then((result) => result instanceof ArrayBuffer)
    .catch(() => false);
  return bytesIpcSupported;
}

// 预览读取：优先原始字节通道，返回 Uint8Array
export async function readRemoteSftpFileBytes(id: string): Promise<Uint8Array<ArrayBuffer>> {
  if (!(await supportsBytesIpc())) {
    return base64ToBytes(
      await runPreviewRequest<string>("sftp_read_file_base64", { id }),
    ) as Uint8Array<ArrayBuffer>;
  }
  const view = asByteView(await runPreviewRequest("sftp_read_file_bytes", { id }));
  // 底层只来自 ArrayBuffer 或数值数组，不存在 SharedArrayBuffer，满足 BlobPart 约束。
  return view as Uint8Array<ArrayBuffer>;
}

export function writeRemoteSftpFile(
  connectionId: string,
  sessionId: string,
  path: string,
  content: string,
): Promise<SftpFileStat> {
  return runSftpRequest("sftp_write_file", {
    request: { connectionId, sessionId, path, content },
  });
}

export function statRemoteSftpFile(
  connectionId: string,
  sessionId: string,
  path: string,
  sniff = true,
): Promise<SftpFileStat> {
  return runSftpRequest(
    "sftp_stat_file",
    { request: { connectionId, sessionId, path, sniff } },
    { level: "debug" },
  );
}

export function renameRemoteSftp(
  connectionId: string,
  sessionId: string,
  fromPath: string,
  toParentPath: string,
  toName: string,
  conflictAction = "create",
): Promise<unknown> {
  return runSftpRequest("sftp_rename", {
    request: { connectionId, sessionId, fromPath, toParentPath, toName, conflictAction },
  });
}
