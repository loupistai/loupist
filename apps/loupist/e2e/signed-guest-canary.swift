import AppKit
import ApplicationServices
import Foundation

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success ? value : nil
}

func countWebAreas(_ item: AXUIElement, depth: Int = 0) -> Int {
    guard depth < 24 else { return 0 }
    if attribute(item, "AXRole") as? String == "AXWebArea",
       let children = attribute(item, "AXChildren") as? [AXUIElement], !children.isEmpty {
        return 1
    }
    return (attribute(item, "AXChildren") as? [AXUIElement] ?? []).reduce(0) {
        $0 + countWebAreas($1, depth: depth + 1)
    }
}

func probe(_ appURL: URL) -> Bool {
    let bundleID = "com.monarchjuno.loupist"
    let expectedPath = appURL.appendingPathComponent("Contents/MacOS/loupist").path
    guard NSRunningApplication.runningApplications(withBundleIdentifier: bundleID).isEmpty else {
        print("A Loupist application is already running in this VM.")
        return false
    }
    let launched = Process()
    launched.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    launched.arguments = ["-n", appURL.path]
    do { try launched.run() } catch {
        print("Could not ask Launch Services to open the signed app.")
        return false
    }
    launched.waitUntilExit()
    guard launched.terminationStatus == 0 else { return false }

    let deadline = Date().addingTimeInterval(90)
    var ownedApp: NSRunningApplication?
    defer { _ = ownedApp?.terminate() }
    while Date() < deadline {
        let apps = NSRunningApplication.runningApplications(withBundleIdentifier: bundleID)
        if let app = apps.first, apps.count == 1,
           app.executableURL?.resolvingSymlinksInPath().path == expectedPath {
            ownedApp = app
            guard AXIsProcessTrusted() else {
                print("Signed process launched. macOS Accessibility trust is unavailable to this probe.")
                return false
            }
            let root = AXUIElementCreateApplication(app.processIdentifier)
            AXUIElementSetMessagingTimeout(root, 1)
            let windows = attribute(root, "AXWindows") as? [AXUIElement] ?? []
            if !windows.isEmpty && windows.contains(where: { countWebAreas($0) > 0 }) {
                print("Signed process, native window, and populated WKWebView verified by Accessibility.")
                return true
            }
        }
        Thread.sleep(forTimeInterval: 0.5)
    }
    print("Timed out waiting for the exact signed process and accessible WKWebView.")
    return false
}

guard CommandLine.arguments.count == 2 else { fail("Expected the isolated app path.") }
let app = URL(fileURLWithPath: CommandLine.arguments[1]).resolvingSymlinksInPath()
guard let temp = ProcessInfo.processInfo.environment["RUNNER_TEMP"],
      app.deletingLastPathComponent().deletingLastPathComponent().path ==
          URL(fileURLWithPath: temp).resolvingSymlinksInPath().path,
      app.deletingLastPathComponent().lastPathComponent.hasPrefix("loupist-signed-canary.") else {
    fail("Candidate path is outside the disposable runner mount.")
}
if !probe(app) { exit(1) }
