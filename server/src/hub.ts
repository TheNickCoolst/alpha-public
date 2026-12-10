// Connection hub: fan-out of events to phone clients, replay of missed events, approvals.
import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import { db } from "./db.ts";

export type Ev = Record<string, unknown> & { t: string };

const clients = new Set<WebSocket>();

export function addClient(ws: WebSocket): void {
  clients.add(ws);
  ws.on("close", () => clients.delete(ws));
}

/** Durable events get an id and are replayed to clients that were offline. */
export function broadcast(ev: Ev, durable = false): void {
  if (durable) {
    const r = db.prepare("INSERT INTO events(data,created) VALUES(?,?)").run(JSON.stringify(ev), Date.now());
    ev.eid = Number(r.lastInsertRowid);
  }
  const data = JSON.stringify(ev);
  for (const ws of clients) if (ws.readyState === 1) ws.send(data);
}

export function replay(ws: WebSocket, since: number): void {
  const dayAgo = Date.now() - 24 * 3600_000;
  const rows = db
    .prepare("SELECT id, data FROM events WHERE id>? AND created>? ORDER BY id LIMIT 50")
    .all(since, dayAgo) as { id: number; data: string }[];
  for (const r of rows) ws.send(JSON.stringify({ ...JSON.parse(r.data), eid: r.id, replay: true }));
}

export const lastEventId = () =>
  (db.prepare("SELECT COALESCE(MAX(id),0) m FROM events").get() as { m: number }).m;

export function notify(title: string, body: string, chatId = "main"): void {
  broadcast({ t: "notify", title, body: body.slice(0, 400), chatId }, true);
}

// ---- approvals ----

const waiters = new Map<string, (ok: boolean) => void>();
const APPROVAL_TIMEOUT_MS = 30 * 60_000;

export function requestApproval(
  chatId: string, tool: string, label: string, detail: string, signal?: AbortSignal,
): Promise<"allowed" | "denied" | "expired"> {
  const id = randomUUID();
  db.prepare("INSERT INTO approvals(id,chat_id,tool,label,detail,status,created) VALUES(?,?,?,?,?,'pending',?)")
    .run(id, chatId, tool, label, detail, Date.now());
  broadcast({ t: "approval", id, chatId, tool, label, detail }, true);
  return new Promise((resolve) => {
    const finish = (status: "allowed" | "denied" | "expired") => {
      if (!waiters.delete(id)) return;
      clearTimeout(timer);
      db.prepare("UPDATE approvals SET status=? WHERE id=?").run(status, id);
      broadcast({ t: "approval_done", id, chatId, status });
      resolve(status);
    };
    const timer = setTimeout(() => finish("expired"), APPROVAL_TIMEOUT_MS);
    waiters.set(id, (ok) => finish(ok ? "allowed" : "denied"));
    signal?.addEventListener("abort", () => finish("expired"), { once: true });
  });
}

export function resolveApproval(id: string, allow: boolean): boolean {
  const w = waiters.get(id);
  if (!w) return false;
  w(allow);
  return true;
}

export function pendingApprovals(chatId?: string) {
  const rows = db.prepare("SELECT id, chat_id chatId, tool, label, detail, created FROM approvals WHERE status='pending' ORDER BY created").all();
  return chatId ? rows.filter((r: any) => r.chatId === chatId) : rows;
}
