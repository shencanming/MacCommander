import AppKit
import ApplicationServices
import Foundation
import ImageIO

enum DesktopHelper {
    static let supportedModes: Set<String> = [
        "permissions", "status", "windows", "ui_tree",
        "screen", "type", "key", "click", "move", "scroll"
    ]

    static func run(arguments: [String]) -> Never {
        let mode = arguments.count > 1 ? arguments[1] : "permissions"
        let argData = Data((arguments.count > 2 ? arguments[2] : "{}").utf8)
        let args = (try? JSONSerialization.jsonObject(with: argData)) as? [String: Any] ?? [:]
        let trusted = AXIsProcessTrusted()
        let recording = CGPreflightScreenCaptureAccess()

        do {
            if mode == "permissions" {
                _ = NSApplication.shared
                let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
                _ = AXIsProcessTrustedWithOptions(options)
                _ = CGRequestScreenCaptureAccess()
                try output([
                    "accessibility": AXIsProcessTrusted(),
                    "screenRecording": CGPreflightScreenCaptureAccess()
                ])
                exit(0)
            }

            if mode == "status" {
                try output([
                    "accessibility": trusted,
                    "screenRecording": recording,
                    "displays": displays().enumerated().map { index, id -> [String: Any] in
                        let r = CGDisplayBounds(id)
                        return [
                            "display": index + 1,
                            "id": id,
                            "x": r.origin.x,
                            "y": r.origin.y,
                            "widthPoints": r.width,
                            "heightPoints": r.height,
                            "pixelWidth": CGDisplayPixelsWide(id),
                            "pixelHeight": CGDisplayPixelsHigh(id)
                        ]
                    }
                ])
                exit(0)
            }

            if mode == "windows" {
                let records = windowRecords()
                try output(["count": records.count, "windows": records.map { $0.json }])
                exit(0)
            }

            if mode == "ui_tree" {
                guard trusted else {
                    fail("Accessibility permission is required for MacCommander. Grant it in System Settings > Privacy & Security > Accessibility.")
                }
                try output(accessibilityTree(args, records: windowRecords()))
                exit(0)
            }

            if mode == "screen" {
                guard recording else {
                    fail("Screen Recording permission is required for MacCommander. Grant it in System Settings > Privacy & Security > Screen Recording.")
                }
                guard let file = args["file"] as? String else {
                    fail("Invalid output path.")
                }
                let records = windowRecords()
                let selected = selectedWindow(args, from: records)
                let all = displays()
                let index = (intValue(args["display"]) ?? 1) - 1
                guard selected != nil || (index >= 0 && index < all.count) else {
                    fail("Invalid display or output path.")
                }
                let task = Process()
                task.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
                task.arguments = selected == nil
                    ? ["-x", "-t", "png", "-D", String(index + 1), file]
                    : ["-x", "-o", "-t", "png", "-l", String(selected!.id), file]
                try task.run()
                task.waitUntilExit()
                guard task.terminationStatus == 0,
                      let image = CGImageSourceCreateWithURL(URL(fileURLWithPath: file) as CFURL, nil),
                      let properties = CGImageSourceCopyPropertiesAtIndex(image, 0, nil) as? [String: Any] else {
                    fail("Screen capture failed.")
                }
                let imageWidth = doubleValue(properties[kCGImagePropertyPixelWidth as String]) ?? 0
                let imageHeight = doubleValue(properties[kCGImagePropertyPixelHeight as String]) ?? 0
                if let selected {
                    let r = selected.bounds
                    let scaleX = r.width > 0 ? imageWidth / r.width : 1
                    let scaleY = r.height > 0 ? imageHeight / r.height : 1
                    try output([
                        "mode": "window",
                        "window": selected.json,
                        "boundsPoints": ["x": r.origin.x, "y": r.origin.y, "width": r.width, "height": r.height],
                        "imageWidth": imageWidth,
                        "imageHeight": imageHeight,
                        "scaleX": scaleX,
                        "scaleY": scaleY,
                        "coordinateUnit": "global macOS points",
                        "coordinateMapping": "globalX = boundsPoints.x + imageX / scaleX; globalY = boundsPoints.y + imageY / scaleY"
                    ])
                    exit(0)
                }
                let r = CGDisplayBounds(all[index])
                try output([
                    "mode": "display",
                    "display": index + 1,
                    "boundsPoints": ["x": r.origin.x, "y": r.origin.y, "width": r.width, "height": r.height],
                    "imageWidth": imageWidth,
                    "imageHeight": imageHeight,
                    "coordinateUnit": "global macOS points"
                ])
                exit(0)
            }

            guard trusted else {
                fail("Accessibility permission is required for MacCommander. Grant it in System Settings > Privacy & Security > Accessibility.")
            }

            let source = CGEventSource(stateID: .hidSystemState)
            func postKey(_ key: CGKeyCode, _ down: Bool, _ flags: CGEventFlags = []) {
                guard let e = CGEvent(keyboardEventSource: source, virtualKey: key, keyDown: down) else { return }
                e.flags = flags
                e.post(tap: .cghidEventTap)
            }

            if mode == "type" {
                guard let text = args["text"] as? String, text.utf16.count <= 8192 else {
                    fail("Invalid text.")
                }
                let chars = Array(text.utf16)
                for down in [true, false] {
                    guard let e = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down) else {
                        fail("Keyboard event failed.")
                    }
                    chars.withUnsafeBufferPointer {
                        e.keyboardSetUnicodeString(stringLength: chars.count, unicodeString: $0.baseAddress)
                    }
                    e.post(tap: .cghidEventTap)
                }
            } else if mode == "key" {
                guard let keys = args["keys"] as? [String], !keys.isEmpty else {
                    fail("Expected key names.")
                }
                let codes: [String: CGKeyCode] = [
                    "A": 0, "S": 1, "D": 2, "F": 3, "H": 4, "G": 5, "Z": 6, "X": 7, "C": 8, "V": 9,
                    "B": 11, "Q": 12, "W": 13, "E": 14, "R": 15, "Y": 16, "T": 17, "1": 18, "2": 19,
                    "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28,
                    "0": 29, "]": 30, "O": 31, "U": 32, "[": 33, "I": 34, "P": 35, "RETURN": 36,
                    "ENTER": 36, "L": 37, "J": 38, "'": 39, "K": 40, ";": 41, "\\": 42, ",": 43,
                    "/": 44, "N": 45, "M": 46, ".": 47, "TAB": 48, "SPACE": 49, "`": 50,
                    "BACKSPACE": 51, "ESC": 53, "ESCAPE": 53, "DELETE": 117, "LEFT": 123,
                    "RIGHT": 124, "DOWN": 125, "UP": 126, "HOME": 115, "END": 119, "PAGEUP": 116,
                    "PAGEDOWN": 121, "F1": 122, "F2": 120, "F3": 99, "F4": 118, "F5": 96,
                    "F6": 97, "F7": 98, "F8": 100, "F9": 101, "F10": 109, "F11": 103, "F12": 111
                ]
                let mods: [String: CGEventFlags] = [
                    "CMD": .maskCommand, "COMMAND": .maskCommand, "SUPER": .maskCommand,
                    "CTRL": .maskControl, "CONTROL": .maskControl,
                    "ALT": .maskAlternate, "OPTION": .maskAlternate,
                    "SHIFT": .maskShift
                ]
                var flags: CGEventFlags = []
                var normal: [CGKeyCode] = []
                for k in keys {
                    if let f = mods[k.uppercased()] {
                        flags.insert(f)
                    } else if let c = codes[k.uppercased()] {
                        normal.append(c)
                    } else {
                        fail("Unsupported key: " + k)
                    }
                }
                guard normal.count == 1 else {
                    fail("Specify one key with optional modifiers.")
                }
                postKey(normal[0], true, flags)
                postKey(normal[0], false, flags)
            } else if mode == "click" || mode == "move" {
                guard let x = args["x"] as? Double, let y = args["y"] as? Double, x.isFinite, y.isFinite else {
                    fail("Invalid coordinates.")
                }
                let p = CGPoint(x: x, y: y)
                guard displays().contains(where: { CGDisplayBounds($0).contains(p) }) else {
                    fail("Point is outside active displays.")
                }
                CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left)?.post(tap: .cghidEventTap)
                if mode == "click" {
                    let right = (args["button"] as? String) == "right"
                    let count = min(max(args["count"] as? Int ?? 1, 1), 2)
                    for i in 1...count {
                        for down in [true, false] {
                            let type: CGEventType = right
                                ? (down ? .rightMouseDown : .rightMouseUp)
                                : (down ? .leftMouseDown : .leftMouseUp)
                            let e = CGEvent(
                                mouseEventSource: source,
                                mouseType: type,
                                mouseCursorPosition: p,
                                mouseButton: right ? .right : .left
                            )
                            e?.setIntegerValueField(.mouseEventClickState, value: Int64(i))
                            e?.post(tap: .cghidEventTap)
                        }
                    }
                }
            } else if mode == "scroll" {
                let dx = min(max(args["dx"] as? Int ?? 0, -4000), 4000)
                let dy = min(max(args["dy"] as? Int ?? 0, -4000), 4000)
                CGEvent(
                    scrollWheelEvent2Source: source,
                    units: .pixel,
                    wheelCount: 2,
                    wheel1: Int32(dy),
                    wheel2: Int32(dx),
                    wheel3: 0
                )?.post(tap: .cghidEventTap)
            } else {
                fail("Unknown desktop operation.")
            }

