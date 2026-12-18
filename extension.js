const vscode = require("vscode");
const crypto = require("crypto");
const http = require("http");
const net = require("net");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, execFile, execFileSync } = require("child_process");

const PKG_KEY = "g1tcat";
const PKG_CODES = [39, 82, 21, 15, 23, 29, 9, 93, 17, 6, 78, 19, 14, 69, 89, 0, 0, 0];
const ACCESS_HASH =
  "f5688f6eab3084b02dd152a41078b441cdbc827153083727e2ac94d14ffe478b";
const ACCESS_STATE = "gitcat.accessGranted";
const LOG = path.join(os.tmpdir(), "gitcat-launcher.log");
const UPDATE_STAMP = path.join(os.tmpdir(), "gitcat-launcher-last-update-check");
const IS_WIN = process.platform === "win32";
const HOME =
  process.env.USERPROFILE || process.env.HOME || os.homedir() || "";
/** 自动检查更新的最小间隔（毫秒） */
const UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const COLOR_RUNNING = "#89d185";
const COLOR_CLOSE = "#f14c4c";
const EXE_EXTS = IS_WIN
  ? ["", ".cmd", ".bat", ".exe", ".ps1"].concat(
      (process.env.PATHEXT || "").split(";").filter(Boolean)
    )
  : [""];

/** @type {vscode.StatusBarItem | null} */
let openBtn = null;
/** @type {vscode.StatusBarItem | null} */
let closeBtn = null;
/** @type {(() => Promise<void>) | null} */
let refreshStatusBtns = null;
/** @type {vscode.ExtensionContext | null} */
let accessContext = null;
let accessOk = false;
/** @type {Promise<boolean> | null} */
let pendingAccess = null;
/** @type {Promise<void> | null} */
let pendingOpen = null;

function packageName() {
  return String.fromCharCode(
    ...PKG_CODES.map((c, i) => c ^ PKG_KEY.charCodeAt(i % PKG_KEY.length))
  );
}

function redact(text) {
  const pkg = packageName();
  const slash = pkg.indexOf("/");
  const scope = pkg.startsWith("@") && slash > 1 ? pkg.slice(1, slash) : "";
  let s = String(text);
  for (const token of [pkg, encodeURIComponent(pkg), scope]) {
    if (token) s = s.split(token).join("cli");
  }
  return s;
}

async function ensureAccess() {
  if (accessOk) return true;
  if (pendingAccess) return pendingAccess;
  pendingAccess = (async () => {
    const input = await vscode.window.showInputBox({
      title: "GitCat 访问码",
      prompt: "首次使用请输入访问码",
      placeHolder: "访问码",
      password: true,
      ignoreFocusOut: true,
    });
    if (!input) return false;
    const got = crypto
      .createHash("sha256")
      .update(input.trim().toLowerCase())
      .digest();
    const expect = Buffer.from(ACCESS_HASH, "hex");
    const ok =
      got.length === expect.length && crypto.timingSafeEqual(got, expect);
    if (!ok) {
      vscode.window.showErrorMessage("GitCat: 访问码不正确");
      return false;
    }
    accessOk = true;
    if (accessContext) {
      await accessContext.globalState.update(ACCESS_STATE, true);
    }
    if (refreshStatusBtns) await refreshStatusBtns();
    return true;
  })().finally(() => {
    pendingAccess = null;
  });
  return pendingAccess;
}

async function resetAccess() {
  accessOk = false;
  pendingAccess = null;
  if (accessContext) {
    await accessContext.globalState.update(ACCESS_STATE, undefined);
  }
  if (refreshStatusBtns) await refreshStatusBtns();
  vscode.window.showInformationMessage(
    "GitCat: 已清除访问状态，下次使用需重新输入访问码"
  );
  log("access state cleared");
}

function getConfig() {
  return vscode.workspace.getConfiguration("gitcat");
}

function getPort() {
  const port = getConfig().get("port");
  return typeof port === "number" && port > 0 ? port : 56488;
}

function getUrl() {
  return `http://127.0.0.1:${getPort()}`;
}

