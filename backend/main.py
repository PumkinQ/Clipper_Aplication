"""Clipper_Aplication FastAPI entrypoint.

Run from the ``backend`` directory:
    uvicorn main:app --host 127.0.0.1 --port 8000 --reload
"""
from __future__ import annotations

from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from config import ensure_directories
from routers import captions, clips, exports, fonts, jobs, music, projects, system, thumbnails

API_VERSION = "0.2.0"


@asynccontextmanager
async def lifespan(_app: FastAPI):
    ensure_directories()
    yield


app = FastAPI(
    title="Clipper Aplication API",
    description="Local-first AI auto-clipper: highlight detection, captions, timeline editing and FFmpeg rendering.",
    version=API_VERSION,
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:3000", "http://127.0.0.1:3000"],
    allow_origin_regex=r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Content-Range", "Content-Length", "Accept-Ranges", "ETag", "Content-Disposition"],
)

app.include_router(system.router)
app.include_router(fonts.router)
app.include_router(jobs.router)
app.include_router(projects.router)
app.include_router(clips.router)
app.include_router(captions.router)
app.include_router(music.router)
app.include_router(exports.router)
app.include_router(thumbnails.router)


@app.get("/")
def root() -> dict:
    return {
        "name": "Clipper Aplication API",
        "version": API_VERSION,
        "docs": "/docs",
        "health": "/api/health",
    }


@app.get("/api/health")
def health() -> dict:
    return {"status": "ok", "version": API_VERSION}
