// Executes operations on this Mac. Shared by the full server (in-process) and the bridge client.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface MacResult { ok: boolean; text: string; image?: string }

const OUT_CAP = 30_000;

function run(cmd: string, args: string[], opts: { cwd?: string; timeoutMs?: number; input?: string } = {}): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, timeout: opts.timeoutMs ?? 60_000, killSignal: "SIGKILL" });
    let out = "";
    const add = (d: Buffer) => { if (out.length < OUT_CAP) out += d.toString(); };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    if (opts.input !== undefined) {
      child.stdin.write(opts.input);
      child.stdin.end();
    }
    child.on("error", (e) => resolve({ code: 127, out: String(e.message) }));
    child.on("close", (code, sig) => {
      if (out.length >= OUT_CAP) out = out.slice(0, OUT_CAP) + "\n[Ausgabe gekürzt]";
      resolve({ code: code ?? (sig ? 137 : 1), out: sig ? `${out}\n[abgebrochen: ${sig}, Zeitlimit?]` : out });
    });
  });
}

function expand(p: string): string {
  if (p === "~" || p.startsWith("~/")) p = path.join(os.homedir(), p.slice(1));
  return path.resolve(os.homedir(), p);
}

export async function macExec(op: string, a: any): Promise<MacResult> {
  try {
    switch (op) {
      case "shell": {
        const cwd = a.cwd ? expand(a.cwd) : os.homedir();
        const r = await run("/bin/zsh", ["-lc", a.command], { cwd, timeoutMs: Math.min(a.timeout_s ?? 60, 600) * 1000 });
        return { ok: r.code === 0, text: `exit ${r.code}\n${r.out}`.trim() };
      }
      case "read_file": {
        const buf = await readFile(expand(a.path));
        if (buf.subarray(0, 4000).includes(0)) return { ok: false, text: `Binärdatei (${buf.length} Bytes), nicht als Text lesbar.` };
        const max = a.max_chars ?? 40_000;
        const s = buf.toString("utf8");
        return { ok: true, text: s.length > max ? `${s.slice(0, max)}\n[gekürzt, ${s.length} Zeichen gesamt]` : s };
      }
      case "write_file": {
        const p = expand(a.path);
        await mkdir(path.dirname(p), { recursive: true });
        await (a.append ? appendFile(p, a.content) : writeFile(p, a.content));
        return { ok: true, text: `Geschrieben: ${p} (${a.content.length} Zeichen)` };
      }
      case "edit_file": {
        const p = expand(a.path);
        const content = await readFile(p, "utf8");
        if (!content.includes(a.old_text)) return { ok: false, text: "Zu ersetzender Text nicht gefunden." };
        const count = content.split(a.old_text).length - 1;
        if (!a.replace_all && count > 1) return { ok: false, text: `Text kommt ${count}x vor; bitte eindeutiger wählen oder replace_all=true setzen.` };
        const updated = a.replace_all ? content.replaceAll(a.old_text, a.new_text) : content.replace(a.old_text, a.new_text);
        await writeFile(p, updated);
        return { ok: true, text: `Bearbeitet: ${p} (${a.replace_all ? count : 1} Stelle(n))` };
      }
      case "list_dir": {
        const dir = expand(a.path || "~");
        const entries = await readdir(dir, { withFileTypes: true });
        const limit = Math.min(a.limit ?? 100, 300);
        const filtered = entries.filter((e) => a.hidden || !e.name.startsWith("."));
        const rows = await Promise.all(
          filtered.slice(0, limit).map(async (e) => {
            const st = await stat(path.join(dir, e.name)).catch(() => null);
            const size = e.isDirectory() ? "-" : st ? `${st.size}B` : "?";
            const mtime = st ? st.mtime.toISOString().slice(0, 16).replace("T", " ") : "";
            return { mtimeMs: st?.mtimeMs ?? 0, line: `${e.isDirectory() ? "dir " : "file"} ${mtime} ${size.padStart(10)}  ${e.name}` };
          }),
        );
        rows.sort((x, y) => y.mtimeMs - x.mtimeMs);
        const tail = filtered.length > limit ? `\n[+${filtered.length - limit} weitere Einträge]` : "";
        return { ok: true, text: `${dir} (${filtered.length} Einträge):\n${rows.map((r) => r.line).join("\n")}${tail}` };
      }
      case "find": {
        const scope = expand(a.dir || "~");
        const args = a.name
          ? ["-onlyin", scope, "-name", a.query]
          : ["-onlyin", scope, a.query];
        const r = await run("/usr/bin/mdfind", args, { timeoutMs: 20_000 });
        if (r.code !== 0) return { ok: false, text: r.out };
        const lines = r.out.split("\n").filter(Boolean);
        const max = Math.min(a.limit ?? 40, 100);
        return { ok: true, text: lines.length ? `${lines.slice(0, max).join("\n")}${lines.length > max ? `\n[+${lines.length - max} weitere]` : ""}` : "Keine Treffer." };
      }
      case "clipboard_read": {
        const r = await run("/usr/bin/pbpaste", []);
        return { ok: r.code === 0, text: r.out || "(Zwischenablage ist leer)" };
      }
      case "clipboard_write": {
        const r = await run("/usr/bin/pbcopy", [], { input: String(a.text ?? "") });
        return { ok: r.code === 0, text: r.code === 0 ? `In Zwischenablage kopiert (${String(a.text ?? "").length} Zeichen).` : r.out };
      }
      case "notify": {
        const esc = (s: string) => JSON.stringify(String(s ?? ""));
        const script = `display notification ${esc(a.body)} with title ${esc(a.title || "Alpha")}`;
        const r = await run("/usr/bin/osascript", ["-e", script]);
        return { ok: r.code === 0, text: r.code === 0 ? "Benachrichtigung auf dem Mac angezeigt." : r.out };
      }
      case "media": {
        const act = a.action as string;
        const volScript = act === "set_volume"
          ? `set volume output volume ${Math.max(0, Math.min(100, Number(a.volume ?? 50)))}`
          : act === "volume_up" ? "set volume output volume ((output volume of (get volume settings)) + 10)"
          : act === "volume_down" ? "set volume output volume ((output volume of (get volume settings)) - 10)"
          : act === "mute" ? "set volume output muted (not (output muted of (get volume settings)))"
          : act === "status" ? `set v to get volume settings\nset out to "Lautstärke: " & (output volume of v) & "% (stumm: " & (output muted of v) & ")"\ntry\nif application "Music" is running then tell application "Music" to set out to out & "\\nMusic: " & (player state as string) & (if player state is playing then " — " & name of current track & " (" & artist of current track & ")" else "")\nend try\ntry\nif application "Spotify" is running then tell application "Spotify" to set out to out & "\\nSpotify: " & (player state as string) & (if player state is playing then " — " & name of current track & " (" & artist of current track & ")" else "")\nend try\nreturn out`
          : `set targetApp to ""\nif application "Spotify" is running then set targetApp to "Spotify"\nif targetApp is "" and application "Music" is running then set targetApp to "Music"\nif targetApp is "" then return "Weder Spotify noch Apple Music läuft."\nif targetApp is "Spotify" then\ntell application "Spotify" to ${act === "next" ? "next track" : act === "prev" ? "previous track" : "playpause"}\nelse\ntell application "Music" to ${act === "next" ? "next track" : act === "prev" ? "previous track" : "playpause"}\nend if\nreturn "OK (" & targetApp & ")"`;
        const r = await run("/usr/bin/osascript", ["-e", volScript]);
        return { ok: r.code === 0, text: r.out.trim() || (r.code === 0 ? "ok" : `exit ${r.code}`) };
      }
      case "read_image": {
        const src = expand(a.path);
        if (!existsSync(src)) return { ok: false, text: `Datei nicht gefunden: ${src}` };
        const tmp = path.join(os.tmpdir(), `alpha-img-${randomUUID()}.jpg`);
        const conv = await run("/usr/bin/sips", ["-s", "format", "jpeg", "-Z", "1568", "-s", "formatOptions", "75", src, "--out", tmp]);
        if (conv.code !== 0 || !existsSync(tmp)) return { ok: false, text: `Konnte Bild nicht lesen: ${conv.out}` };
        const image = (await readFile(tmp)).toString("base64");
        await unlink(tmp).catch(() => {});
        return { ok: true, text: `Bild geladen: ${src}`, image };
      }
      case "exists":
        return { ok: true, text: existsSync(expand(a.path)) ? "1" : "0" };
      case "open": {
        const args = a.app ? ["-a", a.app] : [];
        if (a.target) args.push(/^[a-z][a-z0-9+.-]*:/i.test(a.target) ? a.target : expand(a.target));
        const r = await run("/usr/bin/open", args);
        return { ok: r.code === 0, text: r.code === 0 ? "Geöffnet." : r.out };
      }
      case "applescript": {
        const r = await run("/usr/bin/osascript", ["-e", a.script], { timeoutMs: 120_000 });
        return { ok: r.code === 0, text: r.out.trim() || (r.code === 0 ? "ok" : `exit ${r.code}`) };
      }
      case "screenshot": {
        const tmp = path.join(os.tmpdir(), `alpha-${randomUUID()}.jpg`);
        const shot = await run("/usr/sbin/screencapture", ["-x", "-t", "jpg", tmp]);
        if (shot.code !== 0 || !existsSync(tmp)) return { ok: false, text: `Screenshot fehlgeschlagen: ${shot.out || "keine Berechtigung für Bildschirmaufnahme?"}` };
        await run("/usr/bin/sips", ["-Z", "1568", "-s", "formatOptions", "70", tmp]);
        const image = (await readFile(tmp)).toString("base64");
        await unlink(tmp).catch(() => {});
        return { ok: true, text: "Screenshot aufgenommen.", image };
      }
      default:
        return { ok: false, text: `Unbekannte Operation: ${op}` };
    }
  } catch (e: any) {
    return { ok: false, text: String(e?.message ?? e) };
  }
}
