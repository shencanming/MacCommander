import AppKit
import SwiftUI

// MARK: - Shared Components

private struct SidebarIconBadge: View {
    let systemImage: String
    let tint: Color

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(tint.gradient)
                .frame(width: 22, height: 22)
            Image(systemName: systemImage)
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(.white)
        }
    }
}

private struct IconTile: View {
    let systemImage: String
    let tint: Color
    var size: CGFloat = 34

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: size * 0.24, style: .continuous)
                .fill(tint.gradient)
                .frame(width: size, height: size)
            Image(systemName: systemImage)
                .font(.system(size: size * 0.44, weight: .semibold))
                .foregroundStyle(.white)
        }
    }
}

private struct CardContainer<Content: View>: View {
    let padding: CGFloat
    @ViewBuilder let content: Content

    init(padding: CGFloat = 15, @ViewBuilder content: () -> Content) {
        self.padding = padding
        self.content = content()
    }

    var body: some View {
        content
            .padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(Color(nsColor: .controlBackgroundColor))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(Color.primary.opacity(0.08), lineWidth: 1)
            )
    }
}

private struct StatusPill: View {
    let text: String
    let color: Color
    var showDot: Bool = true

    var body: some View {
        HStack(spacing: 5) {
            if showDot {
                Circle()
                    .fill(color)
                    .frame(width: 6, height: 6)
            }
            Text(text)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(color)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(
            Capsule()
                .fill(color.opacity(0.13))
        )
    }
}

private struct SectionHeader: View {
    let title: String
    let subtitle: String?

    init(_ title: String, subtitle: String? = nil) {
        self.title = title
        self.subtitle = subtitle
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title)
                .font(.system(size: 20, weight: .semibold))
                .foregroundStyle(.primary)
            if let subtitle {
                Text(subtitle)
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

private struct AppLogoImage: View {
    let size: CGFloat

    var body: some View {
        Group {
            if let img = NSApp.applicationIconImage {
                Image(nsImage: img)
                    .resizable()
                    .interpolation(.high)
            } else {
                ZStack {
                    RoundedRectangle(cornerRadius: size * 0.22, style: .continuous)
                        .fill(Color(red: 0.08, green: 0.14, blue: 0.28))
                    Image(systemName: "command")
                        .font(.system(size: size * 0.5, weight: .semibold))
                        .foregroundStyle(Color(red: 0.35, green: 0.72, blue: 0.98))
                }
            }
        }
        .frame(width: size, height: size)
    }
}

// MARK: - Main Split Window

struct MainWindowView: View {
    @ObservedObject var store = AppStore.shared

    var body: some View {
        NavigationSplitView {
            sidebar
                .navigationSplitViewColumnWidth(min: 208, ideal: 216, max: 230)
        } detail: {
            ZStack(alignment: .topTrailing) {
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        switch store.selectedTab {
                        case .overview:
                            OverviewView()
                        case .permissions:
                            PermissionsView()
                        case .security:
                            SecurityPolicyView()
                        case .llm:
                            LlmProvidersView()
                        case .remote:
                            RemoteGatewayView()
                        }
                    }
                    .padding(.horizontal, 22)
                    .padding(.vertical, 18)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .background(Color(nsColor: .windowBackgroundColor))

                if let msg = store.toastMessage {
                    HStack(spacing: 7) {
                        Image(systemName: store.toastIsError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                            .foregroundStyle(store.toastIsError ? Color.orange : Color.green)
                        Text(msg)
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(.primary)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 7)
                    .background(
                        Capsule()
                            .fill(.regularMaterial)
                            .shadow(color: .black.opacity(0.22), radius: 8, y: 3)
                    )
                    .overlay(
                        Capsule()
                            .strokeBorder(Color.primary.opacity(0.1), lineWidth: 1)
                    )
                    .padding(.top, 14)
                    .padding(.trailing, 20)
                    .transition(.move(edge: .top).combined(with: .opacity))
                }
            }
            .animation(.spring(response: 0.25, dampingFraction: 0.85), value: store.toastMessage)
            .navigationTitle(store.selectedTab.title)
        }
        .navigationSplitViewStyle(.balanced)
        .frame(minWidth: 800, idealWidth: 850, minHeight: 610, idealHeight: 650)
    }

    private var statusColor: Color {
        if store.isAgentRunning {
            return store.ipcOnline ? Color.green : Color.orange
        }
        return store.agentError != nil ? Color.red : Color.secondary
    }

    private var sidebar: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                AppLogoImage(size: 36)
                VStack(alignment: .leading, spacing: 2) {
                    Text("MacCommander")
                        .font(.system(size: 13.5, weight: .semibold))
                        .lineLimit(1)
                    HStack(spacing: 5) {
                        Text("v\(store.appVersion)")
                            .font(.system(size: 10.5))
                            .foregroundStyle(.secondary)
                        Circle()
                            .fill(statusColor)
                            .frame(width: 6, height: 6)
                        Text(store.agentStatusText)
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(statusColor)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 14)
            .padding(.top, 14)
            .padding(.bottom, 14)

            VStack(spacing: 3) {
                ForEach(NavTab.allCases) { tab in
                    Button {
                        store.selectedTab = tab
                    } label: {
                        HStack(spacing: 9) {
                            SidebarIconBadge(systemImage: tab.systemImage, tint: tab.tint)
                            Text(tab.title)
                                .font(.system(size: 12.5, weight: store.selectedTab == tab ? .semibold : .regular))
                                .foregroundStyle(.primary)
                            Spacer()
                            if tab == .permissions && store.needsPermissionsAttention {
                                Circle()
                                    .fill(Color.orange)
                                    .frame(width: 7, height: 7)
                                    .help("有尚未授予的系统权限")
                            }
                            if tab == .security && store.hasUnsavedPolicyChanges {
                                Circle()
                                    .fill(Color.accentColor)
                                    .frame(width: 6.5, height: 6.5)
                                    .help("有未保存的策略更改")
                            }
                            if tab == .llm && store.hasUnsavedLlmChanges {
                                Circle()
                                    .fill(Color.accentColor)
                                    .frame(width: 6.5, height: 6.5)
                                    .help("有未保存的模型配置更改")
                            }
                        }
                        .padding(.horizontal, 9)
                        .padding(.vertical, 6)
                        .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
                        .background(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .fill(store.selectedTab == tab ? Color.accentColor.opacity(0.16) : Color.clear)
                        )
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 10)

            Spacer()

            Divider()
                .padding(.horizontal, 12)

            VStack(spacing: 8) {
                HStack(spacing: 6) {
                    Button {
                        if store.isAgentRunning {
                            store.stopAgent(userInitiated: true)
                        } else {
                            store.startAgent()
                        }
                    } label: {
                        Label(store.isAgentRunning ? "暂停引擎" : "启动引擎", systemImage: store.isAgentRunning ? "pause.fill" : "play.fill")
                            .font(.system(size: 11.5, weight: .medium))
                            .frame(maxWidth: .infinity)
                    }
                    .controlSize(.small)

                    Button {
                        store.restartAgent()
                    } label: {
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: 11.5))
                    }
                    .controlSize(.small)
                    .help("重启本地引擎")
                }

                Button {
                    store.revealDataDirectory()
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "folder")
                            .font(.system(size: 10.5))
                        Text("打开配置目录")
                            .font(.system(size: 11))
                        Spacer()
                        Image(systemName: "arrow.up.right")
                            .font(.system(size: 9))
                            .foregroundStyle(.tertiary)
                    }
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 3)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("在 Finder 中打开 ~/Library/Application Support/MacCommander")
            }
            .padding(12)
        }
        .background(Color(nsColor: .controlBackgroundColor).opacity(0.45))
    }
}

