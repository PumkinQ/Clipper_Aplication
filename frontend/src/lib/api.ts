// Typed API client. All requests go to relative /api/* which Next.js rewrites
// to the FastAPI backend (BACKEND_URL, default http://127.0.0.1:8000).

import type {
  AppConfig,
  BeatPlanResponse,
  CaptionDoc,
  CaptionSegment,
  Clip,
  DetectionParams,
  DetectionResult,
  ExportRequestPayload,
  ExportSettings,
  ExportsListing,
  ExportEntry,
  FontsResponse,
  HardwarePayload,
  Job,
  JobAccepted,
  MusicAnalysis,
  Project,
  ProjectMusicEntry,
  ProjectSummary,
  SubtitleRequestPayload,
  SubtitleResponse,
  ThumbnailAsset,
  ThumbnailEntry,
  ThumbnailFramesResponse,
  ThumbnailLocalSettings,
  ThumbnailPreset,
  ThumbnailSpec,
  ThumbnailStyleReference,
  ThumbnailsListing,
  TranscribeEngine,
  TranscribeRequest,
  TranscriptionTestResult,
  TransitionName,
  WaveformResponse,
  YoutubeInfo,
} from "./types";

export class ApiError extends Error {
  status: number;
  /** True for transport failures (server unreachable, timeout, connection reset). */
  network: boolean;
  constructor(message: string, status: number, network = false) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.network = network;
  }
}

function extractDetail(data: unknown, fallback: string): string {
  if (!data || typeof data !== "object") return fallback;
  const detail = (data as { detail?: unknown }).detail;
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) {
    const parts = detail
      .map((item) => {
        if (item && typeof item === "object") {
          const loc = Array.isArray((item as { loc?: unknown }).loc)
            ? ((item as { loc: unknown[] }).loc.filter((p) => p !== "body").join("."))
            : "";
          const msg = (item as { msg?: unknown }).msg;
          return `${loc ? `${loc}: ` : ""}${typeof msg === "string" ? msg : JSON.stringify(item)}`;
        }
        return String(item);
      })
      .filter(Boolean);
    if (parts.length) return parts.join("; ");
  }
  return fallback;
}

type RequestOptions = RequestInit & { timeoutMs?: number };

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { timeoutMs, signal: externalSignal, ...init } = options;
  const isForm = typeof FormData !== "undefined" && init.body instanceof FormData;
  const headers: Record<string, string> = {
    ...(init.body && !isForm ? { "Content-Type": "application/json" } : {}),
    ...((init.headers as Record<string, string> | undefined) || {}),
  };

  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (timeoutMs && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }
  const forwardAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", forwardAbort, { once: true });
  }

  let response: Response;
  try {
    response = await fetch(path, {
      ...init,
      headers,
      cache: "no-store",
      signal: controller.signal,
    });
  } catch (err) {
    if (timedOut) {
      const seconds = Math.round((timeoutMs ?? 0) / 1000);
      throw new ApiError(
        `Request timed out after ${seconds} seconds. The backend is busy or yt-dlp took too long — check the log (backend/logs/app.log) or try again.`,
        0,
        true,
      );
    }
    if (externalSignal?.aborted) {
      throw new ApiError("Request was cancelled.", 0, true);
    }
    // The fetch API throws TypeError ("Failed to fetch") only for transport errors.
    // Read the body text safely; it may be empty for connection resets.
    const reason = err instanceof Error && err.message ? `: ${err.message}` : "";
    throw new ApiError(
      `Cannot reach the backend API${reason}. Make sure the FastAPI server is running on http://127.0.0.1:8000.`,
      0,
      true,
    );
  } finally {
    if (timer) clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", forwardAbort);
  }

  const text = await response.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!response.ok) {
    const fallback =
      response.status >= 500
        ? `Backend error (${response.status}). Check backend/logs/app.log for details.`
        : `Request failed (${response.status})`;
    throw new ApiError(extractDetail(data, fallback), response.status);
  }
  return data as T;
}

// ----------------------------------------------------------------- system
export function getHardware(force = false): Promise<HardwarePayload> {
  return request<HardwarePayload>(`/api/system/hardware${force ? "?force=true" : ""}`);
}

export function getConfig(): Promise<AppConfig> {
  return request<AppConfig>("/api/system/config");
}

export function updateConfig(patch: Partial<AppConfig>): Promise<HardwarePayload> {
  return request<HardwarePayload>("/api/system/config", {
    method: "PUT",
    body: JSON.stringify(patch),
  });
}

