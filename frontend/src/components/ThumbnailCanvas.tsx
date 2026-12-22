"use client";

import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type Dispatch,
  type PointerEvent as ReactPointerEvent,
  type SetStateAction,
} from "react";
import { clamp, cn } from "@/lib/format";
import {
  THUMBNAIL_DIMENSIONS,
  getLayerBounds,
  getSubjectBounds,
  handlePoint,
  pointInBounds,
  renderThumbnailScene,
  toLocalPoint,
  type LayerBounds,
} from "@/lib/thumbnail";
import type {
  FontsResponse,
  ThumbnailGraphicLayer,
  ThumbnailLayer,
  ThumbnailSpec,
  ThumbnailSubjectSettings,
  ThumbnailTextLayer,
} from "@/lib/types";

const loadedFontFamilies = new Set<string>();

function loadImageElement(url: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => resolve(null);
    image.src = url;
  });
}

export interface ThumbnailCanvasHandle {
  exportPng: () => Promise<string>;
  getCanvas: () => HTMLCanvasElement | null;
}

export interface ThumbnailCanvasProps {
  spec: ThumbnailSpec;
  setSpec: Dispatch<SetStateAction<ThumbnailSpec>>;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  fonts: FontsResponse | null;
  className?: string;
}

interface DragState {
  mode: "move" | "resize" | "base";
  id: string;
  startX: number;
  startY: number;
  origLayer?: ThumbnailLayer;
  origSubject?: ThumbnailSubjectSettings;
  origBase?: ThumbnailSpec["base"];
  bounds?: LayerBounds;
  localStart?: { x: number; y: number };
}

