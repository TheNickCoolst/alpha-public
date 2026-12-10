// Chats and messages: persistence, API-history building, display shaping for the app.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { MEDIA_DIR } from "./config.ts";
import { db } from "./db.ts";

interface Row { id: number; chat_id: string; role: string; content: string; meta: string | null; created: number }
type Block = Record<string, any>;

export function ensureMainChat(): void {
  const now = Date.now();
  db.prepare("INSERT OR IGNORE INTO chats(id,title,created,updated) VALUES('main','Alpha',?,?)").run(now, now);
}

export function createChat(title = "Neuer Chat") {
  const id = randomUUID();
  const now = Date.now();
  db.prepare("INSERT INTO chats(id,title,created,updated) VALUES(?,?,?,?)").run(id, title, now, now);
  return { id, title, updated: now, preview: "" };
}

export function deleteChat(id: string): boolean {
  if (id === "main") return false;
  db.prepare("DELETE FROM messages WHERE chat_id=?").run(id);
  db.prepare("DELETE FROM chats WHERE id=?").run(id);
  return true;
}

export function renameChat(id: string, title: string): boolean {
  if (id === "main" || !title.trim()) return false;
  return db.prepare("UPDATE chats SET title=?, updated=? WHERE id=?").run(title.trim().slice(0, 60), Date.now(), id).changes > 0;
}

export const chatExists = (id: string) => !!db.prepare("SELECT 1 FROM chats WHERE id=?").get(id);

export function listChats() {
  const rows = db.prepare(`
    SELECT c.id, c.title, c.updated,
      (SELECT content FROM messages m WHERE m.chat_id=c.id AND m.role IN('user','assistant')
        AND m.content LIKE '%"type":"text"%' ORDER BY m.id DESC LIMIT 1) last
    FROM chats c ORDER BY (c.id='main') DESC, c.updated DESC`).all() as any[];
  return rows.map((c) => ({ id: c.id, title: c.title, updated: c.updated, preview: textOf(parse(c.last)).slice(0, 90) }));
}

const parse = (s: string | null): Block[] => (s ? JSON.parse(s) : []);
const textOf = (blocks: Block[]) => blocks.filter((b) => b.type === "text").map((b) => b.text).join("").trim();

export function saveMsg(chatId: string, role: string, content: Block[], meta?: Record<string, unknown>): number {
  const now = Date.now();
  const r = db.prepare("INSERT INTO messages(chat_id,role,content,meta,created) VALUES(?,?,?,?,?)")
    .run(chatId, role, JSON.stringify(content), meta ? JSON.stringify(meta) : null, now);
  db.prepare("UPDATE chats SET updated=? WHERE id=?").run(now, chatId);
  return Number(r.lastInsertRowid);
}

export function autoTitle(chatId: string, text: string): void {
  const c = db.prepare("SELECT title FROM chats WHERE id=?").get(chatId) as { title: string } | undefined;
  if (c?.title !== "Neuer Chat") return;
  const title = text.replace(/\s+/g, " ").trim().slice(0, 42) || "Neuer Chat";
  db.prepare("UPDATE chats SET title=? WHERE id=?").run(title, chatId);
}

export function saveImage(base64: string): string {
  const file = `${randomUUID()}.jpg`;
  writeFileSync(path.join(MEDIA_DIR, file), Buffer.from(base64, "base64"));
  return file;
}

export function mediaPath(file: string): string | null {
  if (!/^[\w-]+\.jpg$/.test(file)) return null;
  const p = path.join(MEDIA_DIR, file);
  return existsSync(p) ? p : null;
}

// ---- history for the API ----

const WINDOW_MAX = 100;
const WINDOW_STEP = 40;
const LIVE_IMAGES = 3;

/**
 * The window start moves in steps of WINDOW_STEP rows instead of sliding every turn,
 * so the request prefix stays byte-identical between turns and the prompt cache holds.
 */
export function loadHistory(chatId: string): any[] {
  const total = (db.prepare("SELECT COUNT(*) n FROM messages WHERE chat_id=?").get(chatId) as { n: number }).n;
  const offset = total <= WINDOW_MAX ? 0 : Math.ceil((total - WINDOW_MAX) / WINDOW_STEP) * WINDOW_STEP;
  const rows = db.prepare("SELECT * FROM messages WHERE chat_id=? ORDER BY id LIMIT -1 OFFSET ?").all(chatId, offset) as unknown as Row[];

  const imageRows = rows.filter((r) => r.role === "user" && r.content.includes('"image_ref"')).slice(-LIVE_IMAGES).map((r) => r.id);
  const msgs = rows.map((r) => {
    const blocks = parse(r.content);
    if (r.role === "system") return { role: "system", content: textOf(blocks) };
    const content = blocks.map((b) => {
      if (b.type !== "image_ref") return b;
      const p = imageRows.includes(r.id) ? mediaPath(b.file) : null;
      if (!p) return { type: "text", text: "[Bild, nicht mehr im Kontext]" };
      const bytes = readFileSync(p);
      return { type: "image", source: { type: "base64", media_type: imageType(bytes), data: bytes.toString("base64") } };
    });
    return { role: r.role, content };
  });
  return sanitize(msgs);
}

/** Files are stored as .jpg whatever the phone sent, so the real type comes from the bytes. */
function imageType(b: Buffer): string {
  if (b[0] === 0x89 && b[1] === 0x50) return "image/png";
  if (b.subarray(0, 4).toString() === "RIFF") return "image/webp";
  if (b.subarray(0, 3).toString() === "GIF") return "image/gif";
  return "image/jpeg";
}

const isToolResults = (m: any) => m.role === "user" && Array.isArray(m.content) && m.content.some((b: Block) => b.type === "tool_result");

/** Repairs histories left behind by aborted turns so the API accepts them. */
function sanitize(msgs: any[]): any[] {
  // 1. Every tool_use needs its tool_result in the next message, and vice versa.
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role === "assistant") {
      const ids = m.content.filter((b: Block) => b.type === "tool_use").map((b: Block) => b.id);
      if (!ids.length) continue;
      const next = msgs[i + 1];
      const answered = next && isToolResults(next) ? next.content.filter((b: Block) => b.type === "tool_result").map((b: Block) => b.tool_use_id) : [];
      if (!ids.every((id: string) => answered.includes(id))) {
        m.content = m.content.filter((b: Block) => b.type !== "tool_use");
        if (next && isToolResults(next)) next.content = next.content.filter((b: Block) => b.type !== "tool_result");
      }
    } else if (isToolResults(m)) {
      const prev = msgs[i - 1];
      const asked = prev?.role === "assistant" ? prev.content.filter((b: Block) => b.type === "tool_use").map((b: Block) => b.id) : [];
      m.content = m.content.filter((b: Block) => b.type !== "tool_result" || asked.includes(b.tool_use_id));
    }
  }
  let out = msgs.filter((m) => (typeof m.content === "string" ? m.content : m.content.length));
  // 2. The window must open with a real user message.
  const start = out.findIndex((m) => m.role === "user" && !isToolResults(m));
  out = start < 0 ? [] : out.slice(start);
  // 3. A system message must follow a user message and be last or followed by an assistant turn.
  return out.filter((m, i) => {
    if (m.role !== "system") return true;
    const prev = out[i - 1];
    const next = out[i + 1];
    return prev?.role === "user" && (!next || next.role === "assistant");
  });
}

// ---- display for the app ----

export function displayMessages(chatId: string, limit = 150) {
  const rows = db.prepare("SELECT * FROM (SELECT * FROM messages WHERE chat_id=? ORDER BY id DESC LIMIT ?) ORDER BY id")
    .all(chatId, limit * 3) as unknown as Row[];
  const out: any[] = [];
  let cur: any = null;
  for (const r of rows) {
    if (r.role === "system") continue;
    const blocks = parse(r.content);
    const meta = r.meta ? JSON.parse(r.meta) : {};
    if (r.role === "user") {
      const results = blocks.filter((b) => b.type === "tool_result");
      if (results.length) {
        for (const res of results) {
          const part = cur?.parts.find((p: any) => p.id === res.tool_use_id);
          if (part) part.state = res.is_error ? "err" : "ok";
        }
        continue;
      }
      cur = null;
      out.push({
        id: r.id, role: meta.kind === "task" ? "event" : "user", ts: r.created,
        text: meta.kind === "task" ? `Geplante Aufgabe: ${meta.title}` : textOf(blocks),
        images: blocks.filter((b) => b.type === "image_ref").map((b) => b.file),
      });
      continue;
    }
    if (!cur) {
      cur = { id: r.id, role: "assistant", ts: r.created, parts: [], images: [], sources: [], proactive: meta.kind === "proactive" };
      out.push(cur);
    }
    for (const label of meta.chips ?? []) cur.parts.push({ k: "tool", label, state: "ok" });
    for (const f of meta.images ?? []) if (!cur.images.includes(f)) cur.images.push(f);
    for (const b of blocks) {
      if (b.type === "text") {
        const last = cur.parts.at(-1);
        if (last?.k === "text") last.text += b.text;
        else cur.parts.push({ k: "text", text: b.text });
      } else if (b.type === "tool_use") {
        cur.parts.push({ k: "tool", id: b.id, label: meta.labels?.[b.id] ?? b.name, state: "run" });
      }
    }
    for (const s of meta.sources ?? []) if (!cur.sources.some((x: any) => x.url === s.url)) cur.sources.push(s);
  }
  return out.slice(-limit);
}

export function lastAssistantText(chatId: string): string {
  const r = db.prepare("SELECT content FROM messages WHERE chat_id=? AND role='assistant' ORDER BY id DESC LIMIT 1").get(chatId) as { content: string } | undefined;
  return textOf(parse(r?.content ?? null));
}
