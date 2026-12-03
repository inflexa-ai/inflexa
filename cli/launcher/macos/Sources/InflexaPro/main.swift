import AppKit
import LauncherCore

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var window: NSWindow?

    func applicationDidFinishLaunching(_: Notification) {
        let window = progressWindow()
        self.window = window
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)

        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let launcher = Launcher(
            searchDirs: defaultSearchDirs(home: home),
            inheritedPath: ProcessInfo.processInfo.environment["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin",
            installer: Bundle.main.bundleURL.appendingPathComponent("Contents/Resources/install.sh").path,
            tempDir: NSTemporaryDirectory()
        )
        DispatchQueue.global(qos: .userInitiated).async {
            let failure = launcher.run()
            DispatchQueue.main.async {
                window.close()
                if let failure {
                    showError(failure)
                    exit(1)
                }
                exit(0)
            }
        }
    }

    // Hide closes only the window. The install and the start continue.
    func applicationShouldTerminateAfterLastWindowClosed(_: NSApplication) -> Bool {
        false
    }

    @objc func hide(_: Any?) {
        window?.orderOut(nil)
    }

    private func progressWindow() -> NSWindow {
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 420, height: 140),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        window.title = "Inflexa Pro"
        window.isReleasedWhenClosed = false

        let text = NSTextField(wrappingLabelWithString:
            "Inflexa Pro starts. The first start installs Inflexa, and it can take some minutes.")
        let bar = NSProgressIndicator()
        bar.style = .bar
        bar.isIndeterminate = true
        bar.startAnimation(nil)
        let button = NSButton(title: "Hide", target: self, action: #selector(hide(_:)))
        button.keyEquivalent = "\r"

        let stack = NSStackView(views: [text, bar, button])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 12
        stack.edgeInsets = NSEdgeInsets(top: 20, left: 20, bottom: 20, right: 20)
        stack.setHuggingPriority(.defaultHigh, for: .vertical)
        bar.widthAnchor.constraint(equalTo: stack.widthAnchor, constant: -40).isActive = true
        window.contentView = stack
        return window
    }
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
