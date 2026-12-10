// Mail over IMAP/SMTP for web.de (password) and Gmail (Google login or app password).
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import nodemailer from "nodemailer";
import { cfg } from "./config.ts";
import { googleAccessToken, googleEmail, googleReady } from "./google.ts";

interface Account {
  user: string;
  imap: { host: string; port: number };
  smtp: { host: string; port: number; secure: boolean };
  auth: () => Promise<{ pass: string } | { accessToken: string }>;
}

function account(name: string): Account {
  if (name === "webde") {
    if (!cfg.webde.user || !cfg.webde.pass) throw new Error("web.de ist nicht eingerichtet (WEBDE_USER / WEBDE_PASS fehlen in der .env).");
    return {
      user: cfg.webde.user,
      imap: { host: "imap.web.de", port: 993 },
      smtp: { host: "smtp.web.de", port: 587, secure: false },
      auth: async () => ({ pass: cfg.webde.pass }),
    };
  }
  if (name === "gmail") {
    const appPass = cfg.gmail.user && cfg.gmail.pass;
    if (!appPass && !googleReady()) throw new Error("Gmail ist nicht eingerichtet (Google-Login fehlt).");
    return {
      user: appPass ? cfg.gmail.user : googleEmail(),
      imap: { host: "imap.gmail.com", port: 993 },
      smtp: { host: "smtp.gmail.com", port: 465, secure: true },
      auth: async () => (appPass ? { pass: cfg.gmail.pass } : { accessToken: await googleAccessToken() }),
    };
  }
  throw new Error(`Unbekanntes Konto: ${name}`);
}

export function mailAccounts(): string[] {
  const out: string[] = [];
  if (cfg.webde.user && cfg.webde.pass) out.push("webde");
  if ((cfg.gmail.user && cfg.gmail.pass) || googleReady()) out.push("gmail");
  return out;
}

async function withImap<T>(name: string, folder: string, fn: (c: ImapFlow) => Promise<T>): Promise<T> {
  const acc = account(name);
  const client = new ImapFlow({ ...acc.imap, secure: true, auth: { user: acc.user, ...(await acc.auth()) }, logger: false });
  await client.connect();
  try {
    const lock = await client.getMailboxLock(folder);
    try {
      return await fn(client);
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }
}

const addr = (list?: { name?: string; address?: string }[]) => (list ?? []).map((a) => (a.name ? `${a.name} <${a.address}>` : a.address)).join(", ");

export async function mailList(a: { account: string; folder?: string; unread_only?: boolean; limit?: number; search?: string }): Promise<string> {
  return withImap(a.account, a.folder ?? "INBOX", async (c) => {
    const query: any = a.unread_only ? { seen: false } : { all: true };
    if (a.search) query.or = [{ subject: a.search }, { from: a.search }, { body: a.search }];
    const uids = (await c.search(query, { uid: true })) || [];
    const pick = uids.slice(-Math.min(a.limit ?? 15, 50));
    if (!pick.length) return "Keine passenden Mails.";
    const lines: string[] = [];
    for await (const m of c.fetch(pick, { envelope: true, flags: true }, { uid: true })) {
      const unread = m.flags?.has("\\Seen") ? "" : " [ungelesen]";
      lines.push(`uid ${m.uid}${unread} | ${m.envelope?.date ? new Date(m.envelope.date).toISOString().slice(0, 16) : ""} | ${addr(m.envelope?.from)} | ${m.envelope?.subject ?? "(kein Betreff)"}`);
    }
    return lines.reverse().join("\n");
  });
}

export async function mailRead(a: { account: string; uid: number; folder?: string }): Promise<string> {
  return withImap(a.account, a.folder ?? "INBOX", async (c) => {
    const m = await c.fetchOne(String(a.uid), { source: true }, { uid: true });
    if (!m || !m.source) return "Mail nicht gefunden.";
    const p = await simpleParser(m.source);
    const body = (p.text ?? "").trim().slice(0, 20_000);
    const files = p.attachments.map((x) => x.filename).filter(Boolean).join(", ");
    return `Von: ${p.from?.text ?? ""}\nAn: ${Array.isArray(p.to) ? p.to.map((t) => t.text).join(", ") : p.to?.text ?? ""}\nDatum: ${p.date?.toISOString() ?? ""}\nBetreff: ${p.subject ?? ""}\nMessage-ID: ${p.messageId ?? ""}${files ? `\nAnhänge: ${files}` : ""}\n\n${body}`;
  });
}

export async function mailSend(a: { account: string; to: string; subject: string; body: string; in_reply_to?: string }): Promise<string> {
  const acc = account(a.account);
  const cred = await acc.auth();
  const auth = "pass" in cred ? { user: acc.user, pass: cred.pass } : { type: "OAuth2" as const, user: acc.user, accessToken: cred.accessToken };
  const transport = nodemailer.createTransport({ ...acc.smtp, auth });
  const info = await transport.sendMail({
    from: acc.user, to: a.to, subject: a.subject, text: a.body,
    ...(a.in_reply_to ? { inReplyTo: a.in_reply_to, references: a.in_reply_to } : {}),
  });
  return `Gesendet an ${a.to} (${info.messageId}).`;
}
