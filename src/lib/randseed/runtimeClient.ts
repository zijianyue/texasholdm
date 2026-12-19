import {
  RuntimeClient,
  RuntimeClientError,
  type OwnerReportPage,
  type OwnerReportPageRequest,
  type RuntimeLoadingProgress,
} from "@randseed/game-sdk";
import { useUIStore } from "@/store/uiStore";
import { soundManager } from "@/lib/sounds";
import { DEFAULT_RUNTIME_VIEWPORT, safeGetRandseedHostOrigin } from "./env";

let runtimeClientInstance: RuntimeClient | null = null;
let runtimeInitPromise: Promise<RuntimeClient | null> | null = null;
let readyRuntimeClient: RuntimeClient | null = null;

export function getRuntimeClientInstance(): RuntimeClient | null {
  return runtimeClientInstance;
}

export async function initRandseedRuntime(): Promise<RuntimeClient | null> {
  if (typeof window === "undefined") return null;
  if (runtimeInitPromise) return runtimeInitPromise;
  if (runtimeClientInstance) return runtimeClientInstance;

  const hostOrigin = safeGetRandseedHostOrigin();
  const isInIframe = (() => {
    try {
      return window.parent !== window;
    } catch {
      return true;
    }
  })();

  if (!isInIframe && !hostOrigin) {
    return null;
  }

  runtimeInitPromise = (async () => {
    try {
      const client = new RuntimeClient({
        ...(hostOrigin ? { hostOrigin } : {}),
        viewport: DEFAULT_RUNTIME_VIEWPORT,
        readinessMode: "game",
        timeoutMs: 1000,
      });

      runtimeClientInstance = client;

      client.onStateChanged((nextState) => {
        const muted = !!nextState?.sound?.muted;
        useUIStore.getState().setIsMuted(muted);
        soundManager.setMuted(muted);
      });

      const initialState = await client.connect();
      if (initialState?.sound) {
        const muted = !!initialState.sound.muted;
        useUIStore.getState().setIsMuted(muted);
        soundManager.setMuted(muted);
      }

      return client;
    } catch {
      runtimeClientInstance = null;
      return null;
    } finally {
      runtimeInitPromise = null;
    }
  })();

  return runtimeInitPromise;
}

export async function markRandseedGameReady(signal: AbortSignal): Promise<void> {
  const client = await initRandseedRuntime();
  if (signal.aborted || !client || readyRuntimeClient === client) return;
  client.markReady();
  readyRuntimeClient = client;
}

export async function requestRandseedFullscreen(): Promise<boolean> {
  if (!runtimeClientInstance) return false;
  const caps = runtimeClientInstance.getCapabilities();
  if (caps.length > 0 && !caps.includes("display.requestFullscreen")) {
    return false;
  }
  try {
    return await runtimeClientInstance.display.requestFullscreen();
  } catch {
    return false;
  }
}

export function reportRandseedLoadingProgress(progress: RuntimeLoadingProgress): void {
  if (!runtimeClientInstance) return;
  try {
    runtimeClientInstance.reportLoadingProgress(progress);
  } catch {
    // Ignore when already marked ready or outside RandSeed Player Shell
  }
}

export async function fetchRandseedOwnerReportPage(
  options?: OwnerReportPageRequest
): Promise<OwnerReportPage> {
  if (!runtimeClientInstance) {
    throw new RuntimeClientError("NOT_CONNECTED", "RandSeed RuntimeClient is not connected.");
  }
  const caps = runtimeClientInstance.getCapabilities();
  if (caps.length > 0 && !caps.includes("ownerReports.getPage")) {
    throw new RuntimeClientError(
      "CAPABILITY_UNAVAILABLE",
      "Owner reports capability is not enabled in this runtime environment."
    );
  }
  return runtimeClientInstance.ownerReports.getPage(options);
}

export async function setRandseedMuted(muted: boolean): Promise<void> {
  useUIStore.getState().setIsMuted(muted);
  soundManager.setMuted(muted);
  if (!runtimeClientInstance) return;
  const caps = runtimeClientInstance.getCapabilities();
  if (caps.length > 0 && !caps.includes("sound.setMuted")) return;
  try {
    await runtimeClientInstance.request("sound.setMuted", { muted });
  } catch {
    // Ignore when outside RandSeed Player Shell
  }
}

export async function readRandseedProgress<T = Record<string, unknown>>(): Promise<T | null> {
  if (!runtimeClientInstance) return null;
  const caps = runtimeClientInstance.getCapabilities();
  if (caps.length > 0 && !caps.includes("storage.getProgress")) return null;
  try {
    const progress = await runtimeClientInstance.storage.getProgress();
    return (progress?.data as T) ?? null;
  } catch {
    return null;
  }
}

export async function saveRandseedProgress(
  data: Record<string, string | number | boolean | null>
): Promise<void> {
  if (!runtimeClientInstance) return;
  const caps = runtimeClientInstance.getCapabilities();
  if (caps.length > 0 && !caps.includes("storage.saveProgress")) return;
  try {
    runtimeClientInstance.storage.onSyncStatusChanged(() => {});
    await runtimeClientInstance.storage.saveProgress({
      schemaVersion: 1,
      summary: {
        level: 1,
        score: 0,
        playTimeSec: 0,
        milestones: [],
        leaderboards: [],
      },
      data,
    });
    await runtimeClientInstance.storage.flush();
  } catch {
    // Ignore when outside RandSeed Player Shell
  }
}
