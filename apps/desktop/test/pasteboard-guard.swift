import AppKit

// Keep all pasteboard items and representations in memory while the probe runs.
let board = NSPasteboard.general
let originalCount = board.changeCount
var copies = [NSPasteboardItem]()
var original = [[String: Data]]()
for item in board.pasteboardItems ?? [] {
    let copy = NSPasteboardItem()
    var payload = [String: Data]()
    for type in item.types {
        guard let data = item.data(forType: type), copy.setData(data, forType: type) else {
            fputs("Cannot snapshot a pasteboard representation. No write attempted.\n", stderr)
            exit(3)
        }
        payload[type.rawValue] = data
    }
    copies.append(copy)
    original.append(payload)
}
let marker = CommandLine.arguments[1]
guard board.changeCount == originalCount else { exit(4) }
print("ready")
fflush(stdout)
_ = readLine()
if board.changeCount != originalCount {
    let text = board.string(forType: .string)?.trimmingCharacters(in: .whitespacesAndNewlines)
    let ownedText = text == marker || text == marker + "-sentinel"
    let rgb = Array(marker.suffix(6))
    let expected = stride(from: 0, to: 6, by: 2).map { Int(String(rgb[$0...($0+1)]), radix: 16) }
    let ownedImage = [NSPasteboard.PasteboardType.png, .tiff].contains { type in
        guard let data = board.data(forType: type), let rep = NSBitmapImageRep(data: data),
              rep.pixelsWide == 48 && rep.pixelsHigh == 32,
              rep.bitsPerSample == 8 && rep.samplesPerPixel >= 3 else { return false }
        var components = [Int](repeating: 0, count: rep.samplesPerPixel)
        rep.getPixel(&components, atX: 0, y: 0)
        return zip(components.prefix(3), expected).allSatisfy { $0 == $1 }
    }
    let html = board.string(forType: .html) ?? ""
    if ownedText || ownedImage || html.contains(marker) || board.pasteboardItems?.isEmpty != false {
        board.clearContents()
        if !copies.isEmpty && !board.writeObjects(copies) { exit(1) }
        let items = board.pasteboardItems ?? []
        guard items.count == original.count else { exit(1) }
        for (item, payload) in zip(items, original) {
            guard Set(item.types.map(\.rawValue)) == Set(payload.keys),
                  item.types.allSatisfy({ item.data(forType: $0) == payload[$0.rawValue] }) else { exit(1) }
        }
        print("restored")
    } else {
        fputs("Clipboard changed to a different item during the test.\n", stderr)
        exit(2)
    }
}
