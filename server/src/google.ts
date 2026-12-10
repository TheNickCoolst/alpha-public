// Google OAuth (one login for Gmail + Calendar) and the Calendar REST calls.
import { cfg } from "./config.ts";
import { kvGet, kvSet } from "./db.ts";

const SCOPES = ["openid", "email", "https://mail.google.com/", "https://www.googleapis.com/auth/calendar.events"];
// The redirect must match what is registered in the Google console, so the changing tunnel address is never used.
const redirectUri = () => `${process.env.ALPHA_PUBLIC_URL || `http://localhost:${cfg.port}`}/oauth/google/callback`;

export const googleConfigured = () => !!(cfg.google.id && cfg.google.secret);
export const googleReady = () => googleConfigured() && !!kvGet("google.refresh");
export const googleEmail = () => kvGet("google.email");

export function googleAuthUrl(state: string): string {
  const q = new URLSearchParams({
    client_id: cfg.google.id, redirect_uri: redirectUri(), response_type: "code",
    scope: SCOPES.join(" "), access_type: "offline", prompt: "consent", state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${q}`;
}

async function tokenRequest(params: Record<string, string>): Promise<any> {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({ client_id: cfg.google.id, client_secret: cfg.google.secret, ...params }),
  });
  const json: any = await res.json();
  if (!res.ok) throw new Error(`Google-Login fehlgeschlagen: ${json.error_description ?? json.error ?? res.status}`);
  return json;
}

export async function googleExchange(code: string): Promise<string> {
  const tok = await tokenRequest({ code, grant_type: "authorization_code", redirect_uri: redirectUri() });
  if (!tok.refresh_token) throw new Error("Google hat kein Refresh-Token geliefert. Zugriff in den Google-Kontoeinstellungen entfernen und erneut anmelden.");
  kvSet("google.refresh", tok.refresh_token);
  cache = { token: tok.access_token, exp: Date.now() + (tok.expires_in - 60) * 1000 };
  const info: any = await (await fetch("https://openidconnect.googleapis.com/v1/userinfo", { headers: { authorization: `Bearer ${tok.access_token}` } })).json();
  kvSet("google.email", info.email ?? "");
  return info.email ?? "";
}

let cache: { token: string; exp: number } | null = null;

export async function googleAccessToken(): Promise<string> {
  if (!googleReady()) throw new Error("Google ist noch nicht verbunden. Der Nutzer muss sich einmal anmelden (Einstellungen der App oder /oauth/google/start am Mac).");
  if (cache && cache.exp > Date.now()) return cache.token;
  const tok = await tokenRequest({ refresh_token: kvGet("google.refresh"), grant_type: "refresh_token" });
  cache = { token: tok.access_token, exp: Date.now() + (tok.expires_in - 60) * 1000 };
  return cache.token;
}

async function cal(path: string, init: RequestInit = {}): Promise<any> {
  const res = await fetch(`https://www.googleapis.com/calendar/v3/calendars/primary${path}`, {
    ...init,
    headers: { authorization: `Bearer ${await googleAccessToken()}`, "content-type": "application/json" },
  });
  if (res.status === 204) return null;
  const json: any = await res.json();
  if (!res.ok) throw new Error(`Kalender-Fehler: ${json.error?.message ?? res.status}`);
  return json;
}

const when = (x: any) => x?.dateTime ?? x?.date ?? "";

export async function calList(from: string, to: string): Promise<string> {
  const q = new URLSearchParams({
    timeMin: new Date(from).toISOString(), timeMax: new Date(to).toISOString(),
    singleEvents: "true", orderBy: "startTime", maxResults: "50",
  });
  const json = await cal(`/events?${q}`);
  if (!json.items?.length) return "Keine Termine in diesem Zeitraum.";
  return json.items
    .map((e: any) => `- ${when(e.start)} bis ${when(e.end)}: ${e.summary ?? "(ohne Titel)"}${e.location ? ` @ ${e.location}` : ""} [id ${e.id}]`)
    .join("\n");
}

export async function calCreate(a: { title: string; start: string; end: string; description?: string; location?: string }): Promise<string> {
  const allDay = /^\d{4}-\d{2}-\d{2}$/.test(a.start);
  const point = (s: string) => (allDay ? { date: s } : { dateTime: new Date(s).toISOString(), timeZone: process.env.TZ });
  const e = await cal("/events", {
    method: "POST",
    body: JSON.stringify({ summary: a.title, description: a.description, location: a.location, start: point(a.start), end: point(a.end) }),
  });
  return `Termin angelegt: ${e.summary} (${when(e.start)}), id ${e.id}`;
}

export async function calDelete(eventId: string): Promise<string> {
  await cal(`/events/${encodeURIComponent(eventId)}`, { method: "DELETE" });
  return "Termin gelöscht.";
}
