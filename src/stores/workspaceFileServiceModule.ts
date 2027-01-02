import { ref, shallowRef } from "vue";
import {
  getFileServiceConfig,
  setFileServiceBindIp,
  setFileServiceSharedDir,
  setFileServiceCredentials,
  setFileServicePassword,
  startFileService,
  stopFileService,
} from "../services/fileService.ts";
import type { FileServiceConfig } from "../services/fileService.ts";
import { observeFileServiceConfig, observeFileTransfers } from "../events/fileServiceEventBus.ts";
import type { FileServiceTransferEvent } from "../events/fileServiceEventBus.ts";
import { createLogger } from "../utils/logger.ts";
import { createConfigMutator } from "./configMutationRunner.ts";

const logger = createLogger("frontend.workspace.file_service");

export type { FileServiceConfig } from "../services/fileService.ts";

export type FileServiceTransfer = {
  id: string;
  name: string;
  direction: string;
  peer: string;
  transferred: number;
  total: number;
  startedAtMs: number;
  updatedAtMs: number;
  done: boolean;
  error: string;
  lastAt: number;
  speedBytesPerSec: number;
};

type TransferPayload = FileServiceTransferEvent;

function numeric(value: unknown, fallback = 0): number {
  const next = Number(value);
  return Number.isFinite(next) ? next : fallback;
}

function transferMetrics(
  existing: FileServiceTransfer | undefined,
  payload: TransferPayload,
): { lastAt: number; speedBytesPerSec: number } {
  const now = Date.now();
  const previousTransferred = numeric(existing?.transferred);
  const transferred = numeric(payload.transferred);
  const lastAt = numeric(existing?.lastAt, numeric(payload.startedAtMs, now));
  const elapsedMs = Math.max(1, now - lastAt);
  const deltaBytes = Math.max(0, transferred - previousTransferred);
  const instantSpeed = Math.round((deltaBytes * 1000) / elapsedMs);
  const previousSpeed = numeric(existing?.speedBytesPerSec);
  const speedBytesPerSec =
    payload.done || payload.error
      ? 0
      : previousSpeed > 0
        ? Math.round(previousSpeed * 0.65 + instantSpeed * 0.35)
        : instantSpeed;
  return {
    lastAt: now,
    speedBytesPerSec,
  };
}

