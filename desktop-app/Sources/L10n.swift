import Foundation

enum L10n {
    /// Resolves app display language automatically from macOS system settings.
    /// Supports an internal `--lang <en|zh>` launch flag for automated EN/ZH QA runs.
    static let isEnglish: Bool = {
        let args = CommandLine.arguments
        if let idx = args.firstIndex(of: "--lang"), idx + 1 < args.count {
            let override = args[idx + 1].lowercased()
            if override.hasPrefix("en") { return true }
            if override.hasPrefix("zh") { return false }
        }
        guard let preferred = Locale.preferredLanguages.first?.lowercased() else {
            return true
        }
        return !preferred.hasPrefix("zh")
    }()

    static func t(_ zh: String, _ en: String) -> String {
        isEnglish ? en : zh
    }
}

func L(_ zh: String, _ en: String) -> String {
    L10n.t(zh, en)
}
