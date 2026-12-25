import Foundation
import ApplicationServices
import AppKit

struct FrameInput: Codable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}

struct ActionRequest: Codable {
    let mode: String?        // "ax" (default), "pid_click", "pid_type", "pid_key"
    let pid: Int32?
    let app: String?
    let label: String?
    let role: String?
    let frame: FrameInput?
    let actionName: String?
    let setValue: String?
    let scrollFirst: Bool?
    let x: Double?
    let y: Double?
    let button: String?      // "left" | "right"
    let count: Int?          // 1 | 2
    let text: String?
    let keys: [String]?
}

func outputJSON(_ dict: [String: Any], exitCode: Int32 = 0) -> Never {
    if let data = try? JSONSerialization.data(withJSONObject: dict, options: []),
       let str = String(data: data, encoding: .utf8) {
        print(str)
    } else {
        print("{\"ok\":false,\"error\":\"json_encode_failed\"}")
    }
    exit(exitCode)
}

func resolveTargetPid(_ req: ActionRequest) -> pid_t {
    if let p = req.pid, p > 0 { return p }
    if let appName = req.app, !appName.isEmpty {
        for running in NSWorkspace.shared.runningApplications {
            if running.localizedName == appName || running.bundleIdentifier == appName {
                return running.processIdentifier
            }
        }
    }
    return 0
}

// US QWERTY ASCII keycode mapping so Java Swing / AWT / Electron receive real keyCodes via postToPid
func asciiToKeyCode(_ ch: Character) -> (CGKeyCode, Bool)? {
    switch ch {
    case "a": return (0, false);  case "A": return (0, true)
    case "s": return (1, false);  case "S": return (1, true)
    case "d": return (2, false);  case "D": return (2, true)
    case "f": return (3, false);  case "F": return (3, true)
    case "h": return (4, false);  case "H": return (4, true)
    case "g": return (5, false);  case "G": return (5, true)
    case "z": return (6, false);  case "Z": return (6, true)
    case "x": return (7, false);  case "X": return (7, true)
    case "c": return (8, false);  case "C": return (8, true)
    case "v": return (9, false);  case "V": return (9, true)
    case "b": return (11, false); case "B": return (11, true)
    case "q": return (12, false); case "Q": return (12, true)
    case "w": return (13, false); case "W": return (13, true)
    case "e": return (14, false); case "E": return (14, true)
    case "r": return (15, false); case "R": return (15, true)
    case "y": return (16, false); case "Y": return (16, true)
    case "t": return (17, false); case "T": return (17, true)
    case "1": return (18, false); case "!": return (18, true)
    case "2": return (19, false); case "@": return (19, true)
    case "3": return (20, false); case "#": return (20, true)
    case "4": return (21, false); case "$": return (21, true)
    case "6": return (22, false); case "^": return (22, true)
    case "5": return (23, false); case "%": return (23, true)
    case "=": return (24, false); case "+": return (24, true)
    case "9": return (25, false); case "(": return (25, true)
    case "7": return (26, false); case "&": return (26, true)
    case "-": return (27, false); case "_": return (27, true)
    case "8": return (28, false); case "*": return (28, true)
    case "0": return (29, false); case ")": return (29, true)
    case "]": return (30, false); case "}": return (30, true)
    case "o": return (31, false); case "O": return (31, true)
    case "u": return (32, false); case "U": return (32, true)
    case "[": return (33, false); case "{": return (33, true)
    case "i": return (34, false); case "I": return (34, true)
    case "p": return (35, false); case "P": return (35, true)
    case "\n", "\r": return (36, false)
    case "l": return (37, false); case "L": return (37, true)
    case "j": return (38, false); case "J": return (38, true)
    case "'": return (39, false); case "\"": return (39, true)
    case "k": return (40, false); case "K": return (40, true)
    case ";": return (41, false); case ":": return (41, true)
    case "\\": return (42, false); case "|": return (42, true)
    case ",": return (43, false); case "<": return (43, true)
    case "/": return (44, false); case "?": return (44, true)
    case "n": return (45, false); case "N": return (45, true)
    case "m": return (46, false); case "M": return (46, true)
    case ".": return (47, false); case ">": return (47, true)
    case "\t": return (48, false)
    case " ": return (49, false)
    case "`": return (50, false); case "~": return (50, true)
    default: return nil
    }
}

