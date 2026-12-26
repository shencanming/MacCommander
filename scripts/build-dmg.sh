#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DIST_DIR="$REPO_DIR/dist"
VERSION="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$REPO_DIR/package.json','utf8')).version)")"
ARCH="${ARCH:-arm64}"
APP_NAME="MacCommander.app"
APP_DIR="$DIST_DIR/$APP_NAME"
DMG_NAME="MacCommander-${VERSION}-${ARCH}.dmg"
DMG_PATH="$DIST_DIR/$DMG_NAME"
SHA_PATH="$DMG_PATH.sha256"
BUNDLE_ID="com.shencanming.maccommander"
CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

NODE_BIN="${NODE_BIN:-$(python3 -c 'import os, shutil; print(os.path.realpath(shutil.which("node") or ""))')}"
if [[ -z "$NODE_BIN" || ! -x "$NODE_BIN" ]]; then
  echo "ERROR: Could not locate a standalone node binary. Pass NODE_BIN=/path/to/node" >&2
  exit 1
fi

echo "==> Checking Node binary: $NODE_BIN ($("$NODE_BIN" -v))"
NON_SYS_LIBS="$(otool -L "$NODE_BIN" | tail -n +2 | awk '{print $1}' | grep -vE '^(/System/Library/|/usr/lib/)' || true)"
if [[ -n "$NON_SYS_LIBS" ]]; then
  echo "ERROR: Node binary links non-system libraries and is not portable:" >&2
  echo "$NON_SYS_LIBS" >&2
  exit 1
fi

