# Clipper_Aplication

Turn long videos and livestream VODs into ready-to-upload clips — automatically find the highlights, transcribe them word-by-word, style the captions and render finished MP4s for YouTube, Shorts, Reels or TikTok.

Everything runs locally on your machine: a **FastAPI** backend does the downloading, analysis, transcription and FFmpeg rendering, and a **Next.js** frontend provides the editor UI. On Windows you can launch it as a native **desktop app** (Electron) — no browser or terminal required. No cloud rendering, no accounts, no uploads to third parties — only YouTube downloads talk to the internet, and faster-whisper models are downloaded once on first use.

---

## Features

- **Three ways to add a video**
  - **YouTube / VOD URLs** via `yt-dlp`, using an **analyze-first** flow: enter a URL and run **Analyze & map moments** to fetch metadata + the YouTube *Most replayed* heatmap and download only the low-bitrate audio for spike detection and the waveform. Share links (`youtu.be/...`, `/live/...`, `/shorts/...`) are normalized to canonical watch URLs; active live streams are rejected with a clear message — use the finished replay/VOD URL. **Preview** still shows title, channel, duration and the heatmap without downloading anything.
  - **File upload** into the local workspace.
  - **Local path** referenced in place (your original file is never copied or modified). In the desktop app a native **Browse Video File…** picker fills the exact path.
- **Analyze-first YouTube workflow** — multi-hour videos are never downloaded upfront:
  1. **Analyze & map moments** opens the Timeline Editor immediately after audio analysis, with mapped highlight clips ready to select and trim.
  2. The editor previews moments with a native HTML5 `<video>` synced to `wavesurfer.js`. Analyze-first YouTube projects play a **local 360p H.264/AAC clip cache** (`/clips/{clip_id}/preview.mp4`, clip range ±10 s, faststart MP4 with HTTP Range seeking, generated on first use by yt-dlp section download + FFmpeg normalization) and prefetch the next clip in a background thread, so clicking through mapped clips is fast without downloading the full video. While a clip downloads it shows **Loading 360p clip preview…**; failures surface the real backend error with Retry. Local/uploaded files play directly from `/video`.
  3. **Export selected clips** downloads only the selected time ranges with `yt-dlp` section downloading (`--download-sections` / `--force-keyframes-at-cuts`, with an explicit `--ffmpeg-location`), then renders them. The `sections saved` counter in the editor shows which clips are already on disk; exporting a clip that has no section yet triggers its range download automatically (the Export dialog shows a download phase before rendering). Trimming or adding a clip re-downloads only the missing range.
- **Highlight detection** combining audio energy spikes with an optional YouTube heatmap — sensitivity, pre/post padding, minimum duration, minimum gap and **max clips** (custom 1–100, quick presets 5/10/20/30/50, or **All** peaks above the sensitivity threshold) are adjustable. Restrict detection to a **section** — Full Video (0–100%), Front / Beginning (first 33%), Middle (33–66%), Back / End (last 33%) or a **Custom Range** (`00:40:00`–`01:20:00`) — and choose a **priority**: Most Hype (highest score), Earliest (front first), Middle Focused, Latest (back first) or Evenly Spread (split the section into N equal buckets and keep the most hype moment in each). Re-detect at any time via `POST /clips/re-detect`; the clip list can be sorted **Timeline Order** or **Most Hype First** and supports bulk **Select All**, **Deselect All** and **Keep Top N Hype**.
- **Clip editing** — include/exclude clips, rename, trim with time inputs or *Start here / End here* buttons, drag clip edges on the waveform, **reorder clips with Up/Down buttons or drag-and-drop** (list order is the compilation order), and add custom clips from free gaps in the source.
- **High-accuracy Indonesian captions (default)** with an explicit **Local (Offline)** vs **AI API (Cloud)** toggle directly in the Captions panel. **Local** runs `faster-whisper` 100% offline (`Auto` picks `small` on CPU / `large-v3-turbo` on GPU; `small`, `medium`, `large-v3-turbo` selectable, plus `tiny`/`base` with an Indonesian-accuracy warning). The anti-hallucination pipeline forces `language="id"` + `task="transcribe"` when Indonesian is selected, pre-cleans clip audio to 16 kHz mono (`afftdn=nf=-25,highpass=f=100,lowpass=f=7500,dynaudnorm=f=150:g=15`), and runs Whisper with `vad_filter=True` (`threshold=0.5`, `min_speech_duration_ms=250`, `min_silence_duration_ms=400`, `speech_pad_ms=200`), `condition_on_previous_text=False`, `no_speech_threshold=0.6`, `log_prob_threshold=-0.8`, `compression_ratio_threshold=2.2`, `repetition_penalty=1.1`, `temperature=0.0`, `beam_size=5` and `word_timestamps=True`. A post-processing filter strips known artifacts ("Terima kasih telah menonton", "Jangan lupa subscribe", "Subtitle oleh", "MBC", 4+ repeated words, `[Music]` etc.) while preserving surviving word timings. **AI API (Cloud)** offers **Gemini API** (`gemini-2.5-flash`, structured JSON with word timestamps, great for casual Indonesian slang/noisy audio) or **Groq Whisper** (`whisper-large-v3-turbo`, word timestamps); API keys are saved locally in `backend/config.json` (git-ignored), the panel shows an `✓ API Key Ready` / `⚠ Set API Key` badge, and **Test Connection** verifies the key before transcribing. All engines return the same `segments` + `words` structure, so `.srt` / `.ass` and the Caption Editor work identically. The optional **Context / Vocabulary Prompt** biases names, jargon and regional terms. Transcription runs strictly on the selected clip/section windows (never the full video), timestamps are aligned to the clip's exact `0.0s` start, and the Caption Editor includes **Re-transcribe This Clip** to regenerate one clip with the chosen engine/model/hint. If a cloud transcription fails (missing/invalid key or no internet), the panel shows the clear error with a one-click **Switch to Local (Offline)** retry.
- **Full `.ass` caption styling with live video overlay preview** — font family (system + custom fonts from `backend/fonts/`), font size, **bold**, **italic**, uppercase, primary / active-highlight / outline / background-box colors, background box (`BorderStyle=3`), explicit **Margin L / R / V**, alignment (bottom / center / top), max words per caption (2–5), outline thickness and drop shadow. The preview overlays captions on the video using the same font, colors and margins as the exported `.ass` file.
- **Hybrid Thumbnail Generator** — dedicated **Thumbnails** tab in the editor with two base-layer modes. **Local Compositor (100% Offline)** needs no API key: brightness, contrast, saturation, vignette and background blur run locally (Pillow/OpenCV + FFmpeg), and reaction-photo cutouts use `rembg` when installed with an OpenCV GrabCut fallback. **AI Style Clone (Cloud API)** uses the configured Gemini image key from `backend/config.json` (or an optional OpenAI/Fal fallback key) plus 2–5 uploaded style references to clone lighting, color grading, contrast, depth and composition without baking in text. Per clip it extracts **6 sharp, high-contrast candidate keyframes** scored by sharpness, contrast, saturation and brightness (with a **BEST** badge), and the preview player has **Capture Current Frame** to grab the exact paused millisecond. The editor is an interactive HTML5 canvas at **1280×720 (YouTube 16:9)** or **1080×1920 (Shorts / Reels 9:16)** with draggable/resizable layers: base visual zoom/pan, optional cutout subject (drag/scale/flip, customizable outer stroke/white outline, rim glow and drop shadow), multiple text layers (custom fonts from `backend/fonts/`, bold/italic/rotation, solid or gradient fill, thick outline, drop shadow, highlight box) and quick graphics (arrows, circles, `LIVE` / `GG` / `WTF` / `PRO` / emoji badges). Style presets save/load in git-ignored `backend/thumbnail_presets.json`; final canvases export as high-quality **PNG** and **JPG (under 2 MB)** into `backend/exports/<project_id>/thumbnails/`, with a direct **Download Thumbnail** button and saved-thumbnail galleries in both the Thumbnails tab and the Export dialog.
- **wavesurfer.js timeline** with precomputed peaks, clip regions, focus-clip / full-video zoom and direct seeking. Waveforms are cached as compact normalized `waveform_peaks.json` (up to 4,000 peaks, ~25 KB) generated by decoding audio through FFmpeg at 8 kHz mono into NumPy RMS — heavy imports (`faster_whisper`, `torch`, `librosa`, `scipy`, `rembg`, `onnxruntime`, `cv2`) are loaded lazily so the backend and Electron app start quickly, and downloads/analysis/FFmpeg work runs off the event loop.
- **Review-then-compile workflow** — the header **Compile Selected Clips** button opens a dedicated compilation panel that keeps the checked clips in their reordered sequence (preview, trim/extend, captions and include toggles stay in the editor) and renders one MP4 with transitions, background music and beat-synced cuts.
- **FFmpeg renderer**
  - Individual MP4 per clip or one merged compilation.
  - Original aspect ratio, vertical 9:16 **center crop**, or **Vertical 9:16 — Blurred Background (Recommended)** with adjustable framing: foreground **scale/zoom 50–150%**, **Y offset**, background **blur strength** and optional **background darkening** (FFmpeg `split` → blurred/darkened 1080×1920 background + scaled foreground overlay at the Y offset, then `.ass` burn-in). The editor previews the blurred framing live while you drag the sliders.
  - **Background music** - paste a **YouTube / YouTube Music URL** (`music.youtube.com/watch?v=...`, `youtube.com/watch?v=...` or `youtu.be/...`; playlist parameters are stripped so only the single track is downloaded and cached as a 192 kbps MP3), upload `.mp3` / `.wav` / `.m4a` or pick a local file; preview the loaded track in the dialog, set separate **original audio** and **music** volumes (defaults 100% / 25%), a **music start offset** (or use the preview playhead) and an optional **auto music fade-out** at the end of the compilation. Audio is mixed with FFmpeg `amix`.
  - **Auto Beat-Sync Cuts to Music** (merged compilations with background music) — detects BPM and beat timestamps with `librosa.beat.beat_track` (falling back to onset-energy peaks), then trims or extends each clip within a configurable tolerance (default ±2.0 s) so every cut/transition lands on a strong beat. **Detect beats & preview cuts** shows the detected BPM, beat-snapped cut timestamps and per-clip duration shifts before rendering; the export reuses the same beat grid for `xfade` transitions and stores the plan in the export manifest.
  - Fade in / fade out and merged-compilation transitions: hard cut, fade, dissolve, wipe left/right, slide up, zoom in and pixelize.
  - Burned-in `.ass` subtitles using custom fonts dropped into `backend/fonts/`, or clean video with a separate subtitle file.
  - Downloadable **`.srt`** (plain subtitles) and **`.ass`** (custom font + word-highlight animations) files, clip-timed or shifted to the merged compilation timeline. Subtitle files can be downloaded directly from the **Caption Editor** (`.SRT` / `.ASS` buttons), from the **Export** dialog for the included clips, from each export history entry (sidecars written next to each rendered video), or via `POST /api/projects/{id}/subtitles`.
  - CPU (`libx264`) or NVIDIA GPU (`h264_nvenc` + CUDA Whisper) with automatic fallback to CPU.
