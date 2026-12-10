// Scheduled tasks: storage and next-run arithmetic.
import { db } from "./db.ts";

export interface Task {
  id: number; title: string; prompt: string; kind: "once" | "interval" | "daily";
  at: number | null; every_min: number | null; time: string | null;
  next_run: number | null; last_run: number | null; enabled: number;
}

export function nextRun(t: Pick<Task, "kind" | "at" | "every_min" | "time">, from = Date.now()): number | null {
  if (t.kind === "once") return t.at && t.at > from ? t.at : null;
  if (t.kind === "interval") return from + Math.max(5, t.every_min ?? 60) * 60_000;
  const [h, m] = (t.time ?? "08:00").split(":").map(Number);
  const d = new Date(from);
  d.setHours(h, m, 0, 0);
  if (d.getTime() <= from) d.setDate(d.getDate() + 1);
  return d.getTime();
}

export function createTask(a: { title: string; prompt: string; kind: string; at?: string; every_minutes?: number; time?: string }): Task {
  const kind = a.kind as Task["kind"];
  const at = a.at ? new Date(a.at).getTime() : null;
  if (kind === "once" && (!at || Number.isNaN(at))) throw new Error("kind=once braucht `at` als ISO-Zeit, z.B. 2026-12-24T18:00");
  if (kind === "once" && at! <= Date.now()) throw new Error("`at` liegt in der Vergangenheit.");
  if (kind === "interval" && !a.every_minutes) throw new Error("kind=interval braucht `every_minutes`.");
  if (kind === "daily" && !/^\d{1,2}:\d{2}$/.test(a.time ?? "")) throw new Error("kind=daily braucht `time` als HH:MM.");
  const t = { kind, at, every_min: a.every_minutes ?? null, time: a.time ?? null };
  const r = db.prepare("INSERT INTO tasks(title,prompt,kind,at,every_min,time,next_run,enabled,created) VALUES(?,?,?,?,?,?,?,1,?)")
    .run(a.title, a.prompt, kind, t.at, t.every_min, t.time, nextRun(t), Date.now());
  return getTask(Number(r.lastInsertRowid))!;
}

export const getTask = (id: number) => db.prepare("SELECT * FROM tasks WHERE id=?").get(id) as unknown as Task | undefined;
export const listTasks = () => db.prepare("SELECT * FROM tasks WHERE enabled=1 ORDER BY next_run").all() as unknown as Task[];
export const deleteTask = (id: number) => db.prepare("DELETE FROM tasks WHERE id=?").run(id).changes > 0;

export function dueTasks(now = Date.now()): Task[] {
  return db.prepare("SELECT * FROM tasks WHERE enabled=1 AND next_run IS NOT NULL AND next_run<=?").all(now) as unknown as Task[];
}

/** Advances a task past this run; one-shot tasks are switched off. */
export function markRun(t: Task, now = Date.now()): void {
  const next = t.kind === "once" ? null : nextRun(t, now);
  db.prepare("UPDATE tasks SET last_run=?, next_run=?, enabled=? WHERE id=?").run(now, next, next ? 1 : 0, t.id);
}

const fmt = (ms: number | null) => (ms ? new Date(ms).toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" }) : "-");

export function describeTask(t: Task): string {
  const when = t.kind === "once" ? `einmalig ${fmt(t.at)}` : t.kind === "daily" ? `täglich ${t.time}` : `alle ${t.every_min} min`;
  return `#${t.id} „${t.title}“ (${when}, nächster Lauf ${fmt(t.next_run)}): ${t.prompt}`;
}
