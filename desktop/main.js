/**
 * Clipper_Aplication — Electron desktop wrapper.
 *
 * Starts the Python FastAPI backend (uvicorn) and the Next.js standalone
 * frontend automatically, shows a dark splash screen while booting, loads the
 * UI in a native window, and terminates the whole process tree on exit.
 */
"use strict";

const {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  session,
  shell,
} = require("electron");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");

const BACKEND_HOST = "127.0.0.1";
const BACKEND_PORT = 8000;
const BACKEND_URL = `http://${BACKEND_HOST}:${BACKEND_PORT}`;
const FRONTEND_PORT_START = 3000;
const IS_WINDOWS = process.platform === "win32";
const IS_PACKAGED = app.isPackaged;

app.setName("Clipper Aplication");

const REPO_ROOT = IS_PACKAGED ? process.resourcesPath : path.resolve(__dirname, "..");
const BACKEND_DIR = path.join(REPO_ROOT, "backend");
// Dev: frontend source folder (.next/standalone built on demand).
// Packaged: standalone folder bundled by electron-builder under resources/frontend-next/standalone
// (the parent folder avoids electron-builder's default exclusion of a top-level node_modules).
const FRONTEND_ROOT = path.join(REPO_ROOT, "frontend");
const PACKAGED_FRONTEND_DIR = path.join(REPO_ROOT, "frontend-next", "standalone");
const USER_DATA_DIR = app.getPath("userData");
const DATA_DIR = IS_PACKAGED ? path.join(USER_DATA_DIR, "backend") : BACKEND_DIR;
const LOG_DIR = IS_PACKAGED ? path.join(DATA_DIR, "logs") : path.join(BACKEND_DIR, "logs");
const LOG_FILE = path.join(LOG_DIR, "app.log");

// --------------------------------------------------------------------- logging
fs.mkdirSync(LOG_DIR, { recursive: true });

function writeLog(message) {
  const stamp = new Date().toISOString();
  const lines = String(message).split(/\r?\n/);
  try {
    fs.appendFileSync(LOG_FILE, lines.map((line) => `[${stamp}] ${line}`).join("\n") + "\n", "utf8");
  } catch {
    // Logging must never crash the app.
  }
}

function readLogTail(maxLines = 60) {
  try {
    const text = fs.readFileSync(LOG_FILE, "utf8");
    const lines = text.split(/\r?\n/);
    return lines.slice(-maxLines).join("\n");
  } catch {
    return "";
  }
}

function pipeToLog(stream, tag) {
  if (!stream) return;
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, "");
      buffer = buffer.slice(index + 1);
      if (line.trim()) writeLog(`[${tag}] ${line}`);
    }
  });
  stream.on("end", () => {
    if (buffer.trim()) writeLog(`[${tag}] ${buffer.trim()}`);
  });
  stream.on("error", () => {});
}

// --------------------------------------------------------------------- state
let splashWindow = null;
let mainWindow = null;
let backendProc = null;
let backendReused = false;
let frontendProc = null;
let frontendPort = FRONTEND_PORT_START;
let isQuitting = false;
let startAttempt = 0;
let startupComplete = false;
let currentStartupState = {
  phase: "starting",
  title: "Starting Clipper Engine...",
  detail: "Preparing services…",
  error: null,
  logTail: "",
};

function pushStartupState() {
  if (!splashWindow || splashWindow.isDestroyed()) return;
  try {
    splashWindow.webContents.send("clipper:startup", currentStartupState);
  } catch {
    // Window may be navigating/closed.
  }
}

function setStartupStatus(title, detail) {
  currentStartupState = {
    phase: "starting",
    title,
    detail,
    error: null,
    logTail: "",
  };
  pushStartupState();
}

function setStartupError(message) {
  currentStartupState = {
    phase: "error",
    title: "Could not start Clipper Aplication",
    detail: "",
    error: message,
    logTail: readLogTail(60),
  };
  pushStartupState();
}

function markStartupDone() {
  currentStartupState = {
    phase: "done",
    title: "Ready",
    detail: "",
    error: null,
    logTail: "",
  };
  pushStartupState();
}

