import AppKit
import ApplicationServices
import Combine
import Foundation
import Security
import ServiceManagement
import SwiftUI

@MainActor
final class AppStore: ObservableObject {
    static let shared = AppStore()

    @Published var selectedTab: NavTab = .overview
    @Published var selectedPreset: McpPreset = .full
    @Published var config: AgentConfig = AgentConfig.defaultConfig()
    @Published var savedConfig: AgentConfig = AgentConfig.defaultConfig()
    @Published var isAgentRunning = false
    @Published var agentPid: Int32?
    @Published var ipcOnline = false
    @Published var agentError: String?
    @Published var accessibilityGranted = false
    @Published var screenRecordingGranted = false
    @Published var launchAtLoginEnabled = false
    @Published var isSelfChecking = false
    @Published var selfCheckResult: SelfCheckResult?
    @Published var claudeDesktopConfigured = false
    @Published var copiedFeedbackKey: String?
    @Published var toastMessage: String?
    @Published var toastIsError = false
    @Published var showApplicationsBanner = true
    @Published var showAgentKey = false
    @Published var didPauseByUser = false
    @Published var llmConfig: LlmProvidersConfig = LlmProvidersConfig.empty()
    @Published var savedLlmConfig: LlmProvidersConfig = LlmProvidersConfig.empty()
    @Published var llmFileExists = false
    @Published var selectedLlmProviderId: String?
    @Published var showLlmApiKey = false
    @Published var showLlmAdvancedRouting = false
    @Published var isTestingLlm = false
    @Published var llmTestResult: LlmTestResult?

    let appVersion: String
    let dataDirURL: URL
    let configURL: URL
    let llmConfigURL: URL
    let ipcSockURL: URL
    let logURL: URL
    let errLogURL: URL
    let bundledNodeURL: URL
    let bundledLauncherURL: URL
    let bundledAxActionURL: URL
    let bundledRuntimeDirURL: URL
    let isInApplications: Bool
    let isPreviewPopoverMode: Bool

    private var childProcess: Process?
    private var logHandle: FileHandle?
    private var errLogHandle: FileHandle?
    private var healthTimer: Timer?
    private var started = false
    private var nativeRuntime: NativeDesktopRuntime?
    private var nativeServer: NativeDesktopSocketServer?

    var remoteDeployPrompt: String {
        L(
            "请阅读 https://github.com/shencanming/MacCommander 中的 docs/REMOTE-GATEWAY.md 和 mac-local-mcp.mjs，在我自己的 VPS 上用 HTTPS + WSS（Caddy 或 Nginx）部署一套私人远程 MCP 网关，严格实现 /agent/ws WebSocket 协议（以及可选的 HTTP 轮询回退），并对外提供带鉴权的 /mcp 端点。帮我生成至少 43 位的 macAgentKey，输出 Mac 端要填入的配置，最后通过远程网关调用 mac_status 完成端到端验收。",
            "Read docs/REMOTE-GATEWAY.md and mac-local-mcp.mjs from https://github.com/shencanming/MacCommander, then deploy a private remote MCP gateway on my own VPS over HTTPS + WSS (Caddy or Nginx). Strictly implement the /agent/ws WebSocket protocol (plus optional HTTP polling fallback) and expose an authenticated /mcp endpoint. Generate a macAgentKey of at least 43 characters, print the settings to paste into MacCommander, and verify end-to-end by calling mac_status through the remote gateway."
        )
    }

