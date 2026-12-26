import AppKit
import Darwin
import Foundation
import Security

enum NativeDesktopError: LocalizedError {
    case message(String)

    var errorDescription: String? {
        switch self {
        case .message(let msg): return msg
        }
    }
}

final class NativeDesktopRuntime {
    private let lock = NSLock()
    private var keyMonitorGlobal: Any?
    private var keyMonitorLocal: Any?
    private var mouseMonitorGlobal: Any?
    private var mouseMonitorLocal: Any?

    private var lastEscAt: TimeInterval = 0
    private var haltUntil: TimeInterval = 0
    private var lastUserMouseEventAt: TimeInterval = 0
    private var selfMouseSuppressedUntil: TimeInterval = 0
    private let escDoubleTapWindowSec: TimeInterval = 0.45
    private let killswitchFreezeSec: TimeInterval = 2.5

    var onKillswitchTriggered: (() -> Void)?

    func startMonitors() {
        let env = ProcessInfo.processInfo.environment
        if env["MACCOMMANDER_HEADLESS"] == "1" {
            return
        }
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.installMonitorsOnMain()
        }
    }

    private func installMonitorsOnMain() {
        stopMonitorsOnMain()
        let keyHandler: (NSEvent) -> Void = { [weak self] event in
            self?.handleKeyEvent(event)
        }
        let mouseMask: NSEvent.EventTypeMask = [
            .mouseMoved, .leftMouseDown, .rightMouseDown, .leftMouseDragged, .rightMouseDragged
        ]
        let mouseHandler: (NSEvent) -> Void = { [weak self] _ in
            self?.handleMouseEvent()
        }

        keyMonitorGlobal = NSEvent.addGlobalMonitorForEvents(matching: .keyDown, handler: keyHandler)
        keyMonitorLocal = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            self?.handleKeyEvent(event)
            return event
        }
        mouseMonitorGlobal = NSEvent.addGlobalMonitorForEvents(matching: mouseMask, handler: mouseHandler)
        mouseMonitorLocal = NSEvent.addLocalMonitorForEvents(matching: mouseMask) { [weak self] event in
            self?.handleMouseEvent()
            return event
        }
    }

    func stopMonitors() {
        if Thread.isMainThread {
            stopMonitorsOnMain()
        } else {
            DispatchQueue.main.sync { [weak self] in
                self?.stopMonitorsOnMain()
            }
        }
    }

    private func stopMonitorsOnMain() {
        if let m = keyMonitorGlobal { NSEvent.removeMonitor(m); keyMonitorGlobal = nil }
        if let m = keyMonitorLocal { NSEvent.removeMonitor(m); keyMonitorLocal = nil }
        if let m = mouseMonitorGlobal { NSEvent.removeMonitor(m); mouseMonitorGlobal = nil }
        if let m = mouseMonitorLocal { NSEvent.removeMonitor(m); mouseMonitorLocal = nil }
    }

    private func handleKeyEvent(_ event: NSEvent) {
        guard event.keyCode == 53 else { return } // Esc
        let now = ProcessInfo.processInfo.systemUptime
        var triggered = false
        lock.lock()
        if lastEscAt > 0 && (now - lastEscAt) <= escDoubleTapWindowSec {
            lastEscAt = 0
            haltUntil = max(haltUntil, now + killswitchFreezeSec)
            triggered = true
        } else {
            lastEscAt = now
        }
        lock.unlock()

        if triggered {
            let cb = onKillswitchTriggered
            DispatchQueue.main.async {
                cb?()
            }
        }
    }

    private func handleMouseEvent() {
        let now = ProcessInfo.processInfo.systemUptime
        lock.lock()
        if now > selfMouseSuppressedUntil {
            lastUserMouseEventAt = now
        }
        lock.unlock()
    }

    func markSelfMouseInjection(durationSec: Double = 0.12) {
        let now = ProcessInfo.processInfo.systemUptime
        lock.lock()
        selfMouseSuppressedUntil = max(selfMouseSuppressedUntil, now + durationSec)
        lock.unlock()
    }

    func checkKillswitch() throws {
        let now = ProcessInfo.processInfo.systemUptime
        lock.lock()
        let remaining = haltUntil - now
        lock.unlock()
        if remaining > 0 {
            let ms = Int((remaining * 1000).rounded(.up))
            throw NativeDesktopError.message("HALTED_BY_USER: Double-Esc killswitch active for \(ms)ms more.")
        }
    }

    func waitForUserMouseIdle(idleThresholdSec: Double = 0.75, maxWaitSec: Double = 1.8) throws {
        let start = ProcessInfo.processInfo.systemUptime
        let deadline = start + maxWaitSec
        while true {
            try checkKillswitch()
            let now = ProcessInfo.processInfo.systemUptime
            lock.lock()
            let lastMouse = lastUserMouseEventAt
            lock.unlock()
            if lastMouse <= 0 || (now - lastMouse) >= idleThresholdSec {
                return
            }
            if now >= deadline {
                let agoMs = Int(((now - lastMouse) * 1000).rounded())
                throw NativeDesktopError.message("USER_ACTIVE: User moved the mouse \(agoMs)ms ago; yielding control.")
            }
            usleep(60_000)
        }
    }

    func didUserMoveMouse(since uptime: TimeInterval) -> Bool {
        lock.lock()
        let lastMouse = lastUserMouseEventAt
        lock.unlock()
        return lastMouse > uptime
    }

    func statusSummary() -> [String: Any] {
        let now = ProcessInfo.processInfo.systemUptime
        lock.lock()
        let remaining = max(0, haltUntil - now)
        let lastMouse = lastUserMouseEventAt
        lock.unlock()
        let idleMs: Int = lastMouse > 0 ? Int(max(0, (now - lastMouse) * 1000).rounded()) : -1
        return [
            "nativeDaemon": true,
            "killswitchActive": remaining > 0,
            "killswitchRemainingMs": Int((remaining * 1000).rounded(.up)),
            "userMouseIdleMs": idleMs
        ]
    }
}