export function createWorkspaceFileServiceModule() {
  const fileServiceConfig = ref<FileServiceConfig>({
    protocol: "tftp",
    bindIp: "0.0.0.0",
    port: 69,
    sharedDir: "",
    username: "admin",
    passwordSet: false,
    running: false,
  });
  const fileServiceTransfers = shallowRef<FileServiceTransfer[]>([]);

  const { beginExternalUpdate, currentRevision, isStale, mutate } = createConfigMutator({
    applyConfig: applyFileServiceConfig,
    reconcile: async () => {
      applyFileServiceConfig(await getFileServiceConfig());
    },
    scope: "file_service",
  });

  async function hydrateFileService() {
    logger.debug("file_service.hydrate.start");
    const revision = currentRevision();
    try {
      const config = await getFileServiceConfig();
      if (isStale(revision)) return;
      applyFileServiceConfig(config);
      logger.info("file_service.hydrate.success", {
        running: fileServiceConfig.value.running,
        bindIp: fileServiceConfig.value.bindIp,
      });
    } catch (error) {
      logger.error("file_service.hydrate.failed", error);
      throw error;
    }
  }

  function applyFileServiceConfig(
    config: (Partial<FileServiceConfig> & { password?: string }) | null | undefined,
  ): FileServiceConfig {
    // 新契约的快照不再携带明文口令（只有 passwordSet 标记）；
    // 防御性剥离 password 字段，确保明文永远不进入 Pinia。
    const { password: _password, ...snapshot } = config || {};
    fileServiceConfig.value = { ...fileServiceConfig.value, ...snapshot };
    return fileServiceConfig.value;
  }

  function startFileServiceServer(protocol: string) {
    const request = {
      protocol,
      bindIp: fileServiceConfig.value.bindIp,
      sharedDir: fileServiceConfig.value.sharedDir,
    };
    return mutate(() => startFileService(request));
  }

  function stopFileServiceServer() {
    return mutate(() => stopFileService());
  }

  function updateFileServiceBindIp(bindIp: string) {
    return mutate(() => setFileServiceBindIp(bindIp));
  }

  function updateFileServiceSharedDir(sharedDir: string) {
    return mutate(() => setFileServiceSharedDir(sharedDir));
  }

  function updateFileServiceUsername(username: string) {
    return mutate(() => setFileServiceCredentials(username));
  }

  function updateFileServicePassword(password: string) {
    // file_service_set_password 直接返回 FileServicePublicConfig 快照（含 passwordSet），
    // 与其他配置写操作一样无需再拉取。
    return mutate(() => setFileServicePassword(password));
  }

  function applyTransfer(payload: TransferPayload | null | undefined) {
    if (!payload?.transferId) return;
    const current = fileServiceTransfers.value;
    let index = -1;
    for (let i = 0; i < current.length; i += 1) {
      if (current[i]?.id === payload.transferId) {
        index = i;
        break;
      }
    }
    const existing = index >= 0 ? current[index] : undefined;
    const updatedAtMs = numeric(payload.updatedAtMs, Date.now());
    if (existing) {
      const existingUpdatedAtMs = numeric(existing.updatedAtMs);
      const existingTerminal = existing.done || Boolean(existing.error);
      const incomingTerminal = payload.done || Boolean(payload.error);
      if (
        updatedAtMs < existingUpdatedAtMs ||
        (existingTerminal && !incomingTerminal) ||
        (updatedAtMs === existingUpdatedAtMs &&
          numeric(payload.transferred) < numeric(existing.transferred))
      ) {
        return;
      }
    }
    const metrics = transferMetrics(existing, payload);
    const next: FileServiceTransfer = {
      id: payload.transferId,
      name: payload.name || existing?.name || "transfer",
      direction: payload.direction || existing?.direction || "read",
      peer: payload.peer || existing?.peer || "",
      transferred: numeric(payload.transferred),
      total: numeric(payload.total),
      startedAtMs: numeric(payload.startedAtMs, numeric(existing?.startedAtMs, Date.now())),
      updatedAtMs,
      done: !!payload.done,
      error: payload.error || "",
      ...metrics,
    };
    const transfers = [...current];
    if (index >= 0) {
      transfers[index] = next;
    } else {
      transfers.unshift(next);
    }
    fileServiceTransfers.value = transfers.length > 24 ? transfers.slice(0, 24) : transfers;
  }

  async function startObserving(): Promise<() => void> {
    const results = await Promise.allSettled([
      observeFileTransfers(applyTransfer),
      observeFileServiceConfig((config: Partial<FileServiceConfig>) => {
        if (beginExternalUpdate()) applyFileServiceConfig(config);
      }),
    ]);
    const failed = results.find((result) => result.status === "rejected");
    if (failed && failed.status === "rejected") {
      for (const result of results) {
        if (result.status === "fulfilled") result.value();
      }
      throw failed.reason;
    }
    const disposers = results
      .filter(
        (result): result is PromiseFulfilledResult<() => void> => result.status === "fulfilled",
      )
      .map((result) => result.value);
    return () => disposers.forEach((dispose) => dispose());
  }

  function clearFileTransfers() {
    fileServiceTransfers.value = fileServiceTransfers.value.filter(
      (item) => !item.done && !item.error,
    );
  }

  return {
    fileServiceConfig,
    fileServiceTransfers,
    clearFileTransfers,
    hydrateFileService,
    startObserving,
    startFileServiceServer,
    stopFileServiceServer,
    updateFileServiceBindIp,
    updateFileServiceSharedDir,
    updateFileServiceUsername,
    updateFileServicePassword,
  };
}