    private init() {
        let env = ProcessInfo.processInfo.environment
        let fm = FileManager.default
        let defaultDataDir = fm.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/MacCommander", isDirectory: true)
        if let override = env["PRIVATE_MCP_DATA_DIR"], !override.isEmpty {
            dataDirURL = URL(fileURLWithPath: override, isDirectory: true)
        } else {
            dataDirURL = defaultDataDir
        }
        configURL = dataDirURL.appendingPathComponent("agent.json")
        llmConfigURL = dataDirURL.appendingPathComponent("llm-providers.json")
        ipcSockURL = dataDirURL.appendingPathComponent("local-ipc.sock")
        logURL = dataDirURL.appendingPathComponent("agent.log")
        errLogURL = dataDirURL.appendingPathComponent("agent-error.log")

        let bundleURL = Bundle.main.bundleURL
        bundledNodeURL = bundleURL.appendingPathComponent("Contents/Helpers/node")
        bundledLauncherURL = bundleURL.appendingPathComponent("Contents/Helpers/maccommander-mcp")
        bundledAxActionURL = bundleURL.appendingPathComponent("Contents/Helpers/ax-action")
        bundledRuntimeDirURL = (Bundle.main.resourceURL ?? bundleURL.appendingPathComponent("Contents/Resources"))
            .appendingPathComponent("runtime", isDirectory: true)

        appVersion = (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "1.2.1"
        isInApplications = bundleURL.path.hasPrefix("/Applications/")
        isPreviewPopoverMode = CommandLine.arguments.contains("--preview-popover")

        if let tabIdx = CommandLine.arguments.firstIndex(of: "--tab"),
           tabIdx + 1 < CommandLine.arguments.count,
           let parsed = NavTab.parse(CommandLine.arguments[tabIdx + 1]) {
            selectedTab = parsed
        }
    }

    var hasUnsavedPolicyChanges: Bool {
        config != savedConfig
    }

    var hasUnsavedLlmChanges: Bool {
        llmConfig != savedLlmConfig
    }

    var needsPermissionsAttention: Bool {
        !accessibilityGranted || !screenRecordingGranted
    }

    var agentStatusText: String {
        if let _ = agentError, !isAgentRunning {
            return L("启动异常", "Error")
        }
        if isAgentRunning {
            return ipcOnline ? L("运行中", "Running") : L("启动中", "Starting")
        }
        return didPauseByUser ? L("已暂停", "Paused") : L("已停止", "Stopped")
    }

    func bootstrap() {
        guard !started else { return }
        started = true
        ensureDataDirAndConfig()
        loadConfig()
        loadLlmConfig()
        let runtime = NativeDesktopRuntime()
        runtime.onKillswitchTriggered = { [weak self] in
            self?.showToast(L("已触发双击 Esc 急停（暂停 2.5 秒）", "Double-Esc killswitch triggered (paused 2.5s)"), isError: true)
        }
        runtime.startMonitors()
        nativeRuntime = runtime
        nativeServer = NativeDesktopSocketServer(dataDirURL: dataDirURL, runtime: runtime)
        refreshPermissionsAndStatus()
        refreshClaudeDesktopStatus()
        if !isPreviewPopoverMode {
            startAgent()
        } else {
            // In isolated popover preview mode, still start agent so live IPC state displays accurately.
            startAgent()
        }
        healthTimer = Timer.scheduledTimer(withTimeInterval: 2.0, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.refreshPermissionsAndStatus()
            }
        }
    }

