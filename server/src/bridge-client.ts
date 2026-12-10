// Runs on the Mac when Alpha's server lives in the cloud (ALPHA_SERVER_URL in .env).
// Dials out to the server and executes Mac operations for her; also serves the pairing page on localhost.
import http from "node:http";
import WebSocket from "ws";
import { cfg } from "./config.ts";
import { macExec } from "./mac-exec.ts";
import { isLocal, pairHtml, sendApk } from "./pair.ts";

const server = (process.env.ALPHA_SERVER_URL ?? "").replace(/\/$/, "");
if (!server) {
  console.error("ALPHA_SERVER_URL fehlt (in server/.env eintragen).");
  process.exit(1);
}
const url = `${server.replace(/^http/, "ws")}/bridge?token=${encodeURIComponent(cfg.token)}`;

function connect(): void {
  const ws = new WebSocket(url);
  let alive = true;
  const ping = setInterval(() => {
    if (!alive) return ws.terminate();
    alive = false;
    ws.ping();
  }, 30_000);
  ws.on("pong", () => { alive = true; });
  ws.on("open", () => console.log("Bridge verbunden mit", server));
  ws.on("message", async (raw) => {
    const { id, op, args } = JSON.parse(String(raw));
    const result = await macExec(op, args);
    if (ws.readyState === 1) ws.send(JSON.stringify({ id, result }));
  });
  ws.on("error", (e) => console.error("Bridge-Fehler:", e.message));
  ws.on("close", () => {
    clearInterval(ping);
    setTimeout(connect, 5000);
  });
}

http
  .createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/apk") return sendApk(req, res);
    if (path === "/pair" && isLocal(req)) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(await pairHtml(server, ""));
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  })
  .listen(cfg.port, () => console.log(`Koppeln: http://localhost:${cfg.port}/pair`));

connect();
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => process.exit(0));