func namedKeyCode(_ name: String) -> CGKeyCode? {
    switch name.uppercased() {
    case "RETURN", "ENTER": return 36
    case "TAB": return 48
    case "SPACE": return 49
    case "DELETE", "BACKSPACE": return 51
    case "ESC", "ESCAPE": return 53
    case "LEFT": return 123
    case "RIGHT": return 124
    case "DOWN": return 125
    case "UP": return 126
    default:
        if name.count == 1, let ch = name.first, let m = asciiToKeyCode(ch) {
            return m.0
        }
        return nil
    }
}

// Dynamic SkyLight SPI loader (inspired by trycua/cua)
typealias SLEventPostToPidFn = @convention(c) (pid_t, CGEvent) -> Void
typealias CGEventSetWindowLocationFn = @convention(c) (CGEvent, Double, Double) -> Void

struct SkyLightSPI {
    let postToPid: SLEventPostToPidFn?
    let setWindowLocation: CGEventSetWindowLocationFn?

    static let shared: SkyLightSPI = {
        let slHandle = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY)
        let cgHandle = dlopen("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics", RTLD_LAZY)
        var postFn: SLEventPostToPidFn? = nil
        var winLocFn: CGEventSetWindowLocationFn? = nil
        if let h = slHandle, let sym = dlsym(h, "SLEventPostToPid") {
            postFn = unsafeBitCast(sym, to: SLEventPostToPidFn.self)
        }
        if let h = slHandle, let sym = dlsym(h, "CGEventSetWindowLocation") {
            winLocFn = unsafeBitCast(sym, to: CGEventSetWindowLocationFn.self)
        } else if let h = cgHandle, let sym = dlsym(h, "CGEventSetWindowLocation") {
            winLocFn = unsafeBitCast(sym, to: CGEventSetWindowLocationFn.self)
        }
        return SkyLightSPI(postToPid: postFn, setWindowLocation: winLocFn)
    }()

    func post(_ pid: pid_t, _ ev: CGEvent) {
        if let fn = postToPid {
            fn(pid, ev)
        } else {
            ev.postToPid(pid)
        }
    }
}

struct TargetWindowInfo {
    let number: Int
    let bounds: CGRect
}

func findTargetWindow(pid: pid_t, x: Double, y: Double) -> TargetWindowInfo {
    let optionsList: [CGWindowListOption] = [
        [.optionOnScreenOnly, .excludeDesktopElements],
        [.excludeDesktopElements]
    ]
    var fallback = TargetWindowInfo(number: 0, bounds: .zero)
    for opts in optionsList {
        guard let list = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else {
            continue
        }
        for info in list {
            guard let ownerPid = info[kCGWindowOwnerPID as String] as? Int32, ownerPid == pid,
                  let winNum = info[kCGWindowNumber as String] as? Int else {
                continue
            }
            let layer = (info[kCGWindowLayer as String] as? Int) ?? 0
            if layer != 0 { continue }
            let rect: CGRect
            if let boundsDict = info[kCGWindowBounds as String] as? [String: Any],
               let r = CGRect(dictionaryRepresentation: boundsDict as CFDictionary) {
                rect = r
            } else {
                rect = .zero
            }
            if rect.width < 40 || rect.height < 40 { continue }
            if fallback.number == 0 {
                fallback = TargetWindowInfo(number: winNum, bounds: rect)
            }
            if rect.contains(CGPoint(x: x, y: y)) {
                return TargetWindowInfo(number: winNum, bounds: rect)
            }
        }
        if fallback.number != 0 {
            return fallback
        }
    }
    return fallback
}