    func ensureDataDirAndConfig() {
        let fm = FileManager.default
        do {
            try fm.createDirectory(
                at: dataDirURL,
                withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700]
            )
            if !fm.fileExists(atPath: configURL.path) {
                let def = AgentConfig.defaultConfig()
                try writeConfigAtomically(def)
            }
        } catch {
            agentError = L("无法初始化配置目录：\(error.localizedDescription)", "Failed to initialize config directory: \(error.localizedDescription)")
        }
    }

    func loadConfig() {
        do {
            let data = try Data(contentsOf: configURL)
            if let dict = try JSONSerialization.jsonObject(with: data) as? [String: Any] {
                let parsed = AgentConfig.fromDictionary(dict)
                config = parsed
                savedConfig = parsed
            }
        } catch {
            let def = AgentConfig.defaultConfig()
            config = def
            savedConfig = def
        }
    }

    private func writeConfigAtomically(_ cfg: AgentConfig) throws {
        let dict = cfg.toDictionary()
        let data = try JSONSerialization.data(withJSONObject: dict, options: [.prettyPrinted, .sortedKeys])
        let tmp = dataDirURL.appendingPathComponent("agent.json.tmp.\(getpid())")
        try data.write(to: tmp, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: tmp.path)
        if FileManager.default.fileExists(atPath: configURL.path) {
            _ = try FileManager.default.replaceItemAt(configURL, withItemAt: tmp)
        } else {
            try FileManager.default.moveItem(at: tmp, to: configURL)
        }
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: configURL.path)
    }

    func startAgent() {
        if let p = childProcess, p.isRunning {
            isAgentRunning = true
            return
        }
        let fm = FileManager.default
        let agentScript = bundledRuntimeDirURL.appendingPathComponent("mac-agent.mjs").path
        guard fm.isExecutableFile(atPath: bundledNodeURL.path) else {
            agentError = L("未找到内嵌 Node 运行时：\(bundledNodeURL.path)", "Bundled Node runtime not found: \(bundledNodeURL.path)")
            isAgentRunning = false
            return
        }
        guard fm.fileExists(atPath: agentScript) else {
            agentError = L("未找到运行脚本：\(agentScript)", "Agent script not found: \(agentScript)")
            isAgentRunning = false
            return
        }

        didPauseByUser = false
        agentError = nil
        do {
            try fm.createDirectory(at: dataDirURL, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            if !fm.fileExists(atPath: logURL.path) { fm.createFile(atPath: logURL.path, contents: nil) }
            if !fm.fileExists(atPath: errLogURL.path) { fm.createFile(atPath: errLogURL.path, contents: nil) }
            logHandle = try? FileHandle(forWritingTo: logURL)
            logHandle?.seekToEndOfFile()
            errLogHandle = try? FileHandle(forWritingTo: errLogURL)
            errLogHandle?.seekToEndOfFile()

            let p = Process()
            p.executableURL = bundledNodeURL
            p.arguments = [agentScript]
            var env = ProcessInfo.processInfo.environment
            env["PRIVATE_MCP_DATA_DIR"] = dataDirURL.path
            if let exePath = Bundle.main.executablePath {
                env["PRIVATE_MCP_DESKTOP_HELPER"] = exePath
            }
            if fm.isExecutableFile(atPath: bundledAxActionURL.path) {
                env["PRIVATE_MCP_AX_ACTION_BIN"] = bundledAxActionURL.path
            }
            p.environment = env
            if let lh = logHandle { p.standardOutput = lh }
            if let eh = errLogHandle { p.standardError = eh }
            p.terminationHandler = { [weak self] proc in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    if self.childProcess?.processIdentifier == proc.processIdentifier {
                        self.childProcess = nil
                        self.agentPid = nil
                        self.isAgentRunning = false
                        self.ipcOnline = false
                        if !self.didPauseByUser && proc.terminationStatus != 0 {
                            self.agentError = L("后台引擎异常退出（代码 \(proc.terminationStatus)）", "Background engine exited unexpectedly (code \(proc.terminationStatus))")
                        }
                    }
                }
            }
            try p.run()
            childProcess = p
            agentPid = p.processIdentifier
            isAgentRunning = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in
                self?.refreshPermissionsAndStatus()
            }
        } catch {
            agentError = L("启动失败：\(error.localizedDescription)", "Failed to start: \(error.localizedDescription)")
            isAgentRunning = false
        }
    }

    func stopAgent(userInitiated: Bool = true) {
        didPauseByUser = userInitiated
        if let p = childProcess, p.isRunning {
            p.terminate()
        }
        childProcess = nil
        agentPid = nil
        isAgentRunning = false
        ipcOnline = false
        try? logHandle?.close()
        try? errLogHandle?.close()
        logHandle = nil
        errLogHandle = nil
    }

    func restartAgent() {
        stopAgent(userInitiated: false)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { [weak self] in
            self?.startAgent()
            self?.showToast(L("引擎已重启", "Engine restarted"))
        }
    }

    func terminateOnQuit() {
        healthTimer?.invalidate()
        healthTimer = nil
        nativeServer?.stop()
        nativeServer = nil
        nativeRuntime?.stopMonitors()
        nativeRuntime = nil
        stopAgent(userInitiated: false)
    }

    func refreshPermissionsAndStatus() {
        accessibilityGranted = AXIsProcessTrusted()
        screenRecordingGranted = CGPreflightScreenCaptureAccess()
        if #available(macOS 13.0, *) {
            launchAtLoginEnabled = SMAppService.mainApp.status == .enabled
        }
        if let p = childProcess, p.isRunning {
            isAgentRunning = true
            agentPid = p.processIdentifier
        } else {
            isAgentRunning = false
            agentPid = nil
        }
        ipcOnline = isAgentRunning && FileManager.default.fileExists(atPath: ipcSockURL.path)
        refreshClaudeDesktopStatus()
    }

    func commandString(for preset: McpPreset) -> String {
        let base = isInApplications
            ? "/Applications/MacCommander.app/Contents/Helpers/maccommander-mcp"
            : bundledLauncherURL.path
        let escaped = base.contains(" ") ? "\"\(base)\"" : base
        if preset.cliArgs.isEmpty {
            return escaped
        }
        return ([escaped] + preset.cliArgs).joined(separator: " ")
    }

    func claudeConfigJSON(for preset: McpPreset) -> String {
        let cmd = isInApplications
            ? "/Applications/MacCommander.app/Contents/Helpers/maccommander-mcp"
            : bundledLauncherURL.path
        let obj: [String: Any] = [
            "mcpServers": [
                "maccommander": [
                    "command": cmd,
                    "args": preset.cliArgs
                ]
            ]
        ]
        if let data = try? JSONSerialization.data(withJSONObject: obj, options: [.prettyPrinted, .sortedKeys]),
           let str = String(data: data, encoding: .utf8) {
            return str
        }
        return "{}"
    }

    private var claudeConfigURL: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/Claude/claude_desktop_config.json")
    }

    func refreshClaudeDesktopStatus() {
        guard let data = try? Data(contentsOf: claudeConfigURL),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let servers = json["mcpServers"] as? [String: Any],
              let mc = servers["maccommander"] as? [String: Any],
              let cmd = mc["command"] as? String else {
            claudeDesktopConfigured = false
            return
        }
        claudeDesktopConfigured = cmd.contains("MacCommander.app/Contents/Helpers/maccommander-mcp")
    }

    func installIntoClaudeDesktop(preset: McpPreset) {
        let fm = FileManager.default
        let dir = claudeConfigURL.deletingLastPathComponent()
        do {
            try fm.createDirectory(at: dir, withIntermediateDirectories: true)
            var root: [String: Any] = [:]
            if fm.fileExists(atPath: claudeConfigURL.path) {
                let raw = try Data(contentsOf: claudeConfigURL)
                if let parsed = try JSONSerialization.jsonObject(with: raw) as? [String: Any] {
                    root = parsed
                }
                let bakURL = dir.appendingPathComponent("claude_desktop_config.json.bak")
                try? fm.removeItem(at: bakURL)
                try fm.copyItem(at: claudeConfigURL, to: bakURL)
            }
            var servers = (root["mcpServers"] as? [String: Any]) ?? [:]
            let cmd = isInApplications
                ? "/Applications/MacCommander.app/Contents/Helpers/maccommander-mcp"
                : bundledLauncherURL.path
            servers["maccommander"] = [
                "command": cmd,
                "args": preset.cliArgs
            ]
            root["mcpServers"] = servers
            let out = try JSONSerialization.data(withJSONObject: root, options: [.prettyPrinted, .sortedKeys])
            try out.write(to: claudeConfigURL, options: .atomic)
            claudeDesktopConfigured = true
            showToast(L("已写入 Claude Desktop 配置（已备份原文件）", "Saved Claude Desktop config (backup created)"))
        } catch {
            showToast(L("写入失败：\(error.localizedDescription)", "Failed to write config: \(error.localizedDescription)"), isError: true)
        }
    }

    func runSelfCheck() {
        guard !isSelfChecking else { return }
        isSelfChecking = true
        let launcherPath = bundledLauncherURL.path
        let dataDir = dataDirURL.path
        let helperPath = Bundle.main.executablePath ?? ""
        let axPath = bundledAxActionURL.path
        let expectedIpc = ipcOnline

        Task.detached(priority: .userInitiated) {
            let start = Date()
            let res = Self.executeStdioSelfCheck(
                launcherPath: launcherPath,
                dataDir: dataDir,
                helperPath: helperPath,
                axPath: axPath,
                expectedIpc: expectedIpc
            )
            let elapsed = Int(Date().timeIntervalSince(start) * 1000)
            let finalRes = SelfCheckResult(
                ok: res.ok,
                toolCount: res.toolCount,
                ipcConnected: res.ipcConnected,
                desktopHelperAvailable: res.desktopHelperAvailable,
                axActionAvailable: res.axActionAvailable,
                latencyMs: elapsed,
                summary: res.summary,
                checkedAt: Date()
            )
            await MainActor.run { [weak self] in
                guard let self else { return }
                self.selfCheckResult = finalRes
                self.isSelfChecking = false
                if finalRes.ok {
                    self.showToast(L("自检通过：\(finalRes.toolCount) 个工具就绪", "Self-check passed: \(finalRes.toolCount) tools ready"))
                } else {
                    self.showToast(finalRes.summary, isError: true)
                }
            }
        }
    }

    nonisolated private static func executeStdioSelfCheck(
        launcherPath: String,
        dataDir: String,
        helperPath: String,
        axPath: String,
        expectedIpc: Bool
    ) -> (ok: Bool, toolCount: Int, ipcConnected: Bool, desktopHelperAvailable: Bool, axActionAvailable: Bool, summary: String) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: launcherPath)
        p.environment = [
            "PATH": "/usr/bin:/bin",
            "HOME": NSHomeDirectory(),
            "PRIVATE_MCP_DATA_DIR": dataDir,
            "PRIVATE_MCP_DESKTOP_HELPER": helperPath,
            "PRIVATE_MCP_AX_ACTION_BIN": axPath
        ]
        let inPipe = Pipe()
        let outPipe = Pipe()
        let errPipe = Pipe()
        p.standardInput = inPipe
        p.standardOutput = outPipe
        p.standardError = errPipe

        do {
            try p.run()
            let reqs = [
                "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":\"2024-11-05\"}}",
                "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}",
                "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/list\"}",
                "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"tools/call\",\"params\":{\"name\":\"mac_status\",\"arguments\":{}}}"
            ].joined(separator: "\n") + "\n"
            inPipe.fileHandleForWriting.write(Data(reqs.utf8))
            inPipe.fileHandleForWriting.closeFile()

            let data = outPipe.fileHandleForReading.readDataToEndOfFile()
            p.waitUntilExit()
            let text = String(data: data, encoding: .utf8) ?? ""
            var toolCount = 0
            var helperAvail = false
            var axAvail = false
            var statusOk = false

            for line in text.split(separator: "\n") {
                guard let lineData = line.data(using: .utf8),
                      let obj = try? JSONSerialization.jsonObject(with: lineData) as? [String: Any],
                      let id = obj["id"] as? Int,
                      let result = obj["result"] as? [String: Any] else { continue }
                if id == 2, let tools = result["tools"] as? [[String: Any]] {
                    toolCount = tools.count
                }
                if id == 3,
                   let content = result["content"] as? [[String: Any]],
                   let firstText = content.first?["text"] as? String,
                   let payloadData = firstText.data(using: .utf8),
                   let payload = try? JSONSerialization.jsonObject(with: payloadData) as? [String: Any] {
                    helperAvail = (payload["desktopHelperAvailable"] as? Bool) ?? false
                    axAvail = (payload["axActionAvailable"] as? Bool) ?? false
                    statusOk = (result["isError"] as? Bool) != true
                }
            }

            if p.terminationStatus == 0 && toolCount > 0 && statusOk {
                return (
                    true,
                    toolCount,
                    expectedIpc,
                    helperAvail,
                    axAvail,
                    L(
                        "\(toolCount) 个工具就绪 · \(expectedIpc ? "IPC 在线" : "直连模式") · \(helperAvail ? "桌面引擎可用" : "仅核心工具")",
                        "\(toolCount) tools ready · \(expectedIpc ? "IPC online" : "Direct mode") · \(helperAvail ? "Desktop engine ready" : "Core tools only")"
                    )
                )
            }
            let errText = String(data: errPipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
            return (false, toolCount, expectedIpc, helperAvail, axAvail, errText.isEmpty ? L("自检未返回完整响应（exit \(p.terminationStatus)）", "Self-check did not return a complete response (exit \(p.terminationStatus))") : errText.trimmingCharacters(in: .whitespacesAndNewlines))
        } catch {
            return (false, 0, expectedIpc, false, false, L("自检启动失败：\(error.localizedDescription)", "Failed to start self-check: \(error.localizedDescription)"))
        }
    }

    func requestAccessibility() {
        let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
        _ = AXIsProcessTrustedWithOptions(options)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
            self?.refreshPermissionsAndStatus()
        }
    }

    func requestScreenRecording() {
        _ = CGRequestScreenCaptureAccess()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
            self?.refreshPermissionsAndStatus()
        }
    }

    func openAccessibilitySettings() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
            NSWorkspace.shared.open(url)
        }
    }

    func openScreenRecordingSettings() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture") {
            NSWorkspace.shared.open(url)
        }
    }

    func setLaunchAtLogin(_ enabled: Bool) {
        if #available(macOS 13.0, *) {
            do {
                if enabled {
                    try SMAppService.mainApp.register()
                } else {
                    try SMAppService.mainApp.unregister()
                }
                launchAtLoginEnabled = SMAppService.mainApp.status == .enabled
                showToast(launchAtLoginEnabled ? L("已开启登录时自动启动", "Launch at login enabled") : L("已关闭登录时自动启动", "Launch at login disabled"))
            } catch {
                launchAtLoginEnabled = SMAppService.mainApp.status == .enabled
                showToast(L("设置自启动失败：需将 App 放入「应用程序」文件夹", "Failed to update launch at login: move the app to Applications first"), isError: true)
            }
        }
    }

    func saveConfig(restartIfNeeded: Bool = false) {
        do {
            let needsRestart = restartIfNeeded ||
                savedConfig.localOnly != config.localOnly ||
                savedConfig.transport != config.transport ||
                savedConfig.publicUrl != config.publicUrl ||
                savedConfig.macAgentKey != config.macAgentKey
            if !config.localOnly {
                let urlStr = config.publicUrl.trimmingCharacters(in: .whitespacesAndNewlines)
                guard let url = URL(string: urlStr), url.scheme == "https", (url.path.isEmpty || url.path == "/") else {
                    showToast(L("网关地址必须是根路径 HTTPS URL（例如 https://mcp.example.com）", "Gateway URL must be a root HTTPS URL (e.g. https://mcp.example.com)"), isError: true)
                    return
                }
                if config.macAgentKey.trimmingCharacters(in: .whitespacesAndNewlines).count < 43 {
                    showToast(L("通信密钥至少需要 43 个字符（可点「生成密钥」）", "Agent key must be at least 43 characters (click Generate Key)"), isError: true)
                    return
                }
            }
            try writeConfigAtomically(config)
            savedConfig = config
            if needsRestart && isAgentRunning {
                restartAgent()
            } else {
                showToast(L("配置已保存并热更新生效", "Settings saved and applied live"))
            }
        } catch {
            showToast(L("保存失败：\(error.localizedDescription)", "Failed to save: \(error.localizedDescription)"), isError: true)
        }
    }

    func resetSecurityDefaults() {
        let def = AgentConfig.defaultConfig()
        config.macAllowedRoots = def.macAllowedRoots
        config.macWriteRoots = def.macWriteRoots
        config.macDenyWriteRoots = def.macDenyWriteRoots
        config.macSandboxMode = def.macSandboxMode
        showToast(L("已恢复默认安全策略，请点击「保存并生效」", "Defaults restored. Click Save & Apply to persist."))
    }

    func generateRandomKey() {
        var bytes = [UInt8](repeating: 0, count: 36)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { return }
        let b64 = Data(bytes).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        config.macAgentKey = b64
        showToast(L("已生成 48 位安全密钥", "Generated 48-character secure key"))
    }

    func addDirectory(to list: WritableKeyPath<AgentConfig, [String]>) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        panel.showsHiddenFiles = true
        panel.prompt = L("选择目录", "Choose Folder")
        if panel.runModal() == .OK, let path = panel.url?.path {
            if !config[keyPath: list].contains(path) {
                config[keyPath: list].append(path)
            }
        }
    }

    func revealDataDirectory() {
        NSWorkspace.shared.activateFileViewerSelecting([dataDirURL])
    }

    // MARK: - LLM Providers Config

    func loadLlmConfig() {
        let fm = FileManager.default
        guard fm.fileExists(atPath: llmConfigURL.path) else {
            llmFileExists = false
            llmConfig = .empty()
            savedLlmConfig = .empty()
            selectedLlmProviderId = nil
            return
        }
        do {
            let data = try Data(contentsOf: llmConfigURL)
            if let dict = try JSONSerialization.jsonObject(with: data) as? [String: Any] {
                let parsed = LlmProvidersConfig.fromDictionary(dict)
                llmConfig = parsed
                savedLlmConfig = parsed
                llmFileExists = true
                if let match = parsed.providers.first(where: { $0.name == parsed.defaultProvider }) {
                    selectedLlmProviderId = match.id
                } else {
                    selectedLlmProviderId = parsed.providers.first?.id
                }
            } else {
                llmFileExists = true
            }
        } catch {
            showToast(L("读取 llm-providers.json 失败：\(error.localizedDescription)", "Failed to read llm-providers.json: \(error.localizedDescription)"), isError: true)
        }
    }

    private func writeLlmConfigAtomically(_ cfg: LlmProvidersConfig) throws {
        let fm = FileManager.default
        try fm.createDirectory(
            at: dataDirURL,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dataDirURL.path)
        let data = try JSONSerialization.data(
            withJSONObject: cfg.toDictionary(),
            options: [.prettyPrinted, .sortedKeys]
        )
        let tempURL = dataDirURL.appendingPathComponent(".llm-providers.json.tmp.\(UUID().uuidString)")
        let fd = open(tempURL.path, O_CREAT | O_EXCL | O_WRONLY, 0o600)
        guard fd >= 0 else {
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno), userInfo: [NSLocalizedDescriptionKey: L("无法创建临时配置文件", "Failed to create temporary config file")])
        }
        var shouldRemoveTemp = true
        defer {
            if shouldRemoveTemp {
                try? fm.removeItem(at: tempURL)
            }
        }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        try handle.write(contentsOf: data)
        try handle.close()
        if fm.fileExists(atPath: llmConfigURL.path) {
            _ = try fm.replaceItemAt(llmConfigURL, withItemAt: tempURL)
        } else {
            try fm.moveItem(at: tempURL, to: llmConfigURL)
        }
        shouldRemoveTemp = false
        try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: llmConfigURL.path)
    }

    func saveLlmConfig() {
        var normalized = llmConfig
        var seenNames = Set<String>()
        for i in normalized.providers.indices {
            let trimmedName = normalized.providers[i].name.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmedName.isEmpty {
                showToast(L("Provider 名称不能为空", "Provider name cannot be empty"), isError: true)
                return
            }
            if seenNames.contains(trimmedName) {
                showToast(L("Provider 名称重复：\(trimmedName)", "Duplicate provider name: \(trimmedName)"), isError: true)
                return
            }
            seenNames.insert(trimmedName)
            normalized.providers[i].name = trimmedName

            let trimmedUrl = normalized.providers[i].baseUrl.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let parsedUrl = URL(string: trimmedUrl),
                  let scheme = parsedUrl.scheme?.lowercased(),
                  (scheme == "http" || scheme == "https"),
                  let host = parsedUrl.host, !host.isEmpty else {
                showToast(L("\(trimmedName) 的接口地址必须是有效的 http/https URL", "Base URL for \(trimmedName) must be a valid http/https URL"), isError: true)
                return
            }
            normalized.providers[i].baseUrl = trimmedUrl
        }
        normalized.defaultProvider = normalized.defaultProvider.trimmingCharacters(in: .whitespacesAndNewlines)
        if !normalized.providers.contains(where: { $0.name == normalized.defaultProvider }) {
            normalized.defaultProvider = normalized.providers.first?.name ?? ""
        }
        do {
            try writeLlmConfigAtomically(normalized)
            llmConfig = normalized
            savedLlmConfig = normalized
            llmFileExists = true

            // Auto-protect llm-providers.json without silently committing unrelated unsaved agent.json edits
            let protectedPath = llmConfigURL.path
            if !savedConfig.macDenyWriteRoots.contains(protectedPath) {
                var patchedSaved = savedConfig
                patchedSaved.macDenyWriteRoots.append(protectedPath)
                try writeConfigAtomically(patchedSaved)
                savedConfig = patchedSaved
                if !config.macDenyWriteRoots.contains(protectedPath) {
                    config.macDenyWriteRoots.append(protectedPath)
                }
            } else if !config.macDenyWriteRoots.contains(protectedPath) {
                config.macDenyWriteRoots.append(protectedPath)
            }
            showToast(L("LLM 配置已保存（0600 权限，实时热生效）", "LLM settings saved (0600 permissions, live reload)"))
        } catch {
            showToast(L("保存 LLM 配置失败：\(error.localizedDescription)", "Failed to save LLM settings: \(error.localizedDescription)"), isError: true)
        }
    }

    func addLlmPreset(_ preset: LlmPreset) {
        let existing = Set(llmConfig.providers.map { $0.name })
        var candidate = preset.baseName
        var idx = 2
        while existing.contains(candidate) {
            candidate = "\(preset.baseName)-\(idx)"
            idx += 1
        }
        let entry = LlmProviderEntry(
            id: UUID().uuidString,
            name: candidate,
            baseUrl: preset.defaultBaseUrl,
            apiKey: "",
            apiKeyEnv: "",
            defaultModel: preset.defaultModel,
            fallbackModelsText: "",
            fastTierText: "",
            balancedTierText: "",
            deepTierText: "",
            extraTiers: [:],
            extraKeys: ["maxConcurrency": 2, "minIntervalMs": 200, "timeoutMs": 60000]
        )
        llmConfig.providers.append(entry)
        if llmConfig.defaultProvider.isEmpty {
            llmConfig.defaultProvider = candidate
        }
        selectedLlmProviderId = entry.id
        llmTestResult = nil
    }

    func deleteLlmProvider(id: String) {
        guard let idx = llmConfig.providers.firstIndex(where: { $0.id == id }) else { return }
        let removedName = llmConfig.providers[idx].name
        llmConfig.providers.remove(at: idx)
        if llmConfig.defaultProvider == removedName {
            llmConfig.defaultProvider = llmConfig.providers.first?.name ?? ""
        }
        if selectedLlmProviderId == id {
            selectedLlmProviderId = llmConfig.providers.first?.id
        }
        if llmTestResult?.providerId == id {
            llmTestResult = nil
        }
    }

    func setDefaultLlmProvider(name: String) {
        llmConfig.defaultProvider = name
    }

    func revealLlmConfigFile() {
        let fm = FileManager.default
        let target = fm.fileExists(atPath: llmConfigURL.path) ? llmConfigURL : dataDirURL
        NSWorkspace.shared.activateFileViewerSelecting([target])
    }

    func testSelectedLlmProvider() {
        guard let id = selectedLlmProviderId,
              let entry = llmConfig.providers.first(where: { $0.id == id }),
              !isTestingLlm else { return }
        var baseStr = entry.baseUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        while baseStr.hasSuffix("/") {
            baseStr.removeLast()
        }
        guard let baseUrl = URL(string: baseStr),
              let scheme = baseUrl.scheme?.lowercased(),
              (scheme == "http" || scheme == "https"),
              let host = baseUrl.host, !host.isEmpty else {
            llmTestResult = LlmTestResult(
                ok: false,
                providerId: id,
                providerName: entry.name,
                modelIds: [],
                summary: L("接口地址无效，请填写 http(s)://.../v1", "Invalid base URL. Use http(s)://.../v1"),
                testedAt: Date()
            )
            return
        }
        guard let modelsUrl = URL(string: baseStr + "/models") else { return }

        let envKey = entry.apiKeyEnv.trimmingCharacters(in: .whitespacesAndNewlines)
        let directKey = entry.apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveKey = !directKey.isEmpty
            ? directKey
            : (!envKey.isEmpty ? (ProcessInfo.processInfo.environment[envKey]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "") : "")

        isTestingLlm = true
        let providerName = entry.name
        let extraHeaders = (entry.extraKeys["headers"] as? [String: Any]) ?? [:]
        Task { [weak self] in
            var req = URLRequest(url: modelsUrl)
            req.httpMethod = "GET"
            req.timeoutInterval = 10
            for (k, v) in extraHeaders {
                req.setValue(String(describing: v), forHTTPHeaderField: k)
            }
            if !effectiveKey.isEmpty {
                req.setValue("Bearer \(effectiveKey)", forHTTPHeaderField: "Authorization")
            }
            do {
                let (data, resp) = try await URLSession.shared.data(for: req)
                guard let self else { return }
                guard self.llmConfig.providers.contains(where: { $0.id == id }) else {
                    self.isTestingLlm = false
                    return
                }
                let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
                if status >= 200 && status < 300 {
                    var modelIds: [String] = []
                    if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                       let items = obj["data"] as? [[String: Any]] {
                        modelIds = items.compactMap { $0["id"] as? String }
                    }
                    self.llmTestResult = LlmTestResult(
                        ok: true,
                        providerId: id,
                        providerName: providerName,
                        modelIds: modelIds,
                        summary: modelIds.isEmpty
                            ? L("连接成功（HTTP \(status)），接口未返回模型列表", "Connected (HTTP \(status)); no model list returned")
                            : L("连接成功（HTTP \(status)）· 发现 \(modelIds.count) 个模型（点击下方标签填入默认模型）", "Connected (HTTP \(status)) · \(modelIds.count) models found (click a tag below to fill default model)"),
                        testedAt: Date()
                    )
                } else {
                    self.llmTestResult = LlmTestResult(
                        ok: false,
                        providerId: id,
                        providerName: providerName,
                        modelIds: [],
                        summary: L(
                            "请求返回 HTTP \(status)\(status == 401 || status == 403 ? "（请检查 API Key）" : "")",
                            "Request returned HTTP \(status)\(status == 401 || status == 403 ? " (check API Key)" : "")"
                        ),
                        testedAt: Date()
                    )
                }
            } catch {
                guard let self else { return }
                guard self.llmConfig.providers.contains(where: { $0.id == id }) else {
                    self.isTestingLlm = false
                    return
                }
                self.llmTestResult = LlmTestResult(
                    ok: false,
                    providerId: id,
                    providerName: providerName,
                    modelIds: [],
                    summary: L("连接失败：\(error.localizedDescription)", "Connection failed: \(error.localizedDescription)"),
                    testedAt: Date()
                )
            }
            self?.isTestingLlm = false
        }
    }

    func openRemoteDocs() {
        if let url = URL(string: "https://github.com/shencanming/MacCommander/blob/main/docs/REMOTE-GATEWAY.md") {
            NSWorkspace.shared.open(url)
        }
    }

    func copyToClipboard(_ text: String, feedbackKey: String, showToastNotification: Bool = false) {
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setString(text, forType: .string)
        copiedFeedbackKey = feedbackKey
        if showToastNotification {
            showToast(L("已复制到剪贴板", "Copied to clipboard"))
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) { [weak self] in
            if self?.copiedFeedbackKey == feedbackKey {
                self?.copiedFeedbackKey = nil
            }
        }
    }

    func showToast(_ message: String, isError: Bool = false) {
        toastMessage = message
        toastIsError = isError
        DispatchQueue.main.asyncAfter(deadline: .now() + 3.0) { [weak self] in
            if self?.toastMessage == message {
                self?.toastMessage = nil
            }
        }
    }

    func shortenHome(_ path: String) -> String {
        let home = NSHomeDirectory()
        if path == home { return "~" }
        if path.hasPrefix(home + "/") {
            return "~" + path.dropFirst(home.count)
        }
        return path
    }
}
