# Clipper_Aplication

Turn long videos and livestream VODs into ready-to-upload clips — automatically find the highlights, transcribe them word-by-word, style the captions and render finished MP4s for YouTube, Shorts, Reels or TikTok.

Everything runs locally on your machine: a **FastAPI** backend does the downloading, analysis, transcription and FFmpeg rendering, and a **Next.js** frontend provides the editor UI. On Windows you can launch it as a native **desktop app** (Electron) — no browser or terminal required. No cloud rendering, no accounts, no uploads to third parties — only YouTube downloads talk to the internet, and faster-whisper models are downloaded once on first use.

---

## Features

- **Three ways to add a video**
  - **YouTube / VOD URLs** via `yt-dlp` (best MP4 up to 1080p), with a preview of title, channel, duration and the YouTube *Most replayed* heatmap. Share links (`youtu.be/...`, `/live/...`, `/shorts/...`) are normalized to canonical watch URLs; active live streams are rejected with a clear message — use the finished replay/VOD URL.
  - **File upload** into the local workspace.
  - **Local path** referenced in place (your original file is never copied or modified). In the desktop app a native **Browse Video File…** picker fills the exact path.
- **Highlight detection** combining audio energy spikes with an optional YouTube heatmap — sensitivity, pre/post padding, minimum duration, minimum gap and max clips are adjustable; re-detect at any time.
- **Clip editing** — include/exclude clips, rename, trim with time inputs or *Start here / End here* buttons, drag clip edges on the waveform, and add custom clips from free gaps in the source.
- **Word-level captions** with faster-whisper (tiny / base / small / medium, language auto-detect or forced, optional voice activity detection). Captions are editable line-by-line with start/end times; changes re-sync word highlight timings.
- **Live caption preview** that mirrors the backend ASS chunking (words per line, active-word highlighting, font, size, colors, outline, shadow, position, uppercase, bold, margin).
- **wavesurfer.js timeline** with precomputed peaks, clip regions, focus-clip / full-video zoom and direct seeking.
- **FFmpeg renderer**
  - Individual MP4 per clip or one merged compilation.
  - Original aspect ratio or vertical 9:16 with **center crop** or **blurred background** fill.
  - Fade in / fade out and merged-compilation transitions: hard cut, fade, dissolve, wipe left/right, slide up, zoom in and pixelize.
  - Burned-in `.ass` subtitles using custom fonts dropped into `backend/fonts/`.
  - CPU (`libx264`) or NVIDIA GPU (`h264_nvenc` + CUDA Whisper) with automatic fallback to CPU.
- **Native desktop app (Windows)** — Electron splash screen, auto-started FastAPI backend and embedded Next.js UI, native file picker, log viewer on startup failure and automatic process-tree shutdown. Also buildable as a portable `.exe` or installer.
- **Export history** with download links, metadata, open-folder shortcut and file deletion.
- **Hardware toggle** (Auto / CPU / CUDA) in the UI with live status in the system bar, persisted in `backend/config.json`.

---

## Requirements

| Component | Requirement |
| --- | --- |
| OS | Windows 10/11 (desktop app + one-click `start.bat`); macOS/Linux work with the manual setup |
| Python | 3.10 or newer (tested on 3.11) with `backend/requirements.txt` installed |
| Node.js | 20 LTS or newer (tested on 22) with npm — needed for the source launchers/dev builds (a packaged installer bundles Electron and the standalone UI) |
| FFmpeg | `ffmpeg` **and** `ffprobe` with `libx264`, `aac`, the `ass` filter and `xfade` (standard full builds include all of these) |
| GPU (optional) | NVIDIA GPU + recent driver for CUDA Whisper and `h264_nvenc`; the app runs fully on CPU without one |
| Disk / network | A few hundred MB for faster-whisper models on first transcription; internet access for YouTube downloads and model downloads |

