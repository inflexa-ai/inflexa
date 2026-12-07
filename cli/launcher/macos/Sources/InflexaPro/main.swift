import AppKit
import LauncherCore

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var window: NSWindow?
    private let titleText = NSTextField(wrappingLabelWithString: "Inflexa Pro starts.")
    private let lineText = NSTextField(labelWithString: "")
    private var session: Session?
    /// Set and read on the main thread only.
    private var quitting = false

    func applicationDidFinishLaunching(_: Notification) {
        let window = progressWindow()
        self.window = window
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)

        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let session = Session(launcher: Launcher(
            searchDirs: defaultSearchDirs(home: home),
            inheritedPath: ProcessInfo.processInfo.environment["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin",
            installer: Bundle.main.bundleURL.appendingPathComponent("Contents/Resources/install.sh").path,
            tempDir: NSTemporaryDirectory(),
            shell: loginShell(),
            appVersion: Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "",
            progress: { [weak self] status in
                DispatchQueue.main.async { self?.show(status) }
            }
        ))
        self.session = session
        session.launch { failure in
            // Session reads its Quit flag on its own queue. A Quit can come on the main thread after that read, thus
            // this block reads the flag of the main thread again: after a Quit, the window shows the stop until the
            // app ends, and no dialog of the start or of the first open shows.
            DispatchQueue.main.async {
                guard !self.quitting else { return }
                if let failure { return self.fail(failure) }
                self.window?.orderOut(nil)
            }
        }
    }

    // Hide closes only the window. The steps continue, and the app stays open with the server.
    func applicationShouldTerminateAfterLastWindowClosed(_: NSApplication) -> Bool {
        false
    }

    /// A click on the Dock icon opens a new tab. Before the first open, it shows the window again. A failed open
    /// shows its dialog, and the app stays open with the server.
    func applicationShouldHandleReopen(_: NSApplication, hasVisibleWindows _: Bool) -> Bool {
        let opens = session?.reopen { failure in
            DispatchQueue.main.async {
                if !self.quitting { showError(failure) }
            }
        } ?? false
        if !opens { window?.makeKeyAndOrderFront(nil) }
        return false
    }

    /// Quit stops the server and the containers before the app ends. A failed stop shows its dialog, then the app
    /// ends.
    func applicationShouldTerminate(_: NSApplication) -> NSApplication.TerminateReply {
        guard !quitting else { return .terminateCancel }
        quitting = true
        guard let session else { return .terminateNow }
        show(Status(title: "Stopping Inflexa Pro", line: ""))
        window?.makeKeyAndOrderFront(nil)
        session.quit { failure in
            DispatchQueue.main.async {
                self.window?.close()
                if let failure { showError(failure) }
                NSApp.reply(toApplicationShouldTerminate: true)
            }
        }
        return .terminateLater
    }

    @objc func hide(_: Any?) {
        window?.orderOut(nil)
    }

    private func show(_ status: Status) {
        titleText.stringValue = "\(status.title)…"
        lineText.stringValue = status.line
    }

    private func fail(_ failure: Failure) {
        window?.close()
        showError(failure)
        exit(1)
    }

    private func progressWindow() -> NSWindow {
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 420, height: 160),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        window.title = "Inflexa Pro"
        window.isReleasedWhenClosed = false

        lineText.font = .monospacedSystemFont(ofSize: NSFont.smallSystemFontSize, weight: .regular)
        lineText.textColor = .secondaryLabelColor
        lineText.lineBreakMode = .byTruncatingTail
        lineText.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let bar = NSProgressIndicator()
        bar.style = .bar
        bar.isIndeterminate = true
        bar.startAnimation(nil)
        let button = NSButton(title: "Hide", target: self, action: #selector(hide(_:)))
        button.keyEquivalent = "\r"

        let stack = NSStackView(views: [titleText, lineText, bar, button])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 12
        stack.edgeInsets = NSEdgeInsets(top: 20, left: 20, bottom: 20, right: 20)
        stack.setHuggingPriority(.defaultHigh, for: .vertical)
        bar.widthAnchor.constraint(equalTo: stack.widthAnchor, constant: -40).isActive = true
        lineText.widthAnchor.constraint(equalTo: stack.widthAnchor, constant: -40).isActive = true
        window.contentView = stack
        return window
    }
}

/// The login shell of the user from the user database. macOS does not give `SHELL` to an app that Finder opens.
func loginShell() -> String? {
    guard let entry = getpwuid(getuid()), let shell = entry.pointee.pw_shell else { return nil }
    let path = String(cString: shell)
    return path.isEmpty ? nil : path
}

func showError(_ failure: Failure) {
    let alert = NSAlert()
    alert.alertStyle = .critical
    alert.messageText = "Inflexa Pro: \(failure.step.rawValue)"
    alert.informativeText = failure.message
    alert.addButton(withTitle: "OK")
    NSApp.activate(ignoringOtherApps: true)
    alert.runModal()
}

func mainMenu() -> NSMenu {
    let appItem = NSMenuItem()
    appItem.submenu = NSMenu()
    appItem.submenu?.addItem(withTitle: "Quit Inflexa Pro", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    let menu = NSMenu()
    menu.addItem(appItem)
    return menu
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.mainMenu = mainMenu()
app.run()