export function testTranscriptionConnection(
  engine: TranscribeEngine,
  apiKey?: string | null,
): Promise<TranscriptionTestResult> {
  return request<TranscriptionTestResult>("/api/system/transcription/test", {
    method: "POST",
    body: JSON.stringify({ engine, ...(apiKey ? { api_key: apiKey } : {}) }),
    timeoutMs: 40_000,
  });
}

export function getFonts(): Promise<FontsResponse> {
  return request<FontsResponse>("/api/fonts");
}

// ----------------------------------------------------------------- jobs
export function getJob(jobId: string): Promise<Job> {
  return request<Job>(`/api/jobs/${encodeURIComponent(jobId)}`);
}

export function cancelJob(jobId: string): Promise<{ cancelled: boolean; job: Job }> {
  return request<{ cancelled: boolean; job: Job }>(`/api/jobs/${encodeURIComponent(jobId)}`, {
    method: "DELETE",
  });
}

/** Poll a background job until it finishes. */
export async function waitForJob(
  jobId: string,
  onUpdate?: (job: Job) => void,
  options: { intervalMs?: number; signal?: AbortSignal } = {},
): Promise<Job> {
  const interval = options.intervalMs ?? 500;
  let transientFailures = 0;
  for (;;) {
    if (options.signal?.aborted) {
      throw new Error("Job polling was cancelled");
    }
    try {
      const job = await getJob(jobId);
      transientFailures = 0;
      onUpdate?.(job);
      if (job.status === "completed" || job.status === "failed") {
        return job;
      }
    } catch (error) {
      transientFailures += 1;
      if (transientFailures >= 8) throw error;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, interval));
  }
}

// ----------------------------------------------------------------- projects
export function listProjects(): Promise<ProjectSummary[]> {
  return request<ProjectSummary[]>("/api/projects");
}

export function getProject(projectId: string): Promise<Project> {
  return request<Project>(`/api/projects/${encodeURIComponent(projectId)}`);
}

export function deleteProject(projectId: string): Promise<{ deleted: boolean; id: string }> {
  return request<{ deleted: boolean; id: string }>(`/api/projects/${encodeURIComponent(projectId)}`, {
    method: "DELETE",
  });
}

// yt-dlp metadata extraction can take tens of seconds for long livestream VODs.
// The backend caps the request at 55s, so allow a little extra on the client.
export const YOUTUBE_PREVIEW_TIMEOUT_MS = 75_000;
export const YOUTUBE_DOWNLOAD_START_TIMEOUT_MS = 60_000;

export function getYoutubeInfo(url: string): Promise<YoutubeInfo> {
  return request<YoutubeInfo>("/api/projects/youtube/info", {
    method: "POST",
    body: JSON.stringify({ url }),
    timeoutMs: YOUTUBE_PREVIEW_TIMEOUT_MS,
  });
}

export function createFromYoutube(url: string): Promise<JobAccepted> {
  return request<JobAccepted>("/api/projects/youtube", {
    method: "POST",
    body: JSON.stringify({ url }),
    timeoutMs: YOUTUBE_DOWNLOAD_START_TIMEOUT_MS,
  });
}

export function downloadClipSections(
  projectId: string,
  clipIds?: string[] | null,
): Promise<JobAccepted> {
  return request<JobAccepted>(`/api/projects/${encodeURIComponent(projectId)}/download-clips`, {
    method: "POST",
    body: JSON.stringify({ clip_ids: clipIds ?? null }),
    timeoutMs: YOUTUBE_DOWNLOAD_START_TIMEOUT_MS,
  });
}

export function createFromLocalPath(path: string): Promise<JobAccepted> {
  return request<JobAccepted>("/api/projects/local", {
    method: "POST",
    body: JSON.stringify({ path }),
  });
}

export function uploadVideo(
  file: File,
  title: string | undefined,
  onProgress?: (fraction: number) => void,
): Promise<JobAccepted> {
  return new Promise<JobAccepted>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/projects/upload");
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && onProgress) {
        onProgress(event.loaded / event.total);
      }
    };
    xhr.onerror = () => reject(new ApiError("Upload failed: network error while uploading the file.", 0));
    xhr.onload = () => {
      let data: unknown = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        data = null;
      }
      if (xhr.status >= 200 && xhr.status < 300 && data) {
        resolve(data as JobAccepted);
      } else {
        reject(new ApiError(extractDetail(data, `Upload failed (${xhr.status})`), xhr.status));
      }
    };
    const form = new FormData();
    form.append("file", file);
    if (title && title.trim()) form.append("title", title.trim());
    xhr.send(form);
  });
}

