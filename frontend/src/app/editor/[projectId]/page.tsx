"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { Editor } from "@/components/Editor";

export default function EditorPage() {
  const params = useParams();
  const raw = params?.projectId;
  const projectId = Array.isArray(raw) ? raw[0] : raw;

  if (!projectId) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-ink-950 px-4">
        <div className="panel w-full max-w-sm p-6 text-center">
          <h1 className="text-base font-semibold text-white">Project not specified</h1>
          <p className="mt-1.5 text-xs text-slate-400">
            Open a project from the library to start editing.
          </p>
          <Link href="/" className="btn-primary mt-5">
            <ArrowLeft className="h-4 w-4" />
            Back to projects
          </Link>
        </div>
      </div>
    );
  }

  return <Editor key={projectId} projectId={projectId} />;
}