// MARK: - Tab 1: Overview & One-Click Connect

struct OverviewView: View {
    @ObservedObject var store = AppStore.shared

    private var heroColor: Color {
        if store.isAgentRunning {
            return store.ipcOnline ? .green : .orange
        }
        return store.agentError != nil ? .red : .secondary
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            SectionHeader(
                "概览与接入",
                subtitle: "把 Gemini、ChatGPT、Claude 网页端变成像 Codex 一样的 Mac 本地全能 Agent。"
            )

            if !store.isInApplications && store.showApplicationsBanner {
                HStack(spacing: 10) {
                    Image(systemName: "info.circle.fill")
                        .font(.system(size: 13))
                        .foregroundStyle(Color.accentColor)
                    Text("建议将 MacCommander 拖入「应用程序」文件夹，确保启动命令路径固定且支持开机自启。")
                        .font(.system(size: 11.5))
                        .foregroundStyle(.secondary)
                    Spacer()
                    Button {
                        store.showApplicationsBanner = false
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 13))
                            .foregroundStyle(.tertiary)
                    }
                    .buttonStyle(.plain)
                    .help("关闭提示")
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .background(
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .fill(Color.accentColor.opacity(0.08))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .strokeBorder(Color.accentColor.opacity(0.18), lineWidth: 1)
                )
            }

            // Engine Status Hero Card
            CardContainer {
                VStack(alignment: .leading, spacing: 12) {
                    HStack(alignment: .center, spacing: 12) {
                        IconTile(
                            systemImage: store.isAgentRunning ? "bolt.fill" : (store.agentError != nil ? "exclamationmark.triangle.fill" : "pause.fill"),
                            tint: heroColor,
                            size: 38
                        )

                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 8) {
                                Text(store.isAgentRunning ? "本地全能引擎运行中" : (store.agentError != nil ? "引擎启动失败" : "本地引擎已暂停"))
                                    .font(.system(size: 14.5, weight: .semibold))
                                StatusPill(
                                    text: store.config.localOnly ? "纯本地" : "本地 + 远程",
                                    color: store.config.localOnly ? .blue : .orange,
                                    showDot: false
                                )
                            }
                            HStack(spacing: 12) {
                                Label("18 个工具已内置", systemImage: "wrench.and.screwdriver")
                                Label(store.ipcOnline ? "IPC 在线" : "IPC 离线", systemImage: "dot.radiowaves.left.and.right")
                                    .foregroundStyle(store.ipcOnline ? .green : .secondary)
                                if let pid = store.agentPid {
                                    Text("PID \(String(pid))")
                                        .font(.system(size: 11, design: .monospaced))
                                        .foregroundStyle(.secondary)
                                }
                            }
                            .font(.system(size: 11.5))
                            .foregroundStyle(.secondary)
                        }

                        Spacer()

                        HStack(spacing: 8) {
                            Button {
                                store.runSelfCheck()
                            } label: {
                                HStack(spacing: 5) {
                                    if store.isSelfChecking {
                                        ProgressView()
                                            .controlSize(.small)
                                            .scaleEffect(0.75)
                                    } else {
                                        Image(systemName: "checkmark.shield")
                                    }
                                    Text(store.isSelfChecking ? "自检中…" : "运行自检")
                                }
                            }
                            .disabled(store.isSelfChecking)

                            Button {
                                store.restartAgent()
                            } label: {
                                Image(systemName: "arrow.clockwise")
                            }
                            .help("重启引擎")
                        }
                    }

                    if let err = store.agentError {
                        Text(err)
                            .font(.system(size: 11.5))
                            .foregroundStyle(.red)
                    }