export const ThumbnailCanvas = forwardRef<ThumbnailCanvasHandle, ThumbnailCanvasProps>(
  function ThumbnailCanvas({ spec, setSpec, selectedId, onSelect, fonts, className }, ref) {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const baseImageRef = useRef<HTMLImageElement | null>(null);
    const subjectImageRef = useRef<HTMLImageElement | null>(null);
    const dragRef = useRef<DragState | null>(null);
    const specRef = useRef(spec);
    specRef.current = spec;
    const [imageVersion, setImageVersion] = useState(0);
    const [fontsVersion, setFontsVersion] = useState(0);
    const [dragging, setDragging] = useState(false);
    const { width, height } = THUMBNAIL_DIMENSIONS[spec.aspect];

    // Load custom fonts from backend/fonts once they are listed.
    useEffect(() => {
      const custom = fonts?.custom_fonts ?? [];
      if (!custom.length) return;
      let cancelled = false;
      const pending: Promise<void>[] = [];
      for (const font of custom) {
        if (!font.file) continue;
        const family = font.font_name || font.family;
        if (!family || loadedFontFamilies.has(family)) continue;
        const url = `/api/thumbnails/font-file/${encodeURIComponent(font.file)}`;
        pending.push(
          (async () => {
            try {
              const face = new FontFace(family, `url("${url}")`);
              const loaded = await face.load();
              document.fonts.add(loaded);
              loadedFontFamilies.add(family);
            } catch {
              // Fall back to CSS/system fonts if a custom font cannot be parsed.
            }
          })(),
        );
      }
      if (!pending.length) {
        setFontsVersion((value) => value + 1);
        return;
      }
      void Promise.all(pending).then(() => {
        if (!cancelled) setFontsVersion((value) => value + 1);
      });
      return () => {
        cancelled = true;
      };
    }, [fonts]);

    // Preload the displayed base image.
    useEffect(() => {
      let cancelled = false;
      const url = spec.base.url;
      if (!url) {
        baseImageRef.current = null;
        setImageVersion((value) => value + 1);
        return;
      }
      const image = new Image();
      image.onload = () => {
        if (cancelled) return;
        baseImageRef.current = image;
        setImageVersion((value) => value + 1);
      };
      image.onerror = () => {
        if (cancelled) return;
        baseImageRef.current = null;
        setImageVersion((value) => value + 1);
      };
      image.src = url;
      return () => {
        cancelled = true;
      };
    }, [spec.base.url]);

    // Preload the subject cutout.
    useEffect(() => {
      let cancelled = false;
      const url = spec.subject.url;
      if (!url) {
        subjectImageRef.current = null;
        setImageVersion((value) => value + 1);
        return;
      }
      const image = new Image();
      image.onload = () => {
        if (cancelled) return;
        subjectImageRef.current = image;
        setImageVersion((value) => value + 1);
      };
      image.onerror = () => {
        if (cancelled) return;
        subjectImageRef.current = null;
        setImageVersion((value) => value + 1);
      };
      image.src = url;
      return () => {
        cancelled = true;
      };
    }, [spec.subject.url]);

    // Draw the live scene.
    useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      renderThumbnailScene(ctx, {
        spec,
        width: canvas.width,
        height: canvas.height,
        baseImage: baseImageRef.current,
        subjectImage: subjectImageRef.current,
        selectedId,
        showSelection: true,
      });
    }, [spec, selectedId, imageVersion, fontsVersion]);

    useImperativeHandle(
      ref,
      () => ({
        getCanvas: () => canvasRef.current,
        exportPng: async () => {
          try {
            await document.fonts.ready;
          } catch {
            // Ignore font loading errors.
          }
          const current = specRef.current;
          const dims = THUMBNAIL_DIMENSIONS[current.aspect];
          let baseImage = baseImageRef.current;
          if (current.base.url && (!baseImage || !baseImage.complete || baseImage.naturalWidth === 0)) {
            baseImage = await loadImageElement(current.base.url);
            if (baseImage) baseImageRef.current = baseImage;
          }
          let subjectImage = subjectImageRef.current;
          if (
            current.subject.enabled &&
            current.subject.url &&
            (!subjectImage || !subjectImage.complete || subjectImage.naturalWidth === 0)
          ) {
            subjectImage = await loadImageElement(current.subject.url);
            if (subjectImage) subjectImageRef.current = subjectImage;
          }
          const offscreen = document.createElement("canvas");
          offscreen.width = dims.width;
          offscreen.height = dims.height;
          const ctx = offscreen.getContext("2d");
          if (!ctx) throw new Error("Canvas rendering is not available in this environment.");
          renderThumbnailScene(ctx, {
            spec: current,
            width: dims.width,
            height: dims.height,
            baseImage,
            subjectImage,
            showSelection: false,
          });
          return offscreen.toDataURL("image/png");
        },
      }),
      [],
    );

    const pointFromEvent = useCallback(
      (event: ReactPointerEvent<HTMLCanvasElement>): { x: number; y: number } | null => {
        const canvas = canvasRef.current;
        if (!canvas) return null;
        const rect = canvas.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return null;
        return {
          x: ((event.clientX - rect.left) * canvas.width) / rect.width,
          y: ((event.clientY - rect.top) * canvas.height) / rect.height,
        };
      },
      [],
    );

    const boundsForId = useCallback(
      (id: string, ctx: CanvasRenderingContext2D): LayerBounds | null => {
        const current = specRef.current;
        const dims = THUMBNAIL_DIMENSIONS[current.aspect];
        if (id === "subject") {
          return getSubjectBounds(current.subject, dims.width, dims.height, subjectImageRef.current);
        }
        const layer = current.layers.find((item) => item.id === id);
        if (!layer) return null;
        return getLayerBounds(ctx, layer, dims.width, dims.height);
      },
      [],
    );

    const handlePointerDown = useCallback(
      (event: ReactPointerEvent<HTMLCanvasElement>) => {
        if (event.pointerType === "mouse" && event.button !== 0) return;
        const canvas = canvasRef.current;
        const ctx = canvas?.getContext("2d");
        const point = pointFromEvent(event);
        if (!canvas || !ctx || !point) return;
        const current = specRef.current;
        const dims = THUMBNAIL_DIMENSIONS[current.aspect];
        const scale = dims.width / 1280;
        const hitPad = 14 * scale;

        // 1. Resize handle of the currently selected layer.
        if (selectedId) {
          const bounds = boundsForId(selectedId, ctx);
          if (bounds) {
            const handle = handlePoint(bounds);
            const handleRadius = Math.max(26, 42 * scale);
            if (Math.hypot(point.x - handle.x, point.y - handle.y) <= handleRadius) {
              event.preventDefault();
              const layer = current.layers.find((item) => item.id === selectedId);
              dragRef.current = {
                mode: "resize",
                id: selectedId,
                startX: point.x,
                startY: point.y,
                bounds,
                localStart: toLocalPoint(bounds, point.x, point.y),
                origLayer: layer ? ({ ...layer } as ThumbnailLayer) : undefined,
                origSubject: selectedId === "subject" ? { ...current.subject } : undefined,
              };
              setDragging(true);
              canvas.setPointerCapture(event.pointerId);
              return;
            }
          }
        }

        // 2. Topmost text/graphic layer under the pointer.
        for (let index = current.layers.length - 1; index >= 0; index -= 1) {
          const layer = current.layers[index];
          const bounds = getLayerBounds(ctx, layer, dims.width, dims.height);
          if (pointInBounds(bounds, point.x, point.y, hitPad)) {
            event.preventDefault();
            onSelect(layer.id);
            dragRef.current = {
              mode: "move",
              id: layer.id,
              startX: point.x,
              startY: point.y,
              origLayer: { ...layer } as ThumbnailLayer,
            };
            setDragging(true);
            canvas.setPointerCapture(event.pointerId);
            return;
          }
        }

        // 3. Subject cutout.
        if (current.subject.enabled && current.subject.url) {
          const bounds = getSubjectBounds(current.subject, dims.width, dims.height, subjectImageRef.current);
          if (bounds && pointInBounds(bounds, point.x, point.y, 6 * scale)) {
            event.preventDefault();
            onSelect("subject");
            dragRef.current = {
              mode: "move",
              id: "subject",
              startX: point.x,
              startY: point.y,
              origSubject: { ...current.subject },
            };
            setDragging(true);
            canvas.setPointerCapture(event.pointerId);
            return;
          }
        }

        // 4. Dragging empty space pans the background visual.
        event.preventDefault();
        onSelect("base");
        dragRef.current = {
          mode: "base",
          id: "base",
          startX: point.x,
          startY: point.y,
          origBase: { ...current.base },
        };
        setDragging(true);
        canvas.setPointerCapture(event.pointerId);
      },
      [boundsForId, onSelect, pointFromEvent, selectedId],
    );

    const handlePointerMove = useCallback(
      (event: ReactPointerEvent<HTMLCanvasElement>) => {
        const drag = dragRef.current;
        if (!drag) return;
        const point = pointFromEvent(event);
        if (!point) return;
        const current = specRef.current;
        const dims = THUMBNAIL_DIMENSIONS[current.aspect];
        const dx = (point.x - drag.startX) / dims.width;
        const dy = (point.y - drag.startY) / dims.height;

        if (drag.mode === "resize") {
          const bounds = drag.bounds;
          const localStart = drag.localStart;
          if (!bounds || !localStart) return;
          const localNow = toLocalPoint(bounds, point.x, point.y);
          const denom = localStart.x * localStart.x + localStart.y * localStart.y || 1;
          const factor = clamp(
            (localNow.x * localStart.x + localNow.y * localStart.y) / denom,
            0.12,
            6,
          );
          if (drag.id === "subject" && drag.origSubject) {
            const orig = drag.origSubject;
            setSpec((prev) => ({
              ...prev,
              subject: {
                ...prev.subject,
                scale: clamp(orig.scale * factor, 0.08, 3),
              },
            }));
            return;
          }
          const origLayer = drag.origLayer;
          if (!origLayer) return;
          setSpec((prev) => ({
            ...prev,
            layers: prev.layers.map((layer) => {
              if (layer.id !== drag.id) return layer;
              if (layer.kind === "text" && origLayer.kind === "text") {
                const textOrig = origLayer as ThumbnailTextLayer;
                return {
                  ...layer,
                  fontSize: Math.round(clamp(textOrig.fontSize * factor, 12, 340) * 10) / 10,
                } as ThumbnailTextLayer;
              }
              if (layer.kind === "graphic" && origLayer.kind === "graphic") {
                const graphicOrig = origLayer as ThumbnailGraphicLayer;
                return {
                  ...layer,
                  width: Math.round(clamp(graphicOrig.width * factor, 24, 2600)),
                  height: Math.round(clamp(graphicOrig.height * factor, 24, 2600)),
                } as ThumbnailGraphicLayer;
              }
              return layer;
            }),
          }));
          return;
        }

        if (drag.mode === "base" && drag.origBase) {
          const orig = drag.origBase;
          setSpec((prev) => ({
            ...prev,
            base: {
              ...prev.base,
              offsetX: clamp(orig.offsetX + dx, -1.2, 1.2),
              offsetY: clamp(orig.offsetY + dy, -1.2, 1.2),
            },
          }));
          return;
        }

        if (drag.id === "subject" && drag.origSubject) {
          const orig = drag.origSubject;
          setSpec((prev) => ({
            ...prev,
            subject: {
              ...prev.subject,
              x: clamp(orig.x + dx, -0.15, 1.15),
              y: clamp(orig.y + dy, -0.15, 1.15),
            },
          }));
          return;
        }

        const origLayer = drag.origLayer;
        if (!origLayer) return;
        setSpec((prev) => ({
          ...prev,
          layers: prev.layers.map((layer) =>
            layer.id === drag.id
              ? ({
                  ...layer,
                  x: clamp(origLayer.x + dx, -0.15, 1.15),
                  y: clamp(origLayer.y + dy, -0.15, 1.15),
                } as ThumbnailLayer)
              : layer,
          ),
        }));
      },
      [pointFromEvent, setSpec],
    );

    const endDrag = useCallback((event: ReactPointerEvent<HTMLCanvasElement>) => {
      dragRef.current = null;
      setDragging(false);
      try {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      } catch {
        // Ignore release failures.
      }
    }, []);

    return (
      <div className={cn("flex w-full justify-center", className)}>
        <canvas
          ref={canvasRef}
          width={width}
          height={height}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          className={cn(
            "block h-auto max-w-full touch-none select-none rounded-xl border border-white/10 bg-black shadow-[0_16px_40px_rgba(0,0,0,0.45)]",
            dragging ? "cursor-grabbing" : "cursor-grab",
          )}
          style={{ width: spec.aspect === "shorts" ? "min(100%, 248px)" : "100%" }}
          aria-label="Interactive thumbnail canvas editor"
        />
      </div>
    );
  },
);
