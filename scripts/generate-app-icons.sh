#!/usr/bin/env bash
# Regenerate committed native macOS icon assets:
# 1. Compile resources/dmg/OfficeDex.icon into build/darwin/Assets.car with
#    Xcode 26+ actool so macOS 26 renders a native single-pass Liquid Glass
#    frame with a flat white foreground (avoiding double-rimmed white edges).
# 2. Render resources/dmg/app-icon.svg into build/icon.icns and PNG fallbacks
#    for macOS 13–15, DMG volume icons, and raster consumers.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ICON_SOURCE="$ROOT/resources/dmg/OfficeDex.icon"
SVG_SOURCE="$ROOT/resources/dmg/app-icon.svg"
ACTOOL="${ACTOOL:-$(xcrun --find actool 2>/dev/null || command -v actool || true)}"

if [[ -z "$ACTOOL" || ! -x "$ACTOOL" ]]; then
  echo "Xcode 26+ actool is required to compile build/darwin/Assets.car. Set ACTOOL if needed." >&2
  exit 1
fi
command -v rsvg-convert >/dev/null
command -v iconutil >/dev/null

TEMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/officedex-icons.XXXXXX")"
trap 'rm -rf "$TEMP_DIR"' EXIT

# 1. Compile macOS 26 Asset Catalog (icon name "Icon" matches CFBundleIconName).
COMPILED_DIR="$TEMP_DIR/compiled"
mkdir -p "$COMPILED_DIR"
cp -R "$ICON_SOURCE" "$TEMP_DIR/Icon.icon"
"$ACTOOL" "$TEMP_DIR/Icon.icon" \
  --compile "$COMPILED_DIR" \
  --output-format human-readable-text \
  --notices \
  --warnings \
  --output-partial-info-plist "$COMPILED_DIR/assetcatalog_generated_info.plist" \
  --app-icon Icon \
  --include-all-app-icons \
  --enable-on-demand-resources NO \
  --development-region en \
  --target-device mac \
  --minimum-deployment-target 26.0 \
  --platform macosx >/dev/null

mkdir -p "$ROOT/build/darwin"
cp "$COMPILED_DIR/Assets.car" "$ROOT/build/darwin/Assets.car"

# 2. Render flat macOS HIG-padded fallback ICNS + PNGs from the vector source.
ICONSET="$TEMP_DIR/OfficeDex.iconset"
mkdir -p "$ICONSET"
for size in 16 32 128 256 512; do
  rsvg-convert -w "$size" -h "$size" "$SVG_SOURCE" -o "$ICONSET/icon_${size}x${size}.png"
  rsvg-convert -w "$((size * 2))" -h "$((size * 2))" "$SVG_SOURCE" -o "$ICONSET/icon_${size}x${size}@2x.png"
done
iconutil -c icns "$ICONSET" -o "$TEMP_DIR/icon.icns"
cp "$ICONSET/icon_512x512@2x.png" "$ROOT/build/appicon.png"
cp "$ICONSET/icon_512x512.png" "$ROOT/build/icon.png"
cp "$TEMP_DIR/icon.icns" "$ROOT/build/icon.icns"
