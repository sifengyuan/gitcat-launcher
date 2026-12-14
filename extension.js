const vscode = require("vscode");
const net = require("net");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, execFile, execFileSync } = require("child_process");

const PKG = "@calvinlee/git-cat";
const LOG = path.join(os.tmpdir(), "gitcat-launcher.log");
const UPDATE_STAMP = path.join(os.tmpdir(), "gitcat-launcher-last-update-check");
const HOME = process.env.HOME || os.homedir() || "";
/** 自动检查更新的最小间隔（毫秒） */
const UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const COLOR_RUNNING = "#89d185";
const COLOR_CLOSE = "#f14c4c";

/** @type {vscode.StatusBarItem | null} */
let openBtn = null;
/** @type {vscode.StatusBarItem | null} */
let closeBtn = null;
/** @type {(() => Promise<void>) | null} */
let refreshStatusBtns = null;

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

function autoUpdateEnabled() {
  return getConfig().get("autoUpdate") !== false;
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
    fs.appendFileSync(LOG, `[${new Date().toISOString()}] ${msg}\n`);
  } catch (_) {
    /* ignore */
  }
}

function listNvmGitcatBins() {
  const versionsDir = path.join(HOME, ".nvm", "versions", "node");
  if (!fs.existsSync(versionsDir)) return [];
  return fs
    .readdirSync(versionsDir)
    .map((v) => path.join(versionsDir, v, "bin", "gitcat"))
    .filter((p) => fs.existsSync(p))
    .sort()
    .reverse();
}

