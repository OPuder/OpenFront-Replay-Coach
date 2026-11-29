import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

if (process.platform !== "win32") throw new Error("This regression test must run on Windows.");
const releases = [
  { version: "2.2.46", url: "https://github.com/OPuder/OpenFront-Replay-Coach/releases/download/v2.2.46/OpenFront.Replay.Coach.Setup.2.2.46.exe", sha256: "4530e9807054cd5d29a4898a4f692a2244ccecfe13618e2e267b09c271bf05d2" },
  { version: "2.2.52", url: "https://github.com/OPuder/OpenFront-Replay-Coach/releases/download/v2.2.52/OpenFront.Replay.Coach.Setup.2.2.52.exe", sha256: "2678bbc799e433b5db3a2b3b0ff4814aaf0ab39aeb81796ca942d3d0868a1b3c" },
];
const root = await mkdtemp(path.join(os.tmpdir(), "ofrc-windows-upgrade-"));
const installDir = path.join(root, "OpenFront Replay Coach");
if (!process.env.APPDATA) throw new Error("Windows APPDATA is not defined.");
// Electron app.getPath('userData') resolves to APPDATA + app.getName();
// app.getName() is the package's productName ("OpenFront Replay Coach").
const userData = path.join(process.env.APPDATA, "OpenFront Replay Coach");
const profileFile = path.join(userData, "player-history-OligenOle.json");
const localStorageMarker = path.join(userData, "Local Storage", "leveldb", "ofrc-upgrade-preservation-sentinel.txt");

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
async function sha256(file) {
  return createHash("sha256").update(await readFile(file)).digest("hex");
}
try {
  const oldInstaller = await downloadAndVerify(releases[0]);
  const newInstaller = await downloadAndVerify(releases[1]);
  install(oldInstaller, releases[0].version);

  const executable = path.join(installDir, "OpenFront Replay Coach.exe");
  const archive = path.join(installDir, "resources", "app.asar");
  await stat(executable);
  const oldArchiveHash = await sha256(archive);

  await mkdir(path.dirname(profileFile), { recursive: true });
  await mkdir(path.dirname(localStorageMarker), { recursive: true });
  await writeFile(profileFile, JSON.stringify({
    playerId: "OligenOle",
    games: [{ gameId: "upgrade-preservation-sentinel" }],
    complete: true,
  }), "utf8");
  await writeFile(localStorageMarker, "persisted-from-2.2.46", "utf8");

  install(newInstaller, releases[1].version);
  await stat(executable);
  const newArchiveHash = await sha256(archive);
  assert.notEqual(newArchiveHash, oldArchiveHash, "The 2.2.52 installer did not replace the installed 2.2.46 application bundle.");

  const profile = JSON.parse(await readFile(profileFile, "utf8"));
  assert.equal(profile.playerId, "OligenOle");
  assert.equal(profile.games[0].gameId, "upgrade-preservation-sentinel");
  assert.equal(await readFile(localStorageMarker, "utf8"), "persisted-from-2.2.46");

  console.log("WINDOWS_UPGRADE_AND_USERDATA_PRESERVATION_OK", JSON.stringify({
    from: releases[0].version,
    to: releases[1].version,
    installDirectory: installDir,
    userDataDirectory: userData,
    appArchiveChanged: true,
    playerHistoryFile: "preserved",
    localStorageDirectoryMarker: "preserved",
  }));
} finally {
  await rm(root, { recursive: true, force: true });
}