                    if let check = store.selfCheckResult {
                        Divider()
                        HStack(spacing: 8) {
                            Image(systemName: check.ok ? "checkmark.circle.fill" : "xmark.circle.fill")
                                .foregroundStyle(check.ok ? .green : .red)
                            Text(check.ok ? "端到端自检通过" : "自检发现问题")
                                .font(.system(size: 11.5, weight: .semibold))
                            Text("· \(check.summary) · \(check.latencyMs) ms")
                                .font(.system(size: 11.5))
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                            Spacer()
                        }
                    }
                }
            }

            // Web AI One-Click Command Card
            CardContainer {
                VStack(alignment: .leading, spacing: 11) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("接入 Gemini / ChatGPT / Claude 网页端")
                            .font(.system(size: 13.5, weight: .semibold))
                        Text("内置 Node 22，无需自行配置环境，复制下面命令粘贴进「本地 MCP」即可")
                            .font(.system(size: 11.5))
                            .foregroundStyle(.secondary)
                    }

                    Picker("预设", selection: $store.selectedPreset) {
                        ForEach(McpPreset.allCases) { preset in
                            Text(preset.shortTitle).tag(preset)
                        }
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()

                    let cmd = store.commandString(for: store.selectedPreset)
                    HStack(alignment: .center, spacing: 10) {
                        Text(cmd)
                            .font(.system(size: 11.5, design: .monospaced))
                            .foregroundStyle(.primary)
                            .lineLimit(2)
                            .truncationMode(.middle)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                            .help(cmd)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 8)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .fill(Color(nsColor: .textBackgroundColor))
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .strokeBorder(Color.primary.opacity(0.1), lineWidth: 1)
                            )

                        Button {
                            store.copyToClipboard(cmd, feedbackKey: "cmd")
                        } label: {
                            HStack(spacing: 5) {
                                Image(systemName: store.copiedFeedbackKey == "cmd" ? "checkmark" : "doc.on.doc")
                                Text(store.copiedFeedbackKey == "cmd" ? "已复制" : "复制命令")
                            }
                            .frame(minWidth: 82)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(store.copiedFeedbackKey == "cmd" ? .green : .accentColor)
                    }

                    HStack(spacing: 12) {
                        stepChip("1", "打开客户端「本地 MCP」")
                        Image(systemName: "chevron.right")
                            .font(.system(size: 9, weight: .bold))
                            .foregroundStyle(.tertiary)
                        stepChip("2", "粘贴上方启动命令")
                        Image(systemName: "chevron.right")
                            .font(.system(size: 9, weight: .bold))
                            .foregroundStyle(.tertiary)
                        stepChip("3", "零弹窗操控整台 Mac")
                    }
                    .padding(.top, 2)
                }
            }

            // Desktop Client Quick Integrations
            CardContainer(padding: 0) {
                VStack(spacing: 0) {
                    HStack(spacing: 12) {
                        Image(systemName: "sparkle")
                            .font(.system(size: 15, weight: .medium))
                            .foregroundStyle(Color(red: 0.85, green: 0.47, blue: 0.34))
                            .frame(width: 28, height: 28)
                            .background(Color(red: 0.85, green: 0.47, blue: 0.34).opacity(0.13), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text("Claude Desktop")
                                    .font(.system(size: 13, weight: .medium))
                                if store.claudeDesktopConfigured {
                                    StatusPill(text: "已写入", color: .green, showDot: false)
                                }
                            }
                            Text("自动备份并合并写入 claude_desktop_config.json，不影响已有 MCP")
                                .font(.system(size: 11))
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        Button(store.claudeDesktopConfigured ? "更新配置" : "一键写入配置") {
                            store.installIntoClaudeDesktop(preset: store.selectedPreset)
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)

                    Divider()
                        .padding(.leading, 56)

                    HStack(spacing: 12) {
                        Image(systemName: "curlybraces")
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(Color.secondary)
                            .frame(width: 28, height: 28)
                            .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                        VStack(alignment: .leading, spacing: 2) {
                            Text("通用 MCP JSON 配置")
                                .font(.system(size: 13, weight: .medium))
                            Text("适用于 Cursor、Windsurf 及其他支持 stdio 的桌面端客户端")
                                .font(.system(size: 11))
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        Button {
                            store.copyToClipboard(store.claudeConfigJSON(for: store.selectedPreset), feedbackKey: "json")
                        } label: {
                            Label(store.copiedFeedbackKey == "json" ? "已复制" : "复制 JSON", systemImage: store.copiedFeedbackKey == "json" ? "checkmark" : "doc.on.doc")
                                .frame(minWidth: 82)
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                }
            }
        }
    }

    private func stepChip(_ num: String, _ text: String) -> some View {
        HStack(spacing: 5) {
            Text(num)
                .font(.system(size: 10, weight: .bold))
                .foregroundStyle(Color.accentColor)
                .frame(width: 17, height: 17)
                .background(Color.accentColor.opacity(0.14), in: Circle())
            Text(text)
                .font(.system(size: 11))
                .foregroundStyle(.secondary)
        }
    }
}

// MARK: - Tab 2: Permissions

struct PermissionsView: View {
    @ObservedObject var store = AppStore.shared

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            SectionHeader(
                "系统权限",
                subtitle: "7 个核心工具开箱即用；授予以下两项权限后可解锁截图、键鼠与 UI 树操控。"
            )

            VStack(alignment: .leading, spacing: 7) {
                Text("系统授权")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(.secondary)
                    .padding(.leading, 4)

                CardContainer(padding: 0) {
                    VStack(spacing: 0) {
                        permissionRow(
                            icon: "cursorarrow.click.2",
                            tint: .indigo,
                            title: "辅助功能（Accessibility）",
                            desc: "读取窗口 UI 树、后台点击按钮与模拟键盘鼠标输入。",
                            granted: store.accessibilityGranted,
                            primaryLabel: "请求授权",
                            onPrimary: { store.requestAccessibility() },
                            onSettings: { store.openAccessibilitySettings() }
                        )

                        Divider()
                            .padding(.leading, 62)

                        permissionRow(
                            icon: "rectangle.dashed.badge.record",
                            tint: .pink,
                            title: "屏幕录制（Screen Recording）",
                            desc: "执行 mac_screenshot 截取屏幕或指定应用窗口画面。",
                            granted: store.screenRecordingGranted,
                            primaryLabel: "请求授权",
                            onPrimary: { store.requestScreenRecording() },
                            onSettings: { store.openScreenRecordingSettings() }
                        )
                    }
                }
            }

            VStack(alignment: .leading, spacing: 7) {
                Text("启动选项")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(.secondary)
                    .padding(.leading, 4)

                CardContainer(padding: 0) {
                    HStack(spacing: 14) {
                        IconTile(systemImage: "power", tint: .blue, size: 34)
                        VStack(alignment: .leading, spacing: 3) {
                            Text("登录时自动启动")
                                .font(.system(size: 13.5, weight: .semibold))
                            Text("开机后自动常驻菜单栏并拉起本地 IPC 引擎，无需手动打开。")
                                .font(.system(size: 11.5))
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        Toggle("", isOn: Binding(
                            get: { store.launchAtLoginEnabled },
                            set: { store.setLaunchAtLogin($0) }
                        ))
                        .toggleStyle(.switch)
                        .labelsHidden()
                    }
                    .padding(16)
                }
            }

            CardContainer(padding: 13) {
                HStack(spacing: 10) {
                    Image(systemName: "checkmark.seal.fill")
                        .foregroundStyle(.secondary)
                    Text("所有 18 个工具与菜单栏共享同一份 MacCommander 授权，无需给单个脚本重复授权。")
                        .font(.system(size: 11.5))
                        .foregroundStyle(.secondary)
                    Spacer()
                }
            }

            HStack {
                Text("每 2 秒自动检测授权状态变化")
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
                Spacer()
                Button {
                    store.refreshPermissionsAndStatus()
                    store.showToast("已刷新权限状态")
                } label: {
                    Label("立即刷新", systemImage: "arrow.clockwise")
                }
            }
        }
    }

    private func permissionRow(
        icon: String,
        tint: Color,
        title: String,
        desc: String,
        granted: Bool,
        primaryLabel: String,
        onPrimary: @escaping () -> Void,
        onSettings: @escaping () -> Void
    ) -> some View {
        HStack(spacing: 14) {
            IconTile(systemImage: icon, tint: tint, size: 34)
            VStack(alignment: .leading, spacing: 3) {
                Text(title)
                    .font(.system(size: 13.5, weight: .semibold))
                Text(desc)
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
            }
            Spacer()
            StatusPill(text: granted ? "已授权" : "未授权", color: granted ? .green : .orange)
            if granted {
                Button("打开设置", action: onSettings)
                    .controlSize(.regular)
            } else {
                HStack(spacing: 8) {
                    Button("打开设置", action: onSettings)
                    Button(primaryLabel, action: onPrimary)
                        .buttonStyle(.borderedProminent)
                }
            }
        }
        .padding(16)
    }
}