// Flip target app's internal AppKit active state without raising window or stealing user focus (cua/appkit_activation pattern)
func postAppKitActivation(pid: pid_t, windowNumber: Int, activate: Bool) {
    let subtype: Int16 = activate ? 1 : 2 // 1 = ApplicationActivated, 2 = ApplicationDeactivated
    if let nsEv = NSEvent.otherEvent(
        with: .appKitDefined,
        location: .zero,
        modifierFlags: [],
        timestamp: ProcessInfo.processInfo.systemUptime,
        windowNumber: windowNumber,
        context: nil,
        subtype: subtype,
        data1: 0,
        data2: 0
    ), let cg = nsEv.cgEvent {
        cg.postToPid(pid)
    }
}

func stampMouseCGEvent(_ cg: CGEvent, pid: pid_t, winInfo: TargetWindowInfo, screenX: Double, screenY: Double, localX: Double, localY: Double, eventNum: Int64, clickState: Int64) {
    cg.location = CGPoint(x: screenX, y: screenY)
    SkyLightSPI.shared.setWindowLocation?(cg, localX, localY)
    cg.setIntegerValueField(.eventTargetUnixProcessID, value: Int64(pid))
    cg.setIntegerValueField(.mouseEventNumber, value: eventNum)
    cg.setIntegerValueField(.mouseEventClickState, value: clickState)
    if winInfo.number > 0 {
        let wn = Int64(winInfo.number)
        if let f51 = CGEventField(rawValue: 51) { cg.setIntegerValueField(f51, value: wn) }
        if let f91 = CGEventField(rawValue: 91) { cg.setIntegerValueField(f91, value: wn) }
        if let f92 = CGEventField(rawValue: 92) { cg.setIntegerValueField(f92, value: wn) }
    }
}

func postVirtualClick(pid: pid_t, x: Double, y: Double, button: String, count: Int, label: String?, role: String?) -> Never {
    let winInfo = findTargetWindow(pid: pid, x: x, y: y)
    let isRight = (button == "right")
    let clicks = max(1, min(count, 3))
    let localX = winInfo.bounds.width > 0 ? (x - Double(winInfo.bounds.origin.x)) : x
    let localY = winInfo.bounds.height > 0 ? (y - Double(winInfo.bounds.origin.y)) : y
    let cocoaY = winInfo.bounds.height > 0 ? (Double(winInfo.bounds.height) - localY) : localY
    let cocoaPt = NSPoint(x: localX, y: cocoaY)

    // 1. Quietly flip target AppKit active state without raising window or stealing user focus
    postAppKitActivation(pid: pid, windowNumber: winInfo.number, activate: true)
    usleep(120_000)

    var evSeq: Int64 = Int64(Int.random(in: 1000...99999))
    var postedViaNSEvent = 0

    func sendMouse(_ nsType: NSEvent.EventType, clickCount: Int, pressure: Float) {
        if let nsEv = NSEvent.mouseEvent(
            with: nsType,
            location: cocoaPt,
            modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: winInfo.number,
            context: nil,
            eventNumber: Int(evSeq),
            clickCount: clickCount,
            pressure: pressure
        ), let cg = nsEv.cgEvent {
            stampMouseCGEvent(cg, pid: pid, winInfo: winInfo, screenX: x, screenY: y, localX: localX, localY: localY, eventNum: evSeq, clickState: Int64(clickCount))
            SkyLightSPI.shared.post(pid, cg)
            evSeq += 1
            postedViaNSEvent += 1
        }
    }

    // 2. Move -> counted Down/Up pairs via NSEvent->CGEvent + SkyLight SLEventPostToPid
    sendMouse(.mouseMoved, clickCount: 0, pressure: 0.0)
    usleep(50_000)

    let downType: NSEvent.EventType = isRight ? .rightMouseDown : .leftMouseDown
    let upType: NSEvent.EventType = isRight ? .rightMouseUp : .leftMouseUp
    for n in 1...clicks {
        sendMouse(downType, clickCount: n, pressure: 1.0)
        usleep(55_000)
        sendMouse(upType, clickCount: n, pressure: 0.0)
        if n < clicks { usleep(65_000) }
    }

    // 3. Deactivate background AppKit lease so target doesn't stay active
    usleep(80_000)
    postAppKitActivation(pid: pid, windowNumber: winInfo.number, activate: false)

    outputJSON([
        "ok": true,
        "method": "skylight_appkit_click",
        "background": true,
        "pid": pid,
        "windowNumber": winInfo.number,
        "skylight": SkyLightSPI.shared.postToPid != nil,
        "setWindowLoc": SkyLightSPI.shared.setWindowLocation != nil,
        "postedEvents": postedViaNSEvent,
        "x": Int(x.rounded()),
        "y": Int(y.rounded()),
        "localX": Int(localX.rounded()),
        "localY": Int(localY.rounded()),
        "button": isRight ? "right" : "left",
        "count": clicks
    ])
}