FFmpeg is **not** bundled — see [FFmpeg setup](#ffmpeg-setup).

---

## Desktop app (Windows, recommended)

The Electron wrapper starts everything for you in a single native window — no browser tab or console windows to manage.

### One-click launch from source

1. Install **Python 3.10+** with the backend dependencies (`pip install -r backend/requirements.txt`), **Node.js 20+** and **FFmpeg** (see [FFmpeg setup](#ffmpeg-setup)).
2. Double-click **`Launch Clipper.vbs`** for a silent, windowless launch, or **`Launch Clipper.bat`** to see first-run setup progress. The first run installs the Electron runtime (`npm install` in the repo root) and builds the standalone Next.js frontend automatically.
3. A dark **“Starting Clipper Engine…”** splash appears while Electron:
   - finds a usable Python (`CLIPPER_PYTHON`, `backend/venv/Scripts/python.exe`, `backend/.venv`, repo `.venv`, then system `python` / `python3`),
   - starts `uvicorn main:app --host 127.0.0.1 --port 8000` (or reuses an already-running Clipper backend on port 8000),
   - polls `http://127.0.0.1:8000/api/system/hardware`,
   - starts the bundled standalone Next.js server on the first free port from `3000`.
4. The main window (`1400×900`, dark theme) opens with the full UI; the **Local path** tab gets a native **Browse Video File…** button.

Close the window to quit — Electron terminates the backend, frontend and any child `ffmpeg` / `yt-dlp` processes. Startup failures stay on the splash screen with the error, the last log lines, and **View logs** / **Open log folder** buttons.

```bat
"Launch Clipper.bat"             :: launch with console setup output
"Launch Clipper.bat" --silent    :: silent launch (used by Launch Clipper.vbs)
"Launch Clipper.bat" --rebuild   :: force a standalone frontend rebuild first
"Launch Clipper.vbs"             :: fully windowless launch
npm run desktop                  :: run Electron directly from a terminal
```

Logs are written to **`backend/logs/app.log`** in source mode. Set `CLIPPER_PYTHON` to use a specific Python interpreter. If port 8000 is occupied by something other than a Clipper backend, the splash screen reports it instead of killing the other program.

### Build a portable `.exe` / installer

```powershell
npm install                 # root Electron + electron-builder dependencies
npm run build:desktop       # builds standalone frontend + NSIS installer & portable .exe in dist/
npm run build:desktop:portable  # portable .exe only
npm run build:desktop:dir   # unpacked dist/win-unpacked/ for quick testing
```

Artifacts written to `dist/`:

- `dist/Clipper-Aplication-0.3.0-portable.exe` — single-file portable app.
- `dist/Clipper-Aplication-Setup-0.3.0.exe` — NSIS installer with Start Menu/Desktop shortcuts.

Packaged builds bundle the backend source and the standalone frontend, but still use your installed **Python + `backend/requirements.txt`** and **FFmpeg**. User data (config, workspace, exports, models, fonts, logs) is stored under **`%APPDATA%\Clipper Aplication\backend\`**, with logs at `%APPDATA%\Clipper Aplication\backend\logs\app.log`.

### YouTube preview fixes

- Metadata preview runs `yt-dlp` in a worker thread (`asyncio.to_thread`) with a hard 55 s timeout, so a slow lookup never blocks the rest of the API.
- The Next.js proxy timeout is raised to 180 s and the client uses longer timeouts (75 s preview, 60 s download start) with distinct messages for network failures, timeouts and real backend/YouTube errors. Preview detail errors (unsupported URL, active live stream, bot check) are shown exactly as returned.
- `youtube.com/live/<id>`, `/shorts/<id>`, `/embed/<id>`, `/v/<id>` and `youtu.be/<id>` links are normalized to `https://www.youtube.com/watch?v=<id>` (preserving `t`), and metadata is extracted with `skip_download` — no video is downloaded until you create the project.
- Active/upcoming live streams cannot be previewed; wait for the stream to finish and paste the replay/VOD URL.

---

## Browser quick start (Windows)

From Explorer, double-click **`start.bat`** (or run it from a terminal). The launcher:

1. Finds Python and Node.js. If the backend dependencies are missing it creates a local `.venv` and installs `backend/requirements.txt`; if `frontend/node_modules` is missing it runs `npm install`.
2. Starts the FastAPI backend in a **Clipper Backend** window on `http://127.0.0.1:8000`.
3. Builds the frontend the first time (or whenever `frontend/.next` is missing) and starts it in a **Clipper Frontend** window on `http://127.0.0.1:3000`.
4. Waits until both services answer, then opens `http://127.0.0.1:3000` in your browser.

Close the **Clipper Backend** and **Clipper Frontend** console windows (or press `Ctrl+C` in them) to stop the app.

```bat
start.bat                :: production build + servers + open browser
start.bat --dev          :: run the Next.js frontend in dev mode (hot reload)
start.bat --no-browser   :: start without opening the browser
start.bat --help         :: show options
```

> `start.bat` only builds the production frontend when `frontend/.next` is missing. After pulling code changes, run `npm run build` inside `frontend` (or delete `frontend/.next`) so the new UI is picked up.

---

## Manual setup (any OS)

### 1. Backend

```powershell
# from the repository root
python -m venv .venv
# Windows:  .venv\Scripts\activate
# macOS/Linux:  source .venv/bin/activate
pip install -r backend/requirements.txt

cd backend
uvicorn main:app --host 127.0.0.1 --port 8000
```

The API is now at `http://127.0.0.1:8000` and interactive Swagger docs are at `http://127.0.0.1:8000/docs`.

### 2. Frontend

```powershell
cd frontend
npm install
npm run dev      # development, http://127.0.0.1:3000
# or
npm run build
npm run start    # production server, http://127.0.0.1:3000
```

The frontend proxies every `/api/*` request to the backend via a Next.js rewrite (`BACKEND_URL`, default `http://127.0.0.1:8000`). If you expose the backend on a non-default host/port, set `BACKEND_URL` before building/starting the frontend, or call the backend port directly (CORS allows localhost origins).

### 3. FFmpeg setup

The backend looks for `ffmpeg`, `ffprobe` and `yt-dlp` in this order:

1. `PATH`
2. environment variables `FFMPEG_PATH`, `FFPROBE_PATH`, `YTDLP_PATH`
3. `ffmpeg_path`, `ffprobe_path`, `ytdlp_path` in `backend/config.json`
4. common install folders (WinGet Links, Scoop shims, `%LOCALAPPDATA%\Programs\ffmpeg\bin`, `C:\ffmpeg\bin`, `C:\Program Files\ffmpeg\bin`, `/usr/bin`, `/usr/local/bin`, `/opt/homebrew/bin`)

`yt-dlp` also works as the Python module (`python -m yt_dlp`) since it is installed with `backend/requirements.txt` — no separate binary is required.

Useful commands:

```powershell
# Windows (winget)
winget install Gyan.FFmpeg

# macOS
brew install ffmpeg

# Ubuntu / Debian
sudo apt install ffmpeg
```

Or download a full build from <https://www.gyan.dev/ffmpeg/builds/> and either add its `bin` folder to `PATH` or point to it explicitly:

```powershell
$env:FFMPEG_PATH  = "C:\tools\ffmpeg\bin\ffmpeg.exe"
$env:FFPROBE_PATH = "C:\tools\ffmpeg\bin\ffprobe.exe"
```

You can also set the paths permanently in `backend/config.json` or through `PUT /api/system/config`. Verify in the UI system bar, or with:

```powershell
curl http://127.0.0.1:8000/api/system/hardware
```

The response reports `ffmpeg.available`, `encoders.libx264`, `encoders.h264_nvenc`, `filters.ass` and `filters.xfade`. Full FFmpeg builds are recommended; slim/minimal builds may lack libass (`ass` filter) or `xfade`.

---

## Using the app

### Home

1. Pick **YouTube**, **Upload** or a local **path** and start the project. Local files are referenced in place; uploads and YouTube downloads are stored in `backend/workspace/<project_id>/`.
2. A progress card shows ingestion (download → probe → audio extraction → waveform/analysis). When it completes you are taken to the editor automatically.
3. The top-right **system bar** shows the detected tools and lets you switch hardware mode between **Auto**, **CPU** and **CUDA**. Changes apply to the next job and are saved in `backend/config.json`.
4. **Recent projects** lists every project with status, duration, clip/export counts and a delete button. Deleting a project removes its workspace metadata and exports, never your original local files.

### Editor

The editor has three columns:

- **Clips (left)** — detection settings (collapsible) with **Re-detect highlights**, plus the clip cards. Each card can be included/excluded, renamed, trimmed with `START` / `END` time inputs (`mm:ss.t`), deleted, or selected as the active clip. **Add clip** creates a custom clip in the next free gap (starting at the playhead when possible, up to 5 seconds).
- **Preview + Timeline (center)**
  - Live video preview of the selected clip. Clip overlays show the clip name and time range; captions render live with active-word highlighting.
  - Toggle **Original 16:9** / **Vertical 9:16** and **Crop** / **Blur fill** directly above the preview to see the export framing; these settings are shared with the export dialog.
  - Transport controls: jump to clip start, play/pause (also `Space` when not typing), jump to clip end, and *Start here* / *End here* to trim the selected clip to the current playhead.
  - **waveSurfer.js timeline**: click anywhere to seek, switch **Focus clip** (zoomed around the selected clip) or **Full video**, and drag the highlighted clip's edges to trim it. Overlapping or too-short trims are rejected with a message.
- **Captions / Style (right)**
  - **Captions**: transcribe the included clips or just the selected clip; choose Whisper model, language and VAD; edit caption line text and start/end times; add or delete lines; **Save changes** validates overlaps and persists via the API; trash icon deletes the clip's captions. Timecodes in the editor are relative to the clip start.
  - **Style**: font family (system + custom fonts), font size, text/highlight/outline colors, outline thickness, shadow, position (top/center/bottom), bold, uppercase, words per caption, margin; live sample; changes update the preview immediately and persist locally in your browser.

### Export

Click **Export** in the header:

- **Included clips** list (captions badge per clip) and total source time.
- **Output mode**: `Individual clips` (one MP4 per clip) or `Merged compilation` (single MP4 with transitions).
- **Frame**: `Original` (source dimensions) or `Vertical 9:16` (1080×1920) with `Center crop` or `Blurred background`.
- **Fades**: fade in / fade out and fade duration (applied to every clip in individual mode, or to the start/end of the compilation in merged mode).
- **Burn in captions**: toggles subtitle burn-in and shows the active style summary and palette; style is edited in the Style tab.
- **Transition between clips** (merged mode only): none, fade, dissolve, wipe left, wipe right, slide up, zoom in, pixelize + transition duration (automatically shortened when a clip is too short for the requested overlap).
- **Export history**: every rendered file with duration, resolution, size, mode, aspect, transition and timestamp, an **MP4** download button, a delete button and an **Open folder** shortcut.

Exports are written to `backend/exports/<project_id>/`, and each rendered file is recorded in the project metadata so the export history survives restarts.

### Captions & fonts

Drop `.ttf` or `.otf` files into **`backend/fonts/`** (git-ignored). They are detected dynamically and listed under **Custom fonts** in the Style tab; press the refresh icon next to the font picker if you added files while the app is running. Use the font's real family name — the picker shows both the file name and family name. Static fonts work best (some variable fonts may not resolve inside FFmpeg/libass). If a font is missing at render time, FFmpeg falls back to a default sans-serif face.

### Hardware toggle & GPU

`Auto` uses GPU acceleration when an NVIDIA CUDA GPU is detected, `CPU` always forces CPU, and `CUDA` requests GPU and reports in the system bar if it is unavailable.

- **Transcription**: CUDA uses `faster-whisper` with `float16`; CPU uses `int8`.
- **Rendering**: CUDA-capable machines with an NVENC-enabled FFmpeg use `h264_nvenc` (preset mapped from the configured x264 preset); otherwise `libx264` is used.
- If a CUDA job fails at runtime (for example missing cuBLAS/cuDNN libraries or an NVENC error), the backend automatically retries on CPU and reports the fallback in the UI/export result.

---

## Configuration

Runtime configuration lives in **`backend/config.json`** (created on first change, git-ignored):

| Key | Default | Description |
| --- | --- | --- |
| `hardware_mode` | `"auto"` | `"auto"`, `"cpu"` or `"cuda"` |
| `encoder_preset` | `"medium"` | `ultrafast`, `veryfast`, `fast`, `medium`, `slow`, `slower` (mapped to NVENC `p1`–`p7` on GPU) |
| `encoder_quality` | `20` | CRF / CQ quality value (0–51, lower = better) |
| `whisper_model` | `"base"` | Default Whisper model (`tiny`, `base`, `small`, `medium`, `large-v3`, `turbo`) |
| `whisper_language` | `"auto"` | Default transcription language |
| `ffmpeg_path` / `ffprobe_path` / `ytdlp_path` | `""` | Explicit binary locations (empty = auto-detect) |

Environment variables:

- Backend binaries: `FFMPEG_PATH`, `FFPROBE_PATH`, `YTDLP_PATH`.
- Frontend: `BACKEND_URL` (rewrite destination, default `http://127.0.0.1:8000`), `CLIPPER_STANDALONE=1` (build as standalone server; used by `npm run build:standalone`).
- Desktop: `CLIPPER_PYTHON` (explicit Python interpreter), `CLIPPER_DATA_DIR` (relocates config/workspace/exports/models/logs; the packaged app sets this to `%APPDATA%\Clipper Aplication\backend`), `CLIPPER_FONTS_DIR`, `CLIPPER_LOGS_DIR`.

### Local data locations

Default (source/browser) locations; packaged desktop builds use the same layout under `%APPDATA%\Clipper Aplication\backend\`:

| Path | Contents | Git |
| --- | --- | --- |
| `backend/workspace/<project_id>/` | Project metadata, downloaded/uploaded source, analysis audio, waveform, thumbnails | ignored |
| `backend/exports/<project_id>/` | Rendered MP4s + export manifest | ignored |
| `backend/models/` | Downloaded faster-whisper models | ignored |
| `backend/fonts/` | Your custom caption fonts | ignored (except README/.gitkeep) |
| `backend/logs/app.log` | Desktop wrapper + backend/frontend process logs | ignored |
| `backend/config.json` | Hardware & encoder settings | ignored |
| `frontend/.next/`, `frontend/node_modules/` | Frontend build output and dependencies | ignored |
| `dist/`, `node_modules/` (root) | Electron build artifacts and desktop dependencies | ignored |

---

## API overview

Interactive documentation: `http://127.0.0.1:8000/docs` (OpenAPI JSON at `/openapi.json`).

| Area | Endpoints |
| --- | --- |
| System | `GET /api/health`, `GET /api/system/hardware?force=true`, `GET /api/system/config`, `PUT /api/system/config` |
| Jobs | `GET /api/jobs`, `GET /api/jobs/{job_id}`, `DELETE /api/jobs/{job_id}`, `GET /api/jobs/{job_id}/events` (SSE progress) |
| Projects | `GET /api/projects`, `GET /api/projects/{id}`, `DELETE /api/projects/{id}`, `POST /api/projects/youtube/info`, `POST /api/projects/youtube`, `POST /api/projects/local`, `POST /api/projects/upload` |
| Project media | `GET|HEAD /api/projects/{id}/video` (HTTP Range / 206 streaming), `GET /api/projects/{id}/audio`, `GET /api/projects/{id}/thumbnail`, `GET /api/projects/{id}/waveform`, `GET /api/projects/{id}/export-dir` |
| Clips | `GET /api/projects/{id}/clips`, `POST /api/projects/{id}/clips/detect`, `POST /api/projects/{id}/clips`, `PATCH /api/projects/{id}/clips/{clip_id}`, `DELETE /api/projects/{id}/clips/{clip_id}` |
| Captions | `POST /api/projects/{id}/transcribe`, `GET /api/projects/{id}/captions`, `PUT /api/projects/{id}/clips/{clip_id}/captions`, `DELETE /api/projects/{id}/clips/{clip_id}/captions` |
| Exports | `POST /api/projects/{id}/export`, `GET /api/projects/{id}/exports`, `GET /api/exports/{id}/{filename}`, `DELETE /api/exports/{id}/{filename}`, `POST /api/projects/{id}/exports/open` |
| Fonts | `GET /api/fonts`, `GET /api/fonts/custom` |

Long-running operations (ingest, highlight detection, transcription, export) return `{ "project_id": ..., "job": ... }` immediately and report progress through the job endpoints. Caption timestamps are stored as absolute project times; the editor converts to/from clip-relative times.

Example:

```powershell
# Check the stack
curl http://127.0.0.1:8000/api/health

# Create a project from a local file
curl -X POST http://127.0.0.1:8000/api/projects/local `
  -H "Content-Type: application/json" `
  -d '{"path":"C:\\Videos\\stream.mp4"}'
```

---

## Project structure

```text
Clipper_Aplication/
├── Launch Clipper.vbs            Silent one-click desktop launcher (windowless)
├── Launch Clipper.bat            Desktop launcher with first-run setup output
├── package.json                  Electron + electron-builder config, desktop scripts
├── desktop/                      Electron wrapper
│   ├── main.js                   Backend/frontend lifecycle, splash, native window, IPC, shutdown
│   ├── preload.js                Safe contextBridge API (window.clipperDesktop)
│   ├── splash.html               Dark startup / error / log screen
│   ├── icon.png                  App icon
│   └── scripts/ensure-electron.cjs  Downloads the Electron runtime after npm install
├── start.bat                     Browser-mode one-click launcher
├── backend/                      FastAPI backend
│   ├── main.py                   App entrypoint, CORS, routers
│   ├── config.py                 Config + env-overridable data paths
│   ├── requirements.txt          Python dependencies
│   ├── routers/                  HTTP endpoints (projects, clips, captions, exports, fonts, jobs, system)
│   ├── services/
│   │   ├── ingest.py             Project ingestion pipelines
│   │   ├── downloader.py         yt-dlp wrapper + URL normalization + YouTube metadata/heatmap
│   │   ├── media.py              ffmpeg/ffprobe/yt-dlp discovery & helpers
│   │   ├── hardware.py           Hardware detection, CUDA/NVENC resolution
│   │   ├── detector.py           Audio spike + heatmap highlight detection
│   │   ├── waveform.py           Peak extraction for the timeline
│   │   ├── transcriber.py        faster-whisper word-level transcription
│   │   ├── subtitle_ass.py       ASS subtitle generation & chunking
│   │   ├── renderer.py           FFmpeg renderer (crop/blur, fades, xfade, burn-in)
│   │   ├── fonts.py              Font discovery (system + backend/fonts)
│   │   ├── projects.py           Project storage helpers
│   │   └── jobs.py               Background job manager
│   ├── fonts/                    Drop custom .ttf/.otf fonts here
│   ├── workspace/                Runtime project data (git-ignored)
│   ├── exports/                  Rendered clips (git-ignored)
│   ├── logs/                     Desktop logs, app.log (git-ignored)
│   └── models/                   faster-whisper models (git-ignored)
└── frontend/                     Next.js App Router UI (TypeScript + Tailwind CSS)
    ├── scripts/build-standalone.mjs  Standalone server build + static asset copy
    └── src/
        ├── app/                  Home page, /editor/[projectId], layout, styles
        ├── components/           Editor, Preview, Timeline, ClipList, CaptionsPanel, StylePanel, ExportModal, …
        ├── hooks/                localStorage state, hardware polling, element size
        └── lib/                  Typed API client, types, defaults, caption chunking, desktop bridge
```

---

## Troubleshooting

- **“ffmpeg was not found” / export or ingest fails immediately** — install FFmpeg (full build) and confirm `ffmpeg -version` and `ffprobe -version` work, or set `FFMPEG_PATH` / `FFPROBE_PATH` (or `backend/config.json`). Check `GET /api/system/hardware` for `available: true`, `encoders.libx264: true`, `filters.ass: true`.
- **System bar says FFmpeg is available but captions are missing in the export** — the FFmpeg build likely lacks the `ass` filter (libass). Use a full build from gyan.dev or your package manager's full variant.
- **YouTube preview or download fails** — YouTube changes frequently; update `yt-dlp` (`pip install -U yt-dlp` inside the active environment) and retry. Age-restricted, private or region-locked videos may require cookies/sign-in and are not supported out of the box. Active/upcoming live streams are rejected on purpose (`This URL is an active live stream...`) — wait for the stream to end and use the replay/VOD URL; `/live/<id>`, `/shorts/<id>` and `youtu.be/<id>` links are normalized automatically.
- **Desktop splash shows “No usable Python environment found”** — the packaged app and launchers do not bundle Python. Install Python 3.10+, run `pip install -r backend/requirements.txt`, or create a venv at `backend/venv` (source) / `%APPDATA%\Clipper Aplication\venv` (packaged), or point `CLIPPER_PYTHON` at a working interpreter. The splash's **View logs** button opens `backend/logs/app.log` (`%APPDATA%\Clipper Aplication\backend\logs\app.log` for packaged builds).
- **Desktop app says port 8000 is already in use** — another program (not a healthy Clipper backend) owns port 8000. Close it and relaunch; the splash screen will not kill unrelated processes.
- **Electron window is blank or frontend fails to start** — check `backend/logs/app.log` for Next.js output, delete `frontend/.next` and run `"Launch Clipper.bat" --rebuild` (source mode), or rebuild the installer with `npm run build:desktop`. In packaged builds, make sure the extracted `resources/frontend-next/standalone/node_modules` folder exists (the installer includes it).
- **First transcription takes a long time** — faster-whisper downloads the selected model into `backend/models/` (`%APPDATA%\Clipper Aplication\backend\models\` when packaged) on first use. Start with `tiny` or `base`; later runs load from disk.
- **CUDA mode selected but the system bar shows GPU unavailable** — no NVIDIA GPU/driver was detected (`nvidia-smi`). The backend falls back to CPU automatically; for CUDA Whisper make sure the CUDA runtime libraries required by CTranslate2 (cuBLAS/cuDNN) are installed, or keep `Auto`/`CPU`.
- **Font in the Style tab renders as a fallback in the export** — use a static `.ttf`/`.otf` whose real family name is selected in the picker, place it in `backend/fonts/`, and press the refresh icon. Variable fonts may not resolve in libass.
- **Port already in use (8000 / 3000)** — stop the process using it, or start the backend/frontend manually on different ports (`uvicorn ... --port 8001`, `npm run start -- -p 3001`) and set `BACKEND_URL` accordingly. The desktop wrapper picks the first free port from 3000 for its own frontend server automatically.
- **Frontend loads but API calls fail** — make sure the backend is reachable at `http://127.0.0.1:8000/api/health`. When running the frontend from a different machine/browser, set `BACKEND_URL` and rebuild, and adjust CORS if needed.
- **“Could not delete file” when deleting an export** — on Windows a file cannot be deleted while another program (or an active browser download) is still reading it. Wait for the download to finish/close the preview and try again.
- **Trim inputs revert instead of saving** — clips must be at least 0.5 s long, stay inside the source duration and must not overlap another clip. The UI shows a warning explaining why the change was rejected.
- **`npm run build` uses the wrong workspace root** — `frontend/next.config.ts` pins `outputFileTracingRoot` to `frontend/` to avoid warnings from stray lockfiles in parent folders.

---

## Verification checklist

After setup, a quick end-to-end check:

1. `GET http://127.0.0.1:8000/api/health` → `{"status":"ok", ...}`.
2. `GET http://127.0.0.1:8000/api/system/hardware` → FFmpeg, ffprobe and yt-dlp available; effective encoder `libx264` or `h264_nvenc`.
3. Open `http://127.0.0.1:3000` (browser mode) or launch **`Launch Clipper.vbs`** (desktop mode) → system bar shows tools, no console errors.
4. Desktop mode only: the splash changes to the native window, the **Local path** tab shows **Browse Video File…** and fills the exact selected path, YouTube **Preview** returns metadata/heatmap (or a real backend error, never “Cannot reach the backend API”), and closing the window stops Python, the frontend server and any child processes.
5. Add a local video, wait for the editor, click **Detect highlights**, **Transcribe**, review **Captions**, tweak **Style**, then **Export** and download the MP4 from the history list.