export function getWaveform(projectId: string, points?: number): Promise<WaveformResponse> {
  const query = points ? `?points=${Math.round(points)}` : "";
  return request<WaveformResponse>(`/api/projects/${encodeURIComponent(projectId)}/waveform${query}`);
}

// ----------------------------------------------------------------- clips
export function detectHighlights(
  projectId: string,
  params: DetectionParams,
): Promise<JobAccepted> {
  return request<JobAccepted>(`/api/projects/${encodeURIComponent(projectId)}/clips/detect`, {
    method: "POST",
    body: JSON.stringify(params),
  });
}

export function redetectHighlights(
  projectId: string,
  params: DetectionParams,
): Promise<JobAccepted> {
  return request<JobAccepted>(`/api/projects/${encodeURIComponent(projectId)}/clips/re-detect`, {
    method: "POST",
    body: JSON.stringify(params),
  });
}

export function saveClips(
  projectId: string,
  clips: Clip[],
): Promise<{ clips: Clip[]; captions: Record<string, CaptionDoc> }> {
  return request(`/api/projects/${encodeURIComponent(projectId)}/clips`, {
    method: "PUT",
    body: JSON.stringify({ clips }),
  });
}

export function addClip(
  projectId: string,
  clip: { start: number; end: number; label?: string; score?: number; selected?: boolean },
): Promise<{ clip: Clip; clips: Clip[] }> {
  return request(`/api/projects/${encodeURIComponent(projectId)}/clips`, {
    method: "POST",
    body: JSON.stringify(clip),
  });
}