func postVirtualType(pid: pid_t, text: String, x: Double? = nil, y: Double? = nil) -> Never {
    let winInfo = findTargetWindow(pid: pid, x: x ?? -1, y: y ?? -1)
    postAppKitActivation(pid: pid, windowNumber: winInfo.number, activate: true)
    usleep(120_000)

    // If coordinates provided, focus target surface inside window with a single background click (zero physical cursor move)
    if let tx = x, let ty = y {
        let localX = winInfo.bounds.width > 0 ? (tx - Double(winInfo.bounds.origin.x)) : tx
        let localY = winInfo.bounds.height > 0 ? (ty - Double(winInfo.bounds.origin.y)) : ty
        let cocoaY = winInfo.bounds.height > 0 ? (Double(winInfo.bounds.height) - localY) : localY
        let cocoaPt = NSPoint(x: localX, y: cocoaY)
        var evSeq: Int64 = Int64(Int.random(in: 1000...99999))
        for (nsType, cc, pr) in [(NSEvent.EventType.mouseMoved, 0, Float(0.0)), (.leftMouseDown, 1, Float(1.0)), (.leftMouseUp, 1, Float(0.0))] {
            if let nsEv = NSEvent.mouseEvent(
                with: nsType, location: cocoaPt, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: winInfo.number, context: nil, eventNumber: Int(evSeq), clickCount: cc, pressure: pr
            ), let cg = nsEv.cgEvent {
                stampMouseCGEvent(cg, pid: pid, winInfo: winInfo, screenX: tx, screenY: ty, localX: localX, localY: localY, eventNum: evSeq, clickState: Int64(cc))
                SkyLightSPI.shared.post(pid, cg)
                evSeq += 1
            }
            usleep(35_000)
        }
        usleep(60_000)
    }

    var sent = 0
    for ch in text {
        let isReturn = (ch == "\n" || ch == "\r")
        let isTab = (ch == "\t")
        let mapped = asciiToKeyCode(ch)
        let vk: UInt16 = mapped != nil ? mapped!.0 : 0
        let needShift = mapped?.1 ?? false
        let modFlags: NSEvent.ModifierFlags = needShift ? [.shift] : []
        let charsStr = isReturn ? "\r" : String(ch)
        let unmodStr = isReturn ? "\r" : (needShift ? charsStr.lowercased() : charsStr)

        if let downNs = NSEvent.keyEvent(
            with: .keyDown,
            location: .zero,
            modifierFlags: modFlags,
            timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: winInfo.number,
            context: nil,
            characters: charsStr,
            charactersIgnoringModifiers: unmodStr,
            isARepeat: false,
            keyCode: vk
        ), let cgDown = downNs.cgEvent {
            cgDown.setIntegerValueField(.eventTargetUnixProcessID, value: Int64(pid))
            if winInfo.number > 0, let f51 = CGEventField(rawValue: 51) {
                cgDown.setIntegerValueField(f51, value: Int64(winInfo.number))
            }
            if !isReturn && !isTab {
                var utf16 = Array(charsStr.utf16)
                cgDown.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: &utf16)
            }
            SkyLightSPI.shared.post(pid, cgDown)
        }
        usleep(4_000)
        if let upNs = NSEvent.keyEvent(
            with: .keyUp,
            location: .zero,
            modifierFlags: modFlags,
            timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: winInfo.number,
            context: nil,
            characters: charsStr,
            charactersIgnoringModifiers: unmodStr,
            isARepeat: false,
            keyCode: vk
        ), let cgUp = upNs.cgEvent {
            cgUp.setIntegerValueField(.eventTargetUnixProcessID, value: Int64(pid))
            if winInfo.number > 0, let f51 = CGEventField(rawValue: 51) {
                cgUp.setIntegerValueField(f51, value: Int64(winInfo.number))
            }
            SkyLightSPI.shared.post(pid, cgUp)
        }
        usleep(4_000)
        sent += 1
    }
    usleep(80_000)
    postAppKitActivation(pid: pid, windowNumber: winInfo.number, activate: false)
    outputJSON([
        "ok": true,
        "method": "skylight_appkit_type",
        "background": true,
        "pid": pid,
        "windowNumber": winInfo.number,
        "skylight": SkyLightSPI.shared.postToPid != nil,
        "chars": sent
    ])
}

