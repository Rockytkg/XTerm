import { base64ToBytes, bytesToBase64 } from "../../../base64.ts";
import { EMPTY_MD5 } from "./constants.ts";
import { TransferError } from "./errors.ts";
import {
  beginDownload,
  chooseUploadEntries,
  ensureDirectory,
  finishDownload,
  finishUploadChecksum,
  getDownloadChecksum,
  listDirectory,
  readFileChunk,
  registerDragPaths,
  writeDownloadChunk,
} from "./ipc.ts";
import type { TrzszEntryDescriptor } from "./ipc.ts";

export interface TrzszMessages {
  chooseUploadTitle: string;
  chooseUploadDirectoryTitle: string;
  chooseDownloadDirectoryTitle: string;
  allFilesLabel: string;
  formatSavedFiles: (fileNames: string[], destination?: string) => string;
}

export interface TrzszFileReader {
  getPathId(): number;
  getRelPath(): string[];
  isDir(): boolean;
  getSize(): number;
  readFile(buffer: { byteLength: number }): Promise<Uint8Array>;
  consumeDigest?(data: Uint8Array): unknown;
  finishDigest?(): Promise<Uint8Array>;
  closeFile?(): void | Promise<void>;
}

export interface TrzszFileWriter {
  getFileName(): string;
  getLocalName(): string;
  isDir(): boolean;
  writeFile(bytes: Uint8Array): Promise<void>;
  getDigest(): Promise<Uint8Array>;
  closeFile(): Promise<void>;
  deleteFile?(): Promise<string>;
}

export interface TrzszClosableFile {
  isDir(): boolean;
  closeFile?(): void | Promise<void>;
}

export interface TrzszSaveParam {
  root: TrzszEntryDescriptor;
  maps: Map<unknown, string>;
}

export function checkDuplicateNames(files: Array<{ getRelPath: () => string[] }>) {
  const names = new Set<string>();
  for (const file of files) {
    const name = file.getRelPath().join("/");
    if (names.has(name)) throw new TransferError(`Duplicate name: ${name}`);
    names.add(name);
  }
}

class TauriFileReader implements TrzszFileReader {
  _pathId: number;
  _relPath: string[];
  _entry: TrzszEntryDescriptor;
  _directory: boolean;
  _offset = 0;
  _closed = false;

  constructor(pathId: number, relPath: string[], entry: TrzszEntryDescriptor, directory = false) {
    this._pathId = pathId;
    this._relPath = relPath;
    this._entry = entry;
    this._directory = directory;
  }

  getPathId(): number {
    return this._pathId;
  }

  getRelPath(): string[] {
    return this._relPath;
  }

  isDir(): boolean {
    return this._directory;
  }

  getSize(): number {
    return Number(this._entry?.size || 0);
  }

  async readFile(buffer: { byteLength: number }): Promise<Uint8Array> {
    if (this._closed || this._directory || this._offset >= this.getSize()) return new Uint8Array();
    const length = Math.min(buffer.byteLength, this.getSize() - this._offset);
    const chunk = await readFileChunk({
      entryId: this._entry.entryId,
      offset: this._offset,
      length,
    });
    const bytes = base64ToBytes(chunk?.dataBase64);
    this._offset += bytes.length;
    return bytes;
  }

  consumeDigest(_data?: Uint8Array) {}

  async finishDigest(): Promise<Uint8Array> {
    const result = await finishUploadChecksum(this._entry.entryId);
    return base64ToBytes(result?.digestBase64);
  }

  closeFile() {
    this._closed = true;
  }
}

class TauriFileWriter implements TrzszFileWriter {
  _fileName: string;
  _localName: string;
  _directory: boolean;
  _directoryId: string;
  _transfer: Awaited<ReturnType<typeof beginDownload>> | null;
  _closed = false;
  _chain: Promise<unknown> = Promise.resolve();

  constructor({
    fileName,
    localName,
    directory = false,
    directoryId = "",
    transfer = null,
  }: {
    fileName: string;
    localName: string;
    directory?: boolean;
    directoryId?: string;
    transfer?: Awaited<ReturnType<typeof beginDownload>> | null;
  }) {
    this._fileName = fileName;
    this._localName = localName;
    this._directory = directory;
    this._directoryId = directoryId;
    this._transfer = transfer;
  }

  getFileName(): string {
    return this._fileName;
  }

  getLocalName(): string {
    return this._localName;
  }

  isDir(): boolean {
    return this._directory;
  }

  async writeFile(bytes: Uint8Array): Promise<void> {
    if (this._directory || !bytes?.length) return;
    this._chain = this._chain.then(async () => {
      const transfer = await this._ensureTransfer();
      await writeDownloadChunk({
        transferId: transfer.transferId,
        dataBase64: bytesToBase64(bytes, true),
      });
    });
    await this._chain;
  }

  async _ensureTransfer() {
    if (!this._transfer) {
      this._transfer = await beginDownload({
        directoryId: this._directoryId,
        fileName: this._fileName,
      });
      this._localName = this._transfer.entry?.name || this._localName;
    }
    return this._transfer;
  }

  async closeFile(): Promise<void> {
    if (this._closed || this._directory) return;
    this._closed = true;
    await this._chain;
    // 零字节文件不会触发任何 writeFile，关闭时补建空文件再走完成流程，
    // 对齐上游 trzsz.js 打开保存句柄即创建本地文件的语义
    const transfer = await this._ensureTransfer();
    await finishDownload({ transferId: transfer.transferId, aborted: false });
  }