// --------------------------------------------------------------------- helpers
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function httpGet(url, timeoutMs = 2500) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let request;
    try {
      request = http.get(url, { timeout: timeoutMs }, (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          if (body.length < 512 * 1024) body += chunk;
        });
        response.on("end", () => done({ ok: true, status: response.statusCode || 0, body }));
        response.on("error", () => done({ ok: false, status: 0, body: "" }));
      });
    } catch {
      done({ ok: false, status: 0, body: "" });
      return;
    }
    request.on("timeout", () => {
      request.destroy();
      done({ ok: false, status: 0, body: "" });
    });
    request.on("error", () => done({ ok: false, status: 0, body: "" }));
  });
}

function isPortOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: BACKEND_HOST, port });
    const finish = (value) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(700);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

function getFreePort(startPort) {
  const tryPort = (port) =>
    new Promise((resolve) => {
      const server = net.createServer();
      server.unref();
      server.once("error", () => resolve(false));
      server.listen(port, BACKEND_HOST, () => {
        server.close(() => resolve(true));
      });
    });
  return (async () => {
    for (let port = startPort; port < startPort + 40; port += 1) {
      // eslint-disable-next-line no-await-in-loop
      if (await tryPort(port)) return port;
    }
    throw new Error(`No free port found between ${startPort} and ${startPort + 39}.`);
  })();
}

function killProcessTree(child, label) {
  if (!child || !child.pid) return;
  const pid = child.pid;
  try {
    if (IS_WINDOWS) {
      // /T kills the whole tree (python -> ffmpeg / yt-dlp children, node -> workers).
      spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 10000,
      });
    } else {
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        child.kill("SIGTERM");
      }
      setTimeout(() => {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            /* already gone */
          }
        }
      }, 1200).unref();
    }
  } catch {
    try {
      child.kill();
    } catch {
      /* already gone */
    }
  }
  writeLog(`[desktop] Terminated ${label} process tree (pid ${pid}).`);
}

function cleanupServices() {
  const backend = backendProc;
  const frontend = frontendProc;
  backendProc = null;
  frontendProc = null;
  if (backend && !backendReused) killProcessTree(backend, "backend");
  if (frontend) killProcessTree(frontend, "frontend");
}

// --------------------------------------------------------------------- environment
function expandWindowsEnv(value) {
  let result = String(value || "");
  let previous = "";
  for (let pass = 0; pass < 4 && result !== previous; pass += 1) {
    previous = result;
    result = result.replace(/%([^%]+)%/g, (match, name) => {
      const key = Object.keys(process.env).find((candidate) => candidate.toLowerCase() === String(name).toLowerCase());
      if (key && process.env[key] !== undefined) return process.env[key];
      const wellKnown = {
        systemroot: process.env.SystemRoot || "C:\\Windows",
        windir: process.env.WINDIR || process.env.SystemRoot || "C:\\Windows",
      }[String(name).toLowerCase()];
      return wellKnown !== undefined ? wellKnown : match;
    });
  }
  return result;
}

