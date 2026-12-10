// Live Fish Audio WebSocket TTS stream: forwards LLM text tokens as they arrive and pipes MP3 audio over HTTP.
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { decode, encode } from "@msgpack/msgpack";
import WebSocket from "ws";
import { cfg } from "./config.ts";
import { setting } from "./db.ts";

const sessions = new Map<string, LiveTts>();

export class LiveTts {
  readonly id = randomUUID().slice(0, 12);
  private ws: WebSocket | null = null;
  private ready = false;
  private started = false;
  private closed = false;
  private finished = false;
  private streamEnded = false;
  private failed = false;
  private pendingText = "";
  private sentChars = 0;
  private sentSinceFlush = 0;
  private firstFlushDone = false;
  private linkBuf = "";
  private chunks: Buffer[] = [];
  private res: ServerResponse | null = null;
  private onStart: (id: string) => void;
  private cleanupTimer: NodeJS.Timeout;

  constructor(onStart: (id: string) => void) {
    this.onStart = onStart;
    sessions.set(this.id, this);
    this.cleanupTimer = setTimeout(() => this.dispose(), 90_000);
    this.connect();
  }

  private connect(): void {
    const ws = new WebSocket("wss://api.fish.audio/v1/tts/live", {
      headers: { authorization: `Bearer ${cfg.fishKey}`, model: cfg.fishModel },
    });
    this.ws = ws;
    const voice = setting("voice_id");

    ws.on("open", () => {
      if (this.closed) return ws.terminate();
      ws.send(encode({
        event: "start",
        request: {
          text: "",
          format: "mp3",
          mp3_bitrate: 64,
          latency: "balanced",
          chunk_length: 100,
          ...(voice ? { reference_id: voice } : {}),
        },
      }));
      this.ready = true;
      if (this.pendingText) {
        const t = this.pendingText;
        this.pendingText = "";
        this.sendText(t);
      }
      if (this.finished) this.sendStop();
    });

    ws.on("message", (raw) => {
      if (this.closed) return;
      try {
        const msg = decode(new Uint8Array(raw as Buffer)) as { event?: string; audio?: Uint8Array };
        if (msg.event === "audio" && msg.audio?.length) {
          const buf = Buffer.from(msg.audio);
          this.chunks.push(buf);
          if (this.res && !this.res.destroyed) this.res.write(buf);
        } else if (msg.event === "finish") {
          this.endStream();
        }
      } catch {}
    });

    ws.on("unexpected-response", (_req, resp) => {
      resp.resume();
      this.fail();
    });
    ws.on("error", () => this.fail());
    ws.on("close", () => {
      if (!this.closed && !this.chunks.length) this.fail();
      else this.endStream();
    });
  }

  private sendText(text: string): void {
    if (!text || this.closed) return;
    if (!this.ready || this.ws?.readyState !== 1) {
      this.pendingText += text;
      return;
    }
    this.ws.send(encode({ event: "text", text }));
    this.sentChars += text.length;
    this.sentSinceFlush += text.length;
    const shouldFlush = !this.firstFlushDone
      ? (this.sentSinceFlush >= 10 && /[.!?,;:\n…]/.test(text)) || (this.sentSinceFlush >= 40 && /\s/.test(text))
      : (this.sentSinceFlush >= 35 && /[.!?…:\n]/.test(text)) || (this.sentSinceFlush >= 95 && /[,;\s]/.test(text));
    if (shouldFlush) {
      this.ws.send(encode({ event: "flush" }));
      this.firstFlushDone = true;
      this.sentSinceFlush = 0;
    }
  }

  private sendStop(): void {
    if (this.ready && this.ws?.readyState === 1) {
      this.ws.send(encode({ event: "flush" }));
      this.ws.send(encode({ event: "stop" }));
    }
  }

  /** Strips markdown syntax incrementally and streams spoken text to Fish Audio. */
  push(delta: string): void {
    if (this.closed || this.finished) return;
    const clean = this.cleanDelta(delta);
    if (!clean) return;
    if (!this.started) {
      if (!clean.trim()) return;
      this.started = true;
      this.onStart(this.id);
    }
    this.sendText(clean);
  }

  private cleanDelta(delta: string): string {
    let out = "";
    for (const ch of delta) {
      if (this.linkBuf) {
        this.linkBuf += ch;
        if (this.linkBuf.startsWith("[")) {
          const m = this.linkBuf.match(/^\[([^\]]+)\]\(([^)]*)\)$/);
          if (m) { out += m[1]; this.linkBuf = ""; continue; }
          if (this.linkBuf.length > 200 || (ch === "\n")) { out += this.linkBuf; this.linkBuf = ""; continue; }
          continue;
        }
        if (/\s/.test(ch)) {
          if (!/^https?:\/\//i.test(this.linkBuf)) out += this.linkBuf;
          else out += ch;
          this.linkBuf = "";
          continue;
        }
        if (this.linkBuf.length > 300) this.linkBuf = "";
        continue;
      }
      if (ch === "[" || ch === "h") {
        this.linkBuf = ch;
        continue;
      }
      if ("*_#`>|~".includes(ch)) continue;
      out += ch;
    }
    if (this.linkBuf && !this.linkBuf.startsWith("[") && !"https://".startsWith(this.linkBuf) && !this.linkBuf.startsWith("http")) {
      out += this.linkBuf;
      this.linkBuf = "";
    }
    return out;
  }

  finish(): void {
    if (this.closed || this.finished) return;
    this.finished = true;
    if (this.linkBuf) {
      if (!/^https?:\/\//i.test(this.linkBuf)) this.sendText(this.linkBuf.replace(/[*_#`>|~]/g, ""));
      this.linkBuf = "";
    }
    if (!this.started) {
      this.dispose();
      return;
    }
    this.sendStop();
  }

  abort(): void {
    if (this.closed) return;
    this.dispose();
  }

  private fail(): void {
    this.failed = true;
    if (this.res && !this.res.headersSent) {
      this.res.writeHead(502, { "content-type": "application/json" });
      this.res.end(JSON.stringify({ error: "Fish Audio Live-Stream fehlgeschlagen" }));
    } else if (this.res && !this.res.destroyed) {
      this.res.end();
    }
    this.ws?.terminate();
  }

  private endStream(): void {
    this.streamEnded = true;
    if (this.res && !this.res.destroyed) this.res.end();
    this.res = null;
    this.ws?.close();
    clearTimeout(this.cleanupTimer);
    this.cleanupTimer = setTimeout(() => sessions.delete(this.id), 30_000);
  }

  private dispose(): void {
    this.closed = true;
    clearTimeout(this.cleanupTimer);
    sessions.delete(this.id);
    if (this.res && !this.res.destroyed) this.res.destroy();
    this.res = null;
    this.ws?.terminate();
    this.ws = null;
  }

  attach(_req: IncomingMessage, res: ServerResponse): void {
    if (this.failed && !this.chunks.length) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Fish Audio Live-Stream fehlgeschlagen" }));
      return;
    }
    res.writeHead(200, { "content-type": "audio/mpeg", "cache-control": "no-store" });
    for (const c of this.chunks) {
      if (!res.destroyed) res.write(c);
    }
    if (this.streamEnded || this.closed) {
      res.end();
      return;
    }
    this.res = res;
    res.on("close", () => {
      if (this.res === res) this.res = null;
    });
  }
}

export function serveLiveTts(id: string, req: IncomingMessage, res: ServerResponse): void {
  const s = sessions.get(id);
  if (!s) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Stream nicht gefunden" }));
    return;
  }
  s.attach(req, res);
}
