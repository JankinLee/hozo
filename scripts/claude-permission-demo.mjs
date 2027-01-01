#!/usr/bin/env node
/**
 * G3 real demo: actual Claude Code PermissionRequest -> Hozo daemon/Web UI -> human UI click -> source receipt.
 *
 * Requirements: Windows with Node.js 22+, installed deps, Claude Code CLI (default 2.1.283), Chrome/Edge,
 * and a running Magpie gateway at HOZO_DEMO_MAGPIE_URL (default http://127.0.0.1:3425) serving HOZO_DEMO_MODEL
 * (default deepseek/deepseek-flash). Uses the local Magpie agent gateway key (magpie-hozo by default), never a real upstream key.
 * All Hozo data, Claude config, Chrome profile and workdir are created in a temp directory and removed afterwards.
 * The demo Frame excludes the weekly asset-review sentinel (never boundary) so only the real Claude permission request is shown.
 * The script clicks the same Allow once button a user sees in the real Hozo Web UI; it does not call the resolution API.
 * Outputs screenshots + evidence.json to HOZO_DEMO_OUT (default: ./demo-output).
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
const root = process.cwd();
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const outDir = resolve(process.env.HOZO_DEMO_OUT || join(root, "demo-output"));
mkdirSync(outDir, { recursive: true });
const tmp = mkdtempSync(join(tmpdir(), "hozo-claude-demo-"));
const home = join(tmp, "home"); const attention = join(tmp, "attention"); const claudeDir = join(tmp, "claude-config"); const work = join(tmp, "work");
mkdirSync(home, { recursive: true }); mkdirSync(join(attention, "frames"), { recursive: true }); mkdirSync(claudeDir, { recursive: true }); mkdirSync(work, { recursive: true }); const claudeProjects = join(home, ".claude", "projects"); mkdirSync(claudeProjects, { recursive: true });
mkdirSync(join(home, "AppData", "Roaming"), { recursive: true }); mkdirSync(join(home, "AppData", "Local"), { recursive: true });
const magpieUrl = process.env.HOZO_DEMO_MAGPIE_URL || "http://127.0.0.1:3425";
const magpieKey = process.env.HOZO_DEMO_MAGPIE_KEY || "magpie-hozo";
const modelName = process.env.HOZO_DEMO_MODEL || "deepseek/deepseek-flash";
const hello = await (await fetch(magpieUrl + "/api/hello")).json();
if (!hello || hello.name !== "magpie") throw new Error("Magpie gateway is not reachable at " + magpieUrl);
const magpie = { provider: "deepseek", name: modelName, baseURL: magpieUrl + "/v1", apiKey: magpieKey };
writeFileSync(join(tmp, "hozo.config.json"), JSON.stringify({ model: magpie, attention: { judge: magpie, prepare: magpie } }, null, 2));
writeFileSync(join(attention, "sources.yaml"), "version: 1\nsources:\n  claude:\n    enabled: true\n    paths: [" + JSON.stringify(claudeProjects.replace(/\\/g, "/")) + "]\n");
const FRAME = ["# frame", "", "```yaml", "domain: work", "version: 1", "status: active", "todo: []", "never: [\"周复盘：资产审计\"]", "goal:", "  - { id: g1, text: \"Review a coding-agent permission request\", doneWhen: \"The user explicitly allows or rejects it\" }", "outOfScope: []", "windows:", "  - { id: w1, start: \"00:00\", end: \"23:59\", depth: deep, days: [all] }", "priorityRules: []", "budget: { deepPerDay: 50, glancePerDay: 50, interruptionsPerHour: 50 }", "```", ""].join(String.fromCharCode(10));
writeFileSync(join(attention, "frames", "work.md"), FRAME);
const env = { ...process.env, HOZO_HOME: home, HOZO_ATTENTION_DIR: attention, HOZO_CONFIG: join(tmp, "hozo.config.json"), HOZO_ENV_FILE: join(tmp, "absent.env"), CLAUDE_CONFIG_DIR: claudeDir, DSH_HOME: join(tmp, "dsh-home"), CODEX_HOME: join(tmp, "codex-home"), HOZO_UI_PORT: "0", HOZO_HOOK_PORT: "0" };
for (const key of ["HOZO_FRAME", "HOZO_LEDGER", "HOZO_POLICIES", "HOZO_DOMAIN", "HOZO_TEST_REAL_ENV", "HOZO_TEST_ISOLATED_ROOT", "DEEPSEEK_API_KEY"]) delete env[key];
let hozo; let chrome; let claude; let ws; let seq = 0; const pending = new Map(); let ui;
const evidence = { mode: "real Claude Code + Hozo daemon + Magpie model + Chrome UI click", startedAt: new Date().toISOString(), model: modelName, magpie: hello, screenshots: [] };
const readLedger = () => { const p = join(attention, "ledger.jsonl"); if (!existsSync(p)) return []; return readFileSync(p, "utf8").split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); };
const ledgerCounts = (events) => events.reduce((a, e) => { a[e.kind] = (a[e.kind] || 0) + 1; return a; }, {});
let shot; let send;
try {
  hozo = spawn(process.execPath, ["--import", "tsx", "src/attention/cli.ts", "start", "--no-open", "--port", "0", "--ui-port", "0"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  let hout = ""; let herr = ""; hozo.stdout.on("data", (d) => { hout += String(d); }); hozo.stderr.on("data", (d) => { herr += String(d); });
  for (let i = 0; i < 600; i += 1) { const m = /hozo:\s*(http:\/\/[^\s]+)/.exec(hout); if (m) { ui = m[1].replace(/\/$/, "") + "/"; break; } if (hozo.exitCode !== null) break; await delay(100); }
  if (!ui) throw new Error("Hozo UI did not start: exit=" + hozo.exitCode + " stderr=" + herr.slice(-500));
  const html = await (await fetch(ui)).text(); if (!/<meta name="hozo-token"/.test(html)) throw new Error("UI token meta missing");
  const status0 = await (await fetch(ui + "api/status")).json(); if (!status0.modelReadiness || status0.modelReadiness.ready !== true) throw new Error("Hozo is not ready: " + JSON.stringify(status0.modelReadiness)); evidence.hozoReadiness = { ready: true, judge: status0.modelReadiness.judge?.ready, prepare: status0.modelReadiness.prepare?.ready };
  const chromeCandidates = [process.env.HOZO_CHROME_EXE, "C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe", "/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].filter(Boolean);
  const chromeExe = chromeCandidates.find((p) => existsSync(p)); if (!chromeExe) throw new Error("Chrome executable not found");
  chrome = spawn(chromeExe, ["--headless=new", "--disable-gpu", "--no-sandbox", "--disable-dev-shm-usage", "--remote-debugging-port=0", "--user-data-dir=" + join(tmp, "chrome-profile"), "--no-first-run", "--no-default-browser-check", "--window-size=1280,900", "--force-device-scale-factor=1", "about:blank"], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  let chromeErr = "";
  const wsUrl = await new Promise((resolveWs, rejectWs) => { const timer = setTimeout(() => rejectWs(new Error("Chrome DevTools timeout: " + chromeErr.slice(0, 300))), 15000); chrome.stderr.on("data", (d) => { chromeErr += String(d); const m = chromeErr.match(/DevTools listening on (ws:\/\/\S+)/); if (m) { clearTimeout(timer); resolveWs(m[1]); } }); chrome.once("exit", (code) => { clearTimeout(timer); rejectWs(new Error("Chrome exited " + code + ": " + chromeErr.slice(0, 300))); }); });
  ws = new WebSocket(wsUrl); await new Promise((resolveOpen, rejectOpen) => { ws.addEventListener("open", () => resolveOpen(), { once: true }); ws.addEventListener("error", () => rejectOpen(new Error("CDP websocket error")), { once: true }); });
  ws.addEventListener("message", (event) => { let msg; try { msg = JSON.parse(String(event.data)); } catch { return; } if (msg.id && pending.has(msg.id)) { const p = pending.get(msg.id); pending.delete(msg.id); if (msg.error) p.reject(new Error(JSON.stringify(msg.error))); else p.resolve(msg.result); } });
  send = (method, params = {}, sessionId) => new Promise((resolveSend, rejectSend) => { const id = ++seq; pending.set(id, { resolve: resolveSend, reject: rejectSend }); ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); });
  const target = await send("Target.createTarget", { url: "about:blank" }); const attached = await send("Target.attachToTarget", { targetId: target.targetId, flatten: true }); const sessionId = attached.sessionId;
  await send("Runtime.enable", {}, sessionId); await send("Page.enable", {}, sessionId); await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId); await send("Page.navigate", { url: ui }, sessionId);
  const ev = async (expression) => { const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId); if (r.exceptionDetails) throw new Error("DOM eval failed: " + JSON.stringify(r.exceptionDetails).slice(0, 400)); return r.result ? r.result.value : undefined; };
  shot = async (name) => { const res = await send("Page.captureScreenshot", { format: "png", fromSurface: true }, sessionId); writeFileSync(join(outDir, name), Buffer.from(res.data, "base64")); evidence.screenshots.push(name); };
  const waitDom = async (expression, label, timeoutMarch = 60000) => { const deadline = Date.now() + timeoutMarch; while (Date.now() < deadline) { if (await ev(expression)) return; await delay(200); } throw new Error("timeout waiting for DOM: " + label); };
  await waitDom('window.__hozoLoadBusy === false && !!document.getElementById("todayList")', "initial UI load");
  await delay(1200); await shot("00-start.png");
  const claudeExe = process.env.CLAUDE_EXE || join(process.env.APPDATA || "", "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"); if (!existsSync(claudeExe)) throw new Error("Claude CLI executable not found: " + claudeExe);
  const cenv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT, TEMP: process.env.TEMP, TMP: process.env.TMP, NUMBER_OF_PROCESSORS: process.env.NUMBER_OF_PROCESSORS, USERPROFILE: home, HOME: home, APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"), CLAUDE_CONFIG_DIR: claudeDir, ANTHROPIC_BASE_URL: magpieUrl, ANTHROPIC_API_KEY: magpieKey, ANTHROPIC_MODEL: modelName, DISABLE_TELEMETRY: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_DISABLE_UPDATE_CHECK: "1", NO_COLOR: "1" };
  const prompt = "Call the Bash tool exactly once to run `mkdir HOZO_DEMO_DIR && echo HOZO_DEMO_OK`, then reply with the command output only.";
  evidence.demoCommand = "mkdir HOZO_DEMO_DIR && echo HOZO_DEMO_OK";
  const cargs = ["-p", prompt, "--model", modelName, "--permission-mode", "manual", "--permission-prompts", "none", "--setting-sources", "user", "--output-format", "stream-json", "--verbose", "--no-session-persistence"];
  const startedAt = Date.now(); claude = spawn(claudeExe, cargs, { cwd: work, env: cenv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let cout = ""; let cerr = ""; claude.stdout.on("data", (d) => { cout += String(d); }); claude.stderr.on("data", (d) => { cerr += String(d); });
  let item; const requestDeadline = Date.now() + 90000; while (Date.now() < requestDeadline) { const inbox = await (await fetch(ui + "api/inbox")).json(); item = (inbox.items || []).find((x) => x && x.pendingAction && x.pendingAction.capability === "claude.permission"); if (item) break; if (claude.exitCode !== null) break; await delay(400); }
  if (!item) throw new Error("Claude did not create a pending Hozo permission request (exit=" + claude.exitCode + "): " + cout.slice(-1200) + " " + cerr.slice(-500));
  evidence.request = { id: item.id, source: item.source, class: item.class, priority: item.priority, summary: item.request && item.request.summary, allocation: item.allocation && { form: item.allocation.form, visibility: item.allocation.visibility, reason: item.allocation.reason }, capability: item.pendingAction.capability, options: item.pendingAction.options };
  evidence.request.preparedContent = item.prepared && item.prepared.content || null; evidence.request.judge = item.distinction && item.distinction.judge || null;
  const allowOption = (item.pendingAction.options || []).find((o) => o.verb === "allow_once"); if (!allowOption) throw new Error("allow_once option missing");
  const allowLabel = allowOption.label;
  await waitDom('Array.from(document.querySelectorAll("#todayList button")).some(function (b) { return (b.textContent || "").trim() === ' + JSON.stringify(allowLabel) + '; })', "Hozo allow button", 60000);
  await delay(500); await shot("01-blocked.png");
  await ev("window.scrollTo(0, 300); true"); await delay(300); await shot("01b-blocked-details.png"); await ev("window.scrollTo(0, 0); true"); await delay(200);
  evidence.pendingDomText = await ev('document.getElementById("todayList").innerText.slice(0, 4000)');
  const clicked = await ev('(function () { var buttons = Array.from(document.querySelectorAll("#todayList button")); var b = buttons.find(function (x) { return (x.textContent || "").trim() === ' + JSON.stringify(allowLabel) + '; }); if (!b) return false; b.click(); return true; })()');
  if (!clicked) throw new Error("Allow button could not be clicked");
  evidence.decision = { verb: "allow_once", label: allowLabel, action: "clicked in real Hozo Web UI (Chrome)" };
  await delay(900); await shot("02-decision.png");
  const resolutionDeadline = Date.now() + 45000; let matchedResolutions = []; while (Date.now() < resolutionDeadline) { const events = readLedger(); matchedResolutions = events.filter((e) => e.kind === "resolution" && e.resolution && e.resolution.requestId === item.id).map((e) => e.resolution); if (matchedResolutions.some((r) => r.status === "succeeded" || r.status === "timeout" || r.status === "failed" || r.status === "cancelled")) break; await delay(250); }
  const exitDeadline = Date.now() + 90000; while (claude.exitCode === null && Date.now() < exitDeadline) await delay(250);
  if (claude.exitCode === null) throw new Error("Claude did not exit after the decision");
  await delay(1800); await shot("03-source-continued.png");
  const parsed = cout.split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); const resultEvent = [...parsed].reverse().find((e) => e.type === "result");
  const versionRun = spawnSync(claudeExe, ["--version"], { encoding: "utf8", env: cenv });
  const finalEvents = readLedger(); const finalResolutions = finalEvents.filter((e) => e.kind === "resolution" && e.resolution && e.resolution.requestId === item.id).map((e) => e.resolution);
  evidence.claude = { version: (versionRun.stdout || "").trim(), exitCode: claude.exitCode, durationMs: Date.now() - startedAt, result: resultEvent ? resultEvent.result : null, subtype: resultEvent ? resultEvent.subtype : null, permissionDenials: resultEvent ? resultEvent.permission_denials : null };
  evidence.resolutions = finalResolutions.map((r) => ({ status: r.status, verb: r.verb, by: r.by, capability: r.capability, receiptSource: r.receipt && r.receipt.source, receiptOutcome: r.receipt && r.receipt.outcome, error: r.error }));
  evidence.ledgerCounts = ledgerCounts(finalEvents); evidence.finishedAt = new Date().toISOString();
  writeFileSync(join(outDir, "evidence.json"), JSON.stringify(evidence, null, 2) + String.fromCharCode(10));
  const succeeded = finalResolutions.some((r) => r.status === "succeeded" && r.receipt && r.receipt.source === "claude");
  if (claude.exitCode !== 0) throw new Error("Claude exit code was " + claude.exitCode + ": " + cerr.slice(-500));
  if (!resultEvent || !String(resultEvent.result || "").includes("HOZO_DEMO_OK")) throw new Error("Claude result did not include HOZO_DEMO_OK: " + (resultEvent && resultEvent.result));
  if (!succeeded) throw new Error("Hozo did not record a succeeded claude receipt: " + JSON.stringify(evidence.resolutions));
  console.log("DEMO_OK request=" + item.id + " allow=" + allowLabel + " claudeExit=" + claude.exitCode + " result=" + resultEvent.result + " resolutions=" + evidence.resolutions.map((r) => r.status + "/" + r.receiptSource + "/" + r.receiptOutcome).join(" -> "));
  console.log("ARTIFACTS=" + outDir);
} catch (error) { console.error("DEMO_FAILED: " + (error && error.stack ? error.stack : String(error))); process.exitCode = 1; } finally {
  try { if (ws) ws.close(); } catch {}
  try { if (claude && claude.exitCode === null) spawnSync("taskkill", ["/PID", String(claude.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
  try { if (chrome && chrome.pid) spawnSync("taskkill", ["/PID", String(chrome.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
  try { if (hozo && hozo.exitCode === null) spawnSync("taskkill", ["/PID", String(hozo.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
  await delay(700);
  if (process.env.HOZO_DEMO_KEEP === "1") console.log("KEPT=" + tmp); else { for (let i = 0; i < 10; i += 1) { try { rmSync(tmp, { recursive: true, force: true }); break; } catch { await delay(200); } } }
}