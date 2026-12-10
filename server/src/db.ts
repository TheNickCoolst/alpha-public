import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { DATA_DIR } from "./config.ts";

export const db = new DatabaseSync(path.join(DATA_DIR, "alpha.db"));

db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS chats(id TEXT PRIMARY KEY, title TEXT, created INTEGER, updated INTEGER);
CREATE TABLE IF NOT EXISTS messages(
  id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT, role TEXT, content TEXT, meta TEXT, created INTEGER);
CREATE INDEX IF NOT EXISTS messages_chat ON messages(chat_id, id);
CREATE TABLE IF NOT EXISTS memories(
  id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT, category TEXT, important INTEGER DEFAULT 0,
  created INTEGER, updated INTEGER);
CREATE TABLE IF NOT EXISTS tasks(
  id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, prompt TEXT, kind TEXT, at INTEGER, every_min INTEGER,
  time TEXT, next_run INTEGER, last_run INTEGER, enabled INTEGER DEFAULT 1, created INTEGER);
CREATE TABLE IF NOT EXISTS approvals(
  id TEXT PRIMARY KEY, chat_id TEXT, tool TEXT, label TEXT, detail TEXT, status TEXT, created INTEGER);
CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT, created INTEGER);
CREATE TABLE IF NOT EXISTS usage(
  id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT, model TEXT, purpose TEXT, usd REAL, created INTEGER);
CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT);
`);
// Approvals nobody answered before a restart can never be resolved.
db.exec("UPDATE approvals SET status='expired' WHERE status='pending'");

export function kvGet(k: string, fallback = ""): string {
  const row = db.prepare("SELECT v FROM kv WHERE k=?").get(k) as { v: string } | undefined;
  return row?.v ?? fallback;
}

export function kvSet(k: string, v: string): void {
  db.prepare("INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(k, v);
}

export const SETTING_DEFAULTS: Record<string, string> = {
  model: "claude-opus-5-5",
  call_model: "",
  bg_model: "claude-haiku-5-5",
  hb_min: "30",
  hb_from: "7",
  hb_to: "23",
  voice_id: process.env.ALPHA_VOICE_ID || "",
};

export const setting = (k: string) => kvGet(`set.${k}`, SETTING_DEFAULTS[k] ?? "");

export function allSettings(): Record<string, string> {
  return Object.fromEntries(Object.keys(SETTING_DEFAULTS).map((k) => [k, setting(k)]));
}

export function saveSettings(patch: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(patch)) {
    if (k in SETTING_DEFAULTS && (typeof v === "string" || typeof v === "number")) kvSet(`set.${k}`, String(v));
  }
}