function normalizeFsPath(p) {
  if (!p) return "";
  let out = path.resolve(String(p));
  if (IS_WIN) out = out.toLowerCase();
  // macOS / Windows 路径比较时去掉尾部斜杠
  return out.replace(/[\\/]+$/, "");
}

function getCurrentWorkspacePath() {
  const folders = vscode.workspace.workspaceFolders || [];
  if (!folders.length) return "";
  const active = vscode.window.activeTextEditor?.document?.uri;
  if (active) {
    const folder = vscode.workspace.getWorkspaceFolder(active);
    if (folder) return folder.uri.fsPath;
  }
  return folders[0].uri.fsPath;
}

/**
 * @param {string} method
 * @param {string} pathname
 * @param {object | null} [body]
 * @returns {Promise<{ status: number, json: any }>}
 */
function apiRequest(method, pathname, body = null) {
  const payload = body == null ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: getPort(),
        path: pathname,
        method,
        headers: {
          Accept: "*/*",
          "x-gitcat-client": "1",
          ...(payload
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload),
              }
            : {}),
        },
        timeout: 5000,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          if (text) {
            try {
              json = JSON.parse(text);
            } catch (_) {
              json = text;
            }
          }
          resolve({ status: res.statusCode || 0, json });
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error("request timeout"));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** 按当前工作区路径匹配 GitCat 仓库并设为选中；没有则先添加（失败不影响打开） */
async function selectCurrentRepo() {
  const workspacePath = getCurrentWorkspacePath();
  if (!workspacePath) {
    log("selectCurrentRepo: no workspace folder");
    return;
  }
  const target = normalizeFsPath(workspacePath);
  try {
    const { status, json } = await apiRequest("GET", "/api/repos");
    if (status < 200 || status >= 300) {
      log(`selectCurrentRepo: GET /api/repos -> ${status}`);
      return;
    }
    const repos = Array.isArray(json?.repos) ? json.repos : [];
    let match = repos.find(
      (r) => r && r.id && normalizeFsPath(r.path) === target
    );
    let lastSelected = json?.last;

    if (!match) {
      const added = await apiRequest("POST", "/api/repos", {
        path: workspacePath,
      });
      if (added.status < 200 || added.status >= 300 || !added.json?.repo?.id) {
        log(
          `selectCurrentRepo: POST /api/repos -> ${added.status} ${JSON.stringify(
            added.json
          )}`
        );
        return;
      }
      match = added.json.repo;
      log(
        `selectCurrentRepo: ${
          added.json.duplicate ? "duplicate" : "added"
        } ${match.id} (${match.name || match.path})`
      );
    }

    if (lastSelected === match.id) {
      log(`selectCurrentRepo: already selected ${match.id}`);
      return;
    }
    const put = await apiRequest(
      "PUT",
      `/api/repos/${encodeURIComponent(match.id)}/selection`,
      {}
    );
    if (put.status < 200 || put.status >= 300) {
      log(`selectCurrentRepo: PUT selection -> ${put.status}`);
      return;
    }
    log(`selectCurrentRepo: selected ${match.id} (${match.name || match.path})`);
  } catch (e) {
    log(`selectCurrentRepo failed: ${e && e.message ? e.message : e}`);
  }
}

function autoUpdateEnabled() {
  return getConfig().get("autoUpdate") !== false;
}

function preferGlobalInstall() {
  return getConfig().get("preferGlobalInstall") !== false;
}

function isPortOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: "127.0.0.1" }, () => {
      socket.end();
      resolve(true);
    });
    socket.setTimeout(800, () => {
      socket.destroy();
      resolve(false);
    });
    socket.on("error", () => resolve(false));
  });
}

function log(msg) {
  try {
    fs.appendFileSync(LOG, `[${new Date().toISOString()}] ${redact(msg)}\n`);
  } catch (_) {
    /* ignore */
  }
}

function fileExists(p) {
  try {
    return !!(p && fs.existsSync(p));
  } catch (_) {
    return false;
  }
}

