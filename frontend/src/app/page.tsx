"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  Captions,
  Flame,
  Layers,
  Monitor,
  Scissors,
  Sparkles,
  X,
} from "lucide-react";
import { NewProjectForm } from "@/components/NewProjectForm";
import { ProjectLibrary } from "@/components/ProjectLibrary";
import { SystemBar } from "@/components/SystemBar";
import { ConfirmDialog, ProgressBar, Spinner } from "@/components/ui";
import { ToastStack, useToasts } from "@/components/Toasts";
import { deleteProject, listProjects, waitForJob } from "@/lib/api";
import { errorMessage } from "@/lib/format";
import type { Job, JobAccepted, ProjectSummary } from "@/lib/types";

interface ImportJobState {
  projectId: string;
  job: Job;
}

export default function HomePage() {
  const router = useRouter();
  const { toasts, push, dismiss } = useToasts();
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [loadingProjects, setLoadingProjects] = useState(true);
  const [importJob, setImportJob] = useState<ImportJobState | null>(null);
  const [deletingProject, setDeletingProject] = useState<ProjectSummary | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const epochRef = useRef(0);
  const mountedRef = useRef(true);

  const loadProjects = useCallback(
    async (silent = false) => {
      if (!silent) setLoadingProjects(true);
      try {
        const list = await listProjects();
        if (mountedRef.current) setProjects(list);
      } catch (err) {
        if (mountedRef.current) push("error", errorMessage(err));
      } finally {
        if (mountedRef.current) setLoadingProjects(false);
      }
    },
    [push],
  );

  useEffect(() => {
    mountedRef.current = true;
    void loadProjects();
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
    };
  }, [loadProjects]);

  const handleStart = useCallback(
    async (accepted: JobAccepted) => {
      const epoch = ++epochRef.current;
      setImportJob({ projectId: accepted.project_id, job: accepted.job });
      try {
        const final = await waitForJob(
          accepted.job.id,
          (job) => {
            if (mountedRef.current && epoch === epochRef.current) {
              setImportJob((current) => (current ? { ...current, job } : current));
            }
          },
          { intervalMs: 450 },
        );
        if (!mountedRef.current || epoch !== epochRef.current) return;
        if (final.status === "completed") {
          push(
            "success",
            accepted.job.type === "youtube_analyze"
              ? "Moments mapped — opening the Timeline Editor."
              : "Video is ready — opening the editor.",
          );
          setImportJob(null);
          router.push(`/editor/${accepted.project_id}`);
        } else {
          setImportJob((current) => (current ? { ...current, job: final } : current));
          push("error", final.error || "Could not prepare the project.");
          void loadProjects(true);
        }
      } catch (err) {
        if (mountedRef.current && epoch === epochRef.current) {
          setImportJob(null);
          push("error", errorMessage(err));
        }
      }
    },
    [loadProjects, push, router],
  );

  const dismissImportJob = () => {
    epochRef.current += 1;
    setImportJob(null);
    void loadProjects(true);
  };

  const confirmDelete = async () => {
    if (!deletingProject) return;
    const target = deletingProject;
    setDeleting(true);
    setDeletingId(target.id);
    try {
      await deleteProject(target.id);
      setProjects((prev) => prev.filter((project) => project.id !== target.id));
      push("success", `Deleted "${target.title}".`);
    } catch (err) {
      push("error", errorMessage(err));
    } finally {
      setDeleting(false);
      setDeletingId(null);
      setDeletingProject(null);
    }
  };

  const importRunning =
    !!importJob && (importJob.job.status === "queued" || importJob.job.status === "running");
  const youtubeAnalyzeJob = importJob?.job.type === "youtube_analyze";

  return (
    <div className="relative min-h-screen overflow-x-hidden">
      {/* ambient background */}
      <div className="pointer-events-none absolute inset-x-0 top-0 h-[560px] overflow-hidden">
        <div className="absolute -top-44 left-1/2 h-[480px] w-[860px] -translate-x-1/2 rounded-full bg-accent/20 blur-[130px]" />
        <div className="absolute right-[-8%] top-8 h-[300px] w-[300px] rounded-full bg-accent-pink/10 blur-[100px]" />
        <div className="absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-white/10 to-transparent" />
      </div>

      <header className="relative z-10 mx-auto flex max-w-6xl flex-wrap items-center gap-3 px-4 py-5 sm:px-6">
        <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-accent to-accent-pink shadow-glow">
          <Scissors className="h-4.5 w-4.5 h-5 w-5 text-white" />
        </div>
        <div className="mr-2">
          <div className="text-base font-extrabold leading-tight tracking-tight text-white">
            Clipper<span className="text-accent-soft">.</span>
          </div>
          <div className="text-[11px] leading-tight text-slate-500">Local AI auto-clipper</div>
        </div>
        <div className="ml-auto">
          <SystemBar onError={(message) => push("error", message)} />
        </div>
      </header>

      <main className="relative z-10 mx-auto max-w-6xl px-4 pb-20 sm:px-6">
        <section className="mb-8 grid gap-6 pt-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,500px)] lg:items-center lg:pt-6">
          <div>
            <div className="chip mb-4 w-fit border-accent/30 bg-accent/10 text-accent-soft">
              <Sparkles className="h-3 w-3" />
              Local-first · GPU optional · No cloud rendering
            </div>
            <h1 className="text-3xl font-extrabold tracking-tight text-white sm:text-4xl lg:text-[2.7rem] lg:leading-[1.08]">
              Turn long videos into{" "}
              <span className="bg-gradient-to-r from-accent-soft via-accent-pink to-amber-300 bg-clip-text text-transparent">
                scroll-stopping clips.
              </span>
            </h1>
            <p className="mt-4 max-w-xl text-sm leading-relaxed text-slate-400 sm:text-[15px]">
              Paste a YouTube link, drop a file or point to a video on disk. For YouTube, Clipper maps the
              loudest and most replayed moments from metadata + low-bitrate audio first — then downloads only
              the clip ranges you keep, transcribes them with faster-whisper and renders captioned landscape
              or vertical clips with FFmpeg.
            </p>
            <div className="mt-5 flex flex-wrap gap-2">
              <span className="chip">
                <Flame className="h-3 w-3 text-amber-400" />
                Audio + Most replayed highlights
              </span>
              <span className="chip">
                <Captions className="h-3 w-3 text-accent-soft" />
                Word-by-word captions
              </span>
              <span className="chip">
                <Monitor className="h-3 w-3 text-sky-400" />
                16:9 &amp; 9:16 exports
              </span>
              <span className="chip">
                <Layers className="h-3 w-3 text-emerald-400" />
                Transitions &amp; compilations
              </span>
            </div>
          </div>

          <NewProjectForm
            busy={importRunning}
            onStart={(accepted) => void handleStart(accepted)}
            onError={(message) => push("error", message)}
          />
        </section>

        {importJob && (
          <section className="mb-6 animate-fade-in">
            {importRunning ? (
              <div className="panel flex flex-col gap-2.5 border-accent/25 p-4">
                <div className="flex items-center gap-2.5">
                  <Spinner className="h-4 w-4 text-accent-soft" />
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-semibold text-white">
                      {youtubeAnalyzeJob ? "Mapping highlight moments…" : "Preparing your video…"}
                    </div>
                    <div className="truncate text-xs text-slate-400">
                      {importJob.job.message || "Working on it"}
                    </div>
                  </div>
                  <span className="font-mono text-xs text-slate-300">
                    {Math.round(importJob.job.progress || 0)}%
                  </span>
                </div>
                <ProgressBar value={importJob.job.progress || 0} />
                <p className="text-[11px] text-slate-500">
                  {youtubeAnalyzeJob
                    ? "Fetching metadata + Most Replayed heatmap, downloading only low-bitrate audio to detect spikes and build the waveform. The full video is never downloaded — the Timeline Editor opens as soon as moments are mapped."
                    : "Probing the video, extracting audio, building the waveform and mapping highlights. You can keep this tab open — the editor will load automatically when it's done."}
                </p>
              </div>
            ) : (
              <div className="panel flex items-start gap-3 border-rose-500/25 bg-rose-950/30 p-4">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-semibold text-rose-200">Could not prepare the video</div>
                  <div className="mt-0.5 break-words text-xs leading-relaxed text-rose-200/80">
                    {importJob.job.error || importJob.job.message || "The job failed."}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={dismissImportJob}
                  className="rounded-lg p-1.5 text-rose-300/70 transition hover:bg-rose-500/10 hover:text-rose-200"
                  aria-label="Dismiss error"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            )}
          </section>
        )}

        <ProjectLibrary
          projects={projects}
          loading={loadingProjects}
          onRefresh={() => void loadProjects()}
          onOpen={(project) => router.push(`/editor/${project.id}`)}
          onDeleteRequest={(project) => setDeletingProject(project)}
          deletingId={deletingId}
        />

        <footer className="mt-12 flex flex-wrap items-center justify-between gap-2 border-t border-white/5 pt-5 text-[11px] text-slate-600">
          <span>Clipper_Aplication · FastAPI + Next.js · runs on your machine</span>
          <span>Exports are saved to backend/exports/&lt;project&gt;/</span>
        </footer>
      </main>

      <ConfirmDialog
        open={!!deletingProject}
        title="Delete project?"
        message={
          <>
            Delete <span className="font-semibold text-white">{deletingProject?.title}</span>? This removes
            its workspace metadata, captions and exported files. Original local files are never touched.
          </>
        }
        confirmLabel="Delete project"
        busy={deleting}
        onCancel={() => setDeletingProject(null)}
        onConfirm={() => void confirmDelete()}
      />

      <ToastStack toasts={toasts} onDismiss={dismiss} />
    </div>
  );
}
