export interface AppUpdateAsset {
  url: string;
  sha256: string;
  size: number;
}

export interface AppUpdateRelease {
  version: string;
  notes: string;
  minSupportedVersion: string;
  mandatory: boolean;
  publishedAt?: string;
  assets: Record<string, AppUpdateAsset>;
}

export interface AppUpdateErrorEntry {
  timestamp: string;
  manifestUrl: string;
  message: string;
  latencyMs: number;
}

export interface AppUpdateStatus {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  mandatory: boolean;
  downloading: boolean;
  downloadedPath: string | null;
  lastCheckedAt: string | null;
  lastError: string | null;
  notes?: string;
  lastErrors?: AppUpdateErrorEntry[];
  updateChannel?: string;
  manifestUrl?: string;
}

export interface AppUpdateCheckResult {
  release: AppUpdateRelease | null;
  status: AppUpdateStatus;
}

export type AppUpdateEvent =
  | { type: "status"; status?: AppUpdateStatus; release?: AppUpdateRelease }
  | { type: "progress"; bytesDone?: number; bytesTotal?: number }
  | { type: "downloaded"; downloadedPath: string }
  | { type: "installed"; message?: string }
  | { type: "error"; message: string };
