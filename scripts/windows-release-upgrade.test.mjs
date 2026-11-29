import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { access, mkdtemp, readdir, rm, writeFile, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

if (process.platform !== "win32") throw new Error("This regression test must run on Windows.");
const releases = [
  { version: "2.2.46", url: "https://github.com/OPuder/OpenFront-Replay-Coach/releases/download/v2.2.46/OpenFront.Replay.Coach.Setup.2.2.46.exe", sha256: "4530e9807054cd5d29a4898a4f692a2244ccecfe13618e2e267b09c271bf05d2" },
  { version: "2.2.52", url: "https://github.com/OPuder/OpenFront-Replay-Coach/releases/download/v2.2.52/OpenFront.Replay.Coach.Setup.2.2.52.exe", sha256: "2678bbc799e433b5db3a2b3b0ff4814aaf0ab39aeb81796ca942d3d0868a1b3c" },
];
const root = await mkdtemp(path.join(os.tmpdir(), "ofrc-windows-upgrade-"));
const installDir = path.join(root, "OpenFront Replay Coach");
const appData = process.env.APPDATA;
if (!appData) throw new Error("Windows APPDATA is not defined.");
const port = 19372;
let appProcess = null;
let socket = null;

async function downloadAndVerify(release) {
  const response = await fetch(release.url, { signal: AbortSignal.timeout(180000) });
  if (!response.ok) throw new Error("Download " + release.version + " failed: HTTP " + response.status);
  const bytes = Buffer.from(await response.arrayBuffer());
  const actual = createHash("sha256").update(bytes).digest("hex");
  assert.equal(actual, release.sha256, "Installer SHA-256 mismatch for " + release.version);
  const file = path.join(root, "installer-" + release.version + ".exe");
  await writeFile(file, bytes, { flag: "wx" });
  console.log("VERIFIED_INSTALLER", release.version, bytes.length, actual);
  return file;
}
function install(installer, version) {
  const result = spawnSync(installer, ["/S", "/D=" + installDir], { encoding: "utf8", windowsHide: true, timeout: 180000 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("Silent installer " + version + " exited " + result.status + "\n" + result.stdout + "\n" + result.stderr);
  console.log("INSTALLER_EXIT_OK", version, result.status);
}
async function stopApp() {
  if (socket) {
    try { socket.send(JSON.stringify({ id: 9999, method: "Browser.close" })); } catch {}
    try { socket.close(); } catch {}
    socket = null;
  }
  if (appProcess?.pid && appProcess.exitCode === null) {
    await Promise.race([
      new Promise(resolve => appProcess.once("exit", resolve)),
      delay(7000),
    ]);
    if (appProcess.exitCode === null) {
      try { execFileSync("taskkill", ["/PID", String(appProcess.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
    }
  }
  appProcess = null;
  await delay(1000);
}
async function launchAndConnect(version) {
  const executable = path.join(installDir, "OpenFront Replay Coach.exe");
  appProcess = spawn(executable, ["--no-sandbox", "--disable-gpu", "--remote-debugging-port=" + port, "--remote-allow-origins=*"], { stdio: "ignore", windowsHide: true });
  let page;
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    if (appProcess.exitCode !== null) throw new Error(version + " app exited during startup: " + appProcess.exitCode);
    try {
      const response = await fetch("http://127.0.0.1:" + port + "/json");
      const targets = await response.json();
      page = targets.find(item => item.type === "page" && item.webSocketDebuggerUrl);
      if (page) break;
    } catch {}
    await delay(500);
  }
  if (!page) throw new Error(version + " renderer did not expose a DevTools page.");
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("DevTools connection timed out.")), 15000);
    socket.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
    socket.addEventListener("error", () => { clearTimeout(timer); reject(new Error("DevTools connection failed.")); }, { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  socket.addEventListener("message", event => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    const waiter = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message)); else waiter.resolve(message.result);
  });
  const command = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error("DevTools command timed out: " + method)); }, 45000);
    pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
    socket.send(JSON.stringify({ id, method, params }));
  });
  await command("Runtime.enable");
  const renderDeadline = Date.now() + 60000;
  let state = null;
  let evaluationErrors = [];
  while (Date.now() < renderDeadline) {
    try {
      const result = await command("Runtime.evaluate", { expression: "({title:document.title,ready:document.readyState,root:document.querySelector('#root')?.childElementCount||0})", returnByValue: true, awaitPromise: true });
      state = result?.result?.value;
      evaluationErrors = [];
      if (state?.ready === "complete" && state.root > 0) break;
    } catch (error) {
      evaluationErrors.push(error instanceof Error ? error.message : String(error));
      if (evaluationErrors.length >= 3) throw new Error(version + " renderer stayed unresponsive: " + evaluationErrors.join(" | "));
    }
    await delay(1500);
  }
  assert.ok(state?.root > 0 && state.ready === "complete", version + " renderer did not finish loading: " + JSON.stringify(state) + "; CDP errors: " + evaluationErrors.join(" | "));
  assert.match(state.title, /OpenFront Replay Coach/i);
  console.log("APP_RENDERER_READY", version, JSON.stringify(state));
  return command;
}
try {

  const oldInstaller = await downloadAndVerify(releases[0]);
  const newInstaller = await downloadAndVerify(releases[1]);
  install(oldInstaller, releases[0].version);
  let command = await launchAndConnect(releases[0].version);
  const seeded = await command("Runtime.evaluate", { expression: "localStorage.setItem('__ofrc_upgrade_regression__','persisted-from-2.2.46'); localStorage.getItem('__ofrc_upgrade_regression__')", returnByValue: true });
  assert.equal(seeded?.result?.value, "persisted-from-2.2.46", "Could not seed persistent renderer storage in 2.2.46.");
  await delay(2000);
  const appDataEntries = await readdir(appData, { withFileTypes: true });
  let actualUserData = null;
  for (const entry of appDataEntries.filter(item => item.isDirectory())) {
    const candidate = path.join(appData, entry.name);
    try {
      await access(path.join(candidate, "Local Storage", "leveldb", "CURRENT"));
      actualUserData = candidate;
      break;
    } catch {}
  }
  assert.ok(actualUserData, "Could not identify the real Electron userData directory under APPDATA.");
  const profileFile = path.join(actualUserData, "player-history-OligenOle.json");
  await writeFile(profileFile, JSON.stringify({ playerId: "OligenOle", games: [{ gameId: "upgrade-preservation-sentinel" }], complete: true }), "utf8");
  await stopApp();
  command = await launchAndConnect(releases[0].version);
  const oldRestart = await command("Runtime.evaluate", { expression: "localStorage.getItem('__ofrc_upgrade_regression__')", returnByValue: true });
  assert.equal(oldRestart?.result?.value, "persisted-from-2.2.46", "The 2.2.46 profile did not persist across a normal app restart; upgrade preservation cannot be evaluated.");
  await stopApp();
  install(newInstaller, releases[1].version);
  const preservedProfile = JSON.parse(await readFile(profileFile, "utf8"));
  assert.equal(preservedProfile.playerId, "OligenOle");
  assert.equal(preservedProfile.games[0].gameId, "upgrade-preservation-sentinel");
  command = await launchAndConnect(releases[1].version);
  const persisted = await command("Runtime.evaluate", { expression: "localStorage.getItem('__ofrc_upgrade_regression__')", returnByValue: true });
  assert.equal(persisted?.result?.value, "persisted-from-2.2.46", "Renderer localStorage was not preserved across the in-place installer upgrade.");
  console.log("WINDOWS_UPGRADE_AND_USERDATA_PRESERVATION_OK", JSON.stringify({ from: releases[0].version, to: releases[1].version, rendererLocalStorage: "preserved", profileCache: "preserved", userDataDirectory: actualUserData }));
} finally {
  await stopApp();
  await rm(root, { recursive: true, force: true });
}
