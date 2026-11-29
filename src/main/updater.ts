import { app, BrowserWindow, ipcMain } from 'electron';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const RELEASE_API = 'https://api.github.com/repos/OPuder/OpenFront-Replay-Coach/releases/latest';
const MAX_UPDATE_BYTES = 400 * 1024 * 1024;
type ReleaseAsset = { name: string; browser_download_url: string; size: number; digest?: string | null };
type Release = { tag_name: string; html_url: string; assets: ReleaseAsset[] };
type AutoUpdateAttempt = { targetVersion: string; installedVersion: string; attemptedAt: string };
const autoUpdateAttemptPath = () => path.join(app.getPath('userData'), 'auto-update-attempt.json');
async function readAutoUpdateAttempt(): Promise<AutoUpdateAttempt | null> {
  try { return JSON.parse(await fs.readFile(autoUpdateAttemptPath(), 'utf8')) as AutoUpdateAttempt; }
  catch { return null; }
}
async function writeAutoUpdateAttempt(targetVersion: string): Promise<void> {
  await fs.mkdir(app.getPath('userData'), { recursive: true });
  await fs.writeFile(autoUpdateAttemptPath(), JSON.stringify({ targetVersion, installedVersion: app.getVersion(), attemptedAt: new Date().toISOString() } satisfies AutoUpdateAttempt), 'utf8');
}
async function clearAutoUpdateAttempt(): Promise<void> {
  await fs.rm(autoUpdateAttemptPath(), { force: true }).catch(() => undefined);
}

