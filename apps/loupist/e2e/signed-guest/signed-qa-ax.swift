import AppKit
import ApplicationServices
import Darwin
import Foundation

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(2)
}

func attr(_ node: AXUIElement, _ name: String) -> AnyObject? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(node, name as CFString, &value) == .success ? value : nil
}

func labelFields(_ node: AXUIElement) -> [String] {
    var labels = ["AXTitle", "AXDescription", "AXPlaceholderValue", "AXValue", "AXHelp"]
        .compactMap { attr(node, $0) as? String }
    if let title = attr(node, "AXTitleUIElement"), CFGetTypeID(title) == AXUIElementGetTypeID() {
        let label = unsafeBitCast(title, to: AXUIElement.self)
        labels += ["AXTitle", "AXDescription", "AXValue"].compactMap { attr(label, $0) as? String }
    }
    return labels.map { $0.split(whereSeparator: \.isWhitespace).joined(separator: " ") }
}

func canPress(_ node: AXUIElement) -> Bool {
    var actions: CFArray?
    let status = AXUIElementCopyActionNames(node, &actions)
    if let enabled = attr(node, "AXEnabled") as? Bool, !enabled { return false }
    return status == .success && (actions as? [String] ?? []).contains("AXPress")
}

func nodes(_ node: AXUIElement, _ depth: Int = 0) -> [AXUIElement] {
    if depth >= 24 { return [node] }
    let children = attr(node, "AXChildren") as? [AXUIElement] ?? []
    return [node] + children.flatMap { nodes($0, depth + 1) }
}

func exactApp(_ pid: pid_t, _ path: String) -> NSRunningApplication {
    guard let app = NSRunningApplication(processIdentifier: pid),
          let executable = app.executableURL?.resolvingSymlinksInPath().path,
          executable == path,
          app.bundleIdentifier == "com.monarchjuno.loupist" else {
        fail("The signed candidate PID or executable changed.")
    }
    return app
}

func sendKey(_ pid: pid_t, _ code: CGKeyCode, _ flags: CGEventFlags = []) {
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else {
        fail("The candidate must be frontmost for ordinary keyboard input.")
    }
    for down in [true, false] {
        guard let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down) else {
           fail("Could not create a native key event.")
        }
        event.flags = flags
        event.postToPid(pid)
    }
}