function resolveGitcat() {
  const candidates = [
    ...listNvmGitcatBins(),
    path.join(HOME, ".volta", "bin", "gitcat"),
    path.join(HOME, ".local", "share", "fnm", "aliases", "default", "bin", "gitcat"),
    "/usr/local/bin/gitcat",
    "/opt/homebrew/bin/gitcat",
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  try {
    const which = execFileSync("/bin/zsh", ["-lc", "command -v gitcat"], {
      encoding: "utf8",
      timeout: 5000,
    }).trim();
    if (which && fs.existsSync(which)) return which;
  } catch (_) {
    /* ignore */
  }
  return null;
}

function resolveNpm(gitcatBin) {
  if (gitcatBin) {
    const npmBeside = path.join(path.dirname(gitcatBin), "npm");
    if (fs.existsSync(npmBeside)) return npmBeside;
  }
  try {
    const which = execFileSync("/bin/zsh", ["-lc", "command -v npm"], {
      encoding: "utf8",
      timeout: 5000,
    }).trim();
    if (which) return which;
  } catch (_) {
    /* ignore */
  }
  return null;
}

function resolveNpx(gitcatBin) {
  if (gitcatBin) {
    const npxBeside = path.join(path.dirname(gitcatBin), "npx");
    if (fs.existsSync(npxBeside)) return npxBeside;
  }
  try {
    const which = execFileSync("/bin/zsh", ["-lc", "command -v npx"], {
      encoding: "utf8",
      timeout: 5000,
    }).trim();
    if (which) return which;
  } catch (_) {
    /* ignore */
  }
  return null;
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
  return {
    ...process.env,
    PATH: bin
      ? `${path.dirname(bin)}:${process.env.PATH || ""}`
      : process.env.PATH,
  };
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

    const latestRes = await run(npm, ["view", PKG, "version"], {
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
        ["list", "-g", PKG, "--depth=0", "--json"],
        { timeout: 20000, env }
      );
      const json = JSON.parse(listRes.stdout || "{}");
      local =
        (json.dependencies &&
          json.dependencies[PKG] &&
          json.dependencies[PKG].version) ||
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
    await run(npm, ["install", "-g", `${PKG}@${latest}`], {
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
  const out = fs.openSync(LOG, "a");

  if (bin) {
    if (progress) progress.report({ message: "正在启动服务..." });
    log(`starting via ${bin} port=${port}`);
    const child = spawn(bin, ["start", "--port", String(port), "--no-open"], {
      detached: true,
      stdio: ["ignore", out, out],
      env: npmEnv(bin),
      cwd: HOME || undefined,
    });
    child.unref();
    return "bin";
  }

  const npx = resolveNpx(null);
  if (!npx) {
    throw new Error(
      "未找到 gitcat / npx。请先安装 Node.js，或执行命令「GitCat: Install CLI Globally」"
    );
  }

  if (progress)
    progress.report({
      message: "首次通过 npx 下载并启动（可能需要几十秒）...",
    });
  log(`gitcat binary not found, falling back to npx (${npx}) port=${port}`);
  const child = spawn(
    "/bin/zsh",
    ["-lc", `npx --yes ${PKG} start --port ${port} --no-open`],
    {
      detached: true,
      stdio: ["ignore", out, out],
      cwd: HOME || undefined,
    }
  );
  child.unref();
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
  const mode = startServer(progress);
  // npx 首次下载可能较慢
  const timeoutMs = mode === "npx" ? 120000 : 60000;
  if (mode === "npx") {
    progress.report({ message: "等待 npx 拉起服务..." });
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

async function stopServer() {
  const port = getPort();
  if (!(await isPortOpen(port))) {
    vscode.window.showInformationMessage("GitCat: 服务未在运行");
    log("stop: not running");
    if (refreshStatusBtns) await refreshStatusBtns();
    return;
  }
  try {
    execFileSync(
      "/bin/zsh",
      ["-lc", `kill $(lsof -t -iTCP:${port} -sTCP:LISTEN) 2>/dev/null || true`],
      { timeout: 5000 }
    );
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
  vscode.window.showWarningMessage(
    `GitCat: 关闭超时，可手动执行 kill $(lsof -t -iTCP:${port} -sTCP:LISTEN)`
  );
  log("stop: timeout");
  if (refreshStatusBtns) await refreshStatusBtns();
}

async function openGitCat() {
  log("gitcat.open invoked");
  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: "GitCat",
      cancellable: false,
    },
    async (progress) => {
      await ensureServer(progress);
      progress.report({ message: "在编辑器内打开..." });
      await openInEditor();
    }
  );
  if (refreshStatusBtns) await refreshStatusBtns();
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
      progress.report({ message: `正在全局安装 ${PKG}...` });
      log(`install global via ${npm}`);
      await run(npm, ["install", "-g", PKG], {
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
        description: running ? "服务已在运行" : "未启动，将自动启动（无 CLI 时用 npx）",
        action: "open",
      },
      {
        label: "$(debug-stop) 关闭服务",
        description: running ? `端口 ${port}` : "当前未运行",
        action: "close",
      },
      {
        label: "$(cloud-download) 全局安装 CLI",
        description: hasBin ? "已检测到 gitcat，可重新安装/升级" : "安装后启动更快，不必每次 npx",
        action: "install",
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
  else await installCliGlobally();
}

function createStatusButtons(context) {
  // Left：priority 越大越靠左 → open 更高，视觉上是「gitcat ✕」。
  openBtn = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    1
  );
  openBtn.text = "$(github-alt) gitcat";
  openBtn.command = "gitcat.open";
  openBtn.name = "GitCat Open";
  openBtn.show();

  closeBtn = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    0
  );
  closeBtn.text = "$(close)";
  closeBtn.color = COLOR_CLOSE;
  closeBtn.tooltip = "关闭 GitCat 服务";
  closeBtn.command = "gitcat.close";
  closeBtn.name = "GitCat Close";

  refreshStatusBtns = async () => {
    const port = getPort();
    const running = await isPortOpen(port);
    if (running) {
      openBtn.color = COLOR_RUNNING;
      openBtn.tooltip = `打开 GitCat（已运行 · ${getUrl()}）`;
      closeBtn.tooltip = `关闭 GitCat 服务（端口 ${port}）`;
      closeBtn.show();
    } else {
      openBtn.color = undefined;
      openBtn.tooltip = "启动并打开 GitCat（无 CLI 时自动 npx）";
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
  log(`extension activated; gitcat=${resolveGitcat() || "missing"}`);
  const wrap = (fn) => async () => {
    try {
      await fn();
    } catch (e) {
      log(`error: ${e && e.message ? e.message : e}`);
      const msg = e && e.message ? e.message : String(e);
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
            `GitCat: ${e2 && e2.message ? e2.message : String(e2)}`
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
