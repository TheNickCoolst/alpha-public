// HTTP + WebSocket front door for the phone app and the Mac bridge.
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { cfg } from "./config.ts";
import { allSettings, kvGet, kvSet, saveSettings, setting } from "./db.ts";
import { googleAuthUrl, googleConfigured, googleEmail, googleExchange, googleReady } from "./google.ts";
import { addClient, lastEventId, pendingApprovals, replay, resolveApproval } from "./hub.ts";
import { MODELS, usageSummary } from "./llm.ts";
import { attachRemoteBridge, macAvailable } from "./mac.ts";
import { mailAccounts } from "./mail.ts";
import { memoryDelete, memoryList } from "./memory.ts";
import { isLocal, lanUrl, pairHtml, sendApk } from "./pair.ts";
import { isRunning, stopTurn, submit } from "./runner.ts";
import { startScheduler } from "./scheduler.ts";
import { chatExists, createChat, deleteChat, displayMessages, ensureMainChat, listChats, mediaPath, renameChat } from "./store.ts";
import { deleteTask, listTasks } from "./tasks.ts";
import { serveLiveTts } from "./tts-live.ts";

ensureMainChat();

function tokenOk(given: string | null | undefined): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(cfg.token);
  return a.length === b.length && timingSafeEqual(a, b);
}

const bearer = (req: IncomingMessage) => req.headers.authorization?.replace(/^Bearer\s+/i, "");
function send(res: ServerResponse, status: number, body: unknown, type = "application/json"): void {
  res.writeHead(status, { "content-type": type });
  res.end(type === "application/json" ? JSON.stringify(body) : (body as string));
}

async function readBody(req: IncomingMessage, max = 2_000_000): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > max) throw new Error("Anfrage zu groß");
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

async function readJson(req: IncomingMessage): Promise<any> {
  const buf = await readBody(req, 2_000_000);
  return buf.length ? JSON.parse(buf.toString()) : {};
}

const status = () => ({
  ok: true,
  publicUrl: cfg.publicUrl,
  mac: macAvailable(),
  tts: !!cfg.fishKey,
  stt: !!cfg.elevenKey,
  brain: !!process.env.ANTHROPIC_API_KEY,
  mail: mailAccounts(),
  google: { configured: googleConfigured(), ready: googleReady(), email: googleEmail() },
  usage: usageSummary(),
});

async function fetchFish(text: string, model: string, voice: string): Promise<Response> {
  return fetch("https://api.fish.audio/v1/tts", {
    method: "POST",
    headers: { authorization: `Bearer ${cfg.fishKey}`, "content-type": "application/json", model },
    body: JSON.stringify({ text, format: "mp3", mp3_bitrate: 64, latency: "balanced", language: "de", ...(voice ? { reference_id: voice } : {}) }),
    signal: AbortSignal.timeout(15_000),
  });
}

async function tts(text: string, res: ServerResponse): Promise<void> {
  if (!cfg.fishKey) return send(res, 503, { error: "Kein Fish-Audio-Key hinterlegt." });
  const voice = setting("voice_id");
  let upstream = await fetchFish(text, cfg.fishModel, voice);
  if (!upstream.ok) {
    const errText = await upstream.text();
    const suggested = upstream.status === 402 ? errText.match(/model\s+([a-z0-9._-]+)/i)?.[1] : undefined;
    const fallback = suggested || (upstream.status >= 500 && cfg.fishModel !== "s2.1-pro-free" ? "s2.1-pro-free" : "");
    if (fallback && fallback !== cfg.fishModel) {
      const retry = await fetchFish(text, fallback, voice);
      if (retry.ok && retry.body) {
        cfg.fishModel = fallback;
        res.writeHead(200, { "content-type": "audio/mpeg" });
        Readable.fromWeb(retry.body as any).pipe(res);
        return;
      }
    }
    return send(res, 502, { error: `Fish Audio ${upstream.status}: ${errText.slice(0, 300)}` });
  }
  if (!upstream.body) return send(res, 502, { error: "Fish Audio: leere Antwort" });
  res.writeHead(200, { "content-type": "audio/mpeg" });
  Readable.fromWeb(upstream.body as any).pipe(res);
}

const AUDIO_EXT: Record<string, string> = {
  "audio/wav": "wav", "audio/wave": "wav", "audio/x-wav": "wav",
  "audio/mpeg": "mp3", "audio/mp3": "mp3",
  "audio/ogg": "ogg", "audio/webm": "webm",
};