- **Native desktop app (Windows)** — Electron splash screen, auto-started FastAPI backend and embedded Next.js UI, native file picker, log viewer on startup failure and automatic process-tree shutdown. Electron passes the full merged Machine + User `PATH` to the Python backend so system-installed FFmpeg/ffprobe is found even when launched from a VBS/shortcut. Also buildable as a portable `.exe` or installer.
- **Export history** with download links, sidecar subtitle download buttons, metadata, open-folder shortcut and file deletion (deleting an export removes its sidecars too).
- **Hardware toggle** (Auto / CPU / CUDA) in the UI with live status in the system bar, persisted in `backend/config.json`.

---

## Requirements

| Component | Requirement |
| --- | --- |
| OS | Windows 10/11 (desktop app + one-click `start.bat`); macOS/Linux work with the manual setup |
| Python | 3.10 or newer (tested on 3.11) with `backend/requirements.txt` installed |
| Node.js | 20 LTS or newer (tested on 22) with npm — needed for the source launchers/dev builds (a packaged installer bundles Electron and the standalone UI) |
| FFmpeg | Recommended: a full `ffmpeg`/`ffprobe` build with `libx264`, `aac`, the `ass` filter and `xfade` (standard full builds include all of these). If no system FFmpeg is found, the `imageio-ffmpeg` package installed via `backend/requirements.txt` supplies `ffmpeg`; `ffprobe` metadata is then read through `ffmpeg -i`. |
| GPU (optional) | NVIDIA GPU + recent driver for CUDA Whisper and `h264_nvenc`; the app runs fully on CPU without one |
| Disk / network | A few hundred MB for faster-whisper models on first transcription; internet access for YouTube downloads and model downloads |

