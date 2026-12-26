import Foundation
import SwiftUI

enum NavTab: String, CaseIterable, Identifiable {
    case overview
    case permissions
    case security
    case llm
    case remote

    var id: String { rawValue }

    var title: String {
        switch self {
        case .overview: return L("概览与接入", "Overview")
        case .permissions: return L("系统权限", "Permissions")
        case .security: return L("安全策略", "Security")
        case .llm: return L("扩展模型", "Local LLM")
        case .remote: return L("远程网关", "Remote Gateway")
        }
    }

    var systemImage: String {
        switch self {
        case .overview: return "bolt.horizontal.fill"
        case .permissions: return "hand.raised.fill"
        case .security: return "shield.lefthalf.filled"
        case .llm: return "sparkles"
        case .remote: return "network"
        }
    }

    var tint: Color {
        switch self {
        case .overview: return Color(red: 0.16, green: 0.56, blue: 0.98)
        case .permissions: return Color(red: 0.36, green: 0.39, blue: 0.94)
        case .security: return Color(red: 0.12, green: 0.69, blue: 0.45)
        case .llm: return Color(red: 0.58, green: 0.34, blue: 0.94)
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
    case core
    case webCode
    case webDesktop

    var id: String { rawValue }

    var shortTitle: String {
        switch self {
        case .full: return L("完整 · 18 工具", "Full (18)")
        case .core: return L("核心 · 16 工具", "Core (16)")
        case .webCode: return L("写代码", "Code")
        case .webDesktop: return L("控桌面", "Desktop")
        }
    }

    var cliArgs: [String] {
        switch self {
        case .full: return []
        case .core: return ["--profile", "core"]
        case .webCode: return ["--profile", "web-code"]
        case .webDesktop: return ["--profile", "web-desktop"]
        }
    }
}

enum SandboxMode: String, CaseIterable, Identifiable {
    case off
    case sandboxExec = "sandbox-exec"

    var id: String { rawValue }

    var label: String {
        switch self {
        case .off: return L("关闭", "Off")
        case .sandboxExec: return L("写保护沙盒（推荐）", "Write Sandbox (Recommended)")
        }
    }

    var hint: String {
        switch self {
        case .off: return L(
            "仅在文件工具层校验读写白名单，终端命令 mac_shell 不受内核沙盒限制。",
            "Read/write allowlists apply only to file tools. Terminal commands (mac_shell) are not kernel-sandboxed."
        )
        case .sandboxExec: return L(
            "通过 macOS sandbox-exec 在内核层锁定终端写入范围，强制保护禁写清单与 ~/.ssh 等敏感目录。",
            "Uses macOS sandbox-exec at the kernel level to restrict shell writes and protect denied paths and sensitive directories such as ~/.ssh."
        )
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
    var macEnableBlender: Bool
    var macEnableLlm: Bool
    var macStrictToolHints: Bool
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
        lhs.macEnableBlender == rhs.macEnableBlender &&
        lhs.macEnableLlm == rhs.macEnableLlm &&
        lhs.macStrictToolHints == rhs.macStrictToolHints &&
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
            macEnableBlender: true,
            macEnableLlm: true,
            macStrictToolHints: false,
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
            "macEnableBlender", "macEnableLlm", "macStrictToolHints",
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
            macEnableBlender: (dict["macEnableBlender"] as? Bool) ?? def.macEnableBlender,
            macEnableLlm: (dict["macEnableLlm"] as? Bool) ?? def.macEnableLlm,
            macStrictToolHints: (dict["macStrictToolHints"] as? Bool) ?? def.macStrictToolHints,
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
        dict["macEnableBlender"] = macEnableBlender
        dict["macEnableLlm"] = macEnableLlm
        dict["macStrictToolHints"] = macStrictToolHints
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

enum LlmPreset: String, CaseIterable, Identifiable {
    case ollama
    case lmStudio
    case openaiCompatible

    var id: String { rawValue }

    var label: String {
        switch self {
        case .ollama: return "Ollama"
        case .lmStudio: return "LM Studio"
        case .openaiCompatible: return L("OpenAI 兼容", "OpenAI-Compatible")
        }
    }

    var baseName: String {
        switch self {
        case .ollama: return "ollama"
        case .lmStudio: return "lmstudio"
        case .openaiCompatible: return "custom"
        }
    }

    var defaultBaseUrl: String {
        switch self {
        case .ollama: return "http://127.0.0.1:11434/v1"
        case .lmStudio: return "http://127.0.0.1:1234/v1"
        case .openaiCompatible: return "https://api.openai.com/v1"
        }
    }

    var defaultModel: String {
        switch self {
        case .ollama: return "qwen2.5:14b"
        case .lmStudio: return ""
        case .openaiCompatible: return "gpt-4o-mini"
        }
    }
}

struct LlmProviderEntry: Identifiable, Equatable {
    let id: String
    var name: String
    var baseUrl: String
    var apiKey: String
    var apiKeyEnv: String
    var defaultModel: String
    var fallbackModelsText: String
    var fastTierText: String
    var balancedTierText: String
    var deepTierText: String
    var extraTiers: [String: Any]
    var extraKeys: [String: Any]

    static func == (lhs: LlmProviderEntry, rhs: LlmProviderEntry) -> Bool {
        lhs.id == rhs.id &&
        lhs.name == rhs.name &&
        lhs.baseUrl == rhs.baseUrl &&
        lhs.apiKey == rhs.apiKey &&
        lhs.apiKeyEnv == rhs.apiKeyEnv &&
        lhs.defaultModel == rhs.defaultModel &&
        lhs.fallbackModelsText == rhs.fallbackModelsText &&
        lhs.fastTierText == rhs.fastTierText &&
        lhs.balancedTierText == rhs.balancedTierText &&
        lhs.deepTierText == rhs.deepTierText
    }

    static func parseList(_ text: String) -> [String] {
        text.split(whereSeparator: { $0 == "," || $0 == "，" || $0 == "\n" })
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    static func formatList(_ value: Any?) -> String {
        guard let arr = value as? [Any] else { return "" }
        return arr.map { String(describing: $0).trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
            .joined(separator: ", ")
    }

    static func fromDictionary(name: String, dict: [String: Any]) -> LlmProviderEntry {
        let known: Set<String> = [
            "baseUrl", "apiKey", "apiKeyEnv", "defaultModel", "fallbackModels", "tiers"
        ]
        var extras: [String: Any] = [:]
        for (k, v) in dict where !known.contains(k) {
            extras[k] = v
        }
        let tiersDict = (dict["tiers"] as? [String: Any]) ?? [:]
        let knownTiers: Set<String> = ["fast", "balanced", "deep"]
        var customTiers: [String: Any] = [:]
        for (k, v) in tiersDict where !knownTiers.contains(k) {
            customTiers[k] = v
        }
        return LlmProviderEntry(
            id: UUID().uuidString,
            name: name,
            baseUrl: (dict["baseUrl"] as? String) ?? "",
            apiKey: (dict["apiKey"] as? String) ?? "",
            apiKeyEnv: (dict["apiKeyEnv"] as? String) ?? "",
            defaultModel: (dict["defaultModel"] as? String) ?? "",
            fallbackModelsText: formatList(dict["fallbackModels"]),
            fastTierText: formatList(tiersDict["fast"]),
            balancedTierText: formatList(tiersDict["balanced"]),
            deepTierText: formatList(tiersDict["deep"]),
            extraTiers: customTiers,
            extraKeys: extras
        )
    }

    func toDictionary() -> [String: Any] {
        var dict = extraKeys
        dict["baseUrl"] = baseUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        dict["apiKey"] = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        let envTrimmed = apiKeyEnv.trimmingCharacters(in: .whitespacesAndNewlines)
        if !envTrimmed.isEmpty {
            dict["apiKeyEnv"] = envTrimmed
        }
        dict["defaultModel"] = defaultModel.trimmingCharacters(in: .whitespacesAndNewlines)
        dict["fallbackModels"] = Self.parseList(fallbackModelsText)
        var tiersDict = extraTiers
        let fast = Self.parseList(fastTierText)
        let balanced = Self.parseList(balancedTierText)
        let deep = Self.parseList(deepTierText)
        if !fast.isEmpty { tiersDict["fast"] = fast }
        if !balanced.isEmpty { tiersDict["balanced"] = balanced }
        if !deep.isEmpty { tiersDict["deep"] = deep }
        if !tiersDict.isEmpty {
            dict["tiers"] = tiersDict
        }
        return dict
    }
}

struct LlmProvidersConfig: Equatable {
    var defaultProvider: String
    var providers: [LlmProviderEntry]
    var extraTopKeys: [String: Any]

    static func == (lhs: LlmProvidersConfig, rhs: LlmProvidersConfig) -> Bool {
        lhs.defaultProvider == rhs.defaultProvider &&
        lhs.providers == rhs.providers
    }

    static func empty() -> LlmProvidersConfig {
        LlmProvidersConfig(defaultProvider: "", providers: [], extraTopKeys: [:])
    }

    static func fromDictionary(_ dict: [String: Any]) -> LlmProvidersConfig {
        let knownTop: Set<String> = ["defaultProvider", "providers"]
        var topExtras: [String: Any] = [:]
        for (k, v) in dict where !knownTop.contains(k) {
            topExtras[k] = v
        }
        let defaultName = ((dict["defaultProvider"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        var entries: [LlmProviderEntry] = []
        if let provMap = dict["providers"] as? [String: Any] {
            let sortedKeys = provMap.keys.sorted { lhs, rhs in
                if lhs == defaultName { return true }
                if rhs == defaultName { return false }
                return lhs.localizedCaseInsensitiveCompare(rhs) == .orderedAscending
            }
            for key in sortedKeys {
                if let pDict = provMap[key] as? [String: Any] {
                    entries.append(LlmProviderEntry.fromDictionary(name: key, dict: pDict))
                }
            }
        }
        let effectiveDefault = entries.contains(where: { $0.name == defaultName })
            ? defaultName
            : (entries.first?.name ?? "")
        return LlmProvidersConfig(defaultProvider: effectiveDefault, providers: entries, extraTopKeys: topExtras)
    }

    func toDictionary() -> [String: Any] {
        var dict = extraTopKeys
        var provMap: [String: Any] = [:]
        for entry in providers {
            let trimmedName = entry.name.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmedName.isEmpty else { continue }
            provMap[trimmedName] = entry.toDictionary()
        }
        let def = defaultProvider.trimmingCharacters(in: .whitespacesAndNewlines)
        dict["defaultProvider"] = provMap[def] != nil ? def : (provMap.keys.sorted().first ?? "")
        dict["providers"] = provMap
        return dict
    }
}

struct LlmTestResult {
    let ok: Bool
    let providerId: String
    let providerName: String
    let modelIds: [String]
    let summary: String
    let testedAt: Date
}
