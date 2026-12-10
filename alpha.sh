#!/bin/zsh
# Startet Alpha auf diesem Mac.
# Steht ALPHA_SERVER_URL in server/.env, läuft Alpha in der Cloud und hier nur die Mac-Bridge.
# Sonst läuft der ganze Server hier, mit Cloudflare-Tunnel für den Zugriff von unterwegs.
#   ./alpha.sh            Im Vordergrund starten
#   ./alpha.sh autostart  Als Hintergrunddienst einrichten (startet bei jedem Login)
#   ./alpha.sh stop       Hintergrunddienst entfernen
set -e
DIR="${0:A:h}"
PLIST="$HOME/Library/LaunchAgents/de.alpha.server.plist"
NODE="$(command -v node)"
if grep -q '^ALPHA_SERVER_URL=.' "$DIR/server/.env" 2>/dev/null; then
  ENTRY=src/bridge-client.ts TUNNEL=0
else
  ENTRY=src/main.ts TUNNEL=1
fi

case "${1:-run}" in
  run)
    cd "$DIR/server"
    ALPHA_TUNNEL=$TUNNEL exec "$NODE" --disable-warning=ExperimentalWarning $ENTRY
    ;;
  autostart)
    mkdir -p "$DIR/server/data"
    cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>de.alpha.server</string>
  <key>ProgramArguments</key><array>
    <string>$NODE</string><string>--disable-warning=ExperimentalWarning</string><string>$ENTRY</string>
  </array>
  <key>WorkingDirectory</key><string>$DIR/server</string>
  <key>EnvironmentVariables</key><dict>
    <key>ALPHA_TUNNEL</key><string>$TUNNEL</string>
    <key>PATH</key><string>$PATH</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$DIR/server/data/alpha.log</string>
  <key>StandardErrorPath</key><string>$DIR/server/data/alpha.log</string>
</dict></plist>
PL
    launchctl unload "$PLIST" 2>/dev/null || true
    launchctl load "$PLIST"
    echo "Alpha läuft jetzt dauerhaft. Log: $DIR/server/data/alpha.log"
    ;;
  stop)
    launchctl unload "$PLIST" 2>/dev/null || true
    rm -f "$PLIST"
    echo "Hintergrunddienst entfernt."
    ;;
  *) echo "Unbekannt: $1 (run | autostart | stop)"; exit 1 ;;
esac
