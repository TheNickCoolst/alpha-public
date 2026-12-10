// One turn at a time per chat. Everything that writes to a chat's history goes through this queue,
// so rows from two sources never interleave inside a tool-call/tool-result pair.
import { setting } from "./db.ts";
import { broadcast } from "./hub.ts";
import { contextNote, errorText, runTurn } from "./llm.ts";
import { autoTitle, saveImage, saveMsg } from "./store.ts";
import type { Mode } from "./tools.ts";

const chains = new Map<string, Promise<unknown>>();
const running = new Map<string, AbortController>();

export function enqueue<T>(chatId: string, job: () => Promise<T>): Promise<T> {
  const next = (chains.get(chatId) ?? Promise.resolve()).then(job, job);
  chains.set(chatId, next.catch(() => {}));
  return next;
}

export const isRunning = (chatId: string) => running.has(chatId);
export const stopTurn = (chatId: string) => running.get(chatId)?.abort();

export interface Submit { chatId: string; text: string; images?: string[]; mode: Mode; meta?: Record<string, unknown> }

/** Queues a user (or task) message and resolves with Alpha's final text once her turn is over. */
export function submit(s: Submit): Promise<string> {
  return enqueue(s.chatId, async () => {
    const ac = new AbortController();
    running.set(s.chatId, ac);
    const content = [
      ...(s.images ?? []).map((b64) => ({ type: "image_ref", file: saveImage(b64) })),
      { type: "text", text: s.text || "(Bild)" },
    ];
    saveMsg(s.chatId, "user", content, s.meta);
    saveMsg(s.chatId, "system", [{ type: "text", text: contextNote(s.mode) }]);
    if (s.mode === "chat" || s.mode === "call") autoTitle(s.chatId, s.text);
    broadcast({ t: "start", chatId: s.chatId, mode: s.mode });

    const model = (s.mode === "call" && setting("call_model")) || setting("model");
    let final = "";
    let error: string | undefined;
    try {
      final = await runTurn({ chatId: s.chatId, mode: s.mode, model, emit: broadcast, signal: ac.signal });
    } catch (e) {
      if (!ac.signal.aborted) {
        error = errorText(e);
        console.error(`[turn ${s.chatId}]`, e);
      }
    } finally {
      running.delete(s.chatId);
    }
    broadcast({ t: "done", chatId: s.chatId, mode: s.mode, preview: final.slice(0, 240), error, stopped: ac.signal.aborted }, s.mode === "chat");
    return final;
  });
}