function readWindowsRegistryPath(key) {
  try {
    const result = spawnSync("reg", ["query", key, "/v", "Path"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    });
    if (result.status !== 0 || !result.stdout) return [];
    const line = result.stdout
      .split(/\r?\n/)
      .map((entry) => entry.trim())
      .find((entry) => /^Path\s+REG_(?:EXPAND_)?SZ\s+/i.test(entry));
    if (!line) return [];
    const raw = line.replace(/^Path\s+REG_(?:EXPAND_)?SZ\s+/i, "").trim();
    return raw
      .split(";")
      .map((part) => expandWindowsEnv(part).trim().replace(/^"|"$/g, ""))
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Build a complete Windows PATH from the current process, the Machine
 * environment and the User environment. Launching Electron from a VBS/shortcut
 * can leave process.env.PATH truncated; merging both registry hives ensures the
 * Python backend (and its yt-dlp/FFmpeg subprocesses) can find ffmpeg/ffprobe.
 */
function buildFullEnvironmentPath() {
  const current = [];
  for (const key of Object.keys(process.env)) {
    if (key.toLowerCase() === "path" && process.env[key]) {
      current.push(...String(process.env[key]).split(";"));
    }
  }
  const machine = IS_WINDOWS
    ? readWindowsRegistryPath("HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment")
    : [];
  const user = IS_WINDOWS ? readWindowsRegistryPath("HKCU\\Environment") : [];
  const seen = new Set();
  const merged = [];
  for (const raw of [...current, ...machine, ...user]) {
    const part = String(raw || "").trim().replace(/^"|"$/g, "");
    if (!part) continue;
    const key = IS_WINDOWS ? part.toLowerCase() : part;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(part);
  }
  return merged.join(IS_WINDOWS ? ";" : path.delimiter);
}

// --------------------------------------------------------------------- python discovery
function pythonCandidates() {
  const list = [];
  if (process.env.CLIPPER_PYTHON) list.push(process.env.CLIPPER_PYTHON);
  if (IS_WINDOWS) {
    list.push(path.join(BACKEND_DIR, "venv", "Scripts", "python.exe"));
    list.push(path.join(BACKEND_DIR, ".venv", "Scripts", "python.exe"));
    list.push(path.join(REPO_ROOT, ".venv", "Scripts", "python.exe"));
    list.push(path.join(REPO_ROOT, "venv", "Scripts", "python.exe"));
    list.push(path.join(USER_DATA_DIR, "venv", "Scripts", "python.exe"));
  } else {
    list.push(path.join(BACKEND_DIR, "venv", "bin", "python"));
    list.push(path.join(BACKEND_DIR, ".venv", "bin", "python"));
    list.push(path.join(REPO_ROOT, ".venv", "bin", "python"));
    list.push(path.join(REPO_ROOT, "venv", "bin", "python"));
  }
  list.push("python", "python3");
  return list;
}

function canRunBackendWith(candidate) {
  if (path.isAbsolute(candidate) && !fs.existsSync(candidate)) return false;
  // find_spec avoids importing FastAPI/uvicorn (~1.5 s); the real import
  // happens once when uvicorn starts the backend.
  const probe = spawnSync(
    candidate,
    [
      "-c",
      "import importlib.util as u, sys; sys.exit(0 if all(u.find_spec(m) for m in ('fastapi', 'uvicorn', 'multipart')) else 1)",
    ],
    { encoding: "utf8", timeout: 20000, windowsHide: true },
  );
  return !probe.error && probe.status === 0;
}

function findPython() {
  for (const candidate of pythonCandidates()) {
    if (canRunBackendWith(candidate)) {
      return candidate;
    }
    writeLog(`[desktop] Python candidate unusable: ${candidate}`);
  }
  throw new Error(
    "No usable Python environment found. Install Python 3.10+ and run " +
      "`pip install -r backend/requirements.txt`, or create a virtual environment at " +
      "`backend/venv` (Windows: backend\\venv\\Scripts\\python.exe).",
  );
}

// --------------------------------------------------------------------- backend
async function startBackend(attempt) {
  writeLog(`[desktop] Backend port ${BACKEND_PORT} check...`);
  if (await isPortOpen(BACKEND_PORT)) {
    const health = await httpGet(`${BACKEND_URL}/api/health`, 2500);
    if (health.ok && health.status === 200) {
      backendReused = true;
      writeLog("[desktop] Reusing an already-running backend on port 8000.");
      return;
    }
    throw new Error(
      `Port ${BACKEND_PORT} is already in use by another application. ` +
        "Close the program using that port and try again.",
    );
  }

  const python = findPython();
  writeLog(`[desktop] Using Python: ${python}`);
  setStartupStatus("Starting Clipper Engine...", "Launching Python backend (FastAPI + uvicorn)…");

  const env = {
    ...process.env,
    PYTHONUNBUFFERED: "1",
    PYTHONIOENCODING: "utf-8",
  };
  const fullPath = buildFullEnvironmentPath();
  if (fullPath) {
    env.PATH = fullPath;
    if (IS_WINDOWS) env.Path = fullPath;
  }
  writeLog(
    `[desktop] Backend environment PATH entries: ${fullPath ? fullPath.split(IS_WINDOWS ? ";" : path.delimiter).length : 0}`,
  );
  if (IS_PACKAGED) {
    env.CLIPPER_DATA_DIR = DATA_DIR;
    env.CLIPPER_LOGS_DIR = LOG_DIR;
  }

  const child = spawn(
    python,
    ["-m", "uvicorn", "main:app", "--host", BACKEND_HOST, "--port", String(BACKEND_PORT)],
    {
      cwd: BACKEND_DIR,
      env,
      windowsHide: true,
      detached: !IS_WINDOWS,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  backendProc = child;
  backendReused = false;
  writeLog(`[desktop] Spawned backend (pid ${child.pid}): ${python} -m uvicorn main:app`);

  pipeToLog(child.stdout, "backend");
  pipeToLog(child.stderr, "backend");

  let spawnError = null;
  child.once("error", (error) => {
    spawnError = error;
    writeLog(`[desktop] Backend spawn error: ${error.message}`);
  });
  child.once("exit", (code, signal) => {
    if (backendProc === child) backendProc = null;
    writeLog(`[desktop] Backend exited (code ${code}, signal ${signal}).`);
    if (!isQuitting && startupComplete) {
      handleServiceCrash("Backend", code, signal);
    }
  });

  setStartupStatus("Starting Clipper Engine...", "Waiting for the backend API on 127.0.0.1:8000…");

  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (isQuitting || attempt !== startAttempt) throw new Error("Startup cancelled");
    if (spawnError) {
      throw new Error(`Could not launch Python backend: ${spawnError.message}`);
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `The backend exited during startup (code ${child.exitCode ?? child.signalCode}). ` +
          "Check the log for the Python error.",
      );
    }
    // eslint-disable-next-line no-await-in-loop
    const response = await httpGet(`${BACKEND_URL}/api/system/hardware`, 2500);
    if (response.ok && response.status === 200) {
      try {
        const payload = JSON.parse(response.body);
        if (payload && (payload.hardware || payload.status)) {
          writeLog("[desktop] Backend is ready (/api/system/hardware responded).");
          return;
        }
      } catch {
        // Not JSON yet — keep polling.
      }
    }
    // eslint-disable-next-line no-await-in-loop
    await sleep(100);
  }
  throw new Error(
    "The backend did not become ready within 90 seconds. Check the log for Python errors or a stuck import.",
  );
}

// --------------------------------------------------------------------- frontend
function runCommand(command, args, cwd, label) {
  return new Promise((resolve, reject) => {
    writeLog(`[desktop] Running ${command} ${args.join(" ")} (${cwd})`);
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, CI: "1" },
      windowsHide: true,
      shell: IS_WINDOWS,
      stdio: ["ignore", "pipe", "pipe"],
    });
    pipeToLog(child.stdout, label);
    pipeToLog(child.stderr, label);
    child.once("error", (error) => reject(error));
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${label} failed with exit code ${code}`));
    });
  });
}

async function ensureFrontendServer(attempt) {
  if (IS_PACKAGED) {
    const serverJs = path.join(PACKAGED_FRONTEND_DIR, "server.js");
    if (!fs.existsSync(serverJs)) {
      throw new Error(`Bundled frontend server is missing: ${serverJs}`);
    }
    return serverJs;
  }

  const nodeModules = path.join(FRONTEND_ROOT, "node_modules");
  const serverJs = path.join(FRONTEND_ROOT, ".next", "standalone", "server.js");
  if (!fs.existsSync(nodeModules)) {
    setStartupStatus("Preparing interface...", "Installing frontend dependencies (first run)…");
    await runCommand("npm", ["install", "--no-audit", "--no-fund"], FRONTEND_ROOT, "npm");
  }
  if (attempt !== startAttempt || isQuitting) throw new Error("Startup cancelled");
  if (!fs.existsSync(serverJs)) {
    setStartupStatus("Preparing interface...", "Building the Next.js interface (first run)…");
    await runCommand("npm", ["run", "build:standalone"], FRONTEND_ROOT, "build");
  }
  if (!fs.existsSync(serverJs)) {
    throw new Error(`Frontend build did not produce ${serverJs}`);
  }
  return serverJs;
}

async function startFrontend(attempt) {
  const serverJs = await ensureFrontendServer(attempt);
  if (attempt !== startAttempt || isQuitting) throw new Error("Startup cancelled");

  frontendPort = await getFreePort(FRONTEND_PORT_START);
  const cwd = path.dirname(serverJs);
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
    NODE_ENV: "production",
    PORT: String(frontendPort),
    HOSTNAME: BACKEND_HOST,
    BACKEND_URL,
  };

  const child = spawn(process.execPath, [serverJs], {
    cwd,
    env,
    windowsHide: true,
    detached: !IS_WINDOWS,
    stdio: ["ignore", "pipe", "pipe"],
  });
  frontendProc = child;
  writeLog(`[desktop] Spawned frontend server (pid ${child.pid}) on http://${BACKEND_HOST}:${frontendPort}`);

  pipeToLog(child.stdout, "frontend");
  pipeToLog(child.stderr, "frontend");

  let spawnError = null;
  child.once("error", (error) => {
    spawnError = error;
    writeLog(`[desktop] Frontend spawn error: ${error.message}`);
  });
  child.once("exit", (code, signal) => {
    if (frontendProc === child) frontendProc = null;
    writeLog(`[desktop] Frontend exited (code ${code}, signal ${signal}).`);
    if (!isQuitting && startupComplete) {
      handleServiceCrash("Frontend", code, signal);
    }
  });

  setStartupStatus("Starting Clipper Engine...", "Loading the user interface…");

  const url = `http://${BACKEND_HOST}:${frontendPort}`;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (isQuitting || attempt !== startAttempt) throw new Error("Startup cancelled");
    if (spawnError) throw new Error(`Could not launch frontend server: ${spawnError.message}`);
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `The frontend server exited during startup (code ${child.exitCode ?? child.signalCode}). ` +
          "Check the log for details.",
      );
    }
    // eslint-disable-next-line no-await-in-loop
    const response = await httpGet(`${url}/`, 2500);
    if (response.ok && response.status === 200) {
      writeLog(`[desktop] Frontend is ready at ${url}`);
      return url;
    }
    // eslint-disable-next-line no-await-in-loop
    await sleep(100);
  }
  throw new Error("The frontend did not respond within 60 seconds. Check the log for Next.js errors.");
}

