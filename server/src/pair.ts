// Pairing page and APK download, served on the Mac: by the full server, or by the bridge when Alpha lives in the cloud.
import { createReadStream, existsSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import QRCode from "qrcode";
import { cfg, ROOT } from "./config.ts";

const apkPath = () => process.env.ALPHA_APK || path.join(ROOT, "..", "app", "build", "app", "outputs", "flutter-apk", "app-release.apk");

export function lanUrl(): string {
  const ip = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address;
  return `http://${ip ?? "localhost"}:${cfg.port}`;
}

/** True only for a browser on this machine; requests that came through a tunnel or proxy carry forwarding headers. */
export const isLocal = (req: IncomingMessage) =>
  /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? "") &&
  !req.headers["x-forwarded-for"] && !req.headers["cf-connecting-ip"] &&
  ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "");

/**
 * @param publicUrl address the phone uses from anywhere (tunnel or cloud server)
 * @param lan address inside the home WLAN, or "" when Alpha does not run on this Mac
 */
export async function pairHtml(publicUrl: string, lan: string): Promise<string> {
  const payload = JSON.stringify({ v: 1, url: publicUrl || null, lan, token: cfg.token });
  const svg = await QRCode.toString(payload, { type: "svg", margin: 1, width: 340 });
  const apkQr = existsSync(apkPath()) ? await QRCode.toString(`${lanUrl()}/apk`, { type: "svg", margin: 1, width: 200 }) : "";
  return `<!doctype html><meta charset="utf-8"><title>Alpha koppeln</title>
<body style="font-family:-apple-system,sans-serif;background:#0d0f14;color:#e8eaf0;display:grid;place-items:center;min-height:100vh;margin:0">
<div style="text-align:center;max-width:420px;padding:24px">
${apkQr ? `<h2 style="font-weight:600">1. App installieren</h2>
<p>Mit der Handy-Kamera scannen (Handy im selben WLAN) und die APK installieren.</p>
<div style="background:#fff;border-radius:16px;padding:10px;display:inline-block">${apkQr}</div>
<p style="opacity:.7;font-size:14px">${lanUrl()}/apk</p>` : ""}
<h2 style="font-weight:600">${apkQr ? "2. " : ""}Alpha koppeln</h2>
<p>In der App: Einstellungen, dann „QR-Code scannen“.</p>
<div style="background:#fff;border-radius:16px;padding:12px;display:inline-block">${svg}</div>
<p style="opacity:.7;font-size:14px">Von überall: ${publicUrl || "kein Tunnel aktiv"}${lan ? `<br>Im WLAN: ${lan}` : ""}</p>
</div>`;
}

/** The APK holds no secrets, but it is only handed out inside the home network. */
export function sendApk(req: IncomingMessage, res: ServerResponse): void {
  const file = apkPath();
  if (req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"] || !existsSync(file)) {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
    return;
  }
  res.writeHead(200, {
    "content-type": "application/vnd.android.package-archive",
    "content-length": statSync(file).size,
    "content-disposition": 'attachment; filename="Alpha.apk"',
  });
  createReadStream(file).pipe(res);
}
