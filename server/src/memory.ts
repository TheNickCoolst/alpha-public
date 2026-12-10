// Long-term memory: plain rows, keyword-scored search. Small enough that no index is needed.
import { db } from "./db.ts";

interface Memory { id: number; text: string; category: string; important: number; updated: number }

export function memorySave(text: string, category = "fakt", important = false): number {
  const now = Date.now();
  const r = db.prepare("INSERT INTO memories(text,category,important,created,updated) VALUES(?,?,?,?,?)")
    .run(text.trim(), category, important ? 1 : 0, now, now);
  return Number(r.lastInsertRowid);
}

export function memoryUpdate(id: number, patch: { text?: string; category?: string; important?: boolean }): boolean {
  const row = db.prepare("SELECT * FROM memories WHERE id=?").get(id) as unknown as Memory | undefined;
  if (!row) return false;
  const text = patch.text !== undefined ? patch.text.trim() : row.text;
  const category = patch.category ?? row.category;
  const important = patch.important !== undefined ? (patch.important ? 1 : 0) : row.important;
  db.prepare("UPDATE memories SET text=?, category=?, important=?, updated=? WHERE id=?")
    .run(text, category, important, Date.now(), id);
  return true;
}

export const memoryDelete = (id: number) => db.prepare("DELETE FROM memories WHERE id=?").run(id).changes > 0;

const all = () => db.prepare("SELECT * FROM memories ORDER BY updated DESC LIMIT 3000").all() as unknown as Memory[];
const line = (m: Memory) => `#${m.id} [${m.category}] ${m.text}`;

export function memorySearch(query: string, limit = 15): string {
  const q = query.trim().toLowerCase();
  const terms = q.split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 2);
  const scored = all()
    .map((m) => {
      const hay = `${m.text} ${m.category}`.toLowerCase();
      const hits = terms.reduce((s, t) => s + (hay.includes(t) ? 1 : 0), 0);
      const exact = q.length >= 3 && hay.includes(q) ? 2 : 0;
      return { m, score: hits + exact };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || b.m.updated - a.m.updated)
    .slice(0, limit);
  return scored.length ? scored.map((x) => line(x.m)).join("\n") : "Nichts dazu im Gedächtnis.";
}

/** What Alpha always knows: everything marked important plus the most recent rest. */
export function memoryProfile(): string {
  const rows = all();
  const important = rows.filter((m) => m.important).slice(0, 40);
  const recent = rows.filter((m) => !m.important).slice(0, 15);
  const picked = [...important, ...recent];
  return picked.length ? picked.map(line).join("\n") : "(noch leer)";
}

export const memoryList = () => all().map((m) => ({ id: m.id, text: m.text, category: m.category, important: !!m.important }));