final class NativeDesktopSocketServer {
    let sockPath: String
    let metaURL: URL
    private let token: String
    private let runtime: NativeDesktopRuntime
    private var listenFD: Int32 = -1
    private var isStopped = false
    private let stateLock = NSLock()
    private let acceptQueue = DispatchQueue(label: "com.shencanming.maccommander.native-accept", qos: .userInitiated)
    private let workQueue = DispatchQueue(label: "com.shencanming.maccommander.native-work", qos: .userInitiated, attributes: .concurrent)
    private let clientSemaphore = DispatchSemaphore(value: 8)

    init?(dataDirURL: URL, runtime: NativeDesktopRuntime) {
        self.runtime = runtime
        self.metaURL = dataDirURL.appendingPathComponent("native-desktop.json")
        self.token = Self.randomHexToken(byteCount: 32)
        self.sockPath = Self.chooseSocketPath(dataDirURL: dataDirURL)
        guard startListening() else {
            return nil
        }
    }

    private static func randomHexToken(byteCount: Int) -> String {
        var bytes = [UInt8](repeating: 0, count: byteCount)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        return bytes.map { String(format: "%02x", $0) }.joined()
    }

    private static func chooseSocketPath(dataDirURL: URL) -> String {
        let candidate = dataDirURL.appendingPathComponent("native-desktop.sock").path
        let maxLen = MemoryLayout.size(ofValue: sockaddr_un().sun_path)
        if candidate.utf8.count < maxLen {
            return candidate
        }
        let shortId = randomHexToken(byteCount: 8)
        let tmpDir = URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
        let fallback = tmpDir.appendingPathComponent("mc-nd-\(shortId).sock").path
        if fallback.utf8.count < maxLen {
            return fallback
        }
        return "/tmp/mc-nd-\(shortId).sock"
    }

