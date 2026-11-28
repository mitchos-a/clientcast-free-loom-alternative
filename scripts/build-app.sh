#!/usr/bin/env bash
# Build ClientCast.app (Swift shell + bundled Node runtime + service) and a ZIP.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ARCH="$(uname -m)"
VERSION="$(node -p "require('$ROOT/package.json').version")"
NODE_BIN="${CLIENTCAST_NODE:-$(command -v node)}"
DIST="$ROOT/dist"
APP="$DIST/ClientCast.app"

echo "==> Building Swift shell (release, $ARCH)"
(cd "$ROOT/mac" && swift build -c release 2>&1 | grep -v -E '^\[|Compiling|Emitting|Write ' || true)
BIN="$ROOT/mac/.build/release/ClientCast"
test -x "$BIN"

echo "==> Assembling bundle"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/service"
cp "$BIN" "$APP/Contents/MacOS/ClientCast"
cp -R "$ROOT/service/lib" "$ROOT/service/web" "$APP/Contents/Resources/service/"
cp "$ROOT/service/server.js" "$APP/Contents/Resources/service/"
printf '{ "name": "clientcast-service", "type": "module", "private": true }\n' > "$APP/Contents/Resources/service/package.json"
cp "$NODE_BIN" "$APP/Contents/Resources/node"
chmod 755 "$APP/Contents/Resources/node"
file "$APP/Contents/Resources/node" | grep -q "$ARCH" || { echo "bundled node is not $ARCH"; exit 1; }
# The bundled node must run on any Mac: only system libraries, no Homebrew/MacPorts dylibs.
if otool -L "$APP/Contents/Resources/node" | grep -v ':$' | awk '{print $1}' | grep -v -E '^(/System/Library/|/usr/lib/)' | grep -q .; then
  echo "bundled node links to non-system libraries (Homebrew build?). Install the official build from nodejs.org or nvm, or set CLIENTCAST_NODE."; exit 1
fi
node "$ROOT/scripts/make-icon.js" "$APP/Contents/Resources/ClientCast.icns" >/dev/null

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>ClientCast</string>
  <key>CFBundleDisplayName</key><string>ClientCast</string>
  <key>CFBundleIdentifier</key><string>ai.bigmoves.clientcast</string>
  <key>CFBundleVersion</key><string>$VERSION</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleExecutable</key><string>ClientCast</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleIconFile</key><string>ClientCast</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.video</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
  <key>NSSupportsAutomaticGraphicsSwitching</key><true/>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
  <key>NSHumanReadableCopyright</key><string>MIT License. Ad-hoc signed, not notarized.</string>
</dict></plist>
PLIST
printf 'APPL????' > "$APP/Contents/PkgInfo"

# No real credentials, tokens, logs or recordings may ship in the bundle.
if grep -rIl -E 'GOCSPX-[A-Za-z0-9_-]{10,}|ya29\.[A-Za-z0-9._-]{20,}|1//0[A-Za-z0-9_-]{20,}' "$APP/Contents/Resources" >/dev/null 2>&1; then echo "secret-looking content in bundle"; exit 1; fi
if find "$APP/Contents/Resources/service" -name '*.json' ! -name package.json | grep -q .; then echo "unexpected data files in bundle"; exit 1; fi
if find "$APP/Contents/Resources/service" \( -name '*.log' -o -name '*.mkv' -o -name '*.mp4' -o -name 'node_modules' \) | grep -q .; then echo "unexpected files in bundle"; exit 1; fi

echo "==> Signing (ad-hoc, local only)"
codesign --force --deep --sign - "$APP" 2>&1 | grep -v 'replacing existing signature' || true
codesign --verify --deep --strict "$APP"

echo "==> Zipping"
ZIP="$DIST/ClientCast-$VERSION-$ARCH.zip"
rm -f "$ZIP"
ditto -c -k --keepParent "$APP" "$ZIP"
du -sh "$APP" "$ZIP"
echo "Built $APP"