func postVirtualKeyChord(pid: pid_t, keys: [String]) -> Never {
    let winInfo = findTargetWindow(pid: pid, x: -1, y: -1)
    postAppKitActivation(pid: pid, windowNumber: winInfo.number, activate: true)
    usleep(80_000)
    let src = CGEventSource(stateID: .privateState)
    var flags: CGEventFlags = []
    var mainKey: CGKeyCode? = nil
    for k in keys {
        switch k.uppercased() {
        case "CMD", "COMMAND", "META": flags.insert(.maskCommand)
        case "CTRL", "CONTROL": flags.insert(.maskControl)
        case "ALT", "OPT", "OPTION": flags.insert(.maskAlternate)
        case "SHIFT": flags.insert(.maskShift)
        default:
            mainKey = namedKeyCode(k)
        }
    }
    guard let vk = mainKey else {
        postAppKitActivation(pid: pid, windowNumber: winInfo.number, activate: false)
        outputJSON(["ok": false, "error": "No valid main key in chord"], exitCode: 1)
    }
    if let down = CGEvent(keyboardEventSource: src, virtualKey: vk, keyDown: true) {
        down.flags = flags
        down.setIntegerValueField(.eventTargetUnixProcessID, value: Int64(pid))
        SkyLightSPI.shared.post(pid, down)
    }
    usleep(20_000)
    if let up = CGEvent(keyboardEventSource: src, virtualKey: vk, keyDown: false) {
        up.flags = flags
        up.setIntegerValueField(.eventTargetUnixProcessID, value: Int64(pid))
        SkyLightSPI.shared.post(pid, up)
    }
    usleep(60_000)
    postAppKitActivation(pid: pid, windowNumber: winInfo.number, activate: false)
    outputJSON([
        "ok": true,
        "method": "skylight_appkit_key",
        "background": true,
        "pid": pid,
        "keys": keys
    ])
}

func getStringAttr(_ el: AXUIElement, _ attr: String) -> String {
    var val: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(el, attr as CFString, &val)
    guard err == .success, let v = val else { return "" }
    if let s = v as? String { return s }
    if let n = v as? NSNumber { return n.stringValue }
    return ""
}

func getFrame(_ el: AXUIElement) -> CGRect? {
    var posVal: CFTypeRef?
    var sizeVal: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posVal) == .success,
          AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &sizeVal) == .success,
          let pv = posVal, let sv = sizeVal,
          CFGetTypeID(pv) == AXValueGetTypeID(),
          CFGetTypeID(sv) == AXValueGetTypeID() else {
        return nil
    }
    var pt = CGPoint.zero
    var sz = CGSize.zero
    guard AXValueGetValue(pv as! AXValue, .cgPoint, &pt),
          AXValueGetValue(sv as! AXValue, .cgSize, &sz) else {
        return nil
    }
    return CGRect(origin: pt, size: sz)
}