  async getDigest(): Promise<Uint8Array> {
    if (this._directory || !this._transfer?.transferId) return EMPTY_MD5;
    const result = await getDownloadChecksum(this._transfer.transferId);
    return base64ToBytes(result?.digestBase64);
  }

  async deleteFile(): Promise<string> {
    // 标记关闭，保证随后 cleanup() 里的 closeFile 不会对同一个 transfer
    // 再走一次 finishDownload（后端当前幂等，但语义上必须只完成一次）。
    this._closed = true;
    if (this._transfer?.transferId) {
      await finishDownload({ transferId: this._transfer.transferId, aborted: true });
    }
    return "";
  }
}

async function collectTauriReaders(
  entry: TrzszEntryDescriptor,
  pathId: number,
  relPath: string[],
  output: TauriFileReader[],
): Promise<void> {
  const isDirectory = entry.kind === "directory";
  output.push(new TauriFileReader(pathId, relPath, entry, isDirectory));
  if (!isDirectory) return;
  const children = await listDirectory(entry.entryId);
  for (const child of children) {
    await collectTauriReaders(child, pathId, [...relPath, child.name], output);
  }
}

async function entriesToReaders(
  entries: readonly TrzszEntryDescriptor[],
): Promise<TauriFileReader[]> {
  const readers: TauriFileReader[] = [];
  for (const [index, entry] of entries.entries()) {
    await collectTauriReaders(entry, index, [entry.name], readers);
  }
  return readers;
}

export async function chooseSendFiles({
  directory,
  messages,
}: {
  directory?: boolean;
  messages: TrzszMessages;
}): Promise<TauriFileReader[] | undefined> {
  const entries = await chooseUploadEntries({
    directory,
    title: directory ? messages.chooseUploadDirectoryTitle : messages.chooseUploadTitle,
    allFilesLabel: messages.allFilesLabel,
  });
  if (!entries?.length) return undefined;
  return entriesToReaders(entries);
}

export async function parseDragPaths(paths: string[]): Promise<TauriFileReader[]> {
  return entriesToReaders(await registerDragPaths(paths));
}

export async function openSaveFile(
  saveParam: TrzszSaveParam,
  encodedName: string,
  directory?: boolean,
  overwrite?: boolean,
): Promise<TauriFileWriter> {
  if (!directory) {
    return new TauriFileWriter({
      fileName: encodedName,
      localName: encodedName,
      directoryId: saveParam.root.entryId,
    });
  }
  const info = parseDirectoryFileName(encodedName);
  const rootName = await resolveDownloadRootName(
    saveParam,
    info.path_id,
    info.path_name[0],
    overwrite,
  );
  let parent: TrzszEntryDescriptor = saveParam.root;
  const localName = rootName;
  if (info.path_name.length > 1) {
    parent = await ensureNamedDirectory(parent.entryId, rootName);
    for (let index = 1; index < info.path_name.length - 1; index += 1) {
      parent = await ensureNamedDirectory(parent.entryId, info.path_name[index]);
    }
  }
  const fileName = info.path_name[info.path_name.length - 1];
  if (info.is_dir === true) {
    if (info.path_name.length === 1) {
      await ensureNamedDirectory(parent.entryId, rootName);
    } else {
      await ensureNamedDirectory(parent.entryId, fileName);
    }
    return new TauriFileWriter({ fileName, localName, directory: true });
  }
  return new TauriFileWriter({
    fileName,
    localName,
    directoryId: parent.entryId,
  });
}

function parseDirectoryFileName(encodedName: string): {
  path_id: unknown;
  path_name: string[];
  is_dir?: boolean;
} {
  let info: any;
  try {
    info = JSON.parse(encodedName);
  } catch {
    throw new TransferError(`Invalid name: ${encodedName}`);
  }
  if (
    !Array.isArray(info?.path_name) ||
    info.path_name.length < 1 ||
    !Object.hasOwn(info, "path_id")
  ) {
    throw new TransferError(`Invalid name: ${encodedName}`);
  }
  return info;
}

async function resolveDownloadRootName(
  saveParam: TrzszSaveParam,
  pathId: unknown,
  preferredName: string,
  overwrite?: boolean,
): Promise<string> {
  if (overwrite) return preferredName;
  if (saveParam.maps.has(pathId)) return saveParam.maps.get(pathId) as string;
  const name = await getAvailableDirectoryName(saveParam.root.entryId, preferredName);
  saveParam.maps.set(pathId, name);
  return name;
}

async function getAvailableDirectoryName(
  directoryId: string,
  preferredName: string,
): Promise<string> {
  const entries = await listDirectory(directoryId);
  const existing = new Set(entries.map((entry) => entry.name));
  if (!existing.has(preferredName)) return preferredName;
  for (let index = 1; index < 1000; index += 1) {
    const candidate = `${preferredName} (${index})`;
    if (!existing.has(candidate)) return candidate;
  }
  return preferredName;
}

async function ensureNamedDirectory(
  directoryId: string,
  name: string,
): Promise<TrzszEntryDescriptor> {
  const entries = await listDirectory(directoryId);
  const existing = entries.find((entry) => entry.kind === "directory" && entry.name === name);
  if (existing) return existing;
  return ensureDirectory({ directoryId, name });
}