export function patchClip(
  projectId: string,
  clipId: string,
  patch: Partial<Pick<Clip, "start" | "end" | "selected" | "label" | "score">>,
): Promise<{ clip: Clip; clips: Clip[] }> {
  return request(`/api/projects/${encodeURIComponent(projectId)}/clips/${encodeURIComponent(clipId)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function deleteClip(projectId: string, clipId: string): Promise<{ clips: Clip[] }> {
  return request(`/api/projects/${encodeURIComponent(projectId)}/clips/${encodeURIComponent(clipId)}`, {
    method: "DELETE",
  });
}

/** Warm the backend's 360p clip preview cache without blocking the UI. */
export function prefetchClipPreview(
  projectId: string,
  clipId: string,
): Promise<{ queued: boolean; cached: boolean }> {
  return request(
    `/api/projects/${encodeURIComponent(projectId)}/clips/${encodeURIComponent(clipId)}/prefetch-preview`,
    { method: "POST", timeoutMs: 8_000 },
  );
}

export function reorderClips(projectId: string, clipIds: string[]): Promise<{ clips: Clip[] }> {
  return request(`/api/projects/${encodeURIComponent(projectId)}/clips/reorder`, {
    method: "POST",
    body: JSON.stringify({ clip_ids: clipIds }),
  });
}

// ----------------------------------------------------------------- music + beat sync
export function getProjectMusic(
  projectId: string,
): Promise<{ project_id: string; music: ProjectMusicEntry | null }> {
  return request(`/api/projects/${encodeURIComponent(projectId)}/music`);
}

export function uploadProjectMusic(
  projectId: string,
  file: File,
): Promise<{ project_id: string; music: ProjectMusicEntry | null }> {
  const form = new FormData();
  form.append("file", file);
  return request(`/api/projects/${encodeURIComponent(projectId)}/music/upload`, {
    method: "POST",
    body: form,
    timeoutMs: 120_000,
  });
}

export function setLocalProjectMusic(
  projectId: string,
  path: string,
): Promise<{ project_id: string; music: ProjectMusicEntry | null }> {
  return request(`/api/projects/${encodeURIComponent(projectId)}/music/local`, {
    method: "POST",
    body: JSON.stringify({ path }),
  });
}

export function loadProjectMusicFromUrl(
  projectId: string,
  url: string,
): Promise<{
  project_id: string;
  music: ProjectMusicEntry | null;
  track?: {
    video_id?: string;
    title?: string;
    artist?: string;
    channel?: string;
    duration?: number | null;
    thumbnail?: string | null;
    file_path?: string;
    preview_url?: string;
    url?: string;
    webpage_url?: string;
  };
}> {
  return request(`/api/projects/${encodeURIComponent(projectId)}/music/from-url`, {
    method: "POST",
    body: JSON.stringify({ url }),
    timeoutMs: 240_000,
  });
}

export function analyzeProjectMusic(
  projectId: string,
): Promise<{ project_id: string; analysis: MusicAnalysis; music: ProjectMusicEntry | null }> {
  return request(`/api/projects/${encodeURIComponent(projectId)}/music/analyze`, {
    method: "POST",
    body: JSON.stringify({}),
    timeoutMs: 120_000,
  });
}

export function deleteProjectMusic(
  projectId: string,
): Promise<{ project_id: string; removed: boolean; music: null }> {
  return request(`/api/projects/${encodeURIComponent(projectId)}/music`, {
    method: "DELETE",
  });
}

export function getBeatPlan(
  projectId: string,
  payload: {
    clip_ids?: string[] | null;
    transition?: TransitionName;
    transition_duration?: number;
    tolerance?: number;
    music_start?: number;
  },
): Promise<BeatPlanResponse> {
  return request<BeatPlanResponse>(
    `/api/projects/${encodeURIComponent(projectId)}/music/beat-plan`,
    {
      method: "POST",
      body: JSON.stringify(payload),
      timeoutMs: 120_000,
    },
  );
}

// ----------------------------------------------------------------- captions
export function startTranscription(
  projectId: string,
  payload: TranscribeRequest,
): Promise<JobAccepted> {
  return request<JobAccepted>(`/api/projects/${encodeURIComponent(projectId)}/transcribe`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function updateClipCaptions(
  projectId: string,
  clipId: string,
  payload: { segments: CaptionSegment[]; language?: string },
): Promise<{ clip_id: string; caption: CaptionDoc }> {
  return request(`/api/projects/${encodeURIComponent(projectId)}/clips/${encodeURIComponent(clipId)}/captions`, {
    method: "PUT",
    body: JSON.stringify(payload),
  });
}

export function deleteClipCaptions(
  projectId: string,
  clipId: string,
): Promise<{ removed: boolean; clip_id: string }> {
  return request(`/api/projects/${encodeURIComponent(projectId)}/clips/${encodeURIComponent(clipId)}/captions`, {
    method: "DELETE",
  });
}

// ----------------------------------------------------------------- subtitles
export function requestSubtitles(
  projectId: string,
  payload: SubtitleRequestPayload,
): Promise<SubtitleResponse> {
  return request<SubtitleResponse>(
    `/api/projects/${encodeURIComponent(projectId)}/subtitles`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );
}

// ----------------------------------------------------------------- exports
export function startExport(
  projectId: string,
  settings: ExportSettings,
  style: ExportRequestPayload["style"],
  clipIds?: string[] | null,
  captionsEnabled?: boolean,
): Promise<JobAccepted> {
  const payload: ExportRequestPayload = {
    ...settings,
    captions_enabled: captionsEnabled ?? settings.captions_enabled,
    clip_ids: clipIds ?? null,
    style,
  };
  return request<JobAccepted>(`/api/projects/${encodeURIComponent(projectId)}/export`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function listExports(projectId: string): Promise<ExportsListing> {
  return request<ExportsListing>(`/api/projects/${encodeURIComponent(projectId)}/exports`);
}

export function deleteExport(
  projectId: string,
  filename: string,
): Promise<{ deleted: boolean; filename: string; exports: ExportEntry[] }> {
  return request(`/api/exports/${encodeURIComponent(projectId)}/${encodeURIComponent(filename)}`, {
    method: "DELETE",
  });
}

export function openExportFolder(projectId: string): Promise<{ opened: boolean; path: string; message?: string }> {
  return request(`/api/projects/${encodeURIComponent(projectId)}/exports/open`, {
    method: "POST",
  });
}

// ------------------------------------------------------- thumbnail generator
export function getThumbnailFrames(
  projectId: string,
  clipId: string,
  count = 6,
): Promise<ThumbnailFramesResponse> {
  return request<ThumbnailFramesResponse>(
    `/api/projects/${encodeURIComponent(projectId)}/clips/${encodeURIComponent(clipId)}/frames`,
    {
      method: "POST",
      body: JSON.stringify({ count }),
      timeoutMs: 120_000,
    },
  );
}

export function captureThumbnailFrame(
  projectId: string,
  time: number,
  clipId?: string | null,
): Promise<{ project_id: string; frame: ThumbnailAsset }> {
  return request(`/api/projects/${encodeURIComponent(projectId)}/thumbnails/capture-frame`, {
    method: "POST",
    body: JSON.stringify({ time, ...(clipId ? { clip_id: clipId } : {}) }),
    timeoutMs: 60_000,
  });
}

export function uploadThumbnailAsset(
  projectId: string,
  file: File,
): Promise<{ asset: ThumbnailAsset }> {
  const form = new FormData();
  form.append("file", file);
  return request(`/api/projects/${encodeURIComponent(projectId)}/thumbnails/upload`, {
    method: "POST",
    body: form,
    timeoutMs: 60_000,
  });
}

export function createThumbnailCutout(
  projectId: string,
  asset: string,
): Promise<{ cutout: ThumbnailAsset }> {
  return request(`/api/projects/${encodeURIComponent(projectId)}/thumbnails/cutout`, {
    method: "POST",
    body: JSON.stringify({ asset }),
    timeoutMs: 120_000,
  });
}

export function composeThumbnailLocal(
  projectId: string,
  sourceAsset: string,
  aspect: ThumbnailSpec["aspect"],
  settings: ThumbnailLocalSettings,
): Promise<ThumbnailAsset & { source_asset: string }> {
  return request(`/api/projects/${encodeURIComponent(projectId)}/thumbnails/local-compose`, {
    method: "POST",
    body: JSON.stringify({ source_asset: sourceAsset, aspect, settings }),
    timeoutMs: 60_000,
  });
}

export function cloneThumbnailStyleAI(
  projectId: string,
  payload: {
    source_asset: string;
    aspect: ThumbnailSpec["aspect"];
    reference_filenames: string[];
    face_asset?: string | null;
    prompt?: string;
  },
): Promise<ThumbnailAsset> {
  return request(`/api/projects/${encodeURIComponent(projectId)}/thumbnails/ai-clone`, {
    method: "POST",
    body: JSON.stringify(payload),
    timeoutMs: 240_000,
  });
}

export function listThumbnailReferences(): Promise<{ references: ThumbnailStyleReference[] }> {
  return request("/api/thumbnails/references");
}

export function uploadThumbnailReference(
  file: File,
): Promise<{ reference: ThumbnailStyleReference; references: ThumbnailStyleReference[] }> {
  const form = new FormData();
  form.append("file", file);
  return request("/api/thumbnails/references", {
    method: "POST",
    body: form,
    timeoutMs: 60_000,
  });
}

export function deleteThumbnailReference(
  filename: string,
): Promise<{ deleted: boolean; filename: string; references: ThumbnailStyleReference[] }> {
  return request(`/api/thumbnails/references/${encodeURIComponent(filename)}`, {
    method: "DELETE",
  });
}

export function listThumbnailPresets(): Promise<{ presets: ThumbnailPreset[] }> {
  return request("/api/thumbnails/presets");
}

export function saveThumbnailPreset(
  name: string,
  spec: ThumbnailSpec,
  id?: string | null,
): Promise<{ preset: ThumbnailPreset; presets: ThumbnailPreset[] }> {
  return request("/api/thumbnails/presets", {
    method: "POST",
    body: JSON.stringify({ name, spec, ...(id ? { id } : {}) }),
  });
}

export function deleteThumbnailPreset(
  id: string,
): Promise<{ deleted: boolean; id: string; presets: ThumbnailPreset[] }> {
  return request(`/api/thumbnails/presets/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function exportThumbnail(
  projectId: string,
  payload: {
    image_base64: string;
    aspect: ThumbnailSpec["aspect"];
    title?: string | null;
    clip_id?: string | null;
    mode?: string | null;
    spec?: ThumbnailSpec | null;
  },
): Promise<{ project_id: string; output_dir: string; thumbnail: ThumbnailEntry }> {
  return request(`/api/projects/${encodeURIComponent(projectId)}/thumbnails/export`, {
    method: "POST",
    body: JSON.stringify(payload),
    timeoutMs: 120_000,
  });
}

export function listProjectThumbnails(projectId: string): Promise<ThumbnailsListing> {
  return request<ThumbnailsListing>(`/api/projects/${encodeURIComponent(projectId)}/thumbnails`);
}

export function deleteProjectThumbnail(
  projectId: string,
  filename: string,
): Promise<{ deleted: boolean; filename: string; thumbnails: ThumbnailEntry[] }> {
  return request(
    `/api/thumbnails/${encodeURIComponent(projectId)}/${encodeURIComponent(filename)}`,
    { method: "DELETE" },
  );
}

export type { DetectionResult, Job, JobAccepted };
