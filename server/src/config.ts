import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const envFile = path.join(ROOT, ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
process.env.TZ ||= "Europe/Berlin";

export const DATA_DIR = process.env.ALPHA_DATA_DIR || path.join(ROOT, "data");
export const MEDIA_DIR = path.join(DATA_DIR, "media");
mkdirSync(MEDIA_DIR, { recursive: true });

function ensureToken(): string {
  if (process.env.ALPHA_TOKEN) return process.env.ALPHA_TOKEN;
  const file = path.join(DATA_DIR, "token");
  if (existsSync(file)) return readFileSync(file, "utf8").trim();
  const token = randomBytes(24).toString("base64url");
  writeFileSync(file, token, { mode: 0o600 });
  return token;
}

const env = (k: string) => process.env[k] || "";

export const cfg = {
  port: Number(env("PORT") || 8787),
  token: ensureToken(),
  userName: env("ALPHA_USER_NAME") || "User",
  // Mac tools run in-process when the server itself runs on a Mac.
  localBridge: process.platform === "darwin" && env("ALPHA_LOCAL_BRIDGE") !== "0",
  tunnel: env("ALPHA_TUNNEL") === "1",
  publicUrl: env("ALPHA_PUBLIC_URL"),
  fallbacks: env("ALPHA_FALLBACKS") !== "0",
  dailyBudgetUsd: Number(env("ALPHA_DAILY_BUDGET_USD") || 5),
  fishKey: env("FISH_API_KEY"),
  fishModel: env("FISH_MODEL") || "s2.1-pro-free",
  elevenKey: env("ELEVENLABS_API_KEY"),
  webde: { user: env("WEBDE_USER"), pass: env("WEBDE_PASS") },
  gmail: { user: env("GMAIL_USER"), pass: env("GMAIL_APP_PASS") },
  google: { id: env("GOOGLE_CLIENT_ID"), secret: env("GOOGLE_CLIENT_SECRET") },
};