// MARK: - Tab 3: Security Policy

struct SecurityPolicyView: View {
    @ObservedObject var store = AppStore.shared

    var body: some View {
        VStack(alignment: .leading, spacing: 13) {
            HStack(alignment: .center) {
                SectionHeader(
                    "安全策略",
                    subtitle: "所有本地与远程调用均受路径策略约束，保存后自动热更新。"
                )
                Spacer()
                HStack(spacing: 8) {
                    Button("恢复默认") {
                        store.resetSecurityDefaults()
                    }
                    Button("保存并生效") {
                        store.saveConfig()
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(!store.hasUnsavedPolicyChanges)
                }
            }

            pathListCard(
                title: "允许读取目录",
                keyHint: "macAllowedRoots",
                icon: "eye",
                tint: .blue,
                paths: $store.config.macAllowedRoots,
                emptyHint: "未配置允许读取目录"
            )

            pathListCard(
                title: "允许写入目录",
                keyHint: "macWriteRoots",
                icon: "square.and.pencil",
                tint: .green,
                paths: $store.config.macWriteRoots,
                emptyHint: "未配置允许写入目录"
            )

            pathListCard(
                title: "禁止写入目录（高危保护）",
                keyHint: "macDenyWriteRoots",
                icon: "lock.shield",
                tint: .red,
                paths: $store.config.macDenyWriteRoots,
                emptyHint: "建议至少保护 ~/.ssh、~/.zshrc 与 ~/Library/LaunchAgents"
            )

            CardContainer(padding: 14) {
                VStack(alignment: .leading, spacing: 9) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text("macOS 沙盒模式")
                            .font(.system(size: 13, weight: .semibold))
                        Text("sandbox-exec")
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(.tertiary)
                        Spacer()
                    }
                    Picker("沙盒模式", selection: $store.config.macSandboxMode) {
                        ForEach(SandboxMode.allCases) { mode in
                            Text(mode.label).tag(mode.rawValue)
                        }
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()
                    .frame(maxWidth: .infinity, alignment: .leading)

                    Text(SandboxMode(rawValue: store.config.macSandboxMode)?.hint ?? "当前使用自定义沙盒模式：\(store.config.macSandboxMode)")
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)

                    if store.config.macSandboxMode == SandboxMode.sandboxExec.rawValue {
                        Divider()
                            .padding(.vertical, 2)
                        Toggle("允许沙盒内读取钥匙串（gh / codesign 等）", isOn: $store.config.macAllowKeychainRead)
                            .font(.system(size: 12))
                    }
                }
            }

            CardContainer(padding: 14) {
                VStack(alignment: .leading, spacing: 9) {
                    Text("扩展模块与工具提示")
                        .font(.system(size: 13, weight: .semibold))
                    Toggle("启用 Blender 3D 扩展工具（mac_blender）", isOn: $store.config.macEnableBlender)
                        .font(.system(size: 12))
                    Toggle("启用扩展模型卸载工具（mac_llm）", isOn: $store.config.macEnableLlm)
                        .font(.system(size: 12))
                    Divider()
                        .padding(.vertical, 2)
                    Toggle("客户端高危确认提示（开启后 shell / 写文件 / 桌面操作将标记 destructiveHint=true）", isOn: $store.config.macStrictToolHints)
                        .font(.system(size: 12))
                    Text("默认关闭以保持零确认窗直连；保存后客户端重新拉取工具列表即刻生效（显式传入 --profile 时以启动参数为准）。")
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                }
            }
        }
    }

    private func displayPath(_ raw: String) -> String {
        let short = store.shortenHome(raw)
        return short == "~" ? "~（用户主目录）" : short
    }

    private func pathListCard(
        title: String,
        keyHint: String,
        icon: String,
        tint: Color,
        paths: Binding<[String]>,
        emptyHint: String
    ) -> some View {
        CardContainer(padding: 0) {
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 7) {
                    Image(systemName: icon)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(tint)
                    Text(title)
                        .font(.system(size: 12.5, weight: .semibold))
                    Text(keyHint)
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(.tertiary)
                    Spacer()
                    Button {
                        addToBinding(paths)
                    } label: {
                        Label("添加目录", systemImage: "plus")
                            .font(.system(size: 11.5))
                    }
                    .controlSize(.small)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 9)

                Divider()

                if paths.wrappedValue.isEmpty {
                    Text(emptyHint)
                        .font(.system(size: 11.5))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 9)
                } else {
                    ForEach(Array(paths.wrappedValue.enumerated()), id: \.offset) { idx, item in
                        HStack(spacing: 8) {
                            Image(systemName: "folder.fill")
                                .font(.system(size: 11))
                                .foregroundStyle(.secondary)
                            Text(displayPath(item))
                                .font(.system(size: 12, design: .monospaced))
                                .foregroundStyle(.primary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                            Spacer()
                            Button {
                                paths.wrappedValue.remove(at: idx)
                            } label: {
                                Image(systemName: "minus.circle")
                                    .font(.system(size: 12.5))
                                    .foregroundStyle(.secondary)
                            }
                            .buttonStyle(.plain)
                            .help("移除此路径")
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 6.5)

                        if idx < paths.wrappedValue.count - 1 {
                            Divider()
                                .padding(.leading, 34)
                        }
                    }
                }
            }
        }
    }

    private func addToBinding(_ binding: Binding<[String]>) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        panel.showsHiddenFiles = true
        panel.prompt = "选择目录"
        if panel.runModal() == .OK, let path = panel.url?.path {
            if !binding.wrappedValue.contains(path) {
                binding.wrappedValue.append(path)
            }
        }
    }
}