FFmpeg is **not** bundled by the installer — see [FFmpeg setup](#ffmpeg-setup). The `imageio-ffmpeg` fallback provides basic FFmpeg rendering/probing, but full system FFmpeg is still recommended for `ffprobe`, `h264_nvenc`, `xfade` and `ass` filters.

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
   - starts the prebuilt production standalone Next.js server (`frontend/.next/standalone/server.js`, never `next dev`) on the first free port from `3000` in parallel with the backend, so the window opens as soon as both are ready.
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

Packaged builds bundle the backend source and the standalone frontend, but still use your installed **Python + `backend/requirements.txt`** and **FFmpeg** (or the `imageio-ffmpeg` fallback). User data (config, workspace, exports, models, fonts, logs) is stored under **`%APPDATA%\Clipper Aplication\backend\`**, with logs at `%APPDATA%\Clipper Aplication\backend\logs\app.log`.

### Desktop environment and downloads

- When spawning the Python backend, Electron builds a complete Windows `PATH` from the current process, the Machine environment (`HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment`) and the User environment (`HKCU\Environment`) and passes it as both `PATH` and `Path`. This fixes green **FFmpeg** / **ffprobe** badges when the app is started from a VBS/shortcut that has a truncated environment.
- Downloads (MP4, `.srt`, `.ass`) use Electron's normal save dialog and save to the location you choose. Set **`CLIPPER_DOWNLOAD_DIR`** to a folder path to auto-save downloads there instead (useful for managed installs and automated tests). Downloads are logged in the desktop log.

### YouTube preview and analyze-first flow

- Metadata preview runs `yt-dlp` in a worker thread (`asyncio.to_thread`) with a hard 55 s timeout, so a slow lookup never blocks the rest of the API.
- The Next.js proxy timeout is raised to 180 s and the client uses longer timeouts (75 s preview, 60 s download start) with distinct messages for network failures, timeouts and real backend/YouTube errors. Preview detail errors (unsupported URL, active live stream, bot check) are shown exactly as returned.
- `youtube.com/live/<id>`, `/shorts/<id>`, `/embed/<id>`, `/v/<id>` and `youtu.be/<id>` links are normalized to `https://www.youtube.com/watch?v=<id>` (preserving `t`), and metadata is extracted with `skip_download` — no video is downloaded until you start analysis.
- **Analyze & map moments** fetches metadata + the Most Replayed heatmap, downloads only the low-bitrate audio stream, detects audio spikes, builds the waveform and opens the Timeline Editor with mapped clips. No full-quality video is downloaded and no `source.*` video file is created yet.
- The Timeline Editor previews analysis-first projects with a native HTML5 `<video>` (no YouTube iframe embed, so videos that block embedding still play; custom play/pause/seek synced to the clip window and **Capture Current Frame** supported). `GET /api/projects/{id}/clips/{clip_id}/preview.mp4` serves a cached **360p H.264 + AAC faststart MP4** covering the clip range `±10 s` from `workspace/<project_id>/previews/` with HTTP Range (`206`) seeking. On the first request for a clip, yt-dlp downloads only that section (worst/best ≤480p MP4 selector with adaptive 360p H.264 + AAC fallback for adaptive-only VODs, `--force-keyframes-at-cuts`, explicit FFmpeg location) into a `.raw` temp file and FFmpeg normalizes it to 360p (`libx264 veryfast` + `aac`) when needed; the final file is swapped in atomically, temp files are cleaned up, and background work never blocks the API event loop. Once a clip preview is ready, the backend and frontend prefetch the next clip via `POST /api/projects/{id}/clips/{clip_id}/prefetch-preview` (deduplicated daemon threads, serialized FFmpeg/yt-dlp generation) so the next click plays instantly from disk. Frame captures and thumbnails reuse the same cached preview instead of fetching remote streams. The legacy `GET /api/projects/{id}/preview-stream` Range proxy remains only for compatibility. Only the clip ranges you keep are fetched at full quality via `yt-dlp --download-sections` when you export (or call `POST /api/projects/{id}/download-clips`).
- The editor shows **Loading 360p clip preview…** while the current clip cache is generated, a placeholder when no clip is selected, and the real backend error detail (with **Retry** and **Open on YouTube**) if preview generation fails.
- Waveform analysis decodes audio with an FFmpeg 8 kHz mono pipe into NumPy RMS and stores compact normalized peaks in `waveform_peaks.json` (legacy `waveform.json` is still read); audio spike detection uses the same fast 8 kHz reader with lazy NumPy/SciPy imports and non-blocking subprocesses.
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

The backend resolves `ffmpeg`, `ffprobe` and `yt-dlp` through a shared resolver in `backend/services/media.py`:

1. explicit overrides: environment variables `FFMPEG_PATH`, `FFPROBE_PATH`, `YTDLP_PATH` (or lowercase), then `ffmpeg_path`, `ffprobe_path`, `ytdlp_path` in `backend/config.json`
2. bundled and common install folders: `backend/bin/` (and the data `bin/` folder — `%APPDATA%\Clipper Aplication\backend\bin` when packaged), WinGet Links and the `WinGet\Packages` tree (for `Gyan.FFmpeg`), Scoop shims, `%LOCALAPPDATA%\Programs\ffmpeg\bin`, Chocolatey (`C:\ProgramData\chocolatey\bin`), `C:\ffmpeg\bin`, `C:\Program Files\ffmpeg\bin`, `/usr/bin`, `/usr/local/bin`, `/opt/homebrew/bin`
3. merged `PATH` (current process `PATH` plus Windows Machine and User `PATH` read from the registry; cached for 10 s)
4. `imageio-ffmpeg` fallback for `ffmpeg` (installed by `backend/requirements.txt`), hard-linked/copied once to a stable `bin/ffmpeg.exe` so `yt-dlp --ffmpeg-location` can use it

For `ffprobe`, the resolver also checks next to any resolved `ffmpeg`. If only `imageio-ffmpeg` is available, the UI shows the ffprobe badge green as *via FFmpeg* and media probing transparently falls back to `ffmpeg -i`; no separate `ffprobe` executable is required for basic workflows. `yt-dlp` also works as the Python module (`python -m yt_dlp`) since it is installed with `backend/requirements.txt` — no separate binary is required. Every YouTube range download receives an explicit `ffmpeg_location` directory pointing at the resolved FFmpeg.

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

You can also set the paths permanently in `backend/config.json` or through `PUT /api/system/config`, or drop `ffmpeg.exe` / `ffprobe.exe` into `backend/bin/`. Verify in the UI system bar (green **FFmpeg** and **ffprobe** badges), or with:

```powershell
curl http://127.0.0.1:8000/api/system/hardware
```

The response reports `ffmpeg.available`, `encoders.libx264`, `encoders.h264_nvenc`, `filters.ass` and `filters.xfade`. Full FFmpeg builds are recommended; slim/minimal builds may lack libass (`ass` filter) or `xfade`.

---

## Using the app

### Home

1. Pick **YouTube**, **Upload** or a local **path** and start the project. Local files are referenced in place; uploads are stored in `backend/workspace/<project_id>/`.
   - **YouTube** uses the analyze-first flow: **Preview** fetches metadata and the Most Replayed heatmap without downloading, and **Analyze & map moments** downloads only the low-bitrate audio stream to detect spikes and build the waveform, maps highlight clips and opens the Timeline Editor. The full video is **never** downloaded upfront — only the clip ranges you export are fetched (`sections/` under the project workspace).
   - **Upload / local path** keep the classic flow: probe → audio extraction → waveform/highlight analysis.
2. A progress card shows the active work ("Mapping highlight moments." for YouTube analysis, "Preparing your video." for uploads/local files). When it completes you are taken to the editor automatically.
3. The top-right **system bar** shows the detected tools (green **FFmpeg** / **ffprobe** badges when available) and lets you switch hardware mode between **Auto**, **CPU** and **CUDA**. Changes apply to the next job and are saved in `backend/config.json`.
4. **Recent projects** lists every project with status, duration, clip/export counts and a delete button. Deleting a project removes its workspace metadata and exports, never your original local files.

### Editor

The editor has three columns:

- **Clips (left)** — detection settings (collapsible) with **Max clips** (numeric input, quick presets `5` / `10` / `20` / `30` / `50` / `All`; `All` or `0` keeps every peak above the sensitivity threshold), **Section** (Full / Front / Middle / Back / Custom range with optional start & end timestamps), **Priority** (Most Hype, Earliest, Middle Focused, Latest, Evenly Spread) and **Re-detect highlights**, plus the clip cards. Use the **Sort** toggle to view clips in **Timeline Order** or **Most Hype First** (reordering and drag-and-drop are available in timeline order), and the bulk actions **Select All**, **Deselect All** and **Keep Top N Hype** to include/exclude clip groups at once. Each card can be included/excluded, renamed, trimmed with `START` / `END` time inputs (`mm:ss.t`), deleted, or selected as the active clip. Use the **Up / Down** arrow buttons or drag the grip handle to **reorder** clips — the list order is the order used for merged compilation, beat-synced cuts and subtitle sidecars, and is saved to the project. **Add clip** creates a custom clip in the next free gap (starting at the playhead when possible, up to 5 seconds).
- **Preview + Timeline (center)**
  - Analyze-first YouTube projects show an **Analyze-first mode** banner with a `sections saved` counter and preview through a native HTML5 `<video>` playing the local 360p clip cache (`/clips/{clip_id}/preview.mp4`, ±10 s buffer, next clip prefetched in the background), with a loading indicator, a no-clip placeholder, and real backend errors on failure; custom play/pause, clip-start/clip-end jumps, waveform/timeline seeking and **Capture Current Frame** stay synced to the selected clip window. Local/uploaded projects preview the actual `<video>` file.
  - Clip overlays show the clip name and time range; captions render live with active-word highlighting using the exact exported font, colors, margins and background box.
  - Toggle **Original 16:9** / **Vertical 9:16** and **Blurred Background (Recommended)** / **Center Crop** directly above the preview. In blurred mode a framing bar appears with **Foreground scale / zoom** (50–150%), **Y offset**, **Background blur** and **Darken BG** sliders that update the live 9:16 preview (blurred/darkened background layer + scaled, offset foreground) immediately; these settings are shared with the export dialog.
  - Transport controls: jump to clip start, play/pause (also `Space` when not typing), jump to clip end, and *Start here* / *End here* to trim the selected clip to the current playhead.
  - **wavesurfer.js timeline**: click anywhere to seek, switch **Focus clip** (zoomed around the selected clip) or **Full video**, and drag the highlighted clip's edges to trim it. Overlapping or too-short trims are rejected with a message.
- **Captions / Style (right)**
  - **Captions**: choose **Local (Offline)** (`faster-whisper`, no API key, with an inline CPU/GPU hardware toggle) or **AI API (Cloud)** (`Gemini API` · `gemini-2.5-flash` or `Groq Whisper` · `whisper-large-v3-turbo`). The Cloud tab shows an `✓ API Key Ready` / `⚠ Set API Key` badge, an inline API-key input (saved to `backend/config.json`), and **Test Connection**. Pick the Whisper model (`Auto` = Small on CPU / Large v3 Turbo on GPU, plus `Small`, `Medium`, `Large v3 Turbo`, `Tiny`, `Base` with a warning for Indonesian on Tiny/Base) and language (**Indonesian (`id`)**, English (`en`), Auto detect), click **Transcribe** for all included clips or **Transcribe just this clip**, and optionally fill **Context / Vocabulary Prompt** for names, jargon and regional terms. Transcription runs only on the selected clip/section windows (using the downloaded section, or the analysis audio window when no full section is saved yet) - never the whole multi-hour video. In the editor, **Re-transcribe This Clip** regenerates just the selected clip with the current engine/model/vocabulary hint; if cloud transcription fails, click **Switch to Local (Offline)** to retry offline. Edit caption line text and start/end times; add or delete lines; **Save changes** validates overlaps and persists via the API; trash icon deletes the clip's captions. Timecodes in the editor are relative to the clip start. The **.SRT** and **.ASS** buttons download subtitles for the selected clip right from the Caption Editor (`.ass` uses the current custom font + word-highlight animation style).
  - **Style**: font family (system + custom fonts), font size, bold, italic, uppercase, text / active-highlight / outline / background colors, background box (`BorderStyle=3`), outline thickness, drop shadow, position (bottom / center / top), words per caption (2–5), **Margin L / Margin R / Margin V** sliders; live sample; changes update the video caption overlay immediately and persist locally in your browser. If you upgraded from an older build, pick **Indonesian (id)** and **Small** once in the Captions tab — previously saved browser settings take precedence over the new defaults.
  - **Thumbnails**: pick a clip and the panel extracts 6 candidate keyframes (or click **Capture Current Frame** in the preview player to use the exact paused time). Choose the base mode: **Local Compositor (100% Offline)** with **Brightness**, **Contrast**, **Saturation**, **Vignette** and **Background blur** sliders, or **AI Style Clone (Cloud API)** with 2–5 selected references from **My Thumbnail Style References** and an optional prompt. Upload a reaction photo to auto-cutout and composite a subject, or click **Auto Cutout Subject** on the current frame; adjust show/scale/rotation/flip, **Outer stroke / white outline** color and width, **Rim glow size** and shadow. On the canvas switch **Aspect ratio** between `YouTube Thumbnail (1280×720 — 16:9)` and `Shorts / Reels Cover (1080×1920 — 9:16)`, drag layers to move, use the purple corner handle to resize, drag empty space to pan the base, and add text, subtitle badges, arrows, circle highlights or `LIVE` / `GG` / `WTF` / `PRO` / emoji badges. Select a text layer to edit content, custom font family (fonts in `backend/fonts/` are served via `/api/thumbnails/font-file/{filename}`), size, bold/italic/rotation, solid or gradient fill, outline, shadow, highlight box and opacity. Save/load reusable layouts under **My Style Presets**, type an export title and click **Export PNG + JPG** (or **Download Thumbnail** to export and download the under-2 MB JPG immediately). Saved thumbnails appear in the **Saved Thumbnails** gallery and in the Export dialog alongside rendered clips.

### Export / Compile Selected Clips

Click **Export** in the header (individual or merged export), or **Compile Selected Clips** to jump straight into the merged compilation panel with the checked clips in their current order:

- **Included clips** list in compilation/reorder order (captions badge per clip) and total source time; check/uncheck clips in the Clips panel, preview/trim/extend them in the editor, then return to compile. The selection order is preserved end-to-end (preview list, transitions, beat-sync plan, merged subtitles and the saved manifest).
- For analyze-first YouTube projects, starting an export with included clips that have no saved section first shows a **download phase** ("Downloading only the selected clip ranges"): only the missing clip ranges are fetched with `yt-dlp --download-sections` + `--force-keyframes-at-cuts` and an explicit `--ffmpeg-location`; clips whose saved section already covers their range are skipped. Then rendering continues automatically.
- **Output mode**: `Individual clips` (one MP4 per clip) or `Merged compilation` / **Compile Selected Clips** (single MP4 stitching the checked clips in order with transitions).
- **Frame**: `Original` (source dimensions) or `Vertical 9:16` (1080×1920) with `Center crop` or `Blurred background`. Blurred mode exposes **Foreground scale / zoom** (50–150%, default 100% = fit-width), **Foreground Y offset**, **Background blur strength** and **Darken background** — shared with the live preview in the editor.
- **Fades**: fade in / fade out and fade duration (applied to every clip in individual mode, or to the start/end of the compilation in merged mode).
- **Background music & beat sync** (merged mode): in the **Background Music** section switch between **YouTube / YT Music URL** (paste a single-track link and click **Load Music**; downloads/caches one 192 kbps MP3, strips playlist params with `--no-playlist`) and **Local File** (upload `.mp3` / `.wav` / `.m4a` or drop/pick a local file). The loaded track card shows title, artist, duration and detected **BPM** (analyzed automatically), with an inline audio player plus **Use preview position as start offset** / **Preview from start offset** buttons. Set **Mix background music**, **Original audio** volume (0-100%, default 100%), **Music volume** (0-100%, default 25%), **Music start offset** and **Auto music fade-out** + duration. Turn on **Auto Beat-Sync Cuts to Music**, choose the **Beat-snap tolerance** slider (±0.0–3.0 s, default ±2.0 s) and press **Detect beats & preview cuts** to see the detected BPM, analysis method, timeline length, total shift, **beat-snapped cut timestamps** and per-clip duration changes before rendering. Beat-sync requires the merged compilation mode and an audio track.
- **Burn in captions**: toggles subtitle burn-in and shows the active style summary and palette; style is edited in the Style tab. Leave it off to export a clean video and deliver subtitles as separate files.
- **Save separate .srt + .ass** (on by default): writes clip-timed `.srt` and `.ass` sidecar files next to each rendered MP4 (or shifted to the merged compilation timeline for merged exports).
- **Subtitle downloads**: per-clip **.SRT** / **.ASS** buttons in the included-clips list, and **.SRT** / **.ASS** buttons that produce a merged-timeline file for all included clips with captions.
- **Transition between clips** (merged mode only): none, fade, dissolve, wipe left, wipe right, slide up, zoom in, pixelize + transition duration (automatically shortened when a clip is too short for the requested overlap). With beat-sync enabled, transitions are placed on the beat-snapped cut timestamps.
- **Export history**: every rendered file with duration, resolution, size, mode, aspect, framing, music/beat-sync badges and timestamp, an **MP4** download button, **SRT** / **ASS** sidecar download buttons (when written), a delete button and an **Open folder** shortcut. Deleting an export also removes its sidecar files. Each export is also recorded in the project manifest with the framing values (`vertical_scale`, `vertical_offset_y`, `blur_sigma`, `darken`), music mix settings and the full beat-sync plan (BPM, beat-snapped cuts and per-clip shifts).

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
| `whisper_model` | `""` (auto) | Default local Whisper model (`tiny`, `base`, `small`, `medium`, `large-v3-turbo`, `large-v3`, `turbo`, or `""`/`auto` = Small on CPU / Large v3 Turbo on GPU) |
| `whisper_language` | `"id"` | Default transcription language (`"id"` = Indonesian, `"auto"` or any Whisper language code) |
| `transcription_engine` | `"local"` | Saved mode/engine: `"local"`, `"groq"` (`whisper-large-v3-turbo`) or `"gemini"` (`gemini-2.5-flash`) |
| `groq_api_key` | `""` | Optional Groq API key (stored only in local git-ignored `backend/config.json`) |
| `gemini_api_key` | `""` | Optional Gemini API key (stored only in local git-ignored `backend/config.json`); also used for AI Style Clone thumbnails |
| `gemini_image_model` | `"gemini-2.5-flash-image"` | Gemini image model used by **AI Style Clone** |
| `openai_api_key` | `""` | Optional OpenAI fallback key for AI Style Clone (`gpt-image-1`) when no Gemini key is set |
| `fal_api_key` | `""` | Optional Fal fallback key for AI Style Clone (`fal-ai/nano-banana/edit`) when no Gemini/OpenAI key is set |
| `ffmpeg_path` / `ffprobe_path` / `ytdlp_path` | `""` | Explicit binary locations (empty = auto-detect) |

Environment variables:

- Backend binaries: `FFMPEG_PATH`, `FFPROBE_PATH`, `YTDLP_PATH`.
- Frontend: `BACKEND_URL` (rewrite destination, default `http://127.0.0.1:8000`), `CLIPPER_STANDALONE=1` (build as standalone server; used by `npm run build:standalone`).
- Desktop: `CLIPPER_PYTHON` (explicit Python interpreter), `CLIPPER_DATA_DIR` (relocates config/workspace/exports/models/logs; the packaged app sets this to `%APPDATA%\Clipper Aplication\backend`), `CLIPPER_FONTS_DIR`, `CLIPPER_LOGS_DIR`, `CLIPPER_DOWNLOAD_DIR` (optional folder where Electron auto-saves downloads instead of showing the native save dialog).

### Local data locations

Default (source/browser) locations; packaged desktop builds use the same layout under `%APPDATA%\Clipper Aplication\backend\`:

| Path | Contents | Git |
| --- | --- | --- |
| `backend/workspace/<project_id>/` | Project metadata, downloaded/uploaded source, analysis audio, compact `waveform_peaks.json` (legacy `waveform.json`), project cover thumbnail, `previews/` (cached per-clip 360p H.264/AAC preview sections), `music/` (uploaded background tracks + cached URL-downloaded MP3s and metadata), `sections/` (yt-dlp clip-range downloads), `subtitles/` (generated `.srt`/`.ass`), `thumbnail_assets/` (keyframes, captures, uploads, cutouts, composed bases) | ignored |
| `backend/exports/<project_id>/` | Rendered MP4s + `.srt`/`.ass` sidecars + export manifest, `thumbnails/` (exported thumbnail PNG + JPG pairs) | ignored |
| `backend/models/` | Downloaded faster-whisper models | ignored |
| `backend/fonts/` | Your custom caption + thumbnail fonts | ignored (except README/.gitkeep) |
| `backend/thumbnail_styles/` | Uploaded **My Thumbnail Style References** | ignored (except `.gitkeep`) |
| `backend/thumbnail_presets.json` | Saved **My Style Presets** (thumbnail fonts, colors, stroke, shadow, layout) | ignored |
| `backend/logs/app.log` | Desktop wrapper + backend/frontend process logs | ignored |
| `backend/config.json` | Hardware, encoder & transcription settings + API keys | ignored |
| `frontend/.next/`, `frontend/node_modules/` | Frontend build output and dependencies | ignored |
| `dist/`, `node_modules/` (root) | Electron build artifacts and desktop dependencies | ignored |

---

## API overview

Interactive documentation: `http://127.0.0.1:8000/docs` (OpenAPI JSON at `/openapi.json`).

| Area | Endpoints |
| --- | --- |
| System | `GET /api/health`, `GET /api/system/hardware?force=true`, `GET /api/system/config`, `PUT /api/system/config` |
| Jobs | `GET /api/jobs`, `GET /api/jobs/{job_id}`, `DELETE /api/jobs/{job_id}`, `GET /api/jobs/{job_id}/events` (SSE progress) |
| Projects | `GET /api/projects`, `GET /api/projects/{id}`, `DELETE /api/projects/{id}`, `POST /api/projects/youtube/info`, `POST /api/projects/youtube` (analyze-first; returns a `youtube_analyze` job), `POST /api/projects/{id}/download-clips` (`{"clip_ids": [...] | null}`; downloads only those clip ranges), `POST /api/projects/local`, `POST /api/projects/upload` |
| Project media | `GET\|HEAD /api/projects/{id}/video` (HTTP Range / 206 streaming), `GET\|HEAD /api/projects/{id}/clips/{clip_id}/preview.mp4` (cached ±10 s 360p H.264/AAC faststart clip preview with Range / 206, generated on demand), `POST /api/projects/{id}/clips/{clip_id}/prefetch-preview` (background prefetch for one clip; returns `{queued, cached}`), `GET\|HEAD /api/projects/{id}/preview-stream` (legacy proxied progressive YouTube MP4, 30-min cache), `GET /api/projects/{id}/audio`, `GET /api/projects/{id}/thumbnail`, `GET /api/projects/{id}/waveform` (compact precomputed peaks), `GET /api/projects/{id}/export-dir` |
| Clips | `GET /api/projects/{id}/clips`, `POST /api/projects/{id}/clips/detect`, `POST /api/projects/{id}/clips/re-detect` (detection params: `sensitivity`, `pre_pad`, `post_pad`, `min_duration`, `min_gap`, `max_clips` 1–100 or `"all"`/`0`, `section` `full\|front\|middle\|back\|custom`, `custom_start`/`custom_end` seconds or `HH:MM:SS`, `priority` `hype\|earliest\|middle\|latest\|evenly`, `use_heatmap`, `heatmap_weight`), `POST /api/projects/{id}/clips`, `PATCH /api/projects/{id}/clips/{clip_id}`, `DELETE /api/projects/{id}/clips/{clip_id}`, `POST /api/projects/{id}/clips/reorder` (`{"clip_ids": [...]}`; sets compilation order) |
| Captions | `POST /api/projects/{id}/transcribe` (accepts `engine`: `local` \| `groq` \| `gemini`, `model_size`, `language`, `use_vad`, `initial_prompt`), `GET /api/projects/{id}/captions`, `PUT /api/projects/{id}/clips/{clip_id}/captions`, `DELETE /api/projects/{id}/clips/{clip_id}/captions`; engine/key test: `POST /api/system/transcription/test` (`engine`, optional `api_key`); config: `GET` / `PUT /api/system/config` |
| Music & beat sync | `GET /api/projects/{id}/music`, `POST /api/projects/{id}/music/upload` (multipart `.mp3`/`.wav`/`.m4a`), `POST /api/projects/{id}/music/from-url` (`{"url": "https://music.youtube.com/watch?v=..."}`; downloads/caches one YouTube/YouTube Music track as MP3), `POST /api/projects/{id}/music/local` (`{"path": "..."}`), `DELETE /api/projects/{id}/music`, `GET|HEAD /api/projects/{id}/music/stream` (HTTP Range), `GET|HEAD /api/projects/{id}/music/{filename}` (HTTP Range track preview), `POST /api/projects/{id}/music/analyze` (BPM + beats), `POST /api/projects/{id}/music/beat-plan` (`clip_ids`, `transition`, `transition_duration`, `tolerance`, `music_start` → beat-snapped cut preview) |
| Subtitles | `POST /api/projects/{id}/subtitles` (body: `format: "srt"|"ass"`, optional `clip_id` or `clip_ids`, `style`, `aspect`, `transition`, `transition_duration`) → `{filename, url, cues, ...}`, `GET /api/projects/{id}/subtitles/{filename}` |
| Exports | `POST /api/projects/{id}/export` (supports `subtitles_sidecar`, `vertical_scale`, `vertical_offset_y`, `blur_sigma`, `darken`, `music_enabled`, `original_volume`, `music_volume`, `music_start`, `music_fade_out`, `music_fade_duration`, `beat_sync`, `beat_sync_tolerance`; default `true`), `GET /api/projects/{id}/exports` (also includes saved `thumbnails` + `thumbnails_dir`), `GET /api/exports/{id}/{filename}`, `DELETE /api/exports/{id}/{filename}` (also removes sidecars), `POST /api/projects/{id}/exports/open` |
| Thumbnails | `POST /api/projects/{id}/clips/{clip_id}/frames` (`{"count": 6}`, 1–12 candidate keyframes), `POST /api/projects/{id}/thumbnails/capture-frame` (`{"time": 3.456, "clip_id": ...}`), `POST /api/projects/{id}/thumbnails/upload` (multipart image), `POST /api/projects/{id}/thumbnails/cutout` (`{"asset": "..."}`), `POST /api/projects/{id}/thumbnails/local-compose` (`source_asset`, `aspect`, `settings`), `POST /api/projects/{id}/thumbnails/ai-clone` (`source_asset`, `aspect`, `reference_filenames` 2–5, optional `face_asset`, `prompt`), `POST /api/projects/{id}/thumbnails/export` (`image_base64`, `aspect`, optional `title`, `clip_id`, `mode`, `spec`) → PNG + JPG (< 2 MB), `GET /api/projects/{id}/thumbnails`, `GET` / `DELETE /api/thumbnails/{project_id}/{filename}`, `GET /api/projects/{id}/thumbnail-assets/{asset}`; style references: `GET` / `POST /api/thumbnails/references`, `GET` / `DELETE /api/thumbnails/references/{filename}`; presets: `GET` / `POST /api/thumbnails/presets`, `DELETE /api/thumbnails/presets/{preset_id}`; thumbnail font files: `GET /api/thumbnails/font-file/{filename}` |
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
│   ├── routers/                  HTTP endpoints (projects, clips, captions, exports, music, fonts, jobs, system)
│   ├── services/
│   │   ├── ingest.py             Project ingestion pipelines
│   │   ├── downloader.py         yt-dlp wrapper: URL normalization, metadata/heatmap, audio-only + section downloads
│   │   ├── media.py              ffmpeg/ffprobe/yt-dlp resolver, imageio-ffmpeg fallback, probing & audio extraction
│   │   ├── hardware.py           Hardware detection, CUDA/NVENC resolution
│   │   ├── detector.py           Audio spike + heatmap highlight detection
│   │   ├── waveform.py           Peak extraction for the timeline
│   │   ├── transcriber.py        faster-whisper + Groq Whisper + Gemini transcription: Indonesian defaults, speech cleanup, VAD, initial_prompt
│   │   ├── thumbnail.py          Hybrid Thumbnail Generator: 6-keyframe scoring, captures, cutouts, local compositor, AI style clone, presets, exports
│   │   ├── subtitle_ass.py       SRT/ASS generation & chunking (full styling, margins, background box, merged-timeline shifts)
│   │   ├── beat_sync.py          Music BPM/beat analysis (librosa) and beat-snapped cut planning
│   │   ├── renderer.py           FFmpeg renderer (crop/blur framing, fades, xfade, music amix, burn-in, .srt/.ass sidecars)
│   │   ├── fonts.py              Font discovery (system + backend/fonts)
│   │   ├── projects.py           Project storage helpers
│   │   └── jobs.py               Background job manager
│   ├── bin/                      Optional local ffmpeg/ffprobe binaries (git-ignored)
│   ├── fonts/                    Drop custom .ttf/.otf fonts here
│   ├── thumbnail_styles/         Uploaded thumbnail style references (git-ignored except .gitkeep)
│   ├── workspace/                Runtime project data (git-ignored)
│   ├── exports/                  Rendered clips (git-ignored)
│   ├── logs/                     Desktop logs, app.log (git-ignored)
│   └── models/                   faster-whisper models (git-ignored)
└── frontend/                     Next.js App Router UI (TypeScript + Tailwind CSS)
    ├── scripts/build-standalone.mjs  Standalone server build + static asset copy
    └── src/
        ├── app/                  Home page, /editor/[projectId], layout, styles
        ├── components/           Editor, Preview, Timeline, ClipList, CaptionsPanel, StylePanel, ThumbnailsPanel, ThumbnailCanvas, ExportModal, …
        ├── hooks/                localStorage state, hardware polling, element size
        └── lib/                  Typed API client, types, defaults, caption chunking, thumbnail rendering/spec helpers, desktop bridge
```

---

## Troubleshooting

- **“ffmpeg was not found” / export or ingest fails immediately** — install FFmpeg (full build) and confirm `ffmpeg -version` and `ffprobe -version` work, or set `FFMPEG_PATH` / `FFPROBE_PATH` (or `backend/config.json`), or drop `ffmpeg.exe` / `ffprobe.exe` into `backend/bin/`. The resolver in `backend/services/media.py` also searches common Windows install folders, reads Machine + User `PATH` from the registry, merges the full `PATH` inside the Electron desktop app, and falls back to the `imageio-ffmpeg` package (installed by `backend/requirements.txt`). Check `GET /api/system/hardware` for `available: true`, `encoders.libx264: true`, `filters.ass: true` and the UI system bar for green **FFmpeg** / **ffprobe** badges.
- **FFmpeg badge is green but ffprobe is not installed** — with only `imageio-ffmpeg`, the ffprobe badge reports *via FFmpeg* and media probing falls back to `ffmpeg -i`. Install a full FFmpeg build for a real `ffprobe.exe`.
- **System bar says FFmpeg is available but captions are missing in the export** — the FFmpeg build likely lacks the `ass` filter (libass). Use a full build from gyan.dev or your package manager's full variant.
- **YouTube preview or download fails** — YouTube changes frequently; update `yt-dlp` (`pip install -U yt-dlp` inside the active environment) and retry. Age-restricted, private or region-locked videos may require cookies/sign-in and are not supported out of the box. Active/upcoming live streams are rejected on purpose (`This URL is an active live stream...`) — wait for the stream to end and use the replay/VOD URL; `/live/<id>`, `/shorts/<id>` and `youtu.be/<id>` links are normalized automatically.
- **A long YouTube video seems stuck on “Mapping highlight moments”** — analysis downloads only the low-bitrate audio stream (audio-only, not the video) to detect spikes and build the waveform. The Timeline Editor opens as soon as moments are mapped; full-quality video is downloaded only for the clip ranges you export. If a range download fails, check the green FFmpeg badge (yt-dlp receives `--ffmpeg-location` from the resolver) and the job message in the Export dialog.
- **Export rejects a clip with “Clip sections have not been downloaded yet”** — the UI's Export flow downloads missing sections automatically; API callers must first call `POST /api/projects/{id}/download-clips` for the clips they want to export after trimming or adding a clip.
- **Subtitle download doesn't appear** — in Electron, downloads use the native Save dialog unless `CLIPPER_DOWNLOAD_DIR` is set; check `backend/logs/app.log` for `Download requested` / `Downloading ... to ...` / `Download ... finished` entries. `.srt`/`.ass` buttons require the clip(s) to have captions.
- **Desktop splash shows “No usable Python environment found”** — the packaged app and launchers do not bundle Python. Install Python 3.10+, run `pip install -r backend/requirements.txt`, or create a venv at `backend/venv` (source) / `%APPDATA%\Clipper Aplication\venv` (packaged), or point `CLIPPER_PYTHON` at a working interpreter. The splash's **View logs** button opens `backend/logs/app.log` (`%APPDATA%\Clipper Aplication\backend\logs\app.log` for packaged builds).
- **Desktop app says port 8000 is already in use** — another program (not a healthy Clipper backend) owns port 8000. Close it and relaunch; the splash screen will not kill unrelated processes.
- **Electron window is blank or frontend fails to start** — check `backend/logs/app.log` for Next.js output, delete `frontend/.next` and run `"Launch Clipper.bat" --rebuild` (source mode), or rebuild the installer with `npm run build:desktop`. In packaged builds, make sure the extracted `resources/frontend-next/standalone/node_modules` folder exists (the installer includes it).
- **First transcription takes a long time** — faster-whisper downloads the selected model into `backend/models/` (`%APPDATA%\Clipper Aplication\backend\models\` when packaged) on first use. Start with `tiny` or `base`; later runs load from disk.
- **CUDA mode selected but the system bar shows GPU unavailable** — no NVIDIA GPU/driver was detected (`nvidia-smi`). The backend falls back to CPU automatically; for CUDA Whisper make sure the CUDA runtime libraries required by CTranslate2 (cuBLAS/cuDNN) are installed, or keep `Auto`/`CPU`.
- **Font in the Style tab renders as a fallback in the export** — use a static `.ttf`/`.otf` whose real family name is selected in the picker, place it in `backend/fonts/`, and press the refresh icon. Variable fonts may not resolve in libass.
- **AI Style Clone button is disabled or returns a key error** — add a Gemini API key in **System** settings (saved to git-ignored `backend/config.json`), or set `OPENAI_API_KEY`/`FAL_KEY` via the `openai_api_key` / `fal_api_key` config fields. AI Style Clone requires 2–5 selected style references. Everything in **Local Compositor (100% Offline)** works without any key.
- **Subject cutout takes a few seconds or falls back to GrabCut** — `rembg` downloads its ONNX model on first use; if it is not installed the backend automatically uses OpenCV GrabCut (or an ellipse for very simple images). Install `rembg` + `onnxruntime` from `backend/requirements.txt` for the best cutouts.
- **Thumbnail JPG is larger than expected** — exports automatically step JPEG quality down (92 → 20) and downscale as a safety net to stay under 2 MB; the PNG is always saved lossless at full canvas resolution (1280×720 or 1080×1920).
- **Thumbnail style references or presets are missing after `git pull`** — they are intentionally git-ignored (`backend/thumbnail_styles/*` except `.gitkeep`, `backend/thumbnail_presets.json`) and live only on your machine.
- **Port already in use (8000 / 3000)** — stop the process using it, or start the backend/frontend manually on different ports (`uvicorn ... --port 8001`, `npm run start -- -p 3001`) and set `BACKEND_URL` accordingly. The desktop wrapper picks the first free port from 3000 for its own frontend server automatically.
- **Frontend loads but API calls fail** — make sure the backend is reachable at `http://127.0.0.1:8000/api/health`. When running the frontend from a different machine/browser, set `BACKEND_URL` and rebuild, and adjust CORS if needed.
- **“Could not delete file” when deleting an export** — on Windows a file cannot be deleted while another program (or an active browser download) is still reading it. Wait for the download to finish/close the preview and try again.
- **Trim inputs revert instead of saving** — clips must be at least 0.5 s long, stay inside the source duration and must not overlap another clip. The UI shows a warning explaining why the change was rejected.
- **BPM / beat-sync is unavailable or errors** — beat detection uses `librosa` + `numpy` + `soundfile` from `backend/requirements.txt`; reinstall backend requirements if they are missing. **Auto Beat-Sync Cuts to Music** only works in **Compile Selected Clips** (merged) mode with background music added. Very short or silent tracks may yield no usable beats; add a rhythmic track or increase the beat-snap tolerance.
- **Blurred background preview shows a flat gradient** — the preview background uses the project's generated thumbnail; projects without a thumbnail fall back to a gradient. Rendering always uses the actual video frames for the blurred background.
- **`npm run build` uses the wrong workspace root** — `frontend/next.config.ts` pins `outputFileTracingRoot` to `frontend/` to avoid warnings from stray lockfiles in parent folders.

---

## Verification checklist

After setup, a quick end-to-end check:

1. `GET http://127.0.0.1:8000/api/health` → `{"status":"ok", ...}`.
2. `GET http://127.0.0.1:8000/api/system/hardware` → FFmpeg, ffprobe (or FFmpeg fallback) and yt-dlp available; effective encoder `libx264` or `h264_nvenc`.
3. Open `http://127.0.0.1:3000` (browser mode) or launch **`Launch Clipper.vbs`** (desktop mode) → system bar shows green **FFmpeg** / **ffprobe** badges, no console errors.
4. Desktop mode only: the splash changes to the native window, the **Local path** tab shows **Browse Video File…** and fills the exact selected path, YouTube **Preview** returns metadata/heatmap (or a real backend error, never “Cannot reach the backend API”), and closing the window stops Python, the frontend server and any child processes.
5. **Long YouTube analyze-first flow**: paste a multi-hour URL, click **Analyze & map moments** → the editor opens with mapped clips, an **Analyze-first mode** banner, an instant `wavesurfer.js` waveform from compact peaks, and the native HTML5 preview playing/seeking the selected clip's local 360p cache (`previews/`, next clip prefetched); no `source.*` video file is created and only `audio.wav` + `waveform_peaks.json` (legacy `waveform.json`) are present before previews are cached. Selecting/trimming clips and clicking **Export** downloads only those ranges (`sections/` appears, the `sections saved` counter increases) and renders them.
6. Add a local video, wait for the editor, click **Detect highlights**, **Transcribe**, review **Captions**, tweak **Style**, then **Export** and download the MP4 from the history list.
7. In **Captions** click **.SRT** / **.ASS** to download subtitles for the selected clip; in **Export** confirm **Save separate .srt + .ass** is on, export, and download the `.srt`/`.ass` sidecars from the export history (or the standalone subtitle buttons in the dialog). Turning **Burn in captions** off still produces the separate subtitle files.
8. **Indonesian captions, styling, blurred 9:16 and beat-synced compilation**: in **Captions** keep language `Indonesian (id)` and model `Small`, optionally fill **Context / Vocabulary Prompt**, and click **Transcribe** → Indonesian transcript with tight word timings. In **Style** change bold/italic/background box/margins/colors and confirm the video caption overlay updates live. In the preview pick **Vertical 9:16 → Blurred Background**, drag **Foreground scale / zoom**, **Y offset**, **Background blur** and **Darken BG**. Reorder clips with the arrow buttons or drag-and-drop, click **Compile Selected Clips**, add background music from a YouTube / YouTube Music URL (paste a `music.youtube.com` or `youtube.com` link and click **Load Music**; confirm the track card, audio preview and BPM appear) or from an `.mp3`/`.wav`/`.m4a` file (BPM appears automatically), adjust original/music volumes + start offset + auto fade-out, enable **Auto Beat-Sync Cuts to Music** and click **Detect beats & preview cuts** (BPM and beat-snapped cut timestamps shown), then compile and confirm a 1080×1920 MP4 with mixed audio, transitions on the beat times and manifest metadata (framing, music, beat plan) in the export history.
9. **Hybrid Thumbnail Generator**: open the **Thumbnails** tab and confirm **6 keyframes** appear (scored, with a **BEST** badge). Pause the player at any moment and click **Capture Current Frame** → the tab opens with that exact frame as the base. Upload 2+ images under **My Thumbnail Style References**, toggle between **AI Style Clone (Cloud API)** (requires a Gemini/OpenAI/Fal key) and **Local Compositor (100% Offline)** (drag **Vignette** / **Brightness** / **Background blur** and confirm the base updates), optionally upload a reaction photo or run **Auto Cutout Subject** and adjust outline/rim glow. Select the hook title, switch its font to a custom font from `backend/fonts/`, drag it on the canvas and confirm the base pan sliders stay at 0. Save a **My Style Presets** entry, change the font, click **Load** and confirm it restores. Add `LIVE` / Arrow / Circle quick graphics, export at **1280×720** and **1080×1920** and confirm PNG + JPG files under 2 MB appear in `backend/exports/<project_id>/thumbnails/` and in **Saved Thumbnails** (and in the Export dialog). Confirm `backend/thumbnail_styles/` uploads, `backend/thumbnail_presets.json` and `backend/config.json` are git-ignored.