func getActions(_ el: AXUIElement) -> [String] {
    var names: CFArray?
    guard AXUIElementCopyActionNames(el, &names) == .success,
          let arr = names as? [String] else {
        return []
    }
    return arr
}

func getChildren(_ el: AXUIElement) -> [AXUIElement] {
    var val: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &val) == .success,
          let arr = val as? [AXUIElement] else {
        return []
    }
    return arr
}

guard CommandLine.arguments.count >= 2,
      let reqData = CommandLine.arguments[1].data(using: .utf8),
      let req = try? JSONDecoder().decode(ActionRequest.self, from: reqData) else {
    outputJSON(["ok": false, "error": "Invalid JSON argument"], exitCode: 1)
}

if !AXIsProcessTrusted() {
    outputJSON(["ok": false, "error": "AXIsProcessTrusted=false (missing Accessibility permission)"], exitCode: 1)
}

let targetPid = resolveTargetPid(req)
guard targetPid > 0 else {
    outputJSON(["ok": false, "error": "Target process not found"], exitCode: 1)
}

let mode = req.mode ?? "ax"
if mode == "ax_probe" {
    let appEl = AXUIElementCreateApplication(targetPid)
    var winsVal: CFTypeRef?
    let wErr = AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &winsVal)
    guard wErr == .success, let wins = winsVal as? [AXUIElement] else {
        outputJSON(["ok": false, "error": "No windows err=\(wErr.rawValue)"], exitCode: 1)
    }
    var report: [[String: Any]] = []
    func probe(_ el: AXUIElement, _ depth: Int) {
        if depth > 8 || report.count >= 40 { return }
        let role = getStringAttr(el, kAXRoleAttribute)
        let title = getStringAttr(el, kAXTitleAttribute)
        let desc = getStringAttr(el, kAXDescriptionAttribute)
        if ["AXWindow", "AXTable", "AXRow", "AXCell", "AXButton", "AXTextArea", "AXTextField"].contains(role) {
            var attrNamesRef: CFArray?
            var settable: [String] = []
            if AXUIElementCopyAttributeNames(el, &attrNamesRef) == .success, let names = attrNamesRef as? [String] {
                for n in names {
                    var canSet: DarwinBoolean = false
                    if AXUIElementIsAttributeSettable(el, n as CFString, &canSet) == .success, canSet.boolValue {
                        settable.append(n)
                    }
                }
            }
            report.append([
                "d": depth, "role": role, "title": title, "desc": desc,
                "actions": getActions(el), "settable": settable
            ])
        }
        for c in getChildren(el) { probe(c, depth + 1) }
    }
    for w in wins { probe(w, 0) }
    outputJSON(["ok": true, "windowCount": wins.count, "items": report])
}
if mode == "pid_click" {
    guard let x = req.x, let y = req.y else {
        outputJSON(["ok": false, "error": "pid_click requires x and y"], exitCode: 1)
    }
    postVirtualClick(pid: targetPid, x: x, y: y, button: req.button ?? "left", count: req.count ?? 1, label: req.label, role: req.role)
}
if mode == "pid_type" {
    guard let text = req.text else {
        outputJSON(["ok": false, "error": "pid_type requires text"], exitCode: 1)
    }
    postVirtualType(pid: targetPid, text: text, x: req.x, y: req.y)
}
if mode == "pid_key" {
    guard let keys = req.keys, !keys.isEmpty else {
        outputJSON(["ok": false, "error": "pid_key requires keys array"], exitCode: 1)
    }
    postVirtualKeyChord(pid: targetPid, keys: keys)
}

let appEl = AXUIElementCreateApplication(targetPid)
var winsVal: CFTypeRef?
let winsErr = AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &winsVal)
guard winsErr == .success, let windows = winsVal as? [AXUIElement], !windows.isEmpty else {
    outputJSON(["ok": false, "error": "No AX windows found (err=\(winsErr.rawValue))"], exitCode: 1)
}