function compareVersions(left: string, right: string): number {
  const parse = (value: string) => value.replace(/^v/i, '').split('.').slice(0, 3).map(part => Number.parseInt(part, 10) || 0);
  const a = parse(left); const b = parse(right);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  return 0;
}
function reportProgress(phase: string, percent: number) {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send('updates:progress', { phase, percent });
  }
}
async function getLatestRelease(): Promise<Release> {
  const response = await fetch(RELEASE_API, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'OpenFront-Replay-Coach/' + app.getVersion() },
    cache: 'no-store', signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error('GitHub Update-Server antwortet mit HTTP ' + response.status + '.');
  const release = await response.json() as Release;
  if (!release.tag_name || !Array.isArray(release.assets)) throw new Error('Die GitHub-Release-Antwort ist unvollständig.');
  return release;
}
function chooseWindowsAsset(release: Release, portable: boolean): ReleaseAsset {
  const asset = portable
    ? release.assets.find(item => /-win\.zip$/i.test(item.name))
    : release.assets.find(item => /(?:\.Setup\.| Setup )[\d.]+\.exe$/i.test(item.name));
  if (!asset) throw new Error(portable ? 'Für diese Version wurde kein Windows-Portable-Paket veröffentlicht.' : 'Für diese Version wurde kein Windows-Installer veröffentlicht.');
  if (!asset.digest?.startsWith('sha256:')) throw new Error('Das Release enthält keine SHA-256-Prüfsumme. Das Update wird aus Sicherheitsgründen nicht installiert.');
  if (!Number.isFinite(asset.size) || asset.size < 1 || asset.size > MAX_UPDATE_BYTES) throw new Error('Die Update-Datei hat eine ungültige oder nicht unterstützte Größe.');
  return asset;
}
async function downloadVerifiedAsset(asset: ReleaseAsset): Promise<string> {
  reportProgress('Update wird heruntergeladen', 5);
  const response = await fetch(asset.browser_download_url, {
    headers: { 'User-Agent': 'OpenFront-Replay-Coach/' + app.getVersion() },
    signal: AbortSignal.timeout(180000),
  });
  if (!response.ok) throw new Error('Download fehlgeschlagen (HTTP ' + response.status + ').');
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length !== asset.size) throw new Error('Download unvollständig: ' + bytes.length + ' statt ' + asset.size + ' Bytes.');
  reportProgress('Prüfsumme wird überprüft', 85);
  const actual = createHash('sha256').update(bytes).digest('hex');
  const expected = asset.digest!.slice(7).toLowerCase();
  if (actual !== expected) throw new Error('Die SHA-256-Prüfsumme stimmt nicht. Das Update wurde verworfen.');
  const updateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'openfront-replay-coach-update-'));
  const destination = path.join(updateDir, asset.name);
  await fs.writeFile(destination, bytes, { flag: 'wx' });
  reportProgress('Update ist geprüft und bereit', 100);
  return destination;
}
function quotePowerShell(value: string): string {
  return "'" + value.replace(/'/g, "''") + "'";
}
async function isPortableInstall(executable: string): Promise<boolean> {
  if (process.env.PORTABLE_EXECUTABLE_DIR) return true;
  try {
    await fs.access(path.join(path.dirname(executable), 'Uninstall OpenFront Replay Coach.exe'));
    return false;
  } catch { /* ZIP-extracted edition has no NSIS uninstaller. */ }
  // The ZIP edition has no NSIS uninstaller, regardless of where the user
  // extracted it (including Program Files). Never infer edition from location.
  return true;
}
async function scheduleWindowsInstall(downloadPath: string, portable: boolean): Promise<void> {
  const executable = app.getPath('exe');
  const processId = process.pid;
  const targetDirectory = process.env.PORTABLE_EXECUTABLE_DIR || path.dirname(executable);
  const scriptPath = path.join(os.tmpdir(), 'openfront-replay-coach-update-' + processId + '.ps1');
  const logPath = path.join(app.getPath('userData'), 'update-install.log');
  // Create the diagnostic log in the app process before handing off to PowerShell.
  // This ensures a log exists even if the detached helper never starts.
  await fs.mkdir(path.dirname(logPath), { recursive: true });
  await fs.writeFile(logPath, [
    '[' + new Date().toISOString() + '] Update helper wird vorbereitet.',
    'Edition: ' + (portable ? 'Portable' : 'Installer'),
    'Executable: ' + executable,
    'Target directory: ' + targetDirectory,
    'Download: ' + downloadPath,
    'PowerShell script: ' + scriptPath,
    'Parent PID: ' + processId,
    ''
  ].join('\\n'), 'utf8');
  const common = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Content -LiteralPath $Log -Value ('[' + (Get-Date -Format o) + '] PowerShell helper gestartet.')",
    '$ProcessIdToWait = ' + processId,
    '$Executable = ' + quotePowerShell(executable),
    '$Download = ' + quotePowerShell(downloadPath),
    '$Log = ' + quotePowerShell(logPath),
    'try { Wait-Process -Id $ProcessIdToWait -ErrorAction SilentlyContinue } catch {}',
    'Start-Sleep -Milliseconds 900'
  ].join('\n');
  const portableScript = [
    common,
    '$Target = ' + quotePowerShell(targetDirectory),
    "$ArchivePath = Join-Path (Join-Path $Target 'resources') 'app.asar'",
    "  $BeforeArchiveHash = if (Test-Path -LiteralPath $ArchivePath) { (Get-FileHash -LiteralPath $ArchivePath -Algorithm SHA256).Hash } else { $null }",
    "$Stage = Join-Path $env:TEMP ('ofrc-stage-' + [guid]::NewGuid().ToString('N'))",
    "$Backup = Join-Path $env:TEMP ('ofrc-backup-' + [guid]::NewGuid().ToString('N'))",
    '$UpdateStarted = $false',
    '$Restored = $false',
    '$Installed = $false',
    'New-Item -ItemType Directory -Path $Stage -Force | Out-Null',
    'New-Item -ItemType Directory -Path $Backup -Force | Out-Null',
    'try {',
    "  Expand-Archive -LiteralPath $Download -DestinationPath $Stage -Force",
    "  $NewExe = Get-ChildItem -LiteralPath $Stage -Filter 'OpenFront Replay Coach.exe' -File -Recurse | Select-Object -First 1",
    "  if (-not $NewExe) { throw 'Die Portable-ZIP enthält keine Programmdatei.' }",
    '  $Source = $NewExe.Directory.FullName',
    "  if (Test-Path -LiteralPath $Target) { Copy-Item -Path (Join-Path $Target '*') -Destination $Backup -Recurse -Force -ErrorAction SilentlyContinue }",
    "  $BackupArchive = Join-Path (Join-Path $Backup 'resources') 'app.asar'",
    "  if (-not $BeforeArchiveHash -or -not (Test-Path -LiteralPath $BackupArchive) -or (Get-FileHash -LiteralPath $BackupArchive -Algorithm SHA256).Hash -ne $BeforeArchiveHash) { throw 'Die Sicherung der Portable-Version konnte nicht verifiziert werden. Das Update wurde nicht gestartet.' }",
    '  $UpdateStarted = $true',
    "  Copy-Item -Path (Join-Path $Source '*') -Destination $Target -Recurse -Force",
    "  if (-not (Test-Path -LiteralPath $Executable)) { throw 'Die aktualisierte Programmdatei fehlt.' }",
    "  if (-not $BeforeArchiveHash -or -not (Test-Path -LiteralPath $ArchivePath)) { throw 'Die Portable-App enthält keine prüfbare resources/app.asar-Datei.' }",
    "  $AfterArchiveHash = (Get-FileHash -LiteralPath $ArchivePath -Algorithm SHA256).Hash",
    "  if ($AfterArchiveHash -eq $BeforeArchiveHash) { throw 'Die Portable-Dateien wurden nicht aktualisiert; die alte Programmversion bleibt erhalten.' }",
    '  Start-Process -FilePath $Executable',
    '  $Installed = $true',
    '} catch {',
    '  $_ | Out-String | Add-Content -LiteralPath $Log',
    '  if (-not $UpdateStarted) { $Restored = $true }',
    '  if ($UpdateStarted) {',
    '    try {',
    "      Copy-Item -Path (Join-Path $Backup '*') -Destination $Target -Recurse -Force",
    "      $RestoredHash = (Get-FileHash -LiteralPath $ArchivePath -Algorithm SHA256).Hash",
    '      if ($RestoredHash -ne $BeforeArchiveHash) { throw "Die wiederhergestellte Portable-Version stimmt nicht mit der Sicherung überein." }',
    '      $Restored = $true',
    '    } catch {',
    '      $_ | Out-String | Add-Content -LiteralPath $Log',
    "      Add-Content -LiteralPath $Log -Value ('WICHTIG: Die vorherige Portable-Version liegt als Sicherung unter ' + $Backup)",
    '    }',
    '  }',
    '  if ($Restored -and (Test-Path -LiteralPath $Executable)) { Start-Process -FilePath $Executable }',
    '  exit 1',
    '} finally {',
    '  Remove-Item -LiteralPath $Stage -Recurse -Force -ErrorAction SilentlyContinue',
    '  if (($Installed -or $Restored -or -not $UpdateStarted) -and (Test-Path -LiteralPath $Backup)) { Remove-Item -LiteralPath $Backup -Recurse -Force -ErrorAction SilentlyContinue }',
    '  Remove-Item -LiteralPath $Download -Force -ErrorAction SilentlyContinue',
    '}'
  ].join('\n');
  const installerScript = [
    common,
    '$InstallDirectory = Split-Path -Parent $Executable',
    "$Backup = Join-Path $env:TEMP ('ofrc-installer-backup-' + [guid]::NewGuid().ToString('N'))",
    '$BackupVerified = $false',
    '$ElevationAttempted = $false',
    '$Restored = $false',
    '$Installed = $false',
    'try {',
    '  $Installer = $Download',
    "  $AppArchive = Join-Path (Join-Path (Split-Path -Parent $Executable) 'resources') 'app.asar'",
    "  $BeforeArchiveHash = if (Test-Path -LiteralPath $AppArchive) { (Get-FileHash -LiteralPath $AppArchive -Algorithm SHA256).Hash } else { $null }",
    "  if (-not $BeforeArchiveHash) { throw 'Die installierte Anwendung enthält keine prüfbare app.asar-Datei. Das Update wurde nicht gestartet.' }",
    '  New-Item -ItemType Directory -Path $Backup -Force | Out-Null',
    "  Copy-Item -Path (Join-Path $InstallDirectory '*') -Destination $Backup -Recurse -Force",
    "  $BackupArchive = Join-Path (Join-Path $Backup 'resources') 'app.asar'",
    "  if (-not (Test-Path -LiteralPath $BackupArchive) -or (Get-FileHash -LiteralPath $BackupArchive -Algorithm SHA256).Hash -ne $BeforeArchiveHash) { throw 'Die Sicherung der installierten Version konnte nicht verifiziert werden. Das Update wurde nicht gestartet.' }",
    '  $BackupVerified = $true',
    "  Add-Content -LiteralPath $Log -Value ('[' + (Get-Date -Format o) + '] Verifizierte Sicherung erstellt: ' + $Backup)",
    "  Add-Content -LiteralPath $Log -Value ('[' + (Get-Date -Format o) + '] Starte Installer: ' + $Installer)",
    "  $Exit = Start-Process -FilePath $Installer -ArgumentList '/S' -Wait -PassThru",
    "  if ($Exit.ExitCode -ne 0) {",
    "    Add-Content -LiteralPath $Log -Value ('[' + (Get-Date -Format o) + '] Installer ohne Elevation beendet: ' + $Exit.ExitCode + '; versuche mit Administratorrechten.')",
    "    $ElevationAttempted = $true",
    "    $Exit = Start-Process -FilePath $Installer -ArgumentList '/S' -Verb RunAs -Wait -PassThru",
    '  }',
    "  if ($Exit.ExitCode -ne 0) { throw ('Der Windows-Installer wurde mit Exitcode ' + $Exit.ExitCode + ' beendet.') }",
    '  Start-Sleep -Seconds 2',
    "  if (-not (Test-Path -LiteralPath $Executable)) { throw 'Die aktualisierte Anwendung wurde am bisherigen Installationsort nicht gefunden.' }",
    "  if (-not $BeforeArchiveHash -or -not (Test-Path -LiteralPath $AppArchive)) { throw 'Die installierte Anwendung enthält keine prüfbare resources/app.asar-Datei.' }",
    "  $AfterArchiveHash = (Get-FileHash -LiteralPath $AppArchive -Algorithm SHA256).Hash",
    "  if ($AfterArchiveHash -eq $BeforeArchiveHash -and -not $ElevationAttempted) {",
    "    Add-Content -LiteralPath $Log -Value ('[' + (Get-Date -Format o) + '] Installer hat keine Dateien geändert; wiederhole den Installationsversuch mit Administratorrechten.')",
    "    $ElevationAttempted = $true",
    "    $Exit = Start-Process -FilePath $Installer -ArgumentList '/S' -Verb RunAs -Wait -PassThru",
    "    if ($Exit.ExitCode -ne 0) { throw ('Der erhöhte Windows-Installer wurde mit Exitcode ' + $Exit.ExitCode + ' beendet.') }",
    "    Start-Sleep -Seconds 2",
    "    $AfterArchiveHash = (Get-FileHash -LiteralPath $AppArchive -Algorithm SHA256).Hash",
    "  }",
    "  if ($AfterArchiveHash -eq $BeforeArchiveHash) { throw 'Der Installer meldete Erfolg, aber die Programmdateien wurden auch nach dem erhöhten Wiederholungsversuch nicht ersetzt.' }",
    "  Add-Content -LiteralPath $Log -Value ('[' + (Get-Date -Format o) + '] Programmdateien geändert und verifiziert; starte Anwendung.')",
    '  Start-Process -FilePath $Executable',
    '  $Installed = $true',
    '} catch {',
    '  $_ | Out-String | Add-Content -LiteralPath $Log',
    '  if (-not $BackupVerified) { $Restored = $true }',
    '  if ($BackupVerified) {',
    '    try {',
    "      Copy-Item -Path (Join-Path $Backup '*') -Destination $InstallDirectory -Recurse -Force",
    "      $RestoredHash = (Get-FileHash -LiteralPath $AppArchive -Algorithm SHA256).Hash",
    '      if ($RestoredHash -ne $BeforeArchiveHash) { throw "Die wiederhergestellte Version stimmt nicht mit der Sicherung überein." }',
    '      $Restored = $true',
    '    } catch {',
    '      $_ | Out-String | Add-Content -LiteralPath $Log',
    "      Add-Content -LiteralPath $Log -Value ('WICHTIG: Die vorherige Version liegt als Sicherung unter ' + $Backup)",
    '    }',
    '  }',
    "  Add-Content -LiteralPath $Log -Value ('[' + (Get-Date -Format o) + '] Update fehlgeschlagen; installierte Anwendung wird wieder gestartet.')",
    '  if ($Restored -and (Test-Path -LiteralPath $Executable)) { Start-Process -FilePath $Executable }',
    '  exit 1',
    '} finally {',
    '  if (($Installed -or $Restored -or -not $BackupVerified) -and (Test-Path -LiteralPath $Backup)) { Remove-Item -LiteralPath $Backup -Recurse -Force -ErrorAction SilentlyContinue }',
    '  Remove-Item -LiteralPath $Download -Force -ErrorAction SilentlyContinue',
    '}'
  ].join('\n');
  await fs.writeFile(scriptPath, portable ? portableScript : installerScript, { encoding: 'utf8', flag: 'wx' });
  const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
    detached: true, stdio: 'ignore', windowsHide: true,
  });
  // Do not quit until Windows confirms that the detached helper process exists.
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', () => {
      fs.appendFile(logPath, '[' + new Date().toISOString() + '] PowerShell-Prozess gestartet.\\n').catch(() => undefined);
      resolve();
    });
    child.once('error', error => {
      fs.appendFile(logPath, '[' + new Date().toISOString() + '] PowerShell konnte nicht gestartet werden: ' + String(error) + '\\n').catch(() => undefined);
      reject(error);
    });
  });
  child.unref();
  // Return the IPC handoff before shutting down. The detached helper waits
  // for this process and performs the update after it exits.
}
let activeWindowsUpdate: Promise<{ scheduled: boolean; version: string }> | null = null;
async function installLatestWindowsUpdate(): Promise<{ scheduled: boolean; version: string }> {
  if (activeWindowsUpdate) return activeWindowsUpdate;
  if (process.platform !== 'win32' || !app.isPackaged) throw new Error('Automatische Installation ist nur in der installierten oder portablen Windows-App verfügbar.');
  activeWindowsUpdate = (async () => {
    const release = await getLatestRelease();
    const version = release.tag_name.replace(/^v/i, '');
    if (compareVersions(version, app.getVersion()) <= 0) throw new Error('Du verwendest bereits die aktuelle Version.');
    const portable = await isPortableInstall(app.getPath('exe'));
    const asset = chooseWindowsAsset(release, portable);
    const downloadPath = await downloadVerifiedAsset(asset);
    // A user-triggered retry is explicit; clear the old guard, then persist this attempt
    // so a failed detached installer cannot trigger an automatic restart loop.
    await clearAutoUpdateAttempt();
    await writeAutoUpdateAttempt(version);
    try {
      await scheduleWindowsInstall(downloadPath, portable);
    } catch (error) {
      await clearAutoUpdateAttempt();
      throw error;
    }
    return { scheduled: true, version };
  })();
  try { return await activeWindowsUpdate; }
  finally { activeWindowsUpdate = null; }
}
export async function getWindowsUpdateStatus(): Promise<{ failed: boolean; message: string } | null> {
  if (process.platform !== 'win32' || !app.isPackaged) return null;
  const attempt = await readAutoUpdateAttempt();
  if (!attempt) return null;
  if (attempt.installedVersion !== app.getVersion()) {
    await clearAutoUpdateAttempt();
    return null;
  }
  return {
    failed: true,
    message: 'Das Update auf Version ' + attempt.targetVersion + ' konnte nicht abgeschlossen werden. Deine bisherige Version ' + app.getVersion() + ' bleibt erhalten. Du kannst das Update jetzt erneut versuchen.'
  };
}
export function registerUpdaterIpc(): void {
  ipcMain.handle('updates:install', async () => {
    const result = await installLatestWindowsUpdate();
    if (result.scheduled) setTimeout(() => app.quit(), 1500);
    return result;
  });
  ipcMain.handle('updates:status', async () => getWindowsUpdateStatus());
}
export async function autoUpdateOnStartup(): Promise<boolean> {
  if (process.platform !== 'win32' || !app.isPackaged) return false;
  try {
    const release = await getLatestRelease();
    const version = release.tag_name.replace(/^v/i, '');
    if (compareVersions(version, app.getVersion()) <= 0) {
      await clearAutoUpdateAttempt();
      return false;
    }
    const previousAttempt = await readAutoUpdateAttempt();
    if (previousAttempt?.targetVersion === version && previousAttempt.installedVersion === app.getVersion()) {
      console.error('[ReplayCoach] Automatisches Update ' + version + ' wurde bereits versucht, aber die installierte Version ist unverändert. Wiederholter Neustart wird verhindert; bitte Update manuell erneut starten.', previousAttempt.attemptedAt);
      return false;
    }
    // Startup checks must never close the app unexpectedly. Installation is
    // initiated only from the Update Center after an explicit user action.
    console.info('[ReplayCoach] Update ' + version + ' ist verfügbar; Installation wartet auf Bestätigung im Update Center.');
    return false;
  } catch (error) {
    console.warn('[ReplayCoach] Automatisches Update übersprungen; Programm startet mit der installierten Version:', error);
    return false;
  }
}
