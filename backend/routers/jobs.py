"""Background job status endpoints (polling + optional SSE stream)."""
from __future__ import annotations

import asyncio
import json

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse

from services.jobs import jobs

router = APIRouter(prefix="/api/jobs", tags=["jobs"])


@router.get("")
def list_jobs(project_id: str | None = None) -> list[dict]:
    return [job.to_dict() for job in jobs.list(project_id)]


@router.get("/{job_id}")
def get_job(job_id: str) -> dict:
    job = jobs.public(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")
    return job


@router.delete("/{job_id}")
def cancel_job(job_id: str) -> dict:
    job = jobs.public(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")
    cancelled = jobs.cancel(job_id)
    return {"cancelled": cancelled, "job": jobs.public(job_id)}


@router.get("/{job_id}/events")
async def job_events(job_id: str, request: Request) -> StreamingResponse:
    """Server-Sent Events stream that emits job snapshots until it finishes."""
    if jobs.get(job_id) is None:
        raise HTTPException(status_code=404, detail="Job not found")

    async def event_generator():
        last_payload = None
        while True:
            if await request.is_disconnected():
                break
            job = jobs.public(job_id)
            if job is None:
                break
            payload = json.dumps(job, ensure_ascii=False)
            if payload != last_payload:
                yield f"event: progress\ndata: {payload}\n\n"
                last_payload = payload
            if job["status"] in {"completed", "failed"}:
                yield f"event: done\ndata: {payload}\n\n"
                break
            await asyncio.sleep(0.4)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no", "Connection": "keep-alive"},
    )