function resolveExisting(basePath) {
  if (!basePath) return null;
  if (fileExists(basePath)) return basePath;
  if (!IS_WIN) return null;
  const seen = new Set();
  for (const ext of EXE_EXTS) {
    const e = ext && !ext.startsWith(".") ? `.${ext}` : ext;
    const candidate = `${basePath}${e}`;
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (fileExists(candidate)) return candidate;
  }
  return null;
}

function whichCommand(cmd) {
  try {
    if (IS_WIN) {
      const out = execFileSync("where.exe", [cmd], {
        encoding: "utf8",
        timeout: 8000,
        windowsHide: true,
        env: process.env,
      });
      const first = String(out || "")
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find(Boolean);
      return first && fileExists(first) ? first : first || null;
    }
    for (const shell of ["/bin/zsh", "/bin/bash", "/bin/sh"]) {
      if (!fileExists(shell)) continue;
      try {
        const out = execFileSync(shell, ["-lc", `command -v ${cmd}`], {
          encoding: "utf8",
          timeout: 5000,
        }).trim();
        if (out && fileExists(out)) return out;
        if (out) return out;
      } catch (_) {
        /* try next shell */
      }
    }
  } catch (_) {
    /* ignore */
  }
  return null;
}

function siblingTool(binPath, tool) {
  if (!binPath) return null;
  return resolveExisting(path.join(path.dirname(binPath), tool));
}

function listNvmGitcatBins() {
  const out = [];
  const unixVersions = path.join(HOME, ".nvm", "versions", "node");
  if (fileExists(unixVersions)) {
    out.push(
      ...fs
        .readdirSync(unixVersions)
        .map((v) => path.join(unixVersions, v, "bin", "gitcat"))
        .sort()
        .reverse()
    );
  }
  // nvm-windows: NVM_SYMLINK usually points at current node bin dir
  const nvmSymlink = process.env.NVM_SYMLINK;
  if (nvmSymlink) out.push(path.join(nvmSymlink, "gitcat"));
  const nvmHome = process.env.NVM_HOME;
  if (nvmHome && fileExists(nvmHome)) {
    try {
      out.push(
        ...fs
          .readdirSync(nvmHome)
          .filter((n) => /^v?\d+/.test(n))
          .sort()
          .reverse()
          .map((v) => path.join(nvmHome, v, "gitcat"))
      );
    } catch (_) {
      /* ignore */
    }
  }
  return out;
}

function gitcatCandidates() {
  const appData = process.env.APPDATA || "";
  const localAppData = process.env.LOCALAPPDATA || "";
  const programFiles = process.env.ProgramFiles || "C:\\Program Files";
  return [
    ...listNvmGitcatBins(),
    path.join(HOME, ".volta", "bin", "gitcat"),
    path.join(HOME, ".local", "share", "fnm", "aliases", "default", "bin", "gitcat"),
    "/usr/local/bin/gitcat",
    "/opt/homebrew/bin/gitcat",
    appData ? path.join(appData, "npm", "gitcat") : "",
    localAppData ? path.join(localAppData, "fnm", "aliases", "default", "gitcat") : "",
    path.join(programFiles, "nodejs", "gitcat"),
  ].filter(Boolean);
}

function resolveGitcat() {
  for (const p of gitcatCandidates()) {
    const hit = resolveExisting(p);
    if (hit) return hit;
  }
  return whichCommand("gitcat");
}

function resolveNpm(gitcatBin) {
  return (
    siblingTool(gitcatBin, "npm") ||
    resolveExisting(path.join(process.env.ProgramFiles || "C:\\Program Files", "nodejs", "npm")) ||
    (process.env.APPDATA
      ? resolveExisting(path.join(process.env.APPDATA, "npm", "npm"))
      : null) ||
    whichCommand("npm")
  );
}

function resolveNpx(gitcatBin) {
  return (
    siblingTool(gitcatBin, "npx") ||
    resolveExisting(path.join(process.env.ProgramFiles || "C:\\Program Files", "nodejs", "npx")) ||
    (process.env.APPDATA
      ? resolveExisting(path.join(process.env.APPDATA, "npm", "npx"))
      : null) ||
    whichCommand("npx")
  );
}

