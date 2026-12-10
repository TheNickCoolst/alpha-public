import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

const tmpDir = mkdtempSync(path.join(os.tmpdir(), "alpha-test-"));
process.env.ALPHA_DATA_DIR = tmpDir;
process.env.ALPHA_TOKEN = "test-token";

const { shellRisk, execTool, toolDefs } = await import("../src/tools.ts");
const { memorySave, memorySearch, memoryUpdate, memoryDelete, memoryProfile } = await import("../src/memory.ts");
const { createTask, listTasks, dueTasks, markRun, deleteTask } = await import("../src/tasks.ts");
const { ensureMainChat, createChat, renameChat, deleteChat, listChats, saveMsg, displayMessages } = await import("../src/store.ts");

after(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("shellRisk", () => {
  it("allows read-only commands", () => {
    assert.equal(shellRisk("ls -la ~/Desktop"), null);
    assert.equal(shellRisk("git status && git log -n 5"), null);
    assert.equal(shellRisk("scutil --get ComputerName"), null);
    assert.equal(shellRisk("ps aux | grep node"), null);
  });

  it("requires approval for mutations, redirects, and sensitive files", () => {
    assert.ok(shellRisk("rm -rf ~/tmp/foo"));
    assert.ok(shellRisk("echo hello > out.txt"));
    assert.ok(shellRisk("cat ~/.ssh/id_rsa"));
    assert.ok(shellRisk("cat server/.env"));
    assert.ok(shellRisk("find . -delete"));
    assert.ok(shellRisk("ls $(rm foo)"));
  });
});

describe("memory", () => {
  it("saves, updates, searches, and deletes entries", () => {
    const id = memorySave("Mag starken Espresso am Morgen", "vorliebe", true);
    assert.ok(id > 0);
    assert.match(memorySearch("Espresso"), new RegExp(`#${id}`));
    assert.ok(memoryUpdate(id, { text: "Mag doppelten Espresso und KI-Tools", important: true }));
    // Supports 2-char keywords like KI
    assert.match(memorySearch("KI"), /doppelten Espresso/);
    assert.match(memoryProfile(), /doppelten Espresso/);
    assert.equal(memoryDelete(id), true);
    assert.equal(memorySearch("doppelten Espresso"), "Nichts dazu im Gedächtnis.");
  });
});

describe("tasks", () => {
  it("creates, schedules, advances, and deletes tasks", () => {
    const t = createTask({
      title: "Morgenbriefing",
      prompt: "Fasse Termine zusammen",
      kind: "daily",
      time: "08:30",
    });
    assert.equal(t.kind, "daily");
    assert.ok(listTasks().some((x) => x.id === t.id));
    assert.equal(dueTasks(Date.now() - 10_000).some((x) => x.id === t.id), false);

    const once = createTask({
      title: "Einmalig",
      prompt: "Ping",
      kind: "once",
      at: new Date(Date.now() + 60_000).toISOString(),
    });
    assert.ok(dueTasks(Date.now() + 120_000).some((x) => x.id === once.id));
    markRun(once, Date.now() + 60_000);
    assert.equal(listTasks().some((x) => x.id === once.id), false);

    assert.throws(() => createTask({ title: "Past", prompt: "x", kind: "once", at: "2020-01-01T10:00" }));
    assert.equal(deleteTask(t.id), true);
  });
});

describe("store", () => {
  it("manages chats, renames, protects main, and shapes assistant images", () => {
    ensureMainChat();
    assert.equal(deleteChat("main"), false);
    assert.equal(renameChat("main", "Geht nicht"), false);

    const chat = createChat("Alt");
    assert.equal(renameChat(chat.id, "Neu"), true);
    assert.ok(listChats().some((c) => c.id === chat.id && c.title === "Neu"));

    saveMsg(chat.id, "user", [{ type: "text", text: "Zeig Screenshot" }]);
    saveMsg(chat.id, "assistant", [{ type: "text", text: "Hier ist er." }], {
      images: ["shot-1.jpg"],
      sources: [{ title: "Example", url: "https://example.com" }],
    });

    const msgs = displayMessages(chat.id);
    assert.equal(msgs.length, 2);
    assert.deepEqual(msgs[1].images, ["shot-1.jpg"]);
    assert.equal(msgs[1].sources[0].url, "https://example.com");
    assert.equal(deleteChat(chat.id), true);
  });
});

describe("tools", () => {
  it("validates schemas, isolates js_eval, and restricts heartbeat/subagent modes", async () => {
    const hbNames = toolDefs("heartbeat").map((t) => t.name);
    assert.ok(!hbNames.includes("mac_shell"));
    assert.ok(!hbNames.includes("subagent"));

    const subNames = toolDefs("subagent").map((t) => t.name);
    assert.ok(subNames.includes("js_eval"));
    assert.ok(!subNames.includes("subagent"));

    const events: any[] = [];
    const ctx = { chatId: "main", mode: "chat" as const, emit: (e: any) => events.push(e) };

    const ok = await execTool({ id: "t1", name: "js_eval", input: { code: "6 * 7" } }, ctx);
    assert.equal(ok.content, "42");
    assert.equal(ok.is_error, undefined);

    const blocked = await execTool({ id: "t2", name: "js_eval", input: { code: "process.exit(1)" } }, ctx);
    assert.equal(blocked.is_error, true);

    const bad = await execTool({ id: "t3", name: "js_eval", input: { code: 123 } }, ctx);
    assert.equal(bad.is_error, true);
    assert.match(String(bad.content), /INVALID_JSON/);
  });
});
