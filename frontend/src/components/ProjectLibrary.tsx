"use client";

import { ArrowRight, Clock, Film, FolderOpen, RefreshCw, Trash2, Upload, Youtube } from "lucide-react";
import type { ReactNode } from "react";
import { cn, formatClock, pluralize } from "@/lib/format";
import type { ProjectSummary, SourceType } from "@/lib/types";
import { Spinner } from "./ui";

const SOURCE_ICON: Record<SourceType, ReactNode> = {
  youtube: <Youtube className="h-3 w-3" />,
  upload: <Upload className="h-3 w-3" />,
  local_path: <FolderOpen className="h-3 w-3" />,
};

const SOURCE_LABEL: Record<SourceType, string> = {
  youtube: "YouTube",
  upload: "Upload",
  local_path: "Local file",
};

function shortDate(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

export function ProjectLibrary({
  projects,
  loading,
  onRefresh,
  onOpen,
  onDeleteRequest,
  deletingId,
}: {
  projects: ProjectSummary[];
  loading: boolean;
  onRefresh: () => void;
  onOpen: (project: ProjectSummary) => void;
  onDeleteRequest: (project: ProjectSummary) => void;
  deletingId: string | null;
}) {
  return (
    <section>
      <div className="mb-3 flex items-center justify-between gap-3">
        <div className="flex items-baseline gap-2">
          <h2 className="text-lg font-bold text-white">Recent projects</h2>
          <span className="text-xs text-slate-500">{projects.length > 0 ? pluralize(projects.length, "project") : ""}</span>
        </div>
        <button type="button" onClick={onRefresh} disabled={loading} className="btn-ghost text-xs">
          <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
          Refresh
        </button>
      </div>

      {loading && projects.length === 0 ? (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {[0, 1, 2].map((index) => (
            <div key={index} className="panel overflow-hidden">
              <div className="aspect-video animate-pulse bg-white/[0.04]" />
              <div className="space-y-2 p-3.5">
                <div className="h-4 w-3/4 animate-pulse rounded bg-white/[0.06]" />
                <div className="h-3 w-1/2 animate-pulse rounded bg-white/[0.04]" />
              </div>
            </div>
          ))}
        </div>
      ) : projects.length === 0 ? (
        <div className="panel flex flex-col items-center justify-center gap-3 px-6 py-12 text-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-accent/10 text-accent-soft">
            <Film className="h-6 w-6" />
          </div>
          <div>
            <div className="text-sm font-semibold text-slate-200">No projects yet</div>
            <p className="mx-auto mt-1 max-w-sm text-xs leading-relaxed text-slate-500">
              Add a YouTube link, upload a video or point to a file above. Your projects are stored locally
              and appear here.
            </p>
          </div>
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {projects.map((project) => {
            const isDeleting = deletingId === project.id;
            return (
              <div
                key={project.id}
                role="button"
                tabIndex={0}
                onClick={() => onOpen(project)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    onOpen(project);
                  }
                }}
                className={cn(
                  "group panel overflow-hidden text-left transition duration-150 hover:-translate-y-0.5 hover:border-accent/40 hover:shadow-glow focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60",
                  isDeleting && "pointer-events-none opacity-50",
                )}
              >
                <div className="relative aspect-video overflow-hidden bg-gradient-to-br from-ink-800 via-ink-850 to-black">
                  {project.thumbnail ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={project.thumbnail}
                      alt=""
                      loading="lazy"
                      className="h-full w-full object-cover transition duration-300 group-hover:scale-[1.03]"
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-slate-700">
                      <Film className="h-8 w-8" />
                    </div>
                  )}
                  <div className="absolute inset-0 bg-gradient-to-t from-black/70 via-transparent to-transparent" />

                  <span
                    className={cn(
                      "absolute left-2 top-2 inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold backdrop-blur",
                      project.status === "ready"
                        ? "border-emerald-500/30 bg-emerald-950/70 text-emerald-300"
                        : project.status === "error"
                          ? "border-rose-500/30 bg-rose-950/70 text-rose-300"
                          : "border-amber-500/30 bg-amber-950/70 text-amber-300",
                    )}
                  >
                    {project.status !== "ready" && project.status !== "error" && (
                      <Spinner className="h-2.5 w-2.5" />
                    )}
                    {project.status === "ready"
                      ? "Ready"
                      : project.status === "error"
                        ? "Error"
                        : project.status === "downloading"
                          ? "Downloading"
                          : "Processing"}
                  </span>

                  <span className="absolute bottom-2 right-2 rounded-md bg-black/75 px-1.5 py-0.5 font-mono text-[10px] text-white backdrop-blur">
                    {formatClock(project.duration || 0)}
                  </span>
                </div>

                <div className="p-3.5">
                  <div className="flex items-start gap-2">
                    <h3 className="line-clamp-2 min-w-0 flex-1 text-sm font-semibold leading-snug text-white">
                      {project.title}
                    </h3>
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        onDeleteRequest(project);
                      }}
                      className="shrink-0 rounded-lg p-1.5 text-slate-500 transition hover:bg-rose-500/15 hover:text-rose-300"
                      title="Delete project"
                      aria-label={`Delete project ${project.title}`}
                    >
                      {isDeleting ? <Spinner className="h-3.5 w-3.5" /> : <Trash2 className="h-3.5 w-3.5" />}
                    </button>
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500">
                    <span className="inline-flex items-center gap-1">
                      {SOURCE_ICON[project.source_type]}
                      {SOURCE_LABEL[project.source_type]}
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <Film className="h-3 w-3" />
                      {pluralize(project.clip_count, "clip")}
                    </span>
                    <span>{pluralize(project.export_count, "export")}</span>
                    {project.created_at && (
                      <span className="inline-flex items-center gap-1">
                        <Clock className="h-3 w-3" />
                        {shortDate(project.created_at)}
                      </span>
                    )}
                  </div>
                  <div className="mt-3 flex items-center justify-between border-t border-white/5 pt-3">
                    <span className="text-[11px] text-slate-500">
                      {project.status === "ready" ? "Open in editor" : "View status"}
                    </span>
                    <span className="inline-flex items-center gap-1 text-xs font-semibold text-accent-soft transition group-hover:gap-1.5">
                      Open
                      <ArrowRight className="h-3.5 w-3.5" />
                    </span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