    private static func constantTimeEqual(_ a: String, _ b: String) -> Bool {
        let ab = Array(a.utf8)
        let bb = Array(b.utf8)
        guard !ab.isEmpty, ab.count == bb.count else { return false }
        var diff: UInt8 = 0
        for i in 0..<ab.count {
            diff |= ab[i] ^ bb[i]
        }
        return diff == 0
    }

    private func startListening() -> Bool {
        signal(SIGPIPE, SIG_IGN)
        unlink(sockPath)
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }

        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let pathBytes = Array(sockPath.utf8)
        let maxLen = MemoryLayout.size(ofValue: addr.sun_path)
        guard pathBytes.count < maxLen else {
            close(fd)
            return false
        }
        withUnsafeMutableBytes(of: &addr.sun_path) { raw in
            raw.initializeMemory(as: UInt8.self, repeating: 0)
            for (i, b) in pathBytes.enumerated() {
                raw[i] = b
            }
        }
        let prevUmask = umask(0o077)
        let len = socklen_t(MemoryLayout<sockaddr_un>.size)
        let bindRes = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                bind(fd, sa, len)
            }
        }
        umask(prevUmask)
        guard bindRes == 0 else {
            close(fd)
            return false
        }
        chmod(sockPath, 0o600)
        guard listen(fd, 16) == 0 else {
            close(fd)
            unlink(sockPath)
            return false
        }

        // Write metadata atomically with 0600 permissions from creation time
        let meta: [String: Any] = [
            "version": 1,
            "pid": Int(getpid()),
            "sockPath": sockPath,
            "token": token,
            "startedAt": ISO8601DateFormatter().string(from: Date())
        ]
        guard let metaData = try? JSONSerialization.data(withJSONObject: meta, options: [.sortedKeys]) else {
            close(fd)
            unlink(sockPath)
            return false
        }
        let tmpURL = metaURL.deletingLastPathComponent().appendingPathComponent("native-desktop.json.tmp.\(getpid())")
        unlink(tmpURL.path)
        let tmpFD = open(tmpURL.path, O_WRONLY | O_CREAT | O_EXCL, 0o600)
        guard tmpFD >= 0 else {
            close(fd)
            unlink(sockPath)
            return false
        }
        let wroteAll = metaData.withUnsafeBytes { raw -> Bool in
            guard let base = raw.baseAddress else { return false }
            var remaining = raw.count
            var offset = 0
            while remaining > 0 {
                let n = write(tmpFD, base.advanced(by: offset), remaining)
                if n < 0 {
                    if errno == EINTR { continue }
                    return false
                }
                if n == 0 { return false }
                offset += n
                remaining -= n
            }
            return true
        }
        close(tmpFD)
        guard wroteAll else {
            unlink(tmpURL.path)
            close(fd)
            unlink(sockPath)
            return false
        }
        do {
            if FileManager.default.fileExists(atPath: metaURL.path) {
                _ = try FileManager.default.replaceItemAt(metaURL, withItemAt: tmpURL)
            } else {
                try FileManager.default.moveItem(at: tmpURL, to: metaURL)
            }
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: metaURL.path)
        } catch {
            try? FileManager.default.removeItem(at: tmpURL)
            close(fd)
            unlink(sockPath)
            return false
        }

        listenFD = fd
        acceptQueue.async { [weak self] in
            self?.acceptLoop()
        }
        return true
    }

    private func acceptLoop() {
        while true {
            stateLock.lock()
            let stopped = isStopped
            let fd = listenFD
            stateLock.unlock()
            if stopped || fd < 0 { break }

            var clientAddr = sockaddr()
            var clientLen = socklen_t(MemoryLayout<sockaddr>.size)
            let clientFD = accept(fd, &clientAddr, &clientLen)
            if clientFD < 0 {
                if errno == EINTR { continue }
                break
            }
            var one: Int32 = 1
            setsockopt(clientFD, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
            var rcvTimeout = timeval(tv_sec: 5, tv_usec: 0)
            setsockopt(clientFD, SOL_SOCKET, SO_RCVTIMEO, &rcvTimeout, socklen_t(MemoryLayout<timeval>.size))

            guard clientSemaphore.wait(timeout: .now() + 0.2) == .success else {
                sendJSON(["id": NSNull(), "ok": false, "error": "Native desktop daemon busy."], fd: clientFD)
                close(clientFD)
                continue
            }
            workQueue.async { [weak self] in
                defer { self?.clientSemaphore.signal() }
                self?.handleClient(fd: clientFD)
            }
        }
    }

    private func handleClient(fd: Int32) {
        defer { close(fd) }
        var buffer = Data()
        var temp = [UInt8](repeating: 0, count: 4096)
        let maxRequestBytes = 4 * 1024 * 1024

        // Read until newline or EOF (with explicit size guard)
        while true {
            let n = read(fd, &temp, temp.count)
            if n < 0 {
                if errno == EINTR { continue }
                return
            }
            if n == 0 { break }
            if buffer.count + n > maxRequestBytes {
                sendJSON(["id": NSNull(), "ok": false, "error": "Request too large."], fd: fd)
                return
            }
            buffer.append(contentsOf: temp[0..<n])
            while let nl = buffer.firstIndex(of: 0x0A) {
                let lineData = buffer[buffer.startIndex..<nl]
                processLine(Data(lineData), fd: fd)
                buffer.removeSubrange(buffer.startIndex...nl)
            }
        }
        if !buffer.isEmpty {
            processLine(buffer, fd: fd)
        }
    }

    private func processLine(_ data: Data, fd: Int32) {
        let trimmed = data.filter { $0 != 0x0D }
        guard !trimmed.isEmpty else { return }

        guard let req = (try? JSONSerialization.jsonObject(with: trimmed)) as? [String: Any] else {
            sendJSON(["id": NSNull(), "ok": false, "error": "Invalid JSON request."], fd: fd)
            return
        }
        let id = req["id"] ?? NSNull()
        let reqToken = req["token"] as? String ?? ""
        guard Self.constantTimeEqual(reqToken, token) else {
            sendJSON(["id": id, "ok": false, "error": "Unauthorized native desktop IPC request."], fd: fd)
            return
        }
        let mode = req["mode"] as? String ?? ""
        if mode == "ping" {
            var info = runtime.statusSummary()
            info["pong"] = true
            info["pid"] = Int(getpid())
            sendJSON(["id": id, "ok": true, "result": info], fd: fd)
            return
        }
        let args = req["args"] as? [String: Any] ?? [:]
        do {
            let result = try DesktopHelper.execute(mode: mode, args: args, runtime: runtime)
            sendJSON(["id": id, "ok": true, "result": result], fd: fd)
        } catch {
            sendJSON(["id": id, "ok": false, "error": error.localizedDescription], fd: fd)
        }
    }

    private func sendJSON(_ obj: [String: Any], fd: Int32) {
        guard var data = try? JSONSerialization.data(withJSONObject: obj, options: []) else { return }
        data.append(0x0A)
        data.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return }
            var remaining = raw.count
            var offset = 0
            while remaining > 0 {
                let written = write(fd, base.advanced(by: offset), remaining)
                if written < 0 {
                    if errno == EINTR { continue }
                    break
                }
                if written == 0 { break }
                offset += written
                remaining -= written
            }
        }
    }

    func stop() {
        stateLock.lock()
        if isStopped {
            stateLock.unlock()
            return
        }
        isStopped = true
        let fd = listenFD
        listenFD = -1
        stateLock.unlock()

        if fd >= 0 {
            shutdown(fd, SHUT_RDWR)
            close(fd)
        }
        // Only clean up metadata & socket if still owned by this PID
        var ownedBySelf = true
        if let data = try? Data(contentsOf: metaURL),
           let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
           let pid = obj["pid"] as? Int,
           pid != Int(getpid()) {
            ownedBySelf = false
        }
        if ownedBySelf {
            unlink(sockPath)
            try? FileManager.default.removeItem(at: metaURL)
        }
    }

    deinit {
        stop()
    }
}
