// The bridge that reaches the Mac: in-process when the server runs on it, over a WebSocket otherwise.
import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import { cfg } from "./config.ts";
import { broadcast } from "./hub.ts";
import { macExec, type MacResult } from "./mac-exec.ts";

let remote: WebSocket | null = null;
const pending = new Map<string, (r: MacResult) => void>();

export function attachRemoteBridge(ws: WebSocket): void {
  remote?.close();
  remote = ws;
  broadcast({ t: "status", mac: true });
  ws.on("message", (raw) => {
    const m = JSON.parse(String(raw));
    pending.get(m.id)?.(m.result);
    pending.delete(m.id);
  });
  ws.on("close", () => {
    if (remote !== ws) return;
    remote = null;
    for (const done of pending.values()) done({ ok: false, text: "Mac-Verbindung abgebrochen." });
    pending.clear();
    broadcast({ t: "status", mac: macAvailable() });
  });
}

export const macAvailable = () => cfg.localBridge || remote?.readyState === 1;

export function mac(op: string, args: any, timeoutMs = 620_000): Promise<MacResult> {
  if (cfg.localBridge) return macExec(op, args);
  if (remote?.readyState !== 1) {
    return Promise.resolve({ ok: false, text: "Der Mac ist gerade nicht verbunden (aus oder Bridge läuft nicht)." });
  }
  const id = randomUUID();
  return new Promise((resolve) => {
    const timer = setTimeout(() => { pending.delete(id); resolve({ ok: false, text: "Zeitüberschreitung am Mac." }); }, timeoutMs);
    pending.set(id, (r) => { clearTimeout(timer); resolve(r); });
    remote!.send(JSON.stringify({ id, op, args }));
  });
}
