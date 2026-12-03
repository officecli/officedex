import AppKit
import ApplicationServices

// Drive the native Save as PDF panels of the disposable Electron process.
guard CommandLine.arguments.count == 3, let pid = Int32(CommandLine.arguments[1]) else { exit(2) }
let target = URL(fileURLWithPath: CommandLine.arguments[2])
let application = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(application, 1)

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
    return value
}

func text(_ element: AXUIElement, _ name: String) -> String {
    attribute(element, name) as? String ?? ""
}

func waitFor(_ label: String, _ predicate: (AXUIElement) -> Bool) -> AXUIElement {
    let deadline = Date().addingTimeInterval(25)
    repeat {
        var stack = attribute(application, "AXWindows") as? [AXUIElement] ?? []
        while let node = stack.popLast() {
            if predicate(node) { return node }
            // The native panels are AppKit views. Avoid traversing the document.
            if text(node, "AXRole") != "AXWebArea" {
                stack += attribute(node, "AXChildren") as? [AXUIElement] ?? []
            }
        }
        Thread.sleep(forTimeInterval: 0.1)
    } while Date() < deadline
    fputs("Timed out locating \(label) in the test process\n", stderr)
    exit(1)
}

func press(_ element: AXUIElement) {
    // A native modal transition can outlive the AX reply. Verify the next panel or file.
    let result = AXUIElementPerformAction(element, kAXPressAction as CFString)
    if result != .success {
        fputs("AXPress returned \(result.rawValue); checking postcondition\n", stderr)
    }
}

func setText(_ element: AXUIElement, _ value: String) {
    let result = AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, value as CFString)
    guard result == .success else {
        fputs("Set field failed \(result.rawValue)\n", stderr)
        exit(1)
    }
}

guard AXIsProcessTrusted(), !FileManager.default.fileExists(atPath: target.path) else { exit(2) }
let folder = target.deletingLastPathComponent()
press(waitFor("PDF button") { text($0, "AXRole") == "AXButton" && text($0, "AXDescription") == "PDF" })
let filename = waitFor("filename") { text($0, "AXIdentifier") == "saveAsNameTextField" }
let wherePopup = waitFor("destination") { text($0, "AXIdentifier") == "where popup" }
let current = text(wherePopup, "AXValue")
let temp = folder.deletingLastPathComponent()
guard current.range(of: #"^officedex-print-[a-zA-Z0-9]{6}$"#, options: .regularExpression) != nil else {
    fputs("Choose an OfficeDex print test folder in the native save panel\n", stderr)
    exit(1)
}
let staging = temp.appendingPathComponent(current).appendingPathComponent(UUID().uuidString + ".pdf")
setText(filename, staging.lastPathComponent)
guard text(filename, "AXValue") == staging.lastPathComponent else { exit(1) }
press(waitFor("Save") { text($0, "AXIdentifier") == "OKButton" && text($0, "AXTitle") == "Save" })
let deadline = Date().addingTimeInterval(30)
while (try? Data(contentsOf: staging).suffix(64).range(of: Data("%%EOF".utf8))) == nil {
    guard Date() < deadline else { fputs("PDF not written in the selected test folder\n", stderr); exit(1) }
    Thread.sleep(forTimeInterval: 0.1)
}
try FileManager.default.moveItem(at: staging, to: target)
print("Saved native print panel for \(target.lastPathComponent)")