// MARK: - Tab 4: LLM Providers

struct LlmProvidersView: View {
    @ObservedObject var store = AppStore.shared

    private var selectedProviderId: String? {
        if let id = store.selectedLlmProviderId,
           store.llmConfig.providers.contains(where: { $0.id == id }) {
            return id
        }
        return store.llmConfig.providers.first?.id
    }

    private func providerBinding(id: String, _ keyPath: WritableKeyPath<LlmProviderEntry, String>) -> Binding<String> {
        Binding<String>(
            get: {
                guard let idx = store.llmConfig.providers.firstIndex(where: { $0.id == id }) else { return "" }
                return store.llmConfig.providers[idx][keyPath: keyPath]
            },
            set: { newValue in
                guard let idx = store.llmConfig.providers.firstIndex(where: { $0.id == id }) else { return }
                store.llmConfig.providers[idx][keyPath: keyPath] = newValue
            }
        )
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 13) {
            HStack(alignment: .center) {
                SectionHeader(
                    "扩展模型（LLM）",
                    subtitle: "为 mac_llm 配置本地 Ollama / LM Studio 或 OpenAI 兼容网关，热读取即时生效；\n密钥以 0600 保存并自动加入禁写保护。"
                )
                Spacer()
                Button("保存配置") {
                    store.saveLlmConfig()
                }
                .buttonStyle(.borderedProminent)
                .disabled(!store.hasUnsavedLlmChanges && store.llmFileExists)
            }

            CardContainer(padding: 12) {
                HStack(spacing: 8) {
                    Text("快捷添加")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(.secondary)
                    ForEach(LlmPreset.allCases) { preset in
                        Button {
                            store.addLlmPreset(preset)
                        } label: {
                            Label(preset.label, systemImage: "plus.circle")
                                .font(.system(size: 11.5))
                        }
                        .controlSize(.small)
                    }
                    Spacer()
                    Button {
                        store.revealLlmConfigFile()
                    } label: {
                        Label("在 Finder 中显示", systemImage: "folder")
                            .font(.system(size: 11.5))
                    }
                    .controlSize(.small)
                }
            }

            if store.llmConfig.providers.isEmpty {
                CardContainer(padding: 20) {
                    VStack(spacing: 8) {
                        Image(systemName: "sparkles")
                            .font(.system(size: 24))
                            .foregroundStyle(.purple.opacity(0.85))
                        Text("尚未配置任何扩展模型（可选）")
                            .font(.system(size: 13.5, weight: .semibold))
                        Text("mac_llm 用于把大文件总结、代码审查或批量提示词卸载到本地/兼容网关。点击上方 Ollama、LM Studio 或 OpenAI 兼容即可一键添加模板。")
                            .font(.system(size: 11.5))
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                            .frame(maxWidth: 460)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 12)
                }
            } else {
                let currentId = selectedProviderId
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(store.llmConfig.providers) { entry in
                            let isSelected = entry.id == currentId
                            let isDefault = entry.name == store.llmConfig.defaultProvider
                            Button {
                                if store.selectedLlmProviderId != entry.id {
                                    store.showLlmApiKey = false
                                }
                                store.selectedLlmProviderId = entry.id
                            } label: {
                                HStack(spacing: 6) {
                                    Text(entry.name.isEmpty ? "未命名" : entry.name)
                                        .font(.system(size: 12, weight: isSelected ? .semibold : .regular, design: .monospaced))
                                    if isDefault {
                                        Text("默认")
                                            .font(.system(size: 9.5, weight: .semibold))
                                            .padding(.horizontal, 5)
                                            .padding(.vertical, 1.5)
                                            .background(Capsule().fill(Color.green.opacity(0.18)))
                                            .foregroundStyle(Color.green)
                                    }
                                }
                                .padding(.horizontal, 11)
                                .padding(.vertical, 6)
                                .background(
                                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                                        .fill(isSelected ? Color.accentColor.opacity(0.14) : Color(nsColor: .controlBackgroundColor))
                                )
                                .overlay(
                                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                                        .strokeBorder(isSelected ? Color.accentColor.opacity(0.45) : Color.primary.opacity(0.1), lineWidth: 1)
                                )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.vertical, 2)
                }

                if let activeId = currentId,
                   let entry = store.llmConfig.providers.first(where: { $0.id == activeId }) {
                    providerEditor(entry: entry)
                }
            }
        }
    }

    private func providerEditor(entry: LlmProviderEntry) -> some View {
        let entryId = entry.id
        let isDefault = entry.name == store.llmConfig.defaultProvider
        let nameBinding = Binding<String>(
            get: {
                guard let idx = store.llmConfig.providers.firstIndex(where: { $0.id == entryId }) else { return "" }
                return store.llmConfig.providers[idx].name
            },
            set: { newValue in
                guard let idx = store.llmConfig.providers.firstIndex(where: { $0.id == entryId }) else { return }
                let oldName = store.llmConfig.providers[idx].name
                store.llmConfig.providers[idx].name = newValue
                if store.llmConfig.defaultProvider == oldName {
                    store.llmConfig.defaultProvider = newValue
                }
            }
        )

        return CardContainer(padding: 14) {
            VStack(alignment: .leading, spacing: 11) {
                HStack(spacing: 8) {
                    Text(entry.name.isEmpty ? "编辑 Provider" : entry.name)
                        .font(.system(size: 13.5, weight: .semibold, design: .monospaced))
                    if isDefault {
                        Text("默认 Provider")
                            .font(.system(size: 10, weight: .semibold))
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(Capsule().fill(Color.green.opacity(0.18)))
                            .foregroundStyle(Color.green)
                    }
                    Spacer()
                    if !isDefault {
                        Button("设为默认") {
                            store.setDefaultLlmProvider(name: entry.name)
                        }
                        .controlSize(.small)
                    }
                    Button("删除", role: .destructive) {
                        store.deleteLlmProvider(id: entryId)
                    }
                    .controlSize(.small)
                }

                Divider()

                HStack(spacing: 12) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Provider 名称")
                            .font(.system(size: 11.5, weight: .medium))
                        TextField("例如 ollama", text: nameBinding)
                            .textFieldStyle(.roundedBorder)
                            .font(.system(size: 12, design: .monospaced))
                    }
                    .frame(maxWidth: 210)

                    VStack(alignment: .leading, spacing: 4) {
                        Text("接口地址（baseUrl）")
                            .font(.system(size: 11.5, weight: .medium))
                        TextField("http://127.0.0.1:11434/v1", text: providerBinding(id: entryId, \.baseUrl))
                            .textFieldStyle(.roundedBorder)
                            .font(.system(size: 12, design: .monospaced))
                    }
                }

                VStack(alignment: .leading, spacing: 4) {
                    Text("API Key（本地 Ollama / LM Studio 可留空）")
                        .font(.system(size: 11.5, weight: .medium))
                    HStack(spacing: 6) {
                        Group {
                            if store.showLlmApiKey {
                                TextField("可选：填入网关 Bearer Key", text: providerBinding(id: entryId, \.apiKey))
                            } else {
                                SecureField("可选：填入网关 Bearer Key", text: providerBinding(id: entryId, \.apiKey))
                            }
                        }
                        .textFieldStyle(.roundedBorder)
                        .font(.system(size: 12, design: .monospaced))

                        Button {
                            store.showLlmApiKey.toggle()
                        } label: {
                            Image(systemName: store.showLlmApiKey ? "eye.slash" : "eye")
                                .font(.system(size: 12))
                                .foregroundStyle(.secondary)
                                .frame(width: 28, height: 22)
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .help(store.showLlmApiKey ? "隐藏 API Key" : "显示 API Key")
                    }
                }

                VStack(alignment: .leading, spacing: 4) {
                    Text("默认模型（defaultModel）")
                        .font(.system(size: 11.5, weight: .medium))
                    HStack(spacing: 8) {
                        TextField("例如 qwen2.5:14b", text: providerBinding(id: entryId, \.defaultModel))
                            .textFieldStyle(.roundedBorder)
                            .font(.system(size: 12, design: .monospaced))
                        Button {
                            store.testSelectedLlmProvider()
                        } label: {
                            HStack(spacing: 5) {
                                if store.isTestingLlm {
                                    ProgressView()
                                        .controlSize(.small)
                                } else {
                                    Image(systemName: "bolt.horizontal.circle")
                                }
                                Text("测试连接并拉取模型")
                            }
                        }
                        .disabled(store.isTestingLlm)
                    }
                }

                if let result = store.llmTestResult, result.providerId == entryId {
                    VStack(alignment: .leading, spacing: 7) {
                        HStack(spacing: 6) {
                            Image(systemName: result.ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                                .foregroundStyle(result.ok ? Color.green : Color.orange)
                            Text(result.summary)
                                .font(.system(size: 11.5))
                                .foregroundStyle(.primary)
                            Spacer()
                        }
                        if !result.modelIds.isEmpty {
                            let previewModels = Array(result.modelIds.prefix(12))
                            LazyVGrid(columns: [GridItem(.adaptive(minimum: 150), spacing: 6)], alignment: .leading, spacing: 6) {
                                ForEach(previewModels, id: \.self) { modelId in
                                    Button {
                                        if let idx = store.llmConfig.providers.firstIndex(where: { $0.id == entryId }) {
                                            store.llmConfig.providers[idx].defaultModel = modelId
                                        }
                                    } label: {
                                        Text(modelId)
                                            .font(.system(size: 11, design: .monospaced))
                                            .lineLimit(1)
                                            .truncationMode(.middle)
                                            .frame(maxWidth: .infinity, alignment: .leading)
                                            .padding(.horizontal, 8)
                                            .padding(.vertical, 4)
                                            .background(
                                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                                    .fill(entry.defaultModel == modelId ? Color.accentColor.opacity(0.18) : Color.primary.opacity(0.05))
                                            )
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                    }
                    .padding(10)
                    .background(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .fill((result.ok ? Color.green : Color.orange).opacity(0.08))
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .strokeBorder((result.ok ? Color.green : Color.orange).opacity(0.22), lineWidth: 1)
                    )
                }

                DisclosureGroup("高级路由：三档模型池与回退列表（可选）", isExpanded: $store.showLlmAdvancedRouting) {
                    VStack(alignment: .leading, spacing: 8) {
                        labeledMonoField("fast 档位（逗号分隔）", placeholder: "qwen2.5:7b, ...", text: providerBinding(id: entryId, \.fastTierText))
                        labeledMonoField("balanced 档位（逗号分隔）", placeholder: "qwen2.5:14b, ...", text: providerBinding(id: entryId, \.balancedTierText))
                        labeledMonoField("deep 档位（逗号分隔）", placeholder: "qwen2.5:32b, ...", text: providerBinding(id: entryId, \.deepTierText))
                        labeledMonoField("fallbackModels 回退列表（逗号分隔）", placeholder: "备用模型列表", text: providerBinding(id: entryId, \.fallbackModelsText))
                        labeledMonoField("apiKeyEnv 环境变量名（可选）", placeholder: "例如 OPENAI_API_KEY", text: providerBinding(id: entryId, \.apiKeyEnv))
                        Text("保存时会无损保留 timeoutMs、quotaCooldownMs、maxConcurrency、minIntervalMs 与 headers 等原有高级字段。")
                            .font(.system(size: 10.5))
                            .foregroundStyle(.tertiary)
                    }
                    .padding(.top, 8)
                }
                .font(.system(size: 12, weight: .medium))
            }
        }
    }

    private func labeledMonoField(_ title: String, placeholder: String, text: Binding<String>) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(.secondary)
            TextField(placeholder, text: text)
                .textFieldStyle(.roundedBorder)
                .font(.system(size: 11.5, design: .monospaced))
        }
    }
}

// MARK: - Tab 5: Self-Hosted Remote Gateway

struct RemoteGatewayView: View {
    @ObservedObject var store = AppStore.shared

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            SectionHeader(
                "远程网关",
                subtitle: "不经第三方服务器 —— 默认纯本地；如需异地接入，可连你自己在 VPS 上部署的私人网关。"
            )

            // Privacy Guarantee Banner + Toggle
            HStack(spacing: 12) {
                Image(systemName: "lock.shield.fill")
                    .font(.system(size: 19))
                    .foregroundStyle(store.config.localOnly ? Color.green : Color.orange)
                VStack(alignment: .leading, spacing: 2) {
                    Text(store.config.localOnly ? "远程网关已关闭（当前纯本地模式）" : "远程网关已启用")
                        .font(.system(size: 13, weight: .semibold))
                    Text(store.config.localOnly ? "所有命令、文件与截图仅在本机进程间传递，零数据外传。" : "将通过下方 HTTPS / WSS 地址连接你的私人 VPS 网关。")
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                }
                Spacer()
                Toggle("启用远程网关", isOn: Binding(
                    get: { !store.config.localOnly },
                    set: { store.config.localOnly = !$0 }
                ))
                .toggleStyle(.switch)
                .labelsHidden()
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 11)
            .background(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill((store.config.localOnly ? Color.green : Color.orange).opacity(0.08))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder((store.config.localOnly ? Color.green : Color.orange).opacity(0.22), lineWidth: 1)
            )

            // Gateway Form Card
            CardContainer(padding: 14) {
                VStack(alignment: .leading, spacing: 10) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("HTTPS 网关地址（publicUrl）")
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(store.config.localOnly ? .secondary : .primary)
                        ZStack(alignment: .leading) {
                            TextField("", text: $store.config.publicUrl)
                                .textFieldStyle(.roundedBorder)
                                .font(.system(size: 12, design: .monospaced))
                            if store.config.publicUrl.isEmpty {
                                Text(verbatim: "https://mcp.your-domain.com")
                                    .font(.system(size: 12, design: .monospaced))
                                    .foregroundStyle(Color(nsColor: .placeholderTextColor))
                                    .padding(.leading, 8)
                                    .allowsHitTesting(false)
                            }
                        }
                    }

                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            Text("通信密钥（macAgentKey，至少 43 位）")
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(store.config.localOnly ? .secondary : .primary)
                            Spacer()
                            Button("生成 48 位密钥") {
                                store.generateRandomKey()
                            }
                            .controlSize(.small)
                        }
                        HStack(spacing: 6) {
                            ZStack(alignment: .leading) {
                                Group {
                                    if store.showAgentKey {
                                        TextField("", text: $store.config.macAgentKey)
                                    } else {
                                        SecureField("", text: $store.config.macAgentKey)
                                    }
                                }
                                .textFieldStyle(.roundedBorder)
                                .font(.system(size: 12, design: .monospaced))
                                if store.config.macAgentKey.isEmpty {
                                    Text("粘贴或点击上方生成密钥")
                                        .font(.system(size: 12))
                                        .foregroundStyle(Color(nsColor: .placeholderTextColor))
                                        .padding(.leading, 8)
                                        .allowsHitTesting(false)
                                }
                            }

                            Button {
                                store.showAgentKey.toggle()
                            } label: {
                                Image(systemName: store.showAgentKey ? "eye.slash" : "eye")
                                    .foregroundStyle(.secondary)
                            }
                            .help(store.showAgentKey ? "隐藏密钥" : "显示密钥")
                        }
                    }

                    VStack(alignment: .leading, spacing: 4) {
                        Text("传输协议")
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(store.config.localOnly ? .secondary : .primary)
                        Picker("传输协议", selection: Binding(
                            get: { store.config.transport == "http" ? "http" : "websocket" },
                            set: { store.config.transport = $0 }
                        )) {
                            Text("WebSocket /agent/ws（推荐）").tag("websocket")
                            Text("HTTP 轮询回退").tag("http")
                        }
                        .pickerStyle(.segmented)
                        .labelsHidden()
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }

                    Divider()
                        .padding(.top, 2)

                    HStack {
                        Text(store.config.localOnly ? "打开上方开关即可编辑并启用远程网关" : "保存后自动重启引擎以切换连接模式")
                            .font(.system(size: 11))
                            .foregroundStyle(.secondary)
                        Spacer()
                        Button("保存配置") {
                            store.saveConfig(restartIfNeeded: true)
                        }
                        .buttonStyle(.borderedProminent)
                    }
                }
                .disabled(store.config.localOnly)
                .opacity(store.config.localOnly ? 0.65 : 1.0)
            }

            // AI One-Prompt Deploy Card
            CardContainer(padding: 14) {
                VStack(alignment: .leading, spacing: 9) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("让你的 AI 在 VPS 上部署私人网关")
                            .font(.system(size: 13, weight: .semibold))
                        Text("将以下提示词发给有服务器权限的 AI 助手，即可按协议文档自动搭好网关。")
                            .font(.system(size: 11))
                            .foregroundStyle(.secondary)
                    }

                    Text(store.remoteDeployPrompt)
                        .font(.system(size: 11))
                        .lineSpacing(2.5)
                        .foregroundStyle(.primary.opacity(0.9))
                        .padding(9)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(Color(nsColor: .textBackgroundColor))
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .strokeBorder(Color.primary.opacity(0.08), lineWidth: 1)
                        )
                        .textSelection(.enabled)

                    HStack(spacing: 10) {
                        Button {
                            store.copyToClipboard(store.remoteDeployPrompt, feedbackKey: "prompt")
                        } label: {
                            Label(store.copiedFeedbackKey == "prompt" ? "已复制提示词" : "复制部署提示词", systemImage: store.copiedFeedbackKey == "prompt" ? "checkmark" : "doc.on.doc")
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(store.copiedFeedbackKey == "prompt" ? .green : .accentColor)

                        Button {
                            store.openRemoteDocs()
                        } label: {
                            Label("查看协议文档", systemImage: "safari")
                        }
                        Spacer()
                    }
                }
            }
        }
    }
}

