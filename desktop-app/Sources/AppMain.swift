import AppKit
import SwiftUI

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private var openMainWindowAction: (() -> Void)?
    private var popoverWindow: NSWindow?

    func registerOpenWindow(_ action: @escaping () -> Void) {
        openMainWindowAction = action
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let store = AppStore.shared
        store.bootstrap()

        NotificationCenter.default.addObserver(
            forName: NSWindow.willCloseNotification,
            object: nil,
            queue: .main
        ) { [weak self] note in
            guard let self, let win = note.object as? NSWindow else { return }
            if win.identifier?.rawValue == "main" {
                DispatchQueue.main.async {
                    self.updateActivationPolicy()
                }
            }
        }

        if store.isPreviewPopoverMode {
            showPreviewPopoverWindow()
        } else {
            NSApp.setActivationPolicy(.regular)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                NSApp.activate(ignoringOtherApps: true)
            }
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag {
            openMainWindowAction?()
        }
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        AppStore.shared.terminateOnQuit()
    }

    func updateActivationPolicy() {
        let hasMainVisible = NSApp.windows.contains { win in
            win.isVisible && (win.identifier?.rawValue == "main" || win.title == "MacCommander")
        }
        NSApp.setActivationPolicy(hasMainVisible ? .regular : .accessory)
    }

    private func showPreviewPopoverWindow() {
        let view = MenuBarPopoverView(onOpenMain: { [weak self] in
            self?.openMainWindowAction?()
        })
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(Color(nsColor: .windowBackgroundColor))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(Color.primary.opacity(0.16), lineWidth: 1)
        )
        let host = NSHostingController(rootView: view)
        let win = NSWindow(contentViewController: host)
        win.title = "MacCommander Menu"
        win.styleMask = [.borderless]
        win.isOpaque = false
        win.backgroundColor = .clear
        win.hasShadow = true
        win.isMovableByWindowBackground = true
        win.setContentSize(host.view.fittingSize)
        win.center()
        win.makeKeyAndOrderFront(nil)
        popoverWindow = win
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
    }
}

struct MenuBarLabelView: View {
    let running: Bool

    var body: some View {
        if let icon = loadMenuBarIcon(dimmed: !running) {
            Image(nsImage: icon)
        } else {
            Image(systemName: running ? "command" : "command.circle")
        }
    }

    private func loadMenuBarIcon(dimmed: Bool) -> NSImage? {
        var base = Bundle.main.image(forResource: NSImage.Name("MenuBarIcon"))
        if base == nil, let url = Bundle.main.resourceURL?.appendingPathComponent("MenuBarIcon@2x.png") {
            base = NSImage(contentsOf: url)
        }
        guard let src = base else { return nil }
        let targetSize = NSSize(width: 18, height: 18)
        let out = NSImage(size: targetSize)
        out.lockFocus()
        src.draw(in: NSRect(origin: .zero, size: targetSize), from: .zero, operation: .sourceOver, fraction: dimmed ? 0.45 : 1.0)
        out.unlockFocus()
        out.isTemplate = false
        return out
    }
}

struct MacCommanderApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @ObservedObject private var store = AppStore.shared
    @Environment(\.openWindow) private var openWindow

    var body: some Scene {
        Window("MacCommander", id: "main") {
            MainWindowView()
                .onAppear {
                    delegate.registerOpenWindow {
                        openWindow(id: "main")
                    }
                    if store.isPreviewPopoverMode {
                        DispatchQueue.main.async {
                            for win in NSApp.windows where win.title == "MacCommander" && win.identifier?.rawValue == "main" {
                                win.orderOut(nil)
                            }
                        }
                    } else {
                        NSApp.setActivationPolicy(.regular)
                        NSApp.activate(ignoringOtherApps: true)
                    }
                }
        }
        .defaultSize(width: 840, height: 600)
        .windowResizability(.contentMinSize)

        MenuBarExtra {
            MenuBarPopoverView {
                NSApp.setActivationPolicy(.regular)
                openWindow(id: "main")
                NSApp.activate(ignoringOtherApps: true)
            }
        } label: {
            MenuBarLabelView(running: store.isAgentRunning)
        }
        .menuBarExtraStyle(.window)
    }
}