function handleServiceCrash(label, code, signal) {
  if (isQuitting) return;
  writeLog(`[desktop] ${label} stopped unexpectedly (code ${code}, signal ${signal}).`);
  const target = mainWindow && !mainWindow.isDestroyed() ? mainWindow : splashWindow;
  if (!target) return;
  dialog
    .showMessageBox(target, {
      type: "error",
      title: "Clipper Aplication",
      message: `${label} stopped unexpectedly.`,
      detail: `Exit code: ${code ?? signal ?? "unknown"}\n\nLog file:\n${LOG_FILE}`,
      buttons: ["View logs", "Quit"],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    })
    .then((result) => {
      if (result.response === 0) openLogFile();
      else app.quit();
    });
}

// --------------------------------------------------------------------- windows
function createSplashWindow() {
  splashWindow = new BrowserWindow({
    width: 480,
    height: 360,
    resizable: false,
    frame: false,
    show: true,
    center: true,
    backgroundColor: "#09090b",
    title: "Clipper Aplication",
    icon: path.join(__dirname, "icon.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  splashWindow.setMenuBarVisibility(false);
  splashWindow.loadFile(path.join(__dirname, "splash.html"));
  splashWindow.webContents.on("did-finish-load", () => pushStartupState());
  splashWindow.on("closed", () => {
    splashWindow = null;
  });
}

function createMainWindow(appUrl) {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 960,
    minHeight: 640,
    show: false,
    backgroundColor: "#09090b",
    title: "Clipper Aplication",
    autoHideMenuBar: true,
    icon: path.join(__dirname, "icon.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.setMenu(null);

  const appOrigin = new URL(appUrl).origin;

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      if (url.startsWith(appOrigin)) return { action: "allow" };
      shell.openExternal(url).catch(() => {});
    }
    return { action: "deny" };
  });

  mainWindow.webContents.on("will-navigate", (event, url) => {
    try {
      const target = new URL(url);
      if (target.origin !== appOrigin) {
        event.preventDefault();
        if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
      }
    } catch {
      event.preventDefault();
    }
  });

  mainWindow.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL) => {
    writeLog(`[desktop] Main window failed to load ${validatedURL}: ${errorCode} ${errorDescription}`);
  });

  mainWindow.once("ready-to-show", () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    markStartupDone();
    mainWindow.show();
    if (splashWindow && !splashWindow.isDestroyed()) splashWindow.close();
    writeLog("[desktop] Main window shown.");
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  mainWindow.loadURL(appUrl).catch((error) => {
    writeLog(`[desktop] loadURL error: ${error && error.message}`);
  });
}