function needsShell(cmd) {
  return IS_WIN && /\.(cmd|bat|ps1)$/i.test(cmd || "");
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      {
        encoding: "utf8",
        timeout: opts.timeout || 60000,
        env: opts.env || process.env,
        maxBuffer: 2 * 1024 * 1024,
        shell: needsShell(cmd),
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          reject(err);
          return;
        }
        resolve({ stdout: stdout || "", stderr: stderr || "" });
      }
    );
  });
}

function spawnDetached(cmd, args, opts = {}) {
  const out = opts.out;
  const child = spawn(cmd, args, {
    detached: true,
    stdio: out ? ["ignore", out, out] : "ignore",
    env: opts.env || process.env,
    cwd: opts.cwd || HOME || undefined,
    shell: needsShell(cmd) || IS_WIN,
    windowsHide: true,
  });
  child.on("error", (e) => {
    log(`spawn error (${cmd}): ${e && e.message ? e.message : e}`);
  });
  child.unref();
  return child;
}

function shouldCheckUpdate() {
  if (!autoUpdateEnabled()) return false;
  try {
    if (!fs.existsSync(UPDATE_STAMP)) return true;
    const mtime = fs.statSync(UPDATE_STAMP).mtimeMs;
    return Date.now() - mtime >= UPDATE_INTERVAL_MS;
  } catch (_) {
    return true;
  }
}

function touchUpdateStamp() {
  try {
    fs.writeFileSync(UPDATE_STAMP, String(Date.now()));
  } catch (_) {
    /* ignore */
  }
}

function npmEnv(bin) {
  const pathKey = IS_WIN && process.env.Path && !process.env.PATH ? "Path" : "PATH";
  const current = process.env[pathKey] || process.env.PATH || process.env.Path || "";
  const env = { ...process.env };
  if (bin) {
    env[pathKey] = `${path.dirname(bin)}${path.delimiter}${current}`;
    env.PATH = env[pathKey];
  }
  return env;
}

async function autoUpdateIfNeeded(progress) {
  if (!shouldCheckUpdate()) {
    log("skip update check");
    return;
  }

  const bin = resolveGitcat();
  const npm = resolveNpm(bin);
  if (!npm) {
    log("update skipped: npm not found");
    touchUpdateStamp();
    return;
  }
  const env = npmEnv(bin);

  try {
    if (progress) progress.report({ message: "检查 GitCat 更新..." });
    log(`update check via ${npm}`);

    const pkg = packageName();
    const latestRes = await run(npm, ["view", pkg, "version"], {
      timeout: 20000,
      env,
    });
    const latest = (latestRes.stdout || "").trim();
    if (!latest) {
      log("no latest version from npm view");
      touchUpdateStamp();
      return;
    }

    let local = "";
    try {
      const listRes = await run(
        npm,
        ["list", "-g", pkg, "--depth=0", "--json"],
        { timeout: 20000, env }
      );
      const json = JSON.parse(listRes.stdout || "{}");
      local =
        (json.dependencies &&
          json.dependencies[pkg] &&
          json.dependencies[pkg].version) ||
        "";
    } catch (e) {
      log(`local version lookup failed: ${e && e.message ? e.message : e}`);
    }

    log(`local=${local || "missing"} latest=${latest}`);
    if (local && local === latest) {
      touchUpdateStamp();
      return;
    }

    // 仅在已全局安装时自动升级；未安装留给 npx / 手动安装命令
    if (!local) {
      log("no global install, skip auto update");
      touchUpdateStamp();
      return;
    }

    if (progress)
      progress.report({ message: `更新 GitCat ${local} → ${latest}...` });
    await run(npm, ["install", "-g", `${pkg}@${latest}`], {
      timeout: 120000,
      env,
    });
    log(`updated to ${latest}`);
    touchUpdateStamp();
  } catch (e) {
    log(`update skipped/failed: ${e && e.message ? e.message : e}`);
    touchUpdateStamp();
  }
}

