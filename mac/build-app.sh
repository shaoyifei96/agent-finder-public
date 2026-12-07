#!/bin/bash
# Builds Agent Finder as a native Mac app (Swift + WebKit) with the code bundled inside.
#
#   ./mac/build-app.sh dev            -> ~/Applications/Agent Finder Dev.app, from your working
#                                        tree (uncommitted changes included). Port 4778.
#   ./mac/build-app.sh release [ref]  -> ~/Applications/Agent Finder.app, from a commit
#                                        (default: main). Port 4777.
#
# Both apps share your data in ~/.agent-finder (tickets, findings, filing, titles);
# the dev app keeps its own index cache and log (server-dev.log).
set -euo pipefail
SRC="$(cd "$(dirname "$0")/.." && pwd)"
CHANNEL="${1:-dev}"
REF="${2:-main}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

case "$CHANNEL" in
  dev)
    NAME="Agent Finder Dev"; BUNDLE_ID="local.agent-finder.dev"; PORT=4778
    CODE="$SRC"
    VERSION="dev $(git -C "$SRC" rev-parse --short HEAD 2>/dev/null || echo '?')$(git -C "$SRC" diff --quiet HEAD 2>/dev/null || echo '+changes')"
    ;;
  release)
    NAME="Agent Finder"; BUNDLE_ID="local.agent-finder"; PORT=4777
    COMMIT="$(git -C "$SRC" rev-parse --short "$REF^{commit}")"
    CODE="$TMP/code"; mkdir "$CODE"
    git -C "$SRC" archive "$COMMIT" | tar -x -C "$CODE"
    if git -C "$SRC" diff --quiet "$COMMIT" -- package-lock.json && [ -d "$SRC/node_modules" ]; then
      rsync -a "$SRC/node_modules" "$CODE/"
    else
      (cd "$CODE" && npm ci --silent)
    fi
    VERSION="release $COMMIT"
    ;;
  *) echo "usage: $0 dev | release [git-ref]" >&2; exit 1 ;;
esac
DEST="${AF_APPS_DIR:-$HOME/Applications}/$NAME.app"

swiftc -O "$CODE/mac/AgentFinder.swift" -o "$TMP/AgentFinder" -framework Cocoa -framework WebKit -framework AVFoundation

rm -rf "$DEST"
mkdir -p "$DEST/Contents/MacOS" "$DEST/Contents/Resources/app"
cp "$TMP/AgentFinder" "$DEST/Contents/MacOS/AgentFinder"
rsync -a --delete --exclude mac --exclude .git "$CODE/" "$DEST/Contents/Resources/app/"

if swift "$CODE/mac/icon.swift" "$TMP/icon.png" 2>/dev/null; then
  mkdir "$TMP/AppIcon.iconset"
  for s in 16 32 128 256 512; do
    sips -z $s $s "$TMP/icon.png" --out "$TMP/AppIcon.iconset/icon_${s}x${s}.png" >/dev/null
    sips -z $((s*2)) $((s*2)) "$TMP/icon.png" --out "$TMP/AppIcon.iconset/icon_${s}x${s}@2x.png" >/dev/null
  done
  iconutil -c icns "$TMP/AppIcon.iconset" -o "$DEST/Contents/Resources/AppIcon.icns"
fi

cat > "$DEST/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>$NAME</string>
  <key>CFBundleDisplayName</key><string>$NAME</string>
  <key>CFBundleIdentifier</key><string>$BUNDLE_ID</string>
  <key>CFBundleVersion</key><string>0.2.0</string>
  <key>AFVersion</key><string>$VERSION</string>
  <key>AFChannel</key><string>$CHANNEL</string>
  <key>AFPort</key><string>$PORT</string>
  <key>CFBundleShortVersionString</key><string>0.2.0</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>AgentFinder</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict>
</plist>
EOF

codesign --force --deep -s - "$DEST" >/dev/null 2>&1 || true
touch "$DEST"
echo "Built: $DEST ($VERSION)"
if [ "$CHANNEL" = dev ] && pgrep -qf "$DEST/Contents/MacOS/AgentFinder"; then
  # Restart the dev app so it runs what was just built.
  osascript -e "quit app \"$DEST\"" >/dev/null 2>&1 || true
  for _ in $(seq 1 20); do pgrep -qf "$DEST/Contents/MacOS/AgentFinder" || break; /bin/sleep 0.5; done
  open "$DEST"
elif [ "$CHANNEL" = release ] && pgrep -qf "$DEST/Contents/MacOS/AgentFinder"; then
  echo "Agent Finder is running the old version: quit it (Cmd+Q) and open it again to switch."
fi
