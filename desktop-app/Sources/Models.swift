import Foundation
import SwiftUI

enum NavTab: String, CaseIterable, Identifiable {
    case overview
    case permissions
    case security
    case remote

    var id: String { rawValue }

    var title: String {
        switch self {
        case .overview: return "概览与接入"
        case .permissions: return "系统权限"
        case .security: return "安全策略"
        case .remote: return "远程网关"
        }
    }

    var systemImage: String {
        switch self {
        case .overview: return "bolt.horizontal.fill"
        case .permissions: return "hand.raised.fill"
        case .security: return "shield.lefthalf.filled"
        case .remote: return "network"
        }
    }

    var tint: Color {
        switch self {
        case .overview: return Color(red: 0.16, green: 0.56, blue: 0.98)
        case .permissions: return Color(red: 0.36, green: 0.39, blue: 0.94)
        case .security: return Color(red: 0.12, green: 0.69, blue: 0.45)
        case .remote: return Color(red: 0.94, green: 0.55, blue: 0.15)
        }
    }

    static func parse(_ raw: String?) -> NavTab? {
        guard let key = raw?.lowercased() else { return nil }
        return NavTab(rawValue: key)
    }
}

enum McpPreset: String, CaseIterable, Identifiable {
    case full
    case webCode
    case webDesktop

    var id: String { rawValue }

    var shortTitle: String {
        switch self {
        case .full: return "完整版 · 18 工具"
        case .webCode: return "写代码 · web-code"
        case .webDesktop: return "控桌面 · web-desktop"
        }
    }

    var cliArgs: [String] {
        switch self {
        case .full: return []
        case .webCode: return ["--profile", "web-code"]
        case .webDesktop: return ["--profile", "web-desktop"]
        }
    }
}

enum SandboxMode: String, CaseIterable, Identifiable {
    case off
    case readOnly = "read-only"
    case workspaceWrite = "workspace-write"

    var id: String { rawValue }

    var label: String {
        switch self {
        case .off: return "关闭（推荐）"
        case .readOnly: return "只读沙盒"
        case .workspaceWrite: return "工作区写入"
        }
    }

    var hint: String {
        switch self {
        case .off: return "依赖上方读写禁写目录策略拦截，兼容所有终端命令与 GUI 自动化。"
        case .readOnly: return "通过 macOS sandbox-exec 强制终端命令只读访问允许目录。"
        case .workspaceWrite: return "通过 macOS sandbox-exec 仅允许终端命令写入指定工作区目录。"
        }
    }
}

struct AgentConfig: Equatable {
    var localOnly: Bool
    var transport: String
    var publicUrl: String
    var macAgentKey: String
    var macAccessMode: String
    var macSandboxMode: String
    var macAllowKeychainRead: Bool
    var macAllowedRoots: [String]
    var macWriteRoots: [String]
    var macDenyWriteRoots: [String]
    var extraKeys: [String: Any]

    static func == (lhs: AgentConfig, rhs: AgentConfig) -> Bool {
        lhs.localOnly == rhs.localOnly &&
        lhs.transport == rhs.transport &&
        lhs.publicUrl == rhs.publicUrl &&
        lhs.macAgentKey == rhs.macAgentKey &&
        lhs.macAccessMode == rhs.macAccessMode &&
        lhs.macSandboxMode == rhs.macSandboxMode &&
        lhs.macAllowKeychainRead == rhs.macAllowKeychainRead &&
        lhs.macAllowedRoots == rhs.macAllowedRoots &&
        lhs.macWriteRoots == rhs.macWriteRoots &&
        lhs.macDenyWriteRoots == rhs.macDenyWriteRoots
    }

    static func defaultConfig(home: String = NSHomeDirectory()) -> AgentConfig {
        AgentConfig(
            localOnly: true,
            transport: "local",
            publicUrl: "",
            macAgentKey: "",
            macAccessMode: "restricted",
            macSandboxMode: "off",
            macAllowKeychainRead: false,
            macAllowedRoots: [home],
            macWriteRoots: [home],
            macDenyWriteRoots: [
                "\(home)/.ssh",
                "\(home)/.zshrc",
                "\(home)/Library/LaunchAgents"
            ],
            extraKeys: [:]
        )
    }

    static func fromDictionary(_ dict: [String: Any], home: String = NSHomeDirectory()) -> AgentConfig {
        let def = defaultConfig(home: home)
        let known: Set<String> = [
            "localOnly", "transport", "publicUrl", "macAgentKey",
            "macAccessMode", "macSandboxMode", "macAllowKeychainRead",
            "macAllowedRoots", "macWriteRoots", "macDenyWriteRoots"
        ]
        var extras: [String: Any] = [:]
        for (k, v) in dict where !known.contains(k) {
            extras[k] = v
        }
        return AgentConfig(
            localOnly: (dict["localOnly"] as? Bool) ?? def.localOnly,
            transport: (dict["transport"] as? String) ?? def.transport,
            publicUrl: (dict["publicUrl"] as? String) ?? "",
            macAgentKey: (dict["macAgentKey"] as? String) ?? "",
            macAccessMode: (dict["macAccessMode"] as? String) ?? def.macAccessMode,
            macSandboxMode: (dict["macSandboxMode"] as? String) ?? def.macSandboxMode,
            macAllowKeychainRead: (dict["macAllowKeychainRead"] as? Bool) ?? def.macAllowKeychainRead,
            macAllowedRoots: (dict["macAllowedRoots"] as? [String]) ?? def.macAllowedRoots,
            macWriteRoots: (dict["macWriteRoots"] as? [String]) ?? def.macWriteRoots,
            macDenyWriteRoots: (dict["macDenyWriteRoots"] as? [String]) ?? def.macDenyWriteRoots,
            extraKeys: extras
        )
    }

    func toDictionary() -> [String: Any] {
        var dict = extraKeys
        dict["localOnly"] = localOnly
        dict["transport"] = localOnly ? "local" : (transport == "http" ? "http" : "websocket")
        dict["publicUrl"] = publicUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? NSNull()
            : publicUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        dict["macAgentKey"] = macAgentKey.trimmingCharacters(in: .whitespacesAndNewlines)
        dict["macAccessMode"] = macAccessMode
        dict["macSandboxMode"] = macSandboxMode
        dict["macAllowKeychainRead"] = macAllowKeychainRead
        dict["macAllowedRoots"] = macAllowedRoots
        dict["macWriteRoots"] = macWriteRoots
        dict["macDenyWriteRoots"] = macDenyWriteRoots
        return dict
    }
}

struct SelfCheckResult {
    let ok: Bool
    let toolCount: Int
    let ipcConnected: Bool
    let desktopHelperAvailable: Bool
    let axActionAvailable: Bool
    let latencyMs: Int
    let summary: String
    let checkedAt: Date
}
