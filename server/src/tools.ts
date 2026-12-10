// Alpha's tools: definitions, the approval policy for risky calls, and execution.
import vm from "node:vm";
import { cfg } from "./config.ts";
import { calCreate, calDelete, calList } from "./google.ts";
import { notify, requestApproval, type Ev } from "./hub.ts";
import { mac } from "./mac.ts";
import { mailList, mailRead, mailSend } from "./mail.ts";
import { memoryDelete, memorySave, memorySearch, memoryUpdate } from "./memory.ts";
import { saveImage } from "./store.ts";
import { createTask, deleteTask, describeTask, listTasks } from "./tasks.ts";

export type Mode = "chat" | "call" | "task" | "heartbeat" | "subagent";
export interface ToolCtx {
  chatId: string;
  mode: Mode;
  emit: (ev: Ev) => void;
  signal?: AbortSignal;
  pushImage?: (file: string) => void;
  delegate?: (goal: string, signal?: AbortSignal) => Promise<string>;
}
type Content = string | Record<string, unknown>[];

interface ToolSpec {
  description: string;
  props: Record<string, Record<string, unknown>>;
  required?: string[];
  label: (a: any) => string;
  /** Returns the text shown on the approval card, or null when the call may run freely. */
  risk?: (a: any) => Promise<string | null> | string | null;
  run: (a: any, ctx: ToolCtx) => Promise<Content>;
  readOnly?: boolean;
}

const str = (description: string, extra = {}) => ({ type: "string", description, ...extra });
const short = (s: string, n = 70) => (s.length > n ? `${s.slice(0, n)}…` : s);
const macText = async (op: string, a: any) => {
  const r = await mac(op, a);
  if (!r.ok) throw new Error(r.text);
  return r.text;
};

// ---- approval policy ----

const SENSITIVE = /\.ssh|\.env\b|\.aws|\.gnupg|\.netrc|keychain|secret|token|passw|credential|id_rsa|id_ed25519|\.kube|wallet/i;
const SAFE_CMDS = new Set([
  "ls", "cat", "head", "tail", "grep", "egrep", "rg", "find", "pwd", "echo", "date", "whoami", "which", "wc", "file", "stat",
  "du", "df", "ps", "uname", "sw_vers", "uptime", "mdfind", "mdls", "sort", "uniq", "cut", "tr", "basename", "dirname",
  "realpath", "cal", "id", "hostname", "open", "pmset", "system_profiler", "ipconfig", "ifconfig", "git", "defaults",
  "diskutil", "say", "pbpaste", "tree", "jq", "cd", "true", "test", "scutil", "sysctl", "vm_stat",
]);
const SUBCOMMAND_OK: Record<string, RegExp> = {
  git: /^git\s+(status|log|diff|show|branch|remote|rev-parse|ls-files)\b/,
  defaults: /^defaults\s+read\b/,
  pmset: /^pmset\s+-g\b/,
  diskutil: /^diskutil\s+(list|info)\b/,
  scutil: /^scutil\s+--get\b/,
  sysctl: /^sysctl\s+(-n\s+)?[\w.]+$/,
};

