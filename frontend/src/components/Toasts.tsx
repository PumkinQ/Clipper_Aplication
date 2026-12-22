"use client";

import { useCallback, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from "lucide-react";
import { cn } from "@/lib/format";

export type ToastKind = "success" | "info" | "warning" | "error";

export interface ToastItem {
  id: number;
  kind: ToastKind;
  message: string;
}

export function useToasts() {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const nextId = useRef(1);

  const dismiss = useCallback((id: number) => {
    setToasts((prev) => prev.filter((toast) => toast.id !== id));
  }, []);

  const push = useCallback((kind: ToastKind, message: string) => {
    const id = nextId.current++;
    setToasts((prev) => [...prev.slice(-3), { id, kind, message }]);
    const lifetime = kind === "error" ? 7000 : kind === "warning" ? 6000 : 4200;
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((toast) => toast.id !== id));
    }, lifetime);
    return id;
  }, []);

  return { toasts, push, dismiss };
}

const STYLES: Record<ToastKind, { wrap: string; icon: React.ReactNode }> = {
  success: {
    wrap: "border-emerald-500/30 bg-emerald-950/90 text-emerald-100",
    icon: <CheckCircle2 className="h-4 w-4 text-emerald-400" />,
  },
  info: {
    wrap: "border-sky-500/30 bg-sky-950/90 text-sky-100",
    icon: <Info className="h-4 w-4 text-sky-400" />,
  },
  warning: {
    wrap: "border-amber-500/30 bg-amber-950/90 text-amber-100",
    icon: <AlertTriangle className="h-4 w-4 text-amber-400" />,
  },
  error: {
    wrap: "border-rose-500/30 bg-rose-950/90 text-rose-100",
    icon: <XCircle className="h-4 w-4 text-rose-400" />,
  },
};

export function ToastStack({
  toasts,
  onDismiss,
  widthClass = "w-[min(92vw,400px)]",
}: {
  toasts: ToastItem[];
  onDismiss: (id: number) => void;
  widthClass?: string;
}) {
  return (
    <div
      className={cn(
        "pointer-events-none fixed bottom-4 right-4 z-[70] flex flex-col gap-2",
        widthClass,
      )}
    >
      {toasts.map((toast) => {
        const style = STYLES[toast.kind];
        return (
          <div
            key={toast.id}
            role="status"
            className={cn(
              "pointer-events-auto flex animate-fade-in items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-sm shadow-[0_12px_40px_rgba(0,0,0,0.5)] backdrop-blur",
              style.wrap,
            )}
          >
            <span className="mt-0.5 shrink-0">{style.icon}</span>
            <span className="min-w-0 flex-1 break-words leading-snug">{toast.message}</span>
            <button
              type="button"
              onClick={() => onDismiss(toast.id)}
              className="shrink-0 rounded p-0.5 opacity-60 transition hover:opacity-100"
              aria-label="Dismiss notification"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