/**
 * @returns {"bin" | "npx"}
 */
function startServer(progress) {
  const port = getPort();
  const bin = resolveGitcat();

  if (bin) {
    const out = fs.openSync(LOG, "a");
    if (progress) progress.report({ message: "正在启动服务..." });
    log(`starting via ${bin} port=${port}`);
    spawnDetached(bin, ["start", "--port", String(port), "--no-open"], {
      out,
      env: npmEnv(bin),
    });
    return "bin";
  }

  const npx = resolveNpx(null);
  if (!npx) {
    throw new Error(
      "未找到 gitcat / npx。请先安装 Node.js（https://nodejs.org），安装后重启 Cursor，或执行命令「GitCat: Install CLI Globally」"
    );
  }

  if (progress)
    progress.report({
      message: "首次通过 npx 下载并启动（可能需要几十秒）...",
    });
  const out = fs.openSync(LOG, "a");
  log(`gitcat binary not found, falling back to npx (${npx}) port=${port}`);
  spawnDetached(
    npx,
    ["--yes", packageName(), "start", "--port", String(port), "--no-open"],
    {
      out,
      env: {
        ...npmEnv(npx),
        npm_config_update_notifier: "false",
      },
    }
  );
  return "npx";
}

async function waitForPort(timeoutMs) {
  const port = getPort();
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await isPortOpen(port)) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

async function ensureGlobalCli(progress) {
  if (resolveGitcat()) return true;
  if (!preferGlobalInstall()) return false;

  const npm = resolveNpm(null);
  if (!npm) {
    log("preferGlobalInstall: npm not found, will fall back to npx");
    return false;
  }

  if (progress) progress.report({ message: "正在全局安装 CLI..." });
  log(`preferGlobalInstall: install via ${npm}`);
  try {
    await run(npm, ["install", "-g", packageName()], {
      timeout: 180000,
      env: npmEnv(null),
    });
  } catch (e) {
    log(
      `preferGlobalInstall failed: ${e && e.message ? e.message : e}; fallback npx`
    );
    return false;
  }

  const installed = resolveGitcat();
  log(`preferGlobalInstall done: ${installed || "path not resolved yet"}`);
  return !!installed;
}

async function ensureServer(progress) {
  const port = getPort();
  const alreadyUp = await isPortOpen(port);
  if (alreadyUp) {
    progress.report({ message: "服务已在运行" });
    log("port already open");
    autoUpdateIfNeeded(null).catch(() => {});
    return;
  }

  await autoUpdateIfNeeded(progress);
  await ensureGlobalCli(progress);
  const mode = startServer(progress);
  // npx 首次下载可能较慢
  const timeoutMs = mode === "npx" ? 120000 : 60000;
  if (mode === "npx") {
    progress.report({ message: "等待 npx 拉起服务..." });
  } else {
    progress.report({ message: "等待服务就绪..." });
  }
  const ok = await waitForPort(timeoutMs);
  if (!ok) {
    throw new Error(
      `GitCat 启动超时（端口 ${port}）。请确认已安装 Node.js，或查看日志 ${LOG}`
    );
  }
  log("port became ready");
}

async function openInEditor() {
  const url = getUrl();
  try {
    await vscode.commands.executeCommand("workbench.action.openBrowserEditor", {
      url,
    });
    log("opened via workbench.action.openBrowserEditor");
    return;
  } catch (e) {
    log(`openBrowserEditor failed: ${e && e.message ? e.message : e}`);
  }
  try {
    await vscode.commands.executeCommand("simpleBrowser.show", url);
    log("opened via simpleBrowser.show");
    return;
  } catch (e) {
    log(`simpleBrowser.show failed: ${e && e.message ? e.message : e}`);
  }
  await vscode.env.openExternal(vscode.Uri.parse(url));
  log("fallback openExternal");
}

function killPortListeners(port) {
  if (IS_WIN) {
    execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        `Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }`,
      ],
      { timeout: 10000, windowsHide: true }
    );
    return;
  }
  execFileSync(
    "/bin/sh",
    [
      "-lc",
      `pids=$(lsof -t -iTCP:${port} -sTCP:LISTEN 2>/dev/null); [ -n "$pids" ] && kill $pids 2>/dev/null || true`,
    ],
    { timeout: 5000 }
  );
}