/** Read-only commands run freely; anything that can change, install, send or reveal secrets needs a tap. */
export function shellRisk(command: string): string | null {
  // Harmless stderr redirects are dropped, and $(...) bodies are checked like any other segment.
  const flat = command.replace(/2>\s*(\/dev\/null|&1)/g, "").replace(/\$\(|\)|["']/g, (m) => (m === '"' || m === "'" ? "" : ";"));
  if (/[`\n>]|<\(/.test(flat)) return "Befehl nutzt Umleitung oder Unterbefehle";
  if (SENSITIVE.test(command)) return "Befehl berührt möglicherweise Zugangsdaten";
  for (const segment of flat.split(/\|\||&&|;|\||&/)) {
    const s = segment.trim();
    if (!s) continue;
    const cmd = s.split(/\s+/)[0];
    if (!SAFE_CMDS.has(cmd)) return `„${cmd}“ ist kein reiner Lese-Befehl`;
    if (SUBCOMMAND_OK[cmd] && !SUBCOMMAND_OK[cmd].test(s)) return `„${short(s, 40)}“ kann etwas verändern`;
    if (cmd === "find" && /-(delete|exec|execdir|ok|fprint)/.test(s)) return "find mit Aktion";
  }
  return null;
}

async function writeRisk(a: { path: string }): Promise<string | null> {
  if (SENSITIVE.test(a.path)) return "Pfad sieht nach Zugangsdaten aus";
  if (/(^|\/)\.[^/]+$|LaunchAgents|LaunchDaemons|\.app\/|^\/(?!Users\/|tmp\/|private\/tmp\/)/.test(a.path)) return "System- oder Konfigurationsdatei";
  if ((await mac("exists", { path: a.path })).text === "1") return "Datei existiert bereits und wird überschrieben oder ergänzt";
  return null;
}

// ---- tool registry (order is part of the cached prompt prefix; keep it stable) ----

const TOOLS: Record<string, ToolSpec> = {
  mac_shell: {
    description: "Führt einen zsh-Befehl auf dem Mac aus und liefert Exit-Code und Ausgabe. Reine Lese-Befehle laufen sofort; alles andere wird dem Nutzer automatisch zur Freigabe vorgelegt.",
    props: { command: str("Der Befehl"), cwd: str("Arbeitsverzeichnis, Standard ist das Home-Verzeichnis"), timeout_s: { type: "integer", description: "Zeitlimit in Sekunden, Standard 60, maximal 600" } },
    required: ["command"],
    label: (a) => `Terminal: ${short(a.command)}`,
    risk: (a) => { const why = shellRisk(a.command); return why ? `${why}.\n\n$ ${a.command}${a.cwd ? `\n(in ${a.cwd})` : ""}` : null; },
    run: (a) => macText("shell", a),
  },
  mac_read_file: {
    description: "Liest eine Textdatei vom Mac.",
    props: { path: str("Pfad, ~ erlaubt"), max_chars: { type: "integer", description: "Maximale Zeichenzahl, Standard 40000" } },
    required: ["path"],
    label: (a) => `Datei lesen: ${short(a.path)}`,
    risk: (a) => (SENSITIVE.test(a.path) ? `Datei könnte Zugangsdaten enthalten:\n${a.path}` : null),
    run: (a) => macText("read_file", a),
    readOnly: true,
  },
  mac_write_file: {
    description: "Schreibt eine Textdatei auf dem Mac. Neue Dateien im Home-Verzeichnis entstehen sofort; Überschreiben und Systemdateien brauchen Freigabe durch den Nutzer.",
    props: { path: str("Pfad, ~ erlaubt"), content: str("Vollständiger Dateiinhalt"), append: { type: "boolean", description: "Anhängen statt ersetzen" } },
    required: ["path", "content"],
    label: (a) => `Datei schreiben: ${short(a.path)}`,
    risk: async (a) => { const why = await writeRisk(a); return why ? `${why}.\n\n${a.path}\n\n${short(a.content, 600)}` : null; },
    run: (a) => macText("write_file", a),
  },
  mac_edit_file: {
    description: "Ändert gezielt eine Textstelle in einer Datei auf dem Mac (Suchen & Ersetzen, ohne den Rest neu zu schreiben). Braucht Freigabe.",
    props: {
      path: str("Pfad, ~ erlaubt"),
      old_text: str("Exakter bestehender Text"),
      new_text: str("Neuer Text"),
      replace_all: { type: "boolean", description: "Alle Treffer ersetzen" },
    },
    required: ["path", "old_text", "new_text"],
    label: (a) => `Datei ändern: ${short(a.path)}`,
    risk: (a) => `${a.path}\n\n- ${short(a.old_text, 250)}\n+ ${short(a.new_text, 250)}`,
    run: (a) => macText("edit_file", a),
  },
  mac_list_dir: {
    description: "Listet Dateien und Ordner in einem Verzeichnis auf dem Mac (nach Änderungsdatum sortiert).",
    props: {
      path: str("Verzeichnis, Standard ~"),
      hidden: { type: "boolean", description: "Versteckte Dateien einschließen" },
      limit: { type: "integer", description: "Maximale Einträge, Standard 100" },
    },
    label: (a) => `Ordner ansehen: ${short(a.path ?? "~")}`,
    risk: (a) => (a.path && SENSITIVE.test(a.path) ? `Pfad berührt möglicherweise Zugangsdaten:\n${a.path}` : null),
    run: (a) => macText("list_dir", a),
    readOnly: true,
  },
  mac_find: {
    description: "Sucht schnell per Spotlight (mdfind) nach Dateien oder Inhalten auf dem Mac.",
    props: {
      query: str("Suchbegriff oder Dateiname"),
      dir: str("Suchordner, Standard ~"),
      name: { type: "boolean", description: "true = nach Dateinamen suchen, false = Volltext/Spotlight" },
      limit: { type: "integer", description: "Maximale Treffer, Standard 40" },
    },
    required: ["query"],
    label: (a) => `Mac-Suche: ${short(a.query, 40)}`,
    run: (a) => macText("find", a),
    readOnly: true,
  },
  mac_clipboard: {
    description: "Liest die Mac-Zwischenablage aus oder kopiert Text hinein.",
    props: {
      action: str("read oder write", { enum: ["read", "write"] }),
      text: str("Text für write"),
    },
    required: ["action"],
    label: (a) => (a.action === "write" ? "In Zwischenablage kopieren" : "Zwischenablage lesen"),
    run: (a) => macText(a.action === "write" ? "clipboard_write" : "clipboard_read", a),
    readOnly: true,
  },
  mac_media: {
    description: "Steuert Lautstärke und Musik-Wiedergabe (Spotify / Apple Music) auf dem Mac.",
    props: {
      action: str("Aktion", { enum: ["status", "play_pause", "next", "prev", "volume_up", "volume_down", "set_volume", "mute"] }),
      volume: { type: "integer", description: "Lautstärke 0..100 für set_volume" },
    },
    required: ["action"],
    label: (a) => `Mac Media: ${a.action}`,
    run: (a) => macText("media", a),
  },
  mac_notify: {
    description: "Zeigt eine native macOS-Mitteilung auf dem Mac-Bildschirm an.",
    props: { title: str("Titel, Standard Alpha"), body: str("Nachricht") },
    required: ["body"],
    label: (a) => `Mac-Mitteilung: ${short(a.body, 40)}`,
    run: (a) => macText("notify", a),
  },
  mac_open: {
    description: "Öffnet eine App, Datei oder URL auf dem Mac.",
    props: { target: str("Datei, Ordner oder URL"), app: str("App-Name, z.B. Safari oder Notes") },
    label: (a) => `Öffnen: ${short(a.app ?? a.target ?? "")}`,
    run: (a) => macText("open", a),
  },
  mac_applescript: {
    description: "Führt AppleScript auf dem Mac aus, um Apps zu steuern (Musik, Notizen, Erinnerungen, Fenster, Systemeinstellungen). Braucht immer Freigabe durch den Nutzer.",
    props: { script: str("Der AppleScript-Quelltext") },
    required: ["script"],
    label: (a) => `AppleScript: ${short(a.script, 50)}`,
    risk: (a) => `AppleScript kann Apps fernsteuern.\n\n${a.script}`,
    run: (a) => macText("applescript", a),
  },
  mac_screenshot: {
    description: "Nimmt einen Screenshot des Mac-Bildschirms auf. Mit show_to_user=true sieht auch der Nutzer das Bild direkt im Handy-Chat.",
    props: { show_to_user: { type: "boolean", description: "true, um den Screenshot dem Nutzer direkt im Chat zu zeigen" } },
    label: () => "Screenshot vom Mac",
    run: async (a, ctx) => {
      const r = await mac("screenshot", {});
      if (!r.ok || !r.image) throw new Error(r.text);
      if (a.show_to_user && ctx.pushImage) ctx.pushImage(saveImage(r.image));
      return [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: r.image } }];
    },
    readOnly: true,
  },
  mac_send_image: {
    description: "Lädt eine Bilddatei vom Mac und zeigt sie dem Nutzer direkt im Handy-Chat.",
    props: { path: str("Pfad zur Bilddatei, ~ erlaubt") },
    required: ["path"],
    label: (a) => `Bild senden: ${short(a.path)}`,
    risk: (a) => (SENSITIVE.test(a.path) ? `Pfad sieht nach Zugangsdaten aus:\n${a.path}` : null),
    run: async (a, ctx) => {
      const r = await mac("read_image", { path: a.path });
      if (!r.ok || !r.image) throw new Error(r.text);
      if (ctx.pushImage) ctx.pushImage(saveImage(r.image));
      return [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: r.image } }];
    },
    readOnly: true,
  },
  memory_save: {
    description: "Speichert etwas dauerhaft im Langzeit-Gedächtnis: Fakten über den Nutzer, Vorlieben, Personen, Projekte, Zusagen. Eine Sache pro Eintrag, als vollständiger Satz.",
    props: {
      text: str("Der Eintrag"),
      category: str("Art des Eintrags", { enum: ["person", "vorliebe", "projekt", "termin", "fakt", "todo"] }),
      important: { type: "boolean", description: "true, wenn du das in jedem Gespräch parat haben sollst" },
    },
    required: ["text"],
    label: (a) => `Merken: ${short(a.text, 50)}`,
    run: async (a) => `Gespeichert als #${memorySave(a.text, a.category, a.important)}.`,
  },
  memory_search: {
    description: "Durchsucht das Langzeit-Gedächtnis nach Stichwörtern.",
    props: { query: str("Stichwörter") },
    required: ["query"],
    label: (a) => `Gedächtnis: ${short(a.query, 40)}`,
    run: async (a) => memorySearch(a.query),
    readOnly: true,
  },
  memory_update: {
    description: "Aktualisiert einen vorhandenen Gedächtnis-Eintrag anhand seiner Nummer.",
    props: {
      id: { type: "integer", description: "Nummer des Eintrags" },
      text: str("Neuer Text"),
      category: str("Art des Eintrags", { enum: ["person", "vorliebe", "projekt", "termin", "fakt", "todo"] }),
      important: { type: "boolean", description: "true = immer im Profil" },
    },
    required: ["id"],
    label: (a) => `Gedächtnis ändern: #${a.id}`,
    run: async (a) => (memoryUpdate(a.id, a) ? "Aktualisiert." : "Eintrag nicht gefunden."),
  },
  memory_delete: {
    description: "Löscht einen veralteten oder falschen Gedächtnis-Eintrag anhand seiner Nummer.",
    props: { id: { type: "integer", description: "Nummer des Eintrags" } },
    required: ["id"],
    label: (a) => `Vergessen: #${a.id}`,
    run: async (a) => (memoryDelete(a.id) ? "Gelöscht." : "Eintrag nicht gefunden."),
  },
  js_eval: {
    description: "Führt schnelles JavaScript (Rechnungen, JSON, Datum/Zeit, Datenanalyse) direkt im isolierten Sandbox-Kontext auf dem Server aus. Läuft auch ohne Mac.",
    props: { code: str("JavaScript-Ausdruck oder Code (letzter Ausdruck wird zurückgegeben)") },
    required: ["code"],
    label: () => "Rechnen / JS",
    run: async (a) => {
      const out = vm.runInNewContext(a.code, { Math, Date, JSON, Intl, Array, Object, String, Number, Boolean, RegExp, Map, Set }, { timeout: 2500 });
      return typeof out === "string" ? out : JSON.stringify(out, null, 2) ?? String(out);
    },
    readOnly: true,
  },
  subagent: {
    description: "Delegiert eine eigenständige Recherche- oder Analyseaufgabe an einen schnellen Helfer-Agenten (hat Websuche, Gedächtnis, Rechnen und Nur-Lese-Mac-Zugriff) und liefert die kompakte Zusammenfassung zurück. Mehrere Aufrufe laufen parallel.",
    props: { goal: str("Klar formulierter Auftrag mit allen benötigten Details") },
    required: ["goal"],
    label: (a) => `Helfer-Agent: ${short(a.goal, 42)}`,
    run: async (a, ctx) => {
      if (!ctx.delegate) throw new Error("Subagent hier nicht verfügbar.");
      return await ctx.delegate(a.goal, ctx.signal);
    },
  },
  task_create: {
    description: "Legt eine Aufgabe an, die du später selbstständig ausführst: Erinnerungen, tägliche Briefings, wiederkehrende Prüfungen. Zum geplanten Zeitpunkt bekommst du `prompt` als Auftrag und der Nutzer sieht dein Ergebnis als Push-Nachricht.",
    props: {
      title: str("Kurzer Titel"),
      prompt: str("Was du dann tun sollst, so formuliert, dass es ohne dieses Gespräch verständlich ist"),
      kind: str("once = einmalig, daily = täglich, interval = alle N Minuten", { enum: ["once", "daily", "interval"] }),
      at: str("Für once: lokale ISO-Zeit, z.B. 2026-12-24T18:00"),
      time: str("Für daily: Uhrzeit HH:MM"),
      every_minutes: { type: "integer", description: "Für interval: Abstand in Minuten, mindestens 5" },
    },
    required: ["title", "prompt", "kind"],
    label: (a) => `Aufgabe planen: ${short(a.title, 40)}`,
    run: async (a) => `Angelegt: ${describeTask(createTask(a))}`,
  },
  task_list: {
    description: "Listet alle geplanten Aufgaben.",
    props: {},
    label: () => "Aufgaben ansehen",
    run: async () => listTasks().map(describeTask).join("\n") || "Keine geplanten Aufgaben.",
    readOnly: true,
  },
  task_delete: {
    description: "Löscht eine geplante Aufgabe anhand ihrer Nummer.",
    props: { id: { type: "integer", description: "Nummer der Aufgabe" } },
    required: ["id"],
    label: (a) => `Aufgabe löschen: #${a.id}`,
    run: async (a) => (deleteTask(a.id) ? "Gelöscht." : "Aufgabe nicht gefunden."),
  },
  notify_user: {
    description: "Schickt dem Nutzer eine Push-Benachrichtigung aufs Handy. Nur für Dinge, die er sofort wissen muss, während du noch weiterarbeitest.",
    props: { title: str("Titel"), body: str("Text, ein bis zwei Sätze") },
    required: ["title", "body"],
    label: (a) => `Push: ${short(a.title, 40)}`,
    run: async (a, ctx) => { notify(a.title, a.body, ctx.chatId); return "Gesendet."; },
  },
  mail_list: {
    description: "Listet Mails eines Kontos, neueste zuerst, mit uid, Absender und Betreff.",
    props: {
      account: str("Konto", { enum: ["webde", "gmail"] }),
      folder: str("Ordner, Standard INBOX"),
      unread_only: { type: "boolean", description: "Nur ungelesene" },
      limit: { type: "integer", description: "Anzahl, Standard 15" },
      search: str("Suchbegriff für Betreff, Absender oder Text"),
    },
    required: ["account"],
    label: (a) => `Mails ansehen (${a.account})`,
    run: (a) => mailList(a),
    readOnly: true,
  },
  mail_read: {
    description: "Liest eine Mail vollständig.",
    props: { account: str("Konto", { enum: ["webde", "gmail"] }), uid: { type: "integer", description: "uid aus mail_list" }, folder: str("Ordner, Standard INBOX") },
    required: ["account", "uid"],
    label: (a) => `Mail lesen (${a.account} #${a.uid})`,
    run: (a) => mailRead(a),
    readOnly: true,
  },
  mail_send: {
    description: "Sendet eine Mail im Namen des Nutzers. Braucht immer seine Freigabe; er sieht vorher den vollständigen Text.",
    props: {
      account: str("Konto", { enum: ["webde", "gmail"] }),
      to: str("Empfänger, mehrere mit Komma"),
      subject: str("Betreff"),
      body: str("Text der Mail"),
      in_reply_to: str("Message-ID der Mail, auf die geantwortet wird"),
    },
    required: ["account", "to", "subject", "body"],
    label: (a) => `Mail senden an ${short(a.to, 40)}`,
    risk: (a) => `Von: ${a.account}\nAn: ${a.to}\nBetreff: ${a.subject}\n\n${a.body}`,
    run: (a) => mailSend(a),
  },
  calendar_list: {
    description: "Listet Termine aus dem Google-Kalender in einem Zeitraum.",
    props: { from: str("Beginn, ISO-Zeit"), to: str("Ende, ISO-Zeit") },
    required: ["from", "to"],
    label: () => "Kalender ansehen",
    run: (a) => calList(a.from, a.to),
    readOnly: true,
  },
  calendar_create: {
    description: "Legt einen Termin in den Google-Kalender an.",
    props: {
      title: str("Titel"),
      start: str("Beginn als ISO-Zeit, oder YYYY-MM-DD für ganztägig"),
      end: str("Ende als ISO-Zeit, oder YYYY-MM-DD für ganztägig (Folgetag)"),
      description: str("Beschreibung"),
      location: str("Ort"),
    },
    required: ["title", "start", "end"],
    label: (a) => `Termin anlegen: ${short(a.title, 40)}`,
    run: (a) => calCreate(a),
  },
  calendar_delete: {
    description: "Löscht einen Termin anhand seiner id. Braucht Freigabe durch den Nutzer.",
    props: { event_id: str("id aus calendar_list") },
    required: ["event_id"],
    label: () => "Termin löschen",
    risk: (a) => `Termin ${a.event_id} wird gelöscht.`,
    run: (a) => calDelete(a.event_id),
  },
};

const SERVER_TOOLS = [
  { type: "web_search_20260318", name: "web_search" },
  { type: "web_fetch_20260318", name: "web_fetch" },
];

/** The heartbeat and subagents only look; they never change anything. */
export function toolDefs(mode: Mode): any[] {
  const names = Object.keys(TOOLS).filter((n) => (mode !== "heartbeat" && mode !== "subagent") || TOOLS[n].readOnly);
  const client = names.map((name) => {
    const t = TOOLS[name];
    return {
      name,
      description: t.description,
      eager_input_streaming: true,
      input_schema: { type: "object", properties: t.props, required: t.required ?? [] },
    };
  });
  return [...SERVER_TOOLS, ...client];
}

export const toolLabel = (name: string, input: any) => {
  try { return TOOLS[name]?.label(input ?? {}) ?? name; } catch { return name; }
};

export const SERVER_TOOL_LABELS: Record<string, string> = { web_search: "Websuche", web_fetch: "Webseite lesen" };

/** Eager input streaming skips server-side validation, so inputs are checked here before anything runs. */
function validate(spec: ToolSpec, input: unknown): string | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return "Eingabe ist kein Objekt";
  const obj = input as Record<string, unknown>;
  for (const key of spec.required ?? []) if (obj[key] === undefined || obj[key] === "") return `Feld fehlt: ${key}`;
  for (const [key, value] of Object.entries(obj)) {
    const p = spec.props[key];
    if (!p) return `Unbekanntes Feld: ${key}`;
    const want = p.type === "integer" ? "number" : (p.type as string);
    if (typeof value !== want) return `Feld ${key} muss ${p.type} sein`;
    if (Array.isArray(p.enum) && !p.enum.includes(value)) return `Feld ${key} muss eines von ${p.enum.join(", ")} sein`;
  }
  return null;
}

const RESULT_CAP = 30_000;

export async function execTool(use: { id: string; name: string; input: unknown }, ctx: ToolCtx): Promise<Record<string, unknown>> {
  const result = (content: Content, is_error = false) => ({ type: "tool_result", tool_use_id: use.id, content, ...(is_error ? { is_error } : {}) });
  const spec = TOOLS[use.name];
  if (!spec || ((ctx.mode === "heartbeat" || ctx.mode === "subagent") && !spec.readOnly)) return result(`Tool ${use.name} ist hier nicht verfügbar.`, true);
  const invalid = validate(spec, use.input);
  if (invalid) return result(JSON.stringify({ INVALID_JSON: invalid, received: use.input }), true);

  const label = spec.label(use.input);
  const state = (s: string) => ctx.emit({ t: "tool", chatId: ctx.chatId, id: use.id, label, state: s });
  try {
    const detail = await spec.risk?.(use.input);
    if (detail) {
      state("wait");
      const answer = await requestApproval(ctx.chatId, use.name, label, detail, ctx.signal);
      if (answer !== "allowed") {
        state("err");
        const why = answer === "denied" ? `${cfg.userName} hat auf Ablehnen getippt` : `${cfg.userName} hat 30 Minuten lang nicht auf die Freigabe-Anfrage reagiert`;
        return result(`${why}. Nicht ausgeführt. Nicht auf anderem Weg erneut versuchen; frag ihn, wie er weitermachen will.`, true);
      }
    }
    state("run");
    let out = await spec.run(use.input, ctx);
    if (typeof out === "string" && out.length > RESULT_CAP) out = `${out.slice(0, RESULT_CAP)}\n[gekürzt]`;
    state("ok");
    return result(out || "(keine Ausgabe)");
  } catch (e: any) {
    state("err");
    return result(String(e?.message ?? e), true);
  }
}