function openLogFile() {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    if (!fs.existsSync(LOG_FILE)) fs.writeFileSync(LOG_FILE, "", "utf8");
  } catch {
    /* ignore */
  }
  return shell.openPath(LOG_FILE).then((error) => {
    if (error) {
      if (IS_WINDOWS) {
        try {
          spawn("notepad.exe", [LOG_FILE], { detached: true, stdio: "ignore", windowsHide: false }).unref();
        } catch {
          shell.showItemInFolder(LOG_FILE);
        }
      } else {
        shell.showItemInFolder(LOG_FILE);
      }
    }
    return LOG_FILE;
  });
}

// --------------------------------------------------------------------- startup
async function startApplication() {
  const attempt = ++startAttempt;
  startupComplete = false;
  backendReused = false;
  currentStartupState = {
    phase: "starting",
    title: "Starting Clipper Engine...",
    detail: "Checking environment…",
    error: null,
    logTail: "",
  };
  pushStartupState();
  writeLog("=".repeat(72));
  writeLog(`[desktop] Starting Clipper Aplication ${app.getVersion()} (packaged=${IS_PACKAGED})`);

  try {
    // Start the backend and the standalone frontend server simultaneously so
    // total launch time is the slower of the two, not their sum.
    const [, appUrl] = await Promise.all([startBackend(attempt), startFrontend(attempt)]);
    if (attempt !== startAttempt || isQuitting) return;
    startupComplete = true;
    createMainWindow(appUrl);
  } catch (error) {
    if (attempt !== startAttempt || isQuitting) return;
    const message = error && error.message ? error.message : String(error);
    writeLog(`[desktop] Startup failed: ${message}`);
    cleanupServices();
    setStartupError(message);
  }
}

