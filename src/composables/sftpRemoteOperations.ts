import { listRemoteSftp } from "../services/sftp.ts";
import { normalizeRemotePath } from "./sftpDragNavigation.ts";

export const NAME_CONFLICT_ACTION = {
  CANCEL: "cancel",
  CREATE: "create",
  OVERWRITE: "overwrite",
  RESUME: "resume",
  SKIP: "skip",
};

function mapEntriesByName(entries: Array<Record<string, any>>) {
  return new Map<string, Record<string, any>>((entries || []).map((entry) => [entry.name, entry]));
}

export function remoteNameFromPath(path: string): string {
  const normalized = normalizeRemotePath(path);
  if (normalized === "/" || normalized === ".") return normalized;
  return normalized.split("/").pop() || normalized;
}

export async function loadRemoteEntriesByName({
  connectionId,
  sessionId,
  path,
}: {
  connectionId?: string | null;
  sessionId?: string | null;
  path: string;
}): Promise<Map<string, any>> {
  if (!connectionId || !sessionId) return new Map();
  const result = await listRemoteSftp(connectionId, sessionId, path);
  return mapEntriesByName(result?.entries || []);
}

export async function resolveNameConflict({
  sourcePath = "",
  targetFileByName,
  targetName,
  requestConflictAction,
  defaultAction = NAME_CONFLICT_ACTION.CREATE,
  skipAction = NAME_CONFLICT_ACTION.SKIP,
  sourceEntry = null,
}: {
  sourcePath?: string;
  targetFileByName?: Map<string, any> | null;
  targetName: string;
  requestConflictAction: (request: {
    entry: any;
    name: string;
    sourceEntry: unknown;
  }) => Promise<string>;
  defaultAction?: string;
  skipAction?: string;
  sourceEntry?: unknown;
}) {
  const existing = targetFileByName?.get(targetName) || null;
  if (!existing || existing.path === sourcePath) {
    return {
      action: defaultAction,
      existing: null,
      cancelled: false,
      skipped: false,
    };
  }

  const action = await requestConflictAction({
    entry: existing,
    name: targetName,
    sourceEntry,
  });
  return {
    action,
    existing,
    cancelled: action === NAME_CONFLICT_ACTION.CANCEL,
    skipped: action === skipAction,
  };
}