async function stt(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  if (!cfg.elevenKey) return send(res, 503, { error: "Kein ElevenLabs-Key hinterlegt." });
  const buf = await readBody(req, 15_000_000);
  if (!buf.length) return send(res, 400, { error: "Keine Audiodaten empfangen." });
  const type = String(req.headers["content-type"] ?? "audio/mp4").split(";")[0].trim().toLowerCase() || "audio/mp4";
  const ext = AUDIO_EXT[type] ?? "m4a";
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(buf)], { type }), `speech.${ext}`);
  form.append("model_id", "scribe_v2");
  const lang = url.searchParams.get("lang") || "de";
  if (lang !== "auto") form.append("language_code", lang);
  const upstream = await fetch("https://api.elevenlabs.io/v1/speech-to-text", {
    method: "POST",
    headers: { "xi-api-key": cfg.elevenKey },
    body: form,
  });
  if (!upstream.ok) return send(res, 502, { error: `ElevenLabs ${upstream.status}: ${(await upstream.text()).slice(0, 300)}` });
  const data = (await upstream.json()) as { text?: string };
  return send(res, 200, { text: String(data.text ?? "").trim() });
}

async function api(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const seg = url.pathname.split("/").filter(Boolean).slice(1); // after "api"
  const m = req.method ?? "GET";
  const route = `${m} ${seg[0] ?? ""}`;

  if (route === "GET status") return send(res, 200, status());
  if (route === "GET settings") return send(res, 200, { settings: allSettings(), models: Object.entries(MODELS).map(([id, v]) => ({ id, label: v.label })) });
  if (route === "POST settings") { saveSettings(await readJson(req)); return send(res, 200, { settings: allSettings() }); }
  if (route === "GET tts" && seg[1] === "stream" && seg[2]) return serveLiveTts(seg[2], req, res);
  if (route === "GET tts") return tts(String(url.searchParams.get("text") ?? "").slice(0, 1500), res);
  if (route === "POST tts") return tts(String((await readJson(req)).text ?? "").slice(0, 1500), res);
  if (route === "POST stt") return stt(req, res, url);
  if (route === "GET tasks") return send(res, 200, listTasks());
  if (route === "DELETE tasks") return send(res, 200, { ok: deleteTask(Number(seg[1])) });
  if (route === "GET memories") return send(res, 200, memoryList());
  if (route === "DELETE memories") return send(res, 200, { ok: memoryDelete(Number(seg[1])) });
  if (route === "GET approvals") return send(res, 200, pendingApprovals());
  if (route === "POST approvals") return send(res, 200, { ok: resolveApproval(seg[1], !!(await readJson(req)).allow) });
  if (route === "GET media") {
    const p = mediaPath(seg[1] ?? "");
    if (!p) return send(res, 404, { error: "not found" });
    res.writeHead(200, { "content-type": "image/jpeg", "cache-control": "private, max-age=86400" });
    createReadStream(p).pipe(res);
    return;
  }
  if (seg[0] === "chats") {
    if (m === "GET" && !seg[1]) return send(res, 200, listChats());
    if (m === "POST" && !seg[1]) return send(res, 200, createChat());
    if (!chatExists(seg[1])) return send(res, 404, { error: "Chat nicht gefunden" });
    if (m === "PATCH") return send(res, 200, { ok: renameChat(seg[1], String((await readJson(req)).title ?? "")) });
    if (m === "DELETE") return send(res, 200, { ok: deleteChat(seg[1]) });
    if (m === "GET" && seg[2] === "messages") {
      return send(res, 200, { messages: displayMessages(seg[1]), approvals: pendingApprovals(seg[1]), running: isRunning(seg[1]) });
    }
  }
  send(res, 404, { error: "not found" });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/health") return send(res, 200, "ok", "text/plain");
    if (url.pathname === "/apk") return sendApk(req, res);
    if (url.pathname === "/pair") {
      if (!isLocal(req)) return send(res, 403, "Nur am Mac selbst erreichbar.", "text/plain; charset=utf-8");
      return send(res, 200, await pairHtml(cfg.publicUrl, lanUrl()), "text/html; charset=utf-8");
    }

    if (url.pathname === "/oauth/google/start") {
      if (!isLocal(req) && !tokenOk(url.searchParams.get("token"))) return send(res, 403, "forbidden", "text/plain");
      if (!googleConfigured()) return send(res, 400, "GOOGLE_CLIENT_ID und GOOGLE_CLIENT_SECRET fehlen in der .env.", "text/plain; charset=utf-8");
      const state = randomBytes(16).toString("hex");
      kvSet("google.state", state);
      res.writeHead(302, { location: googleAuthUrl(state) });
      return res.end();
    }
    if (url.pathname === "/oauth/google/callback") {
      const state = kvGet("google.state");
      if (!state || url.searchParams.get("state") !== state) return send(res, 400, "Ungültiger Login-Versuch.", "text/plain; charset=utf-8");
      kvSet("google.state", "");
      const email = await googleExchange(url.searchParams.get("code") ?? "");
      return send(res, 200, `Google verbunden: ${email}. Du kannst dieses Fenster schließen.`, "text/plain; charset=utf-8");
    }

    if (url.pathname.startsWith("/api/")) {
      if (!tokenOk(bearer(req) ?? url.searchParams.get("token"))) return send(res, 401, { error: "unauthorized" });
      return await api(req, res, url);
    }
    send(res, 404, "not found", "text/plain");
  } catch (e: any) {
    console.error("[http]", e);
    if (!res.headersSent) send(res, 500, { error: String(e?.message ?? e) });
    else res.end();
  }
});