// --------------------------------------------------------------------- downloads
function registerDownloadHandler() {
  // By default Electron presents the native Save dialog and then saves where the
  // user chose. Setting CLIPPER_DOWNLOAD_DIR (useful for managed installs and
  // automated tests) saves directly into that folder instead.
  const overrideDir = (process.env.CLIPPER_DOWNLOAD_DIR || "").trim();
  session.defaultSession.on("will-download", (_event, item) => {
    const filename = path.basename(item.getFilename() || "download.bin") || "download.bin";
    if (overrideDir) {
      try {
        fs.mkdirSync(overrideDir, { recursive: true });
        item.setSavePath(path.join(overrideDir, filename));
        writeLog(`[desktop] Downloading ${filename} to ${overrideDir}`);
      } catch (error) {
        writeLog(`[desktop] Could not prepare download folder: ${error && error.message}`);
      }
    } else {
      writeLog(`[desktop] Download requested: ${filename}`);
    }
    item.once("done", (_doneEvent, state) => {
      writeLog(`[desktop] Download ${filename} finished: ${state}`);
    });
  });
}

// --------------------------------------------------------------------- IPC
function registerIpc() {
  ipcMain.handle("clipper:pick-video", async () => {
    const owner = mainWindow && !mainWindow.isDestroyed()
      ? mainWindow
      : splashWindow && !splashWindow.isDestroyed()
        ? splashWindow
        : undefined;
    const options = {
      title: "Select a video file",
      buttonLabel: "Use this video",
      properties: ["openFile"],
      filters: [
        { name: "Video files", extensions: ["mp4", "m4v", "mov", "mkv", "webm", "avi", "ts"] },
        { name: "All files", extensions: ["*"] },
      ],
    };
    const result = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths.length) return null;
    return result.filePaths[0];
  });

  ipcMain.handle("clipper:open-logs", () => openLogFile());

  ipcMain.handle("clipper:show-logs-folder", () => {
    if (!fs.existsSync(LOG_FILE)) {
      try {
        fs.mkdirSync(LOG_DIR, { recursive: true });
        fs.writeFileSync(LOG_FILE, "", "utf8");
      } catch {
        /* ignore */
      }
    }
    shell.showItemInFolder(LOG_FILE);
    return LOG_FILE;
  });

  ipcMain.handle("clipper:get-log-path", () => LOG_FILE);
  ipcMain.handle("clipper:read-logs", () => readLogTail(80));

  ipcMain.handle("clipper:get-startup-state", () => currentStartupState);

  ipcMain.handle("clipper:open-external", async (_event, url) => {
    if (typeof url === "string" && /^https?:\/\//i.test(url)) {
      await shell.openExternal(url);
    }
  });

  ipcMain.handle("clipper:quit", () => {
    app.quit();
  });
}

// --------------------------------------------------------------------- lifecycle
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    const win = mainWindow || splashWindow;
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  });

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    registerDownloadHandler();
    registerIpc();
    createSplashWindow();
    void startApplication();
  });

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0 && startupComplete && !isQuitting) {
      void startApplication();
    }
  });

  app.on("window-all-closed", () => {
    app.quit();
  });

  app.on("before-quit", () => {
    if (isQuitting) return;
    isQuitting = true;
    startAttempt += 1;
    writeLog("[desktop] Shutting down Clipper Aplication...");
    cleanupServices();
  });

  process.on("exit", () => {
    isQuitting = true;
    cleanupServices();
  });

  process.on("SIGINT", () => app.quit());
  process.on("SIGTERM", () => app.quit());
}
