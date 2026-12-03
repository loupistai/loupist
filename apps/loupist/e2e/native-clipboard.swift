import AppKit
import CoreGraphics

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

struct SavedPasteboard: Codable {
    struct Representation: Codable {
        let type: String
        let data: Data
    }

    let items: [[Representation]]
    let changeCount: Int
}

let args = CommandLine.arguments
guard args.count >= 4, let pid = Int32(args[1]),
      let app = NSRunningApplication(processIdentifier: pid),
      app.bundleURL?.path == args[2],
      app.bundleIdentifier?.hasPrefix("com.monarchjuno.loupist.") == true else {
    fail("The owned development app is unavailable.")
}

func requireFrontmost() {
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else {
        fail("The owned development app is not frontmost.")
    }
}

func commandKey(_ key: CGKeyCode) {
    requireFrontmost()
    guard let down = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: true),
          let up = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: false) else {
        fail("Could not create Command key events.")
    }
    down.flags = .maskCommand
    up.flags = .maskCommand
    down.postToPid(pid)
    // Give AppKit time to handle the key press before posting its release.
    // Posting both events back-to-back can drop the paste in WKWebView.
    Thread.sleep(forTimeInterval: 0.035)
    up.postToPid(pid)
}

func drag(from start: CGPoint, to end: CGPoint) {
    requireFrontmost()
    func windowAt(_ point: CGPoint) -> Int64 {
        requireFrontmost()
        let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
            as? [[String: Any]] ?? []
        let top = windows.first { window in
            guard (window[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
                  let bounds = window[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { return false }
            return rect.contains(point)
        }
        guard (top?[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
              let number = (top?[kCGWindowNumber as String] as? NSNumber)?.int64Value else {
            fail("The drag target is outside the visible development window.")
        }
        return number
    }
    let window = windowAt(start)
    guard windowAt(end) == window else { fail("The drag end is in another window.") }
    func post(_ type: CGEventType, _ point: CGPoint) {
        guard let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left) else {
            fail("Could not create native pointer event.")
        }
        guard windowAt(point) == window else { fail("The drag left the development window.") }
        event.setIntegerValueField(.mouseEventClickState, value: 1)
        event.setIntegerValueField(.eventTargetUnixProcessID, value: Int64(pid))
        event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: window)
        event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: window)
        // WKWebView receives this drag through the system pointer path.
        // Check the process and the topmost window at each point before posting.
        event.post(tap: .cghidEventTap)
        Thread.sleep(forTimeInterval: 0.025)
    }
    post(.mouseMoved, start)
    post(.leftMouseDown, start)
    for step in 1...8 {
        let fraction = CGFloat(step) / 8
        post(.leftMouseDragged, CGPoint(x: start.x + (end.x - start.x) * fraction, y: start.y + (end.y - start.y) * fraction))
    }
    post(.leftMouseUp, end)
}

let pasteboard = NSPasteboard.general
switch args[3] {
case "save":
    requireFrontmost()
    let before = pasteboard.changeCount
    let items = (pasteboard.pasteboardItems ?? []).map { item in
        item.types.map { type in
            guard let data = item.data(forType: type) else { fail("Could not save the current pasteboard.") }
            return SavedPasteboard.Representation(type: type.rawValue, data: data)
        }
    }
    guard let output = try? JSONEncoder().encode(SavedPasteboard(items: items, changeCount: before)),
          before == pasteboard.changeCount else {
        fail("Could not save a stable pasteboard.")
    }
    FileHandle.standardOutput.write(output)
case "copy":
    guard args.count == 6, let before = Int(args[4]), pasteboard.changeCount == before else {
        fail("The pasteboard changed before Copy.")
    }
    commandKey(8) // C
    let deadline = Date().addingTimeInterval(3)
    var after = before
    var matched = false
    repeat {
        after = pasteboard.changeCount
        matched = after != before && pasteboard.string(forType: .string) == args[5]
        if matched { break }
        Thread.sleep(forTimeInterval: 0.025)
    } while Date() < deadline
    print("\(after) \(matched)")
case "paste":
    // Paste only the text this test verified after Copy.
    guard args.count == 5, pasteboard.changeCount == Int(args[4]) else { fail("The pasteboard changed before Paste.") }
    commandKey(9) // V
case "restore":
    guard args.count == 5, let copied = Int(args[4]),
          let saved = try? JSONDecoder().decode(SavedPasteboard.self, from: FileHandle.standardInput.readDataToEndOfFile()) else {
        fail("Could not read the saved pasteboard.")
    }
    if saved.changeCount != copied && pasteboard.changeCount == copied {
        let restored = saved.items.map { formats in
            let item = NSPasteboardItem()
            for format in formats {
                guard item.setData(format.data, forType: NSPasteboard.PasteboardType(format.type)) else {
                    fail("Could not rebuild a saved pasteboard item.")
                }
            }
            return item
        }
        pasteboard.clearContents()
        guard restored.isEmpty || pasteboard.writeObjects(restored) else { fail("Could not restore the pasteboard.") }
    }
case "drag":
    let values = args.dropFirst(4).compactMap(Double.init)
    guard values.count == 4, values.allSatisfy(\.isFinite) else { fail("Invalid drag coordinates.") }
    drag(from: CGPoint(x: values[0], y: values[1]), to: CGPoint(x: values[2], y: values[3]))
default:
    fail("Unknown native clipboard operation.")
}