// MARK: - Menu Bar Popover

struct MenuBarPopoverView: View {
    @ObservedObject var store = AppStore.shared
    let onOpenMain: () -> Void

    private var dotColor: Color {
        if store.isAgentRunning {
            return store.ipcOnline ? .green : .orange
        }
        return store.agentError != nil ? .red : .secondary
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 11) {
            HStack(spacing: 10) {
                AppLogoImage(size: 28)
                VStack(alignment: .leading, spacing: 1) {
                    Text("MacCommander")
                        .font(.system(size: 13.5, weight: .semibold))
                    Text(store.config.localOnly ? "纯本地模式 · 18 工具" : "本地 + 远程模式")
                        .font(.system(size: 10.5))
                        .foregroundStyle(.secondary)
                }
                Spacer()
                StatusPill(text: store.agentStatusText, color: dotColor)
            }

            Button {
                store.copyToClipboard(store.commandString(for: store.selectedPreset), feedbackKey: "popover_cmd")
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: store.copiedFeedbackKey == "popover_cmd" ? "checkmark" : "doc.on.doc")
                    Text(store.copiedFeedbackKey == "popover_cmd" ? "已复制启动命令" : "复制本地 MCP 启动命令")
                        .font(.system(size: 12, weight: .medium))
                }
                .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.regular)
            .tint(store.copiedFeedbackKey == "popover_cmd" ? .green : .accentColor)

            VStack(spacing: 7) {
                popoverStatusRow("本地引擎 & IPC", ok: store.isAgentRunning && store.ipcOnline, okText: "在线", failText: store.didPauseByUser ? "已暂停" : "未就绪")
                popoverStatusRow("辅助功能权限", ok: store.accessibilityGranted, okText: "已授权", failText: "未授权")
                popoverStatusRow("屏幕录制权限", ok: store.screenRecordingGranted, okText: "已授权", failText: "未授权")
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 9)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(Color.primary.opacity(0.045))
            )

            Divider()

            VStack(spacing: 2) {
                popoverMenuButton("打开控制中心\u{2026}", icon: "macwindow", shortcut: "⌘,") {
                    onOpenMain()
                }
                popoverMenuButton(store.isAgentRunning ? "暂停控制" : "恢复控制", icon: store.isAgentRunning ? "pause.circle" : "play.circle") {
                    if store.isAgentRunning {
                        store.stopAgent(userInitiated: true)
                    } else {
                        store.startAgent()
                    }
                }
                popoverMenuButton("重启引擎", icon: "arrow.clockwise") {
                    store.restartAgent()
                }
                Divider()
                    .padding(.vertical, 3)
                popoverMenuButton("退出 MacCommander", icon: "power", shortcut: "⌘Q", destructive: true) {
                    store.terminateOnQuit()
                    NSApp.terminate(nil)
                }
            }
        }
        .padding(13)
        .frame(width: 292)
    }

    private func popoverStatusRow(_ title: String, ok: Bool, okText: String, failText: String) -> some View {
        HStack {
            Text(title)
                .font(.system(size: 11.5))
                .foregroundStyle(.secondary)
            Spacer()
            Text(ok ? okText : failText)
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(ok ? Color.primary : Color.orange)
            Circle()
                .fill(ok ? Color.green : Color.orange)
                .frame(width: 6.5, height: 6.5)
        }
    }

    private func popoverMenuButton(_ title: String, icon: String, shortcut: String? = nil, destructive: Bool = false, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Image(systemName: icon)
                    .font(.system(size: 12))
                    .frame(width: 16)
                    .foregroundStyle(destructive ? .red : .secondary)
                Text(title)
                    .font(.system(size: 12.5))
                    .foregroundStyle(destructive ? .red : .primary)
                Spacer()
                if let shortcut {
                    Text(shortcut)
                        .font(.system(size: 11))
                        .foregroundStyle(.tertiary)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .contentShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
        }
        .buttonStyle(.plain)
    }
}