            try output(["ok": true])
            exit(0)
        } catch {
            fail(error.localizedDescription)
        }
    }

    private static func output(_ value: Any) throws {
        let data = try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write(Data([10]))
    }

    private static func fail(_ message: String) -> Never {
        FileHandle.standardError.write(Data((message + "\n").utf8))
        exit(1)
    }

    private static func displays() -> [CGDirectDisplayID] {
        var count: UInt32 = 0
        CGGetActiveDisplayList(0, nil, &count)
        var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
        CGGetActiveDisplayList(count, &ids, &count)
        return Array(ids.prefix(Int(count)))
    }

    private static func intValue(_ value: Any?) -> Int? {
        if let number = value as? NSNumber { return number.intValue }
        if let text = value as? String { return Int(text) }
        return nil
    }

    private static func doubleValue(_ value: Any?) -> Double? {
        if let number = value as? NSNumber { return number.doubleValue }
        if let text = value as? String { return Double(text) }
        return nil
    }

    private static func stringValue(_ value: Any?) -> String? {
        if let text = value as? String { return text }
        if let number = value as? NSNumber { return number.stringValue }
        return nil
    }

    private static func containsInsensitive(_ text: String, _ query: String) -> Bool {
        text.range(of: query, options: .caseInsensitive) != nil
    }

    private struct WindowRecord {
        let id: CGWindowID
        let ownerName: String
        let ownerPID: pid_t
        let title: String
        let bundleId: String
        let layer: Int
        let alpha: Double
        let onScreen: Bool
        let bounds: CGRect

        var json: [String: Any] {
            [
                "windowId": Int(id),
                "ownerName": ownerName,
                "ownerPID": Int(ownerPID),
                "bundleId": bundleId,
                "title": title,
                "layer": layer,
                "alpha": alpha,
                "onScreen": onScreen,
                "bounds": [
                    "x": bounds.origin.x,
                    "y": bounds.origin.y,
                    "width": bounds.width,
                    "height": bounds.height
                ]
            ]
        }
    }

    private static func windowRecords() -> [WindowRecord] {
        guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            return []
        }
        let running = Dictionary(uniqueKeysWithValues: NSWorkspace.shared.runningApplications.map { ($0.processIdentifier, $0.bundleIdentifier ?? "") })
        return list.compactMap { info in
            guard let idNumber = info[kCGWindowNumber as String] as? NSNumber,
                  let ownerNumber = info[kCGWindowOwnerPID as String] as? NSNumber else { return nil }
            let boundsInfo = info[kCGWindowBounds as String] as? [String: Any] ?? [:]
            let bounds = CGRect(
                x: doubleValue(boundsInfo["X"]) ?? 0,
                y: doubleValue(boundsInfo["Y"]) ?? 0,
                width: doubleValue(boundsInfo["Width"]) ?? 0,
                height: doubleValue(boundsInfo["Height"]) ?? 0
            )
            let pid = pid_t(ownerNumber.intValue)
            let layer = intValue(info[kCGWindowLayer as String]) ?? 0
            let alpha = doubleValue(info[kCGWindowAlpha as String]) ?? 1
            let onScreen = (info[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? true
            guard layer == 0, alpha > 0, bounds.width > 0, bounds.height > 0 else { return nil }
            return WindowRecord(
                id: CGWindowID(idNumber.uint32Value),
                ownerName: info[kCGWindowOwnerName as String] as? String ?? "",
                ownerPID: pid,
                title: info[kCGWindowName as String] as? String ?? "",
                bundleId: running[pid] ?? "",
                layer: layer,
                alpha: alpha,
                onScreen: onScreen,
                bounds: bounds
            )
        }
    }

    private static func matchesApp(_ record: WindowRecord, _ selector: String) -> Bool {
        containsInsensitive(record.bundleId, selector) || containsInsensitive(record.ownerName, selector)
    }

    private static func selectedWindow(_ args: [String: Any], from records: [WindowRecord]) -> WindowRecord? {
        if let windowId = intValue(args["windowId"]) {
            return records.first { $0.id == CGWindowID(windowId) }
        }
        let pid = intValue(args["pid"]).map { pid_t($0) }
        let app = stringValue(args["app"]) ?? ""
        let title = stringValue(args["windowTitle"]) ?? ""
        return records.first { record in
            (pid == nil || record.ownerPID == pid!) &&
            (app.isEmpty || matchesApp(record, app)) &&
            (title.isEmpty || containsInsensitive(record.title, title))
        }
    }

    private static func axAttribute(_ element: AXUIElement, _ name: CFString) -> AnyObject? {
        var raw: CFTypeRef?
        return AXUIElementCopyAttributeValue(element, name, &raw) == .success ? raw : nil
    }

    private static func axString(_ element: AXUIElement, _ name: CFString) -> String? {
        guard let raw = axAttribute(element, name) else { return nil }
        return stringValue(raw)
    }

    private static func axBool(_ element: AXUIElement, _ name: CFString) -> Bool? {
        (axAttribute(element, name) as? NSNumber)?.boolValue
    }

    private static func axPoint(_ element: AXUIElement, _ name: CFString) -> CGPoint? {
        guard let raw = axAttribute(element, name), CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
        var point = CGPoint.zero
        return AXValueGetValue(raw as! AXValue, .cgPoint, &point) ? point : nil
    }

    private static func axSize(_ element: AXUIElement, _ name: CFString) -> CGSize? {
        guard let raw = axAttribute(element, name), CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
        var size = CGSize.zero
        return AXValueGetValue(raw as! AXValue, .cgSize, &size) ? size : nil
    }

    private static func axChildren(_ element: AXUIElement, _ name: CFString) -> [AXUIElement] {
        guard let raw = axAttribute(element, name), let array = raw as? NSArray else { return [] }
        return array.compactMap { item in
            guard CFGetTypeID(item as AnyObject) == AXUIElementGetTypeID() else { return nil }
            return (item as! AXUIElement)
        }
    }

    private static func axActions(_ element: AXUIElement) -> [String] {
        var raw: CFArray?
        guard AXUIElementCopyActionNames(element, &raw) == .success, let names = raw as? [String] else { return [] }
        return names
    }

    private static func appMatches(_ app: NSRunningApplication, _ selector: String) -> Bool {
        containsInsensitive(app.bundleIdentifier ?? "", selector) ||
        containsInsensitive(app.localizedName ?? "", selector) ||
        containsInsensitive(app.executableURL?.lastPathComponent ?? "", selector)
    }

    private static func targetApplication(_ args: [String: Any], records: [WindowRecord]) -> (NSRunningApplication, WindowRecord?) {
        if let pid = intValue(args["pid"]), let app = NSRunningApplication(processIdentifier: pid_t(pid)) {
            return (app, records.first { $0.ownerPID == pid_t(pid) })
        }
        let selected = selectedWindow(args, from: records)
        if let selected, let app = NSRunningApplication(processIdentifier: selected.ownerPID) {
            return (app, selected)
        }
        if intValue(args["windowId"]) != nil || stringValue(args["windowTitle"]) != nil {
            fail("No visible window matched the requested selector.")
        }
        let selector = stringValue(args["app"]) ?? ""
        if !selector.isEmpty {
            guard let app = NSWorkspace.shared.runningApplications.first(where: { appMatches($0, selector) }) else {
                fail("No running application matched: " + selector)
            }
            return (app, records.first { $0.ownerPID == app.processIdentifier })
        }
        guard let app = NSWorkspace.shared.frontmostApplication else {
            fail("No frontmost application is available.")
        }
        return (app, records.first { $0.ownerPID == app.processIdentifier })
    }

    private static func accessibilityTree(_ args: [String: Any], records: [WindowRecord]) -> [String: Any] {
        let target = targetApplication(args, records: records)
        let app = target.0
        let selected = target.1
        let maxDepth = min(max(intValue(args["maxDepth"]) ?? 6, 1), 12)
        let maxNodes = min(max(intValue(args["maxNodes"]) ?? 500, 1), 2000)
        let includeValues = (args["includeValues"] as? NSNumber)?.boolValue ?? true
        let application = AXUIElementCreateApplication(app.processIdentifier)
        let windows = axChildren(application, kAXWindowsAttribute as CFString)
        var root = windows.first
        if let title = selected?.title, !title.isEmpty {
            root = windows.first { containsInsensitive(axString($0, kAXTitleAttribute as CFString) ?? "", title) } ?? root
        }
        root = root ?? application

        var nodes: [[String: Any]] = []
        var stack: [(AXUIElement, Int, Int)] = [(root!, 0, 0)]
        var truncated = false
        while let (element, parentId, depth) = stack.popLast() {
            if nodes.count >= maxNodes {
                truncated = true
                break
            }
            let id = nodes.count + 1
            let role = axString(element, kAXRoleAttribute as CFString) ?? "AXUnknown"
            let subrole = axString(element, kAXSubroleAttribute as CFString) ?? ""
            var node: [String: Any] = ["id": id, "parentId": parentId, "depth": depth, "role": role]
            if !subrole.isEmpty { node["subrole"] = subrole }
            for (key, attribute) in [
                ("title", kAXTitleAttribute),
                ("description", kAXDescriptionAttribute),
                ("roleDescription", kAXRoleDescriptionAttribute),
                ("identifier", kAXIdentifierAttribute),
                ("help", kAXHelpAttribute)
            ] {
                if let value = axString(element, attribute as CFString), !value.isEmpty {
                    node[key] = String(value.prefix(512))
                }
            }
            if includeValues, let value = axString(element, kAXValueAttribute as CFString), !value.isEmpty {
                let isSecure = role.lowercased().contains("secure") || subrole.lowercased().contains("secure")
                node["value"] = isSecure ? "[redacted]" : String(value.prefix(512))
            }
            if let enabled = axBool(element, kAXEnabledAttribute as CFString) { node["enabled"] = enabled }
            if let focused = axBool(element, kAXFocusedAttribute as CFString) { node["focused"] = focused }
            if let position = axPoint(element, kAXPositionAttribute as CFString),
               let size = axSize(element, kAXSizeAttribute as CFString) {
                node["frame"] = ["x": position.x, "y": position.y, "width": size.width, "height": size.height]
            }
            let actions = axActions(element)
            if !actions.isEmpty { node["actions"] = actions }
            nodes.append(node)
            if depth < maxDepth {
                let childAttribute = (role == "AXApplication" ? kAXWindowsAttribute : kAXChildrenAttribute) as CFString
                let children = axChildren(element, childAttribute)
                for child in children.reversed() {
                    stack.append((child, id, depth + 1))
                }
            } else if !axChildren(element, (role == "AXApplication" ? kAXWindowsAttribute : kAXChildrenAttribute) as CFString).isEmpty {
                truncated = true
            }
        }
        return [
            "app": app.localizedName ?? "",
            "bundleId": app.bundleIdentifier ?? "",
            "pid": Int(app.processIdentifier),
            "window": selected?.json ?? [:],
            "maxDepth": maxDepth,
            "maxNodes": maxNodes,
            "nodeCount": nodes.count,
            "truncated": truncated,
            "nodes": nodes
        ]
    }
}