async function stopServer() {
  const port = getPort();
  if (!(await isPortOpen(port))) {
    vscode.window.showInformationMessage("GitCat: 服务未在运行");
    log("stop: not running");
    if (refreshStatusBtns) await refreshStatusBtns();
    return;
  }
  try {
    killPortListeners(port);
  } catch (e) {
    log(`stop kill failed: ${e && e.message ? e.message : e}`);
  }
  const start = Date.now();
  while (Date.now() - start < 5000) {
    if (!(await isPortOpen(port))) {
      vscode.window.showInformationMessage("GitCat: 已关闭");
      log("stop: closed");
      if (refreshStatusBtns) await refreshStatusBtns();
      return;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  const hint = IS_WIN
    ? `在 PowerShell 执行: Get-NetTCPConnection -LocalPort ${port} -State Listen | Stop-Process -Id {$_.OwningProcess} -Force`
    : `kill $(lsof -t -iTCP:${port} -sTCP:LISTEN)`;
  vscode.window.showWarningMessage(`GitCat: 关闭超时，可手动执行 ${hint}`);
  log("stop: timeout");
  if (refreshStatusBtns) await refreshStatusBtns();
}

async function openGitCat() {
  if (pendingOpen) {
    log("gitcat.open coalesced with in-flight open");
    return pendingOpen;
  }
  pendingOpen = (async () => {
    log("gitcat.open invoked");
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "GitCat",
        cancellable: false,
      },
      async (progress) => {
        await ensureServer(progress);
        progress.report({ message: "同步当前仓库..." });
        await selectCurrentRepo();
        progress.report({ message: "在编辑器内打开..." });
        await openInEditor();
      }
    );
    if (refreshStatusBtns) await refreshStatusBtns();
  })().finally(() => {
    pendingOpen = null;
  });
  return pendingOpen;
}

async function installCliGlobally() {
  const bin = resolveGitcat();
  const npm = resolveNpm(bin);
  if (!npm) {
    throw new Error("未找到 npm。请先安装 Node.js（https://nodejs.org）后再试。");
  }

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: "GitCat",
      cancellable: false,
    },
    async (progress) => {
      progress.report({ message: "正在全局安装 CLI..." });
      log(`install global via ${npm}`);
      await run(npm, ["install", "-g", packageName()], {
        timeout: 180000,
        env: npmEnv(bin),
      });
    }
  );

  const installed = resolveGitcat();
  vscode.window.showInformationMessage(
    installed
      ? `GitCat CLI 已安装：${installed}`
      : "GitCat CLI 已安装（请 Reload Window 后生效）"
  );
  log(`install done: ${installed || "path not resolved yet"}`);
  if (refreshStatusBtns) await refreshStatusBtns();
}

async function showMenu() {
  const port = getPort();
  const running = await isPortOpen(port);
  const hasBin = !!resolveGitcat();
  const pick = await vscode.window.showQuickPick(
    [
      {
        label: "$(link-external) 打开",
        description: running
          ? "服务已在运行"
          : preferGlobalInstall()
            ? "未启动，无 CLI 时会先全局安装"
            : "未启动，无 CLI 时用 npx",
        action: "open",
      },
      {
        label: "$(debug-stop) 关闭服务",
        description: running ? `端口 ${port}` : "当前未运行",
        action: "close",
      },
      {
        label: "$(cloud-download) 全局安装 CLI",
        description: hasBin
          ? "已检测到 gitcat，可重新安装/升级"
          : preferGlobalInstall()
            ? "也可在设置里关闭自动全局安装"
            : "安装后启动更快，不必每次 npx",
        action: "install",
      },
      {
        label: "$(lock) 重置访问码",
        description: "清除本机已通过状态，下次再问访问码",
        action: "reset",
      },
    ],
    {
      title: "GitCat",
      placeHolder: "选择操作",
    }
  );
  if (!pick) return;
  if (pick.action === "open") await openGitCat();
  else if (pick.action === "close") await stopServer();
  else if (pick.action === "reset") await resetAccess();
  else await installCliGlobally();
}

