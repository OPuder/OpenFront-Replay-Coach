import { spawn, execFileSync } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const executable = path.resolve("release/win-unpacked/OpenFront Replay Coach.exe");
const port = 9222;
if (!fs.existsSync(executable)) {
  throw new Error("Packaged Windows executable is missing: " + executable);
}
const licenseResource = path.resolve("release/win-unpacked/resources/licenses/OpenFrontIO-AGPL-3.0.txt");
if (!fs.existsSync(licenseResource)) {
  throw new Error("Packaged Windows app is missing the upstream OpenFront AGPL license resource: " + licenseResource);
}
const licenseText = fs.readFileSync(licenseResource, "utf8");
if (!licenseText.includes("GNU AFFERO GENERAL PUBLIC LICENSE") ||
    !licenseText.includes("ADDITIONAL TERMS (AGPL v3 Section 7)") ||
    !licenseText.includes("Copyright Preservation Requirement")) {
  throw new Error("Packaged OpenFront license resource is incomplete or does not match the upstream license notice.");
}
console.log("WINDOWS_LICENSE_RESOURCE_OK", JSON.stringify({ bytes: fs.statSync(licenseResource).size }));
const child = spawn(executable, [
  "--no-sandbox",
  "--disable-gpu",
  "--remote-debugging-port=" + port,
  "--remote-allow-origins=*",
], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });

const childOutput = [];
child.stdout?.on("data", chunk => childOutput.push(String(chunk)));
child.stderr?.on("data", chunk => childOutput.push(String(chunk)));
child.on("error", error => childOutput.push("spawn error: " + String(error)));
let socket;
const diagnostics = [];
try {
  let page;
  const connectDeadline = Date.now() + 45000;
  while (Date.now() < connectDeadline) {
    if (child.exitCode !== null) {
      throw new Error("App-Prozess wurde vor dem Renderer-Start beendet: " + child.exitCode);
    }
    try {
      const response = await fetch("http://127.0.0.1:" + port + "/json");
      const targets = await response.json();
      page = targets.find(target => target.type === "page" && target.webSocketDebuggerUrl);
      if (page) break;
    } catch {
      // Chromium is still starting.
    }
    await delay(500);
  }
  if (!page) throw new Error("Kein Chromium-Renderer innerhalb von 45 Sekunden erreichbar.");

  socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("CDP-Verbindung zeitüberschritten.")), 15000);
    socket.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
    socket.addEventListener("error", () => { clearTimeout(timer); reject(new Error("CDP-Verbindung fehlgeschlagen.")); }, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  socket.addEventListener("message", event => {
    try {
      const message = JSON.parse(event.data);
      if (message.id && pending.has(message.id)) {
        const { resolve, reject } = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result);
        return;
      }
      if (message.method === "Runtime.exceptionThrown") {
        diagnostics.push(message.params?.exceptionDetails?.text ?? "Renderer exception");
      } else if (message.method === "Runtime.consoleAPICalled" && message.params?.type === "error") {
        const values = message.params.args?.map(arg => arg.value ?? arg.description ?? "").filter(Boolean);
        diagnostics.push("console.error: " + values.join(" "));
      } else if (message.method === "Log.entryAdded" && message.params?.entry?.level === "error") {
        diagnostics.push("browser error: " + message.params.entry.text);
      }
    } catch (error) {
      diagnostics.push("CDP message could not be parsed: " + String(error));
    }
  });

  const command = (method, params = {}, timeoutMs = 15000) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error("CDP command timed out: " + method));
      }
    }, timeoutMs);
    pending.set(id, {
      resolve: value => { clearTimeout(timer); resolve(value); },
      reject: error => { clearTimeout(timer); reject(error); },
    });
    socket.send(JSON.stringify({ id, method, params }));
  });

  // Electron can expose its DevTools socket before the renderer is responsive.
  // On loaded Windows runners the first CDP enable command can take >15s; retry
  // transient timeouts rather than treating a slow startup as a broken app.
  const enableDomain = async (method, attempts = 3) => {
    let lastError;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        await command(method, {}, 45000);
        return;
      } catch (error) {
        lastError = error;
        if (attempt < attempts) await delay(1500 * attempt);
      }
    }
    throw new Error(method + " failed after " + attempts + " attempts: " + String(lastError));
  };

  await enableDomain("Runtime.enable");
  await enableDomain("Page.enable");
  await enableDomain("Log.enable").catch(() => null);

  let state = null;
  let lastEvaluationError = null;
  const renderDeadline = Date.now() + 60000;
  while (Date.now() < renderDeadline) {
    if (child.exitCode !== null) {
      throw new Error("App-Prozess wurde während des Renderer-Starts beendet: " + child.exitCode);
    }
    try {
      const result = await command(
        "Runtime.evaluate",
        {
          expression: "({title:document.title,readyState:document.readyState,rootChildren:document.querySelector('#root')?.childElementCount ?? 0,href:location.href})",
          returnByValue: true,
          awaitPromise: true,
        },
        15000,
      );
      state = result?.result?.value ?? null;
      lastEvaluationError = null;
      if (state?.rootChildren > 0 && state.readyState === "complete") break;
    } catch (error) {
      lastEvaluationError = error instanceof Error ? error.message : String(error);
    }
    await delay(750);
  }

  if (!state || state.rootChildren < 1) {
    throw new Error(
      "Renderer blieb leer. Letzter Zustand: " + JSON.stringify(state) +
      ". Letzter CDP-Fehler: " + (lastEvaluationError ?? "keiner") +
      ". Renderer-Diagnose: " + diagnostics.slice(-10).join(" | "),
    );
  }
  if (!/OpenFront Replay Coach/i.test(state.title)) {
    throw new Error("Unerwarteter Fenstertitel: " + state.title);
  }
  const idleSoakMs = 5 * 60 * 1000;
  const idleDeadline = Date.now() + idleSoakMs;
  let idleState = state;
  while (Date.now() < idleDeadline) {
    await delay(Math.min(30000, idleDeadline - Date.now()));
    if (child.exitCode !== null) {
      throw new Error("App-Prozess wurde während des fünfminütigen Idle-Tests beendet: " + child.exitCode +
        ". Renderer-Diagnose: " + diagnostics.slice(-20).join(" | "));
    }
    let result;
    try {
      result = await command(
        "Runtime.evaluate",
        {
          expression: "({title:document.title,readyState:document.readyState,rootChildren:document.querySelector('#root')?.childElementCount ?? 0})",
          returnByValue: true,
          awaitPromise: true,
        },
        30000,
      );
    } catch (error) {
      throw new Error("Renderer wurde während des Idle-Tests unerreichbar: " +
        (error instanceof Error ? error.message : String(error)) +
        ". Renderer-Diagnose: " + diagnostics.slice(-20).join(" | "));
    }
    idleState = result?.result?.value ?? null;
    if (!idleState || idleState.rootChildren < 1 || idleState.readyState !== "complete") {
      throw new Error("Renderer blieb während des Idle-Tests nicht erreichbar: " + JSON.stringify(idleState));
    }
  }
  console.log("WINDOWS_IDLE_SOAK_OK", JSON.stringify({ durationMs: idleSoakMs, state: idleState }));
  console.log("WINDOWS_SMOKE_TEST_OK", JSON.stringify(state));
} catch (error) {
  console.error("WINDOWS_SMOKE_TEST_FAILED", error instanceof Error ? error.stack : String(error));
  if (childOutput.length) console.error("WINDOWS_APP_OUTPUT", childOutput.join("").slice(-12000));
  throw error;
} finally {
  try { socket?.close(); } catch {}
  try {
    if (child.pid) execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } catch {}
}