WORK_DIR="$(mktemp -d /tmp/maccommander-build.XXXXXX)"
MOUNT_DIR=""
cleanup() {
  if [[ -n "$MOUNT_DIR" && -d "$MOUNT_DIR" ]]; then
    hdiutil detach "$MOUNT_DIR" >/dev/null 2>&1 || hdiutil detach -force "$MOUNT_DIR" >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

echo "==> Preparing clean dist directory ($VERSION / $ARCH)"
rm -rf "$APP_DIR" "$DMG_PATH" "$SHA_PATH" "$WORK_DIR/rw.dmg"
mkdir -p "$DIST_DIR" \
  "$APP_DIR/Contents/MacOS" \
  "$APP_DIR/Contents/Helpers" \
  "$APP_DIR/Contents/Resources/runtime/vendor" \
  "$WORK_DIR/icon.iconset"

echo "==> Generating true-alpha Menu Bar icons & AppIcon.icns from assets/logo.svg"
LOGO_URL="$(python3 -c 'import sys, pathlib; print(pathlib.Path(sys.argv[1]).as_uri())' "$REPO_DIR/assets/logo.svg")"
cat > "$WORK_DIR/logo.html" <<EOF
<!doctype html><html><body style="margin:0;padding:0;background:transparent;"><img src="${LOGO_URL}" style="width:1024px;height:1024px;display:block;"/></body></html>
EOF
"$CHROME" --headless --disable-gpu --default-background-color=00000000 \
  --window-size=1024,1024 --screenshot="$WORK_DIR/logo_1024.png" \
  "file://$WORK_DIR/logo.html" 2>/dev/null

python3 - "$WORK_DIR" "$APP_DIR/Contents/Resources" <<'PY'
import sys
from pathlib import Path
from PIL import Image, ImageDraw

work = Path(sys.argv[1])
res = Path(sys.argv[2])
img = Image.open(work / 'logo_1024.png').convert('RGBA')
if img.size != (1024, 1024):
    img = img.resize((1024, 1024), Image.Resampling.LANCZOS)
if img.getpixel((0, 0))[3] != 0:
    s = 4
    mask_hi = Image.new('L', (1024 * s, 1024 * s), 0)
    ImageDraw.Draw(mask_hi).rounded_rectangle((48 * s, 48 * s, 976 * s, 976 * s), radius=216 * s, fill=255)
    img.putalpha(mask_hi.resize((1024, 1024), Image.Resampling.LANCZOS))
assert img.getpixel((0, 0))[3] == 0, 'Logo corner must remain transparent'

cropped = img.crop((40, 40, 984, 984))
for name, px in [('MenuBarIcon.png', 18), ('MenuBarIcon@2x.png', 36), ('MenuBarIcon@3x.png', 54)]:
    cropped.resize((px, px), Image.Resampling.LANCZOS).save(res / name)

iconset = work / 'icon.iconset'
for sz in (16, 32, 128, 256, 512):
    img.resize((sz, sz), Image.Resampling.LANCZOS).save(iconset / f'icon_{sz}x{sz}.png')
    img.resize((sz * 2, sz * 2), Image.Resampling.LANCZOS).save(iconset / f'icon_{sz}x{sz}@2x.png')
PY
iconutil -c icns "$WORK_DIR/icon.iconset" -o "$APP_DIR/Contents/Resources/AppIcon.icns"

echo "==> Compiling vendor/ax-action.swift"
swiftc -O -target "${ARCH}-apple-macosx13.0" \
  -framework Foundation -framework ApplicationServices -framework AppKit \
  "$REPO_DIR/vendor/ax-action.swift" \
  -o "$APP_DIR/Contents/Helpers/ax-action"

echo "==> Compiling MacCommander SwiftUI App + DesktopHelper"
swiftc -O -target "${ARCH}-apple-macosx13.0" \
  -framework SwiftUI -framework AppKit -framework ApplicationServices \
  -framework ImageIO -framework ServiceManagement -framework Security \
  -framework ScreenCaptureKit -framework UniformTypeIdentifiers \
  "$REPO_DIR/desktop-app/Sources/L10n.swift" \
  "$REPO_DIR/desktop-app/Sources/NativeDesktopDaemon.swift" \
  "$REPO_DIR/desktop-app/Sources/DesktopHelper.swift" \
  "$REPO_DIR/desktop-app/Sources/Models.swift" \
  "$REPO_DIR/desktop-app/Sources/AppStore.swift" \
  "$REPO_DIR/desktop-app/Sources/Views.swift" \
  "$REPO_DIR/desktop-app/Sources/AppMain.swift" \
  "$REPO_DIR/desktop-app/Sources/main.swift" \
  -o "$APP_DIR/Contents/MacOS/MacCommander"

echo "==> Bundling Node runtime & MCP scripts"
cp "$NODE_BIN" "$APP_DIR/Contents/Helpers/node"
chmod 755 "$APP_DIR/Contents/Helpers/node"

cat > "$APP_DIR/Contents/Helpers/maccommander-mcp" <<'SH'
#!/bin/sh
set -eu
HELPERS_DIR="$(cd "$(dirname "$0")" && pwd)"
CONTENTS_DIR="$(cd "$HELPERS_DIR/.." && pwd)"
export PRIVATE_MCP_DATA_DIR="${PRIVATE_MCP_DATA_DIR:-$HOME/Library/Application Support/MacCommander}"
export PRIVATE_MCP_DESKTOP_HELPER="${PRIVATE_MCP_DESKTOP_HELPER:-$CONTENTS_DIR/MacOS/MacCommander}"
export PRIVATE_MCP_AX_ACTION_BIN="${PRIVATE_MCP_AX_ACTION_BIN:-$HELPERS_DIR/ax-action}"
exec "$HELPERS_DIR/node" "$CONTENTS_DIR/Resources/runtime/mac-local-mcp.mjs" "$@"
SH
chmod 755 "$APP_DIR/Contents/Helpers/maccommander-mcp"

for f in \
  mac-agent.mjs \
  mac-blender.mjs \
  mac-browser.mjs \
  mac-code.mjs \
  mac-desktop.mjs \
  mac-document-helper.py \
  mac-document-service.mjs \
  mac-file-ops.mjs \
  mac-llm.mjs \
  mac-local-ipc.mjs \
  mac-local-mcp.mjs \
  mac-process-manager.mjs \
  mac-sandbox.mjs \
  mac-ws-client-state.mjs \
  mac-ws-client.mjs \
  private-mcp-blender-bridge.py \
  agent.example.json \
  llm-providers.example.json \
  package.json; do
  cp "$REPO_DIR/$f" "$APP_DIR/Contents/Resources/runtime/$f"
done
cp -R "$REPO_DIR/vendor/ws" "$APP_DIR/Contents/Resources/runtime/vendor/ws"
chmod 755 "$APP_DIR/Contents/Resources/runtime/mac-local-mcp.mjs"

cat > "$APP_DIR/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleLocalizations</key>
  <array>
    <string>en</string>
    <string>zh-Hans</string>
  </array>
  <key>CFBundleDisplayName</key>
  <string>MacCommander</string>
  <key>CFBundleExecutable</key>
  <string>MacCommander</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>${BUNDLE_ID}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>MacCommander</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${VERSION}</string>
  <key>LSApplicationCategoryType</key>
  <string>public.app-category.developer-tools</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSHumanReadableCopyright</key>
  <string>© 2026 MacCommander Contributors (MIT License)</string>
</dict>
</plist>
PLIST

echo "==> Ad-hoc code signing bundle ($BUNDLE_ID)"
codesign --force --sign - "$APP_DIR/Contents/Helpers/node"
codesign --force --sign - "$APP_DIR/Contents/Helpers/ax-action"
codesign --force --sign - "$APP_DIR/Contents/Helpers/maccommander-mcp"
codesign --force --sign - --identifier "$BUNDLE_ID" -r="designated => identifier \"$BUNDLE_ID\"" "$APP_DIR"
codesign --verify --deep --strict "$APP_DIR"
echo "    Verify bundled node runs: $("$APP_DIR/Contents/Helpers/node" -v)"

echo "==> Generating Retina HiDPI DMG background (660x420 @1x + 1320x840 @2x TIFF)"
cat > "$WORK_DIR/dmg-bg.html" <<EOF
<!doctype html>
<html>
<head>
<meta charset="utf-8"/>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 660px; height: 420px; overflow: hidden;
    background:
      radial-gradient(circle at 50% 44%, rgba(56, 189, 248, 0.14), rgba(99, 102, 241, 0.08) 44%, rgba(244, 247, 252, 0) 76%),
      linear-gradient(150deg, #F8FAFE 0%, #EEF3FA 55%, #E7EEF8 100%);
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "SF Pro Display", sans-serif;
    color: #0F172A;
    position: relative;
  }
  .title {
    position: absolute; top: 32px; left: 0; right: 0; text-align: center;
    font-size: 22px; font-weight: 700; letter-spacing: -0.2px; color: #0F172A;
  }
  .sub {
    position: absolute; top: 64px; left: 0; right: 0; text-align: center;
    font-size: 12.5px; color: #475569; letter-spacing: 0.1px;
  }
  .arrow-wrap {
    position: absolute; top: 170px; left: 266px; width: 128px; height: 44px;
    display: flex; align-items: center; justify-content: center;
  }
  .footer {
    position: absolute; bottom: 26px; left: 0; right: 0; padding: 0 24px; text-align: center;
    font-size: 11px; color: #64748B;
  }
</style>
</head>
<body>
  <div class="title">MacCommander</div>
  <div class="sub">Drag to Applications to install · Bundles Node 22 · 拖入「应用程序」即可使用</div>
  <div class="arrow-wrap">
    <svg width="128" height="44" viewBox="0 0 128 44" fill="none">
      <defs>
        <linearGradient id="ag" x1="0" y1="22" x2="128" y2="22" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#0EA5E9" stop-opacity="0.45"/>
          <stop offset="100%" stop-color="#4F46E5" stop-opacity="0.95"/>
        </linearGradient>
      </defs>
      <path d="M 10 22 H 110" stroke="url(#ag)" stroke-width="3.2" stroke-linecap="round" stroke-dasharray="6 6"/>
      <path d="M 98 10 L 114 22 L 98 34" stroke="#4F46E5" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>
  </div>
  <div class="footer">v${VERSION} · If blocked on first launch: System Settings → Privacy &amp; Security（「隐私与安全性 → 仍要打开」）</div>
</body>
</html>
EOF
"$CHROME" --headless --disable-gpu --force-device-scale-factor=1 --window-size=660,420 \
  --screenshot="$WORK_DIR/dmg-bg-1x-raw.png" "file://$WORK_DIR/dmg-bg.html" 2>/dev/null
"$CHROME" --headless --disable-gpu --force-device-scale-factor=2 --window-size=660,420 \
  --screenshot="$WORK_DIR/dmg-bg-2x-raw.png" "file://$WORK_DIR/dmg-bg.html" 2>/dev/null
python3 - "$WORK_DIR/dmg-bg-1x-raw.png" "$WORK_DIR/dmg-bg-2x-raw.png" "$WORK_DIR/dmg-bg-1x.png" "$WORK_DIR/dmg-bg-2x.png" <<'PY'
import sys
from PIL import Image
im1 = Image.open(sys.argv[1]).convert('RGB')
if im1.size != (660, 420):
    im1 = im1.resize((660, 420), Image.Resampling.LANCZOS)
im1.save(sys.argv[3], format='PNG', dpi=(72, 72))
im2 = Image.open(sys.argv[2]).convert('RGB')
if im2.size != (1320, 840):
    im2 = im2.resize((1320, 840), Image.Resampling.LANCZOS)
im2.save(sys.argv[4], format='PNG', dpi=(144, 144))
print('dmg-bg HiDPI saved:', im1.size, im2.size)
PY
tiffutil -cathidpicheck "$WORK_DIR/dmg-bg-1x.png" "$WORK_DIR/dmg-bg-2x.png" -out "$WORK_DIR/bg.tiff"

echo "==> Building DMG installer: $DMG_NAME"
STAGE_DIR="$WORK_DIR/dmg-stage"
mkdir -p "$STAGE_DIR/.background"
cp -R "$APP_DIR" "$STAGE_DIR/$APP_NAME"
ln -s /Applications "$STAGE_DIR/Applications"
cp "$WORK_DIR/bg.tiff" "$STAGE_DIR/.background/bg.tiff"

hdiutil create -volname "MacCommander" -srcfolder "$STAGE_DIR" \
  -fs HFS+ -fsargs "-c c=64,a=16,e=16" -format UDRW -size 360m \
  "$WORK_DIR/rw.dmg" >/dev/null

MOUNT_DIR="/Volumes/MacCommander"
if [[ -d "$MOUNT_DIR" ]]; then
  hdiutil detach -force "$MOUNT_DIR" >/dev/null 2>&1 || true
fi
hdiutil attach -readwrite -noverify -noautoopen "$WORK_DIR/rw.dmg" >/dev/null
sleep 1

osascript <<OSA
tell application "Finder"
  set dmgFolder to (POSIX file "$MOUNT_DIR") as alias
  open dmgFolder
  delay 1
  set dmgWin to container window of dmgFolder
  set current view of dmgWin to icon view
  set toolbar visible of dmgWin to false
  set statusbar visible of dmgWin to false
  try
    set pathbar visible of dmgWin to false
  end try
  try
    set sidebar width of dmgWin to 0
  end try
  delay 0.3
  set the bounds of dmgWin to {300, 200, 960, 648}
  set viewOptions to the icon view options of dmgWin
  set arrangement of viewOptions to not arranged
  set icon size of viewOptions to 112
  set text size of viewOptions to 13
  set background picture of viewOptions to (POSIX file "$MOUNT_DIR/.background/bg.tiff") as alias
  set position of item "${APP_NAME}" of dmgWin to {176, 194}
  set position of item "Applications" of dmgWin to {484, 194}
  close dmgWin
  open dmgFolder
  delay 1.5
  set dmgWin2 to container window of dmgFolder
  set toolbar visible of dmgWin2 to false
  set statusbar visible of dmgWin2 to false
  set the bounds of dmgWin2 to {300, 200, 960, 648}
  delay 0.5
  log "Final Finder bounds: " & (bounds of dmgWin2 as string)
  close dmgWin2
end tell
OSA

sync
hdiutil detach "$MOUNT_DIR" >/dev/null || hdiutil detach -force "$MOUNT_DIR" >/dev/null
MOUNT_DIR=""
hdiutil convert "$WORK_DIR/rw.dmg" -format UDZO -imagekey zlib-level=9 -o "$DMG_PATH" >/dev/null
(cd "$DIST_DIR" && shasum -a 256 "$DMG_NAME" > "$DMG_NAME.sha256")

echo "==> DONE"
ls -lh "$APP_DIR" "$DMG_PATH" "$SHA_PATH"
cat "$SHA_PATH"