// ---- WebSockets ----

const appWss = new WebSocketServer({ noServer: true, maxPayload: 24 * 1024 * 1024 });
const bridgeWss = new WebSocketServer({ noServer: true, maxPayload: 24 * 1024 * 1024 });

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url ?? "/", "http://x");
  const wss = url.pathname === "/ws" ? appWss : url.pathname === "/bridge" ? bridgeWss : null;
  if (!wss || !tokenOk(url.searchParams.get("token") ?? bearer(req))) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
});

function keepAlive(ws: WebSocket): void {
  let alive = true;
  ws.on("pong", () => { alive = true; });
  const timer = setInterval(() => {
    if (!alive) return ws.terminate();
    alive = false;
    ws.ping();
  }, 30_000);
  ws.on("close", () => clearInterval(timer));
}

bridgeWss.on("connection", (ws) => {
  keepAlive(ws);
  attachRemoteBridge(ws);
  console.log("Mac-Bridge verbunden.");
});

appWss.on("connection", (ws) => {
  keepAlive(ws);
  addClient(ws);
  ws.send(JSON.stringify({ t: "ready", lastEid: lastEventId(), ...status() }));
  ws.on("message", (raw) => {
    let m: any;
    try { m = JSON.parse(String(raw)); } catch { return; }
    if (m.t === "hello" && typeof m.since === "number") replay(ws, m.since);
    else if (m.t === "send" && typeof m.chatId === "string" && chatExists(m.chatId)) {
      const images = Array.isArray(m.images) ? m.images.filter((x: unknown) => typeof x === "string").slice(0, 4) : [];
      const text = String(m.text ?? "").slice(0, 100_000);
      if (!text.trim() && !images.length) return;
      if (m.interrupt) stopTurn(m.chatId);
      void submit({ chatId: m.chatId, text, images, mode: m.mode === "call" ? "call" : "chat" });
    } else if (m.t === "stop") stopTurn(String(m.chatId));
    else if (m.t === "approval") resolveApproval(String(m.id), !!m.allow);
  });
});

// ---- tunnel ----

function startTunnel(): void {
  const child = spawn("cloudflared", ["tunnel", "--no-autoupdate", "--url", `http://localhost:${cfg.port}`], { stdio: ["ignore", "pipe", "pipe"] });
  const scan = (d: Buffer) => {
    const hit = d.toString().match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
    if (hit && cfg.publicUrl !== hit[0]) {
      cfg.publicUrl = hit[0];
      console.log(`Tunnel: ${cfg.publicUrl}\nKoppeln: http://localhost:${cfg.port}/pair`);
    }
  };
  child.stdout.on("data", scan);
  child.stderr.on("data", scan);
  child.on("error", (e) => console.error("cloudflared konnte nicht starten:", e.message));
  child.on("exit", (code) => {
    console.error(`cloudflared beendet (${code}), neuer Versuch in 10 s.`);
    cfg.publicUrl = process.env.ALPHA_PUBLIC_URL || "";
    setTimeout(startTunnel, 10_000);
  });
  process.on("exit", () => child.kill());
}

server.listen(cfg.port, () => {
  console.log(`Alpha läuft auf ${lanUrl()} (Mac-Steuerung: ${cfg.localBridge ? "lokal" : "über Bridge"})`);
  console.log(`Koppeln: http://localhost:${cfg.port}/pair`);
  if (cfg.tunnel) startTunnel();
  startScheduler();
});

for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => process.exit(0));
