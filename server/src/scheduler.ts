// Proactive side: runs due tasks and a periodic "anything worth telling him?" check.
import { cfg } from "./config.ts";
import { db, kvGet, kvSet, setting } from "./db.ts";
import { calList, googleReady } from "./google.ts";
import { broadcast, notify } from "./hub.ts";
import { runTurn, spentToday } from "./llm.ts";
import { mailAccounts, mailList } from "./mail.ts";
import { enqueue, isRunning, submit } from "./runner.ts";
import { saveMsg } from "./store.ts";
import { describeTask, dueTasks, listTasks, markRun } from "./tasks.ts";

const NOTHING = /^\W*NICHTS\W*$/i;

/** Background work stops at the daily budget; chats the user starts himself are never blocked. */
function overBudget(): boolean {
  if (spentToday() < cfg.dailyBudgetUsd) return false;
  const day = new Date().toLocaleDateString("sv-SE");
  if (kvGet("budget.notified") !== day) {
    kvSet("budget.notified", day);
    notify("Alpha: Tagesbudget erreicht", `Über ${cfg.dailyBudgetUsd} $ heute verbraucht. Ich pausiere Hintergrund-Aufgaben bis morgen. Schreiben kannst du mir weiter.`);
  }
  return true;
}

async function runDueTasks(): Promise<void> {
  for (const t of dueTasks()) {
    markRun(t);
    if (overBudget()) continue;
    submit({
      chatId: "main", mode: "task", meta: { kind: "task", title: t.title },
      text: `<geplante_aufgabe titel="${t.title}">\n${t.prompt}\n</geplante_aufgabe>`,
    }).then((final) => {
      if (final.trim()) notify(`Alpha: ${t.title}`, final);
    });
  }
}

const safely = async (label: string, fn: () => Promise<string>) => {
  try { return `${label}:\n${await fn()}`; } catch (e: any) { return `${label}: nicht abrufbar (${e?.message ?? e})`; }
};

async function heartbeat(): Promise<void> {
  const now = new Date();
  const recent: { ts: number; text: string }[] = JSON.parse(kvGet("hb.recent", "[]"));
  const parts = [
    `Zeit: ${now.toLocaleString("de-DE", { weekday: "long", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" })}`,
    `Geplante Aufgaben:\n${listTasks().map(describeTask).join("\n") || "keine"}`,
  ];
  if (googleReady()) parts.push(await safely("Termine der nächsten 24 Stunden", () => calList(now.toISOString(), new Date(now.getTime() + 24 * 3600_000).toISOString())));
  for (const acc of mailAccounts()) parts.push(await safely(`Ungelesene Mails (${acc})`, () => mailList({ account: acc, unread_only: true, limit: 8 })));
  parts.push(`Bereits von dir gemeldet:\n${recent.map((r) => `- ${new Date(r.ts).toLocaleString("de-DE")}: ${r.text}`).join("\n") || "nichts"}`);

  const prompt = `<hintergrund_check>\n${parts.join("\n\n")}\n</hintergrund_check>\n\nDu schaust gerade von dir aus nach dem Rechten; ${cfg.userName} hat nichts gefragt. Melde dich nur, wenn es jetzt etwas gibt, das er wissen oder tun sollte: ein naher Termin, eine wichtige neue Mail, eine fällige Zusage, etwas aus deinem Gedächtnis, das heute ansteht. Wiederhole nichts, was du bereits gemeldet hast. Steht nichts an, antworte mit genau dem Wort NICHTS. Sonst schreib nur die kurze Nachricht an ihn, so wie sie auf seinem Handy erscheinen soll.`;

  const final = (await runTurn({
    chatId: "main", mode: "heartbeat", model: setting("bg_model"), emit: () => {},
    ephemeral: [{ role: "user", content: prompt }], maxSteps: 8,
  })).trim();
  if (!final || NOTHING.test(final)) return;

  kvSet("hb.recent", JSON.stringify([...recent, { ts: Date.now(), text: final.slice(0, 200) }].slice(-8)));
  await enqueue("main", async () => { saveMsg("main", "assistant", [{ type: "text", text: final }], { kind: "proactive" }); });
  broadcast({ t: "done", chatId: "main", mode: "heartbeat" });
  notify("Alpha", final);
}

function heartbeatDue(): boolean {
  const every = Number(setting("hb_min"));
  if (!every) return false;
  const hour = new Date().getHours();
  if (hour < Number(setting("hb_from")) || hour >= Number(setting("hb_to"))) return false;
  if (Date.now() - Number(kvGet("hb.last", "0")) < every * 60_000) return false;
  if (isRunning("main")) return false;
  const lastUser = db.prepare("SELECT MAX(created) m FROM messages WHERE role='user'").get() as { m: number | null };
  return Date.now() - (lastUser.m ?? 0) > 10 * 60_000;
}

let busy = false;

async function tick(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    await runDueTasks();
    if (heartbeatDue() && !overBudget()) {
      kvSet("hb.last", String(Date.now()));
      await heartbeat();
    }
  } catch (e) {
    console.error("[scheduler]", e);
  } finally {
    busy = false;
  }
}

export function startScheduler(): void {
  if (!process.env.ANTHROPIC_API_KEY) console.warn("Kein ANTHROPIC_API_KEY: Hintergrund-Arbeit bleibt aus.");
  else setInterval(tick, 30_000);
}
