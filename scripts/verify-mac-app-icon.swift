// Check the OS-rendered icon, not just the source PNG: macOS 26 can add a bevel
// to legacy artwork or double-apply a bright Liquid Glass rim when pre-rendered
// ICNS files are shipped without a compiled Assets.car catalog.
import AppKit

guard CommandLine.arguments.count == 2,
      FileManager.default.fileExists(atPath: CommandLine.arguments[1] + "/Contents/Info.plist") else {
    fputs("Usage: swift verify-mac-app-icon.swift /path/to/OfficeDex.app\n", stderr)
    exit(2)
}

let appPath = CommandLine.arguments[1]
let infoPlistPath = appPath + "/Contents/Info.plist"
let assetsCarPath = appPath + "/Contents/Resources/Assets.car"

guard let info = NSDictionary(contentsOfFile: infoPlistPath) as? [String: Any],
      let iconName = info["CFBundleIconName"] as? String,
      !iconName.isEmpty,
      FileManager.default.fileExists(atPath: assetsCarPath) else {
    fputs("App bundle must ship Contents/Resources/Assets.car and CFBundleIconName for native macOS 26 icon rendering.\n", stderr)
    exit(1)
}

let image = NSWorkspace.shared.icon(forFile: appPath)
let bitmap = NSBitmapImageRep(
    bitmapDataPlanes: nil, pixelsWide: 256, pixelsHigh: 256,
    bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true,
    isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
)!
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
image.draw(in: NSRect(x: 0, y: 0, width: 256, height: 256),
           from: .zero, operation: .copy, fraction: 1)
NSGraphicsContext.restoreGraphicsState()

// These points sit well inside the white document, away from its eyes/edges.
for (x, y) in [(90, 85), (140, 90), (90, 170), (145, 175)] {
    guard let color = bitmap.colorAt(x: x, y: y)?.usingColorSpace(.deviceRGB),
          color.alphaComponent >= 0.99,
          min(color.redComponent, color.greenComponent, color.blueComponent) >= 0.97 else {
        fputs("App icon is not flat white at (\(x), \(y)); inspect its system preview before release.\n", stderr)
        exit(1)
    }
}

// Guard against a double-baked bright rim on the outer tile border (legacy
// ictool-baked ICNS + macOS 26 Liquid Glass peaked at ~0.71 / RGB 180).
for (label, coords) in [
    ("top", (20...32).map { (128, $0) }),
    ("left", (20...32).map { ($0, 128) }),
] {
    var peak: CGFloat = 0
    for (x, y) in coords {
        if let color = bitmap.colorAt(x: x, y: y)?.usingColorSpace(.deviceRGB),
           color.alphaComponent >= 0.99 {
            peak = max(peak, max(color.redComponent, color.greenComponent, color.blueComponent))
        }
    }
    if peak > 0.60 {
        fputs("App icon \(label) rim is over-bright (\(String(format: "%.3f", peak))); check for double Liquid Glass rim.\n", stderr)
        exit(1)
    }
}
print("Verified native macOS app icon (Assets.car + flat white foreground + single-pass rim).")