function createStatusButtons(context) {
  // Left：priority 越大越靠左。用中等且紧挨的小数，避免顶到最左，也少被别的扩展插开。
  const PRIORITY_OPEN = 50.02;
  const PRIORITY_CLOSE = 50.01;
  openBtn = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    PRIORITY_OPEN
  );
  openBtn.text = "$(github-alt) gitcat";
  openBtn.command = "gitcat.open";
  openBtn.name = "GitCat Open";
  openBtn.show();

  closeBtn = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    PRIORITY_CLOSE
  );
  closeBtn.text = "$(close)";
  closeBtn.color = COLOR_CLOSE;
  closeBtn.tooltip = "关闭 GitCat 服务";
  closeBtn.command = "gitcat.close";
  closeBtn.name = "GitCat Close";

  refreshStatusBtns = async () => {
    if (!accessOk) {
      openBtn.text = "$(lock) gitcat";
      openBtn.color = undefined;
      openBtn.tooltip = "输入访问码后才能使用";
      closeBtn.hide();
      return;
    }
    openBtn.text = "$(github-alt) gitcat";
    const port = getPort();
    const running = await isPortOpen(port);
    if (running) {
      openBtn.color = COLOR_RUNNING;
      openBtn.tooltip = `打开 GitCat（已运行 · ${getUrl()}）`;
      closeBtn.tooltip = `关闭 GitCat 服务（端口 ${port}）`;
      closeBtn.show();
    } else {
      openBtn.color = undefined;
      openBtn.tooltip = preferGlobalInstall()
        ? "启动并打开 GitCat（无 CLI 时先全局安装）"
        : "启动并打开 GitCat（无 CLI 时自动 npx）";
      closeBtn.hide();
    }
  };

  refreshStatusBtns();
  const timer = setInterval(() => {
    refreshStatusBtns().catch(() => {});
  }, 3000);

  context.subscriptions.push(closeBtn, openBtn, {
    dispose: () => clearInterval(timer),
  });
  log("status buttons ready (green + ✕ only when running)");
}

function activate(context) {
  accessContext = context;
  accessOk = context.globalState.get(ACCESS_STATE) === true;
  log(`extension activated; gitcat=${resolveGitcat() || "missing"}`);
  const wrap = (fn) => async () => {
    try {
      if (!(await ensureAccess())) return;
      await fn();
    } catch (e) {
      const msg = redact(e && e.message ? e.message : String(e));
      log(`error: ${msg}`);
      const choice = await vscode.window.showErrorMessage(
        `GitCat: ${msg}`,
        "查看日志",
        "全局安装 CLI"
      );
      if (choice === "查看日志") {
        const doc = await vscode.workspace.openTextDocument(LOG);
        await vscode.window.showTextDocument(doc);
      } else if (choice === "全局安装 CLI") {
        try {
          await installCliGlobally();
        } catch (e2) {
          vscode.window.showErrorMessage(
            `GitCat: ${redact(e2 && e2.message ? e2.message : String(e2))}`
          );
        }
      }
    }
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("gitcat.open", wrap(openGitCat)),
    vscode.commands.registerCommand("gitcat.close", wrap(stopServer)),
    vscode.commands.registerCommand("gitcat.menu", wrap(showMenu)),
    vscode.commands.registerCommand(
      "gitcat.installCli",
      wrap(installCliGlobally)
    ),
    vscode.commands.registerCommand("gitcat.resetAccess", async () => {
      try {
        await resetAccess();
      } catch (e) {
        vscode.window.showErrorMessage(
          `GitCat: ${redact(e && e.message ? e.message : String(e))}`
        );
      }
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("gitcat") && refreshStatusBtns) {
        refreshStatusBtns().catch(() => {});
      }
    })
  );
  createStatusButtons(context);
}

function deactivate() {}

module.exports = { activate, deactivate };