func clickDisclosure(_ item: AXUIElement, _ app: NSRunningApplication) {
    let pid = app.processIdentifier
    guard let rawPosition = attr(item, "AXPosition"), CFGetTypeID(rawPosition) == AXValueGetTypeID(),
          let rawSize = attr(item, "AXSize"), CFGetTypeID(rawSize) == AXValueGetTypeID() else {
        fail("The owned native disclosure has no screen bounds.")
    }
    var position = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(unsafeBitCast(rawPosition, to: AXValue.self), .cgPoint, &position),
          AXValueGetValue(unsafeBitCast(rawSize, to: AXValue.self), .cgSize, &size),
          size.width > 0, size.height > 0 else {
        fail("The owned native disclosure has invalid screen bounds.")
    }
    let point = CGPoint(x: position.x + size.width / 2, y: position.y + size.height / 2)
    _ = app.activate(options: [])
    let activationDeadline = Date().addingTimeInterval(3)
    while NSWorkspace.shared.frontmostApplication?.processIdentifier != pid && Date() < activationDeadline {
        Thread.sleep(forTimeInterval: 0.05)
    }
    func windowAtPoint() -> Int64 {
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else {
            fail("The owned candidate lost the ordinary pointer target.")
        }
        let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
            as? [[String: Any]] ?? []
        let topmost = windows.first { window in
            guard (window[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
                  let value = window[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: value) else { return false }
            return bounds.contains(point)
        }
        guard (topmost?[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
              let number = (topmost?[kCGWindowNumber as String] as? NSNumber)?.int64Value else {
            fail("The native disclosure is not inside the topmost owned candidate window.")
        }
        return number
    }
    let window = windowAtPoint()
    for kind: CGEventType in [.mouseMoved, .leftMouseDown, .leftMouseUp] {
        guard windowAtPoint() == window,
              let event = CGEvent(mouseEventSource: nil, mouseType: kind, mouseCursorPosition: point, mouseButton: .left) else {
            fail("The owned candidate lost the ordinary pointer target.")
        }
        event.setIntegerValueField(.mouseEventClickState, value: 1)
        event.setIntegerValueField(.eventTargetUnixProcessID, value: Int64(pid))
        event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: window)
        event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: window)
        event.post(tap: .cghidEventTap)
        Thread.sleep(forTimeInterval: 0.025)
    }
}

let args = Array(CommandLine.arguments.dropFirst())
guard args.count >= 3, let pid = Int32(args[0]) else {
    fail("Usage: signed-qa-ax PID EXACT_EXECUTABLE find|visible|press|fill|tree|quit [ROLE LABEL [TEXT]]")
}
let path = URL(fileURLWithPath: args[1]).resolvingSymlinksInPath().path
guard let qaRoot = ProcessInfo.processInfo.environment["LOUPIST_SIGNED_QA_ROOT"] else {
    fail("The guarded QA driver must supply its disposable run root.")
}
let runRoot = URL(fileURLWithPath: qaRoot).resolvingSymlinksInPath()
let acceptedPaths = ["install", "candidate-install"].map {
    runRoot.appendingPathComponent($0 + "/Loupist.app/Contents/MacOS/loupist").path
}
guard runRoot.lastPathComponent.hasPrefix("loupist-signed-qa-"), acceptedPaths.contains(path) else {
    fail("The driver refused a target outside its controlled test installation.")
}

let app = exactApp(pid, path)
guard AXIsProcessTrusted() else { fail("Accessibility access is unavailable for the runner or driver.") }
let root = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(root, 2)
let command = args[2]

if command == "quit" {
    guard app.terminate() else { fail("Ordinary candidate termination was refused.") }
    exit(0)
}

let windows = attr(root, "AXWindows") as? [AXUIElement] ?? []
let inventory = windows.flatMap { nodes($0) }
if command == "tree" {
    for item in inventory {
        let role = attr(item, "AXRole") as? String ?? ""
        let subrole = attr(item, "AXSubrole") as? String ?? ""
        // Keep headings/control labels. Avoid capturing values of text inputs, including credentials.
        let fields = subrole == "AXSecureTextField" || role == "AXTextField" || role == "AXTextArea"
            ? ["AXTitle", "AXDescription", "AXPlaceholderValue"].compactMap { attr(item, $0) as? String }
            : labelFields(item)
        if !fields.isEmpty { print(role + " " + fields.joined(separator: " | ")) }
    }
    exit(0)
}

guard args.count >= 5 else { fail("This action requires a role and label.") }
let role = args[3]
let label = args[4]
let pressing = command == "press" || command == "press-containing"
if command == "confirm-update" {
    let deadline = Date().addingTimeInterval(15)
    while Date() < deadline {
        _ = exactApp(pid, path)
        let current = (attr(root, "AXWindows") as? [AXUIElement] ?? []).flatMap { nodes($0) }
        let sheets = current.filter {
            attr($0, "AXRole") as? String == "AXSheet" || attr($0, "AXSubrole") as? String == "AXDialog"
        }.filter { sheet in nodes(sheet).contains { labelFields($0).contains { $0.contains(label) } } }
        if sheets.count == 1 {
            let buttons = nodes(sheets[0]).filter {
                attr($0, "AXRole") as? String == "AXButton" && labelFields($0).contains("Install and restart")
            }
            guard buttons.count == 1,
                  AXUIElementPerformAction(buttons[0], "AXPress" as CFString) == .success else {
                fail("The exact native updater sheet did not accept its install button.")
            }
            exit(0)
        }
        Thread.sleep(forTimeInterval: 0.25)
    }
    fail("No unique native updater sheet displayed the expected version transition.")
}
let matches = inventory.filter { node in
    if role != "*" && attr(node, "AXRole") as? String != role { return false }
    if pressing && !canPress(node) { return false }
    return labelFields(node).contains { command == "visible" || command == "press-containing" ? $0.contains(label) : $0 == label }
}
if command == "visible" || command == "find" { exit(matches.isEmpty ? 1 : 0) }
if pressing && matches.isEmpty { exit(1) }
guard matches.count == 1 else { fail("Expected one match for \(role) \(label), found \(matches.count).") }
_ = exactApp(pid, path)
let item = matches[0]

switch command {
case "click-disclosure":
    guard role == "AXDisclosureTriangle" else { fail("Expected an Accessibility disclosure control.") }
    clickDisclosure(item, app)
case "press", "press-containing":
    guard AXUIElementPerformAction(item, "AXPress" as CFString) == .success else {
        fail("The exact native control refused AXPress.")
    }
case "fill":
    guard args.count == 6, role == "AXTextField" || role == "AXTextArea",
          AXUIElementSetAttributeValue(item, "AXFocused" as CFString, kCFBooleanTrue) == .success else {
        fail("The intended text field did not receive native focus.")
    }
    _ = app.activate(options: [])
    Thread.sleep(forTimeInterval: 0.1)
    let pasteboard = NSPasteboard.general
    let backup: [[(NSPasteboard.PasteboardType, Data)]] = (pasteboard.pasteboardItems ?? []).map { item in
        item.types.compactMap { kind in item.data(forType: kind).map { (kind, $0) } }
    }
    pasteboard.clearContents()
    _ = pasteboard.setString(args[5], forType: .string)
    sendKey(pid, 0, .maskCommand)
    sendKey(pid, 9, .maskCommand)
    Thread.sleep(forTimeInterval: 0.3)
    pasteboard.clearContents()
    let restored = backup.map { fields -> NSPasteboardItem in
        let item = NSPasteboardItem()
        for (kind, value) in fields { item.setData(value, forType: kind) }
        return item
    }
    if !restored.isEmpty { _ = pasteboard.writeObjects(restored) }
    guard attr(item, "AXValue") as? String == args[5] else {
        fail("Native paste did not leave the expected value in the intended field.")
    }
default:
    fail("Unknown native action.")
}
