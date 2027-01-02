import { invokeIpc } from "./ipc/core.ts";

export interface UpdateStatus {
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseUrl: string | null;
  releaseName: string | null;
  releaseNotes: string | null;
  publishedAt: string | null;
  assetUrl: string | null;
}

export type UpdateChannel = "stable" | "dev";

export function checkForUpdates(channel: UpdateChannel): Promise<UpdateStatus> {
  return invokeIpc<UpdateStatus>("check_for_updates", { channel });
}

export function getUpdateReleaseNotes(latest: string): Promise<string> {
  return invokeIpc<string>("update_release_notes", { latest });
}

export function openUpdateDownload(url: string): Promise<void> {
  return invokeIpc<void>("open_update_download", { url });
}
