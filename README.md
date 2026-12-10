# Alpha

Persönliche KI-Agentin. Drei Teile:

- `server/` Alphas Kern (Node 22, TypeScript ohne Build-Schritt): Claude API, Gedächtnis (SQLite), Freigaben, geplante Aufgaben, Hintergrund-Checks, Mail, Kalender, Stimme.
- `app/` Android-App (Flutter): Chats, Anrufe mit Kamera, Freigabe-Karten, Pushes.
- `alpha.sh` startet Server und Cloudflare-Tunnel auf dem Mac.

## Starten

```sh
./alpha.sh             # Vordergrund
./alpha.sh autostart   # dauerhaft, startet bei jedem Login
./alpha.sh stop        # Dauerbetrieb beenden
```

Koppeln: am Mac `http://localhost:8787/pair` öffnen, in der App unter Einstellungen den QR-Code scannen.
Die Tunnel-Adresse ändert sich bei jedem Neustart des Servers; dann neu scannen. Im Heim-WLAN verbindet sich die App auch ohne Tunnel.

## APK bauen

```sh
cd app && flutter build apk --release
# Ergebnis: app/build/app/outputs/flutter-apk/app-release.apk
```

## Einrichten (`server/.env`, Vorlage in `server/.env.example`)

| Was | Variablen | Hinweis |
|---|---|---|
| Gehirn | `ANTHROPIC_API_KEY` | Pflicht |
| Stimme | `FISH_API_KEY` | Ohne Key spricht die Handy-Stimme. Voice-ID in der App einstellbar. |
| Spracherkennung | `ELEVENLABS_API_KEY` | Für Speech-to-Text (Scribe v2) im Anruf und Chat. Ohne Key nutzt die App die Android-Spracherkennung. |
| web.de | `WEBDE_USER`, `WEBDE_PASS` | In web.de unter E-Mail, Einstellungen, POP3/IMAP den Abruf aktivieren. |
| Google | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | OAuth-Client (Typ Web) in der Google Cloud Console, Gmail API und Calendar API aktivieren, Redirect-URI `http://localhost:8787/oauth/google/callback`. Danach am Mac `http://localhost:8787/oauth/google/start` öffnen. |
| Budget | `ALPHA_DAILY_BUDGET_USD` | Standard 5. Ist es erreicht, pausieren Hintergrund-Aufgaben bis zum nächsten Tag. |

Nach Änderungen an der `.env` den Server neu starten.

## Was Alpha ohne Rückfrage darf

Lesen, Suchen, Recherchieren, Apps öffnen, neue Dateien im Home-Verzeichnis anlegen, Gedächtnis und Aufgaben pflegen, Termine anlegen.
Freigabe in der App brauchen: alle Terminal-Befehle, die nicht rein lesend sind, das Überschreiben von Dateien, System- und Konfigurationsdateien, alles, was nach Zugangsdaten aussieht, AppleScript, Mails senden, Termine löschen. Die Regeln stehen in `server/src/tools.ts`.

## Railway (24/7)

Alpha läuft auf Railway: `https://<dein-service>.up.railway.app` (Volume `/data` für Gedächtnis, Chats, Aufgaben).
Auf dem Mac läuft nur noch die Bridge, über die Alpha den Mac steuert. Ist der Mac aus, geht alles außer der Mac-Steuerung weiter.

- `server/.env` enthält `ALPHA_SERVER_URL=<Railway-Adresse>`. Damit startet `./alpha.sh` (und `./alpha.sh autostart`) die Bridge statt des ganzen Servers. Zeile löschen, dann läuft Alpha wieder komplett auf dem Mac mit Tunnel.
- Koppeln wie gehabt: `http://localhost:8787/pair` am Mac öffnen, QR in der App scannen. Die Adresse bleibt fest.
- Schlüssel für Railway stehen dort als Variablen, nicht in der `.env`: `railway variables --set NAME=wert` in `server/` (z. B. `WEBDE_USER`, `WEBDE_PASS`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`). Google-Redirect: `<Railway-Adresse>/oauth/google/callback`.
- Neue Version ausrollen: `cd server && railway up`. Logs: `railway logs`.