let targetLabel = (req.label ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
let targetRole = req.role ?? ""
let actionName = (req.actionName?.isEmpty == false) ? req.actionName! : "AXPress"

if targetLabel.isEmpty && req.frame == nil {
    outputJSON(["ok": false, "error": "Either label or frame is required"], exitCode: 1)
}

struct Candidate {
    let el: AXUIElement
    let dist: Double
    let role: String
    let label: String
    let hasAction: Bool
}

var candidates: [Candidate] = []
var visited = 0
let maxVisited = 4000
let maxDepth = 16

func walk(_ el: AXUIElement, _ depth: Int) {
    if depth > maxDepth || visited >= maxVisited { return }
    visited += 1

    let role = getStringAttr(el, kAXRoleAttribute)
    let title = getStringAttr(el, kAXTitleAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
    let desc = getStringAttr(el, kAXDescriptionAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
    let valStr = getStringAttr(el, kAXValueAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
    let matchedLabel = !title.isEmpty ? title : (!desc.isEmpty ? desc : valStr)

    let textMatch = targetLabel.isEmpty ? true : ((title == targetLabel) || (desc == targetLabel) || (role == "AXStaticText" && valStr == targetLabel))
    let roleMatch = targetRole.isEmpty || role == targetRole

    if textMatch && roleMatch {
        var dist = 0.0
        if let tf = req.frame {
            if let f = getFrame(el) {
                let dx = Double(f.midX) - (tf.x + tf.width / 2.0)
                let dy = Double(f.midY) - (tf.y + tf.height / 2.0)
                dist = hypot(dx, dy)
            } else {
                dist = 1e6
            }
        }
        if targetLabel.isEmpty && dist > 30.0 {
            // Require close proximity for unlabeled controls
        } else {
            let actions = getActions(el)
            candidates.append(Candidate(
                el: el,
                dist: dist,
                role: role,
                label: matchedLabel,
                hasAction: actions.contains(actionName)
            ))
        }
    }

    for child in getChildren(el) {
        if visited >= maxVisited { break }
        walk(child, depth + 1)
    }
}

for w in windows {
    walk(w, 0)
}

guard !candidates.isEmpty else {
    outputJSON([
        "ok": false,
        "error": "AX element not found: \(targetLabel) (role=\(targetRole), visited=\(visited))"
    ], exitCode: 1)
}

candidates.sort { a, b in
    if a.hasAction != b.hasAction { return a.hasAction && !b.hasAction }
    return a.dist < b.dist
}

let chosen = candidates[0]

if let newVal = req.setValue {
    let err = AXUIElementSetAttributeValue(chosen.el, kAXValueAttribute as CFString, newVal as CFTypeRef)
    if err == .success {
        outputJSON([
            "ok": true,
            "method": "ax_native_value",
            "role": chosen.role,
            "label": chosen.label,
            "dist": Int(chosen.dist.rounded()),
            "visited": visited
        ])
    } else {
        outputJSON(["ok": false, "error": "AXUIElementSetAttributeValue failed (err=\(err.rawValue))"], exitCode: 1)
    }
} else {
    if (req.scrollFirst ?? false) && actionName != "AXScrollToVisible" {
        let acts = getActions(chosen.el)
        if acts.contains("AXScrollToVisible") {
            _ = AXUIElementPerformAction(chosen.el, "AXScrollToVisible" as CFString)
        }
    }
    let err = AXUIElementPerformAction(chosen.el, actionName as CFString)
    if err == .success {
        outputJSON([
            "ok": true,
            "method": "ax_native_press",
            "action": actionName,
            "role": chosen.role,
            "label": chosen.label,
            "dist": Int(chosen.dist.rounded()),
            "candidates": candidates.count,
            "visited": visited
        ])
    } else {
        outputJSON([
            "ok": false,
            "error": "AXUIElementPerformAction(\(actionName)) failed (err=\(err.rawValue))"
        ], exitCode: 1)
    }
}
