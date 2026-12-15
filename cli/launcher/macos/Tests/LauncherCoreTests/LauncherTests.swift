import Foundation
import Testing
@testable import LauncherCore

/// A temp tree for one test: the search folders, a folder of the inherited PATH, the records of
/// the fakes, the temp folder of the log, and the path of install.sh. The tree goes at deinit.
final class Sandbox: Sendable {
    let root: String
    let searchDirs: [String]
    let macPath: String
    let records: String
    let stash: String
    let tempDir: String
    let installer: String
    let shell: String

    init() throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("inflexa-pro-launcher-\(UUID().uuidString)").path
        self.root = root
        searchDirs = ["local-bin", "homebrew-bin", "usr-local-bin"].map { "\(root)/\($0)" }
        macPath = "\(root)/mac-path"
        records = "\(root)/records"
        stash = "\(root)/stash"
        tempDir = "\(root)/tmp"
        installer = "\(root)/install.sh"
        shell = "\(root)/login-shell"
        for dir in searchDirs + [macPath, records, stash, tempDir] {
            try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        }
    }

    deinit {
        try? FileManager.default.removeItem(atPath: root)
    }

    /// The app version "1.0" is the one of the source Info.plist. It is not SemVer, thus the start runs no
    /// `inflexa --version`.
    func launcher(
        inheritedPath: String = "/usr/bin:/bin",
        tempDir: String? = nil,
        shell: String? = nil,
        appVersion: String = "1.0",
        progress: @escaping @Sendable (Status) -> Void = { _ in },
        limits: Limits = Sandbox.limits
    ) -> Launcher {
        Launcher(
            searchDirs: searchDirs,
            inheritedPath: inheritedPath,
            installer: installer,
            tempDir: tempDir ?? self.tempDir,
            shell: shell,
            appVersion: appVersion,
            progress: progress,
            limits: limits
        )
    }

    /// Limits far above the time of a fake child under load, thus only a test that sets a short limit sees a
    /// timeout.
    static let limits = Limits(loginShell: 60, version: 60, upgrade: 60, stop: 60, open: 60, grace: 2)

    func write(_ path: String, _ text: String) throws {
        try FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
        try Data(text.utf8).write(to: URL(fileURLWithPath: path))
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: path)
    }

    func link(_ path: String, to target: String) throws {
        try FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
        try FileManager.default.createSymbolicLink(atPath: path, withDestinationPath: target)
    }

    /// A fake inflexa: it appends its path, its argv, and its INFLEXA_NO_UPDATE_NOTIFIER to the records of the
    /// calls, and records its PATH. `--version` prints `version` and exits 0, and `upgrade` exits 0. `commands`
    /// replaces the body of an argv (`"$*"`). Each other argv writes `output` and exits `status`.
    func fakeInflexa(
        at path: String,
        output: String = "",
        status: Int32 = 0,
        version: String = "0.28.0\n",
        commands: [String: String] = [:]
    ) throws {
        let bodies = ["--version": "printf '%s' \(quote(version))\nexit 0", "upgrade": "exit 0"]
            .merging(commands) { _, given in given }
        let cases = bodies.map { argv, body in "\(quote(argv)))\n\(body)\n;;" }.joined(separator: "\n")
        try write(path, """
        #!/bin/bash
        printf '%s\\n' "$0" >>\(quote("\(records)/inflexa.path"))
        printf '%s\\n' "$*" >>\(quote("\(records)/inflexa.calls"))
        printf '%s\\n' "${INFLEXA_NO_UPDATE_NOTIFIER-unset}" >>\(quote("\(records)/inflexa.notifier"))
        printf 'inflexa %s\\n' "$*" >>\(quote("\(records)/events"))
        printf '%s' "$PATH" >\(quote("\(records)/inflexa.env-path"))
        case "$*" in
        \(cases)
        esac
        printf '%s' \(quote(output))
        exit \(status)

        """)
    }

    /// The argv of each call of a fake inflexa, in order, or nil when no fake inflexa ran.
    func calls() -> [String]? {
        lines("inflexa.calls")
    }

    func lines(_ name: String) -> [String]? {
        recorded(name).map { $0.split(separator: "\n", omittingEmptySubsequences: false).dropLast().map(String.init) }
    }

    /// A fake command that records that it ran.
    func fakeCommand(at path: String) throws {
        try write(path, "#!/bin/bash\ntouch \(quote("\(records)/\((path as NSString).lastPathComponent).ran"))\n")
    }

    /// A fake tool, for example brew or npm: it records its path, its argv, and its INFLEXA_NO_UPDATE_NOTIFIER into
    /// `<name>.path`, `<name>.calls`, and `<name>.notifier`, and `<name> <argv>` into the events. Then it runs the body.
    func fakeTool(_ name: String, at path: String, _ body: String = "exit 0") throws {
        try write(path, """
        #!/bin/bash
        printf '%s\\n' "$0" >>\(quote("\(records)/\(name).path"))
        printf '%s\\n' "$*" >>\(quote("\(records)/\(name).calls"))
        printf '%s\\n' "${INFLEXA_NO_UPDATE_NOTIFIER-unset}" >>\(quote("\(records)/\(name).notifier"))
        printf '\(name) %s\\n' "$*" >>\(quote("\(records)/events"))
        \(body)

        """)
    }

    /// A fake install.sh: it records that it ran, its PATH, and its INFLEXA_NO_UPDATE_NOTIFIER, runs the body,
    /// and exits.
    func fakeInstaller(_ body: String) throws {
        try write(installer, """
        #!/bin/bash
        touch \(quote("\(records)/installer.ran"))
        printf '%s' "$PATH" >\(quote("\(records)/installer.env-path"))
        printf '%s' "${INFLEXA_NO_UPDATE_NOTIFIER-unset}" >\(quote("\(records)/installer.notifier"))
        \(body)

        """)
    }

    /// A fake login shell for `-l -c <command>`: it records its argv, runs `before` as a profile script does, then
    /// runs the command with `loginPath` as its PATH. The command runs in a subshell of the profile, thus it keeps the
    /// options that the profile sets, as in a login shell. Then it runs `after`, and exits with the status of the
    /// command.
    func fakeShell(loginPath: String, before: String = "", after: String = "") throws {
        try write(shell, """
        #!/bin/bash
        printf '%s\\n' "$@" >\(quote("\(records)/shell.argv"))
        printf '%s' "${INFLEXA_NO_UPDATE_NOTIFIER-unset}" >\(quote("\(records)/shell.notifier"))
        \(before)
        export PATH=\(quote(loginPath))
        (eval "$3")
        status=$?
        \(after)
        exit $status

        """)
    }

    /// A global npm prefix: the package file in `lib/node_modules`, and the relative link in `bin` that npm makes.
    func npmPrefix(version: String) throws -> String {
        let prefix = "\(root)/npm-global"
        try fakeInflexa(at: "\(prefix)/lib/node_modules/@inflexa-ai/inflexa/bin/inflexa.js", version: version)
        try link("\(prefix)/bin/inflexa", to: "../lib/node_modules/@inflexa-ai/inflexa/bin/inflexa.js")
        return prefix
    }

    func recorded(_ name: String) -> String? {
        try? String(contentsOfFile: "\(records)/\(name)", encoding: .utf8)
    }

    func tempFiles() throws -> [String] {
        try FileManager.default.contentsOfDirectory(atPath: tempDir)
    }

    func quote(_ text: String) -> String {
        "'\(text.replacingOccurrences(of: "'", with: "'\\''"))'"
    }
}

extension Launcher {
    /// The start and the open, without the stop of `Session` after a failed open: `inflexa gui` only after a start
    /// that succeeded. `SessionTests` cover the stop and the dialog of a failed upgrade.
    func launch() -> Failure? {
        switch start() {
        case let .success(started): return open(started.inflexa)
        case let .failure(failure): return failure
        }
    }
}

/// Collects the statuses that `progress` gets, from the thread of the call.
final class StatusLog: @unchecked Sendable {
    // The lock guards `items`, thus the class is safe to share across threads.
    private let lock = NSLock()
    private var items: [Status] = []

    func append(_ status: Status) {
        lock.lock()
        items.append(status)
        lock.unlock()
    }

    var statuses: [Status] {
        lock.lock()
        defer { lock.unlock() }
        return items
    }
}

@Suite("macos-launcher: the app finds inflexa without the PATH of the shell")
struct FindTests {
    @Test("the production search folders are ~/.local/bin, /opt/homebrew/bin, /usr/local/bin, in that order")
    func productionSearchDirs() {
        #expect(defaultSearchDirs(home: "/Users/someone") == ["/Users/someone/.local/bin", "/opt/homebrew/bin", "/usr/local/bin"])
    }

    @Test("scenario: inflexa is in ~/.local/bin but not in the PATH — the app runs that inflexa gui and no installer")
    func firstDirNotInPath() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa")
        try box.fakeInstaller("")

        let failure = box.launcher().launch()

        #expect(failure == nil)
        #expect(box.recorded("inflexa.path") == "\(box.searchDirs[0])/inflexa\n")
        #expect(box.calls() == ["gui"])
        #expect(box.recorded("installer.ran") == nil)
    }

    @Test("scenario: the first folder wins — ~/.local/bin before /opt/homebrew/bin, when the login PATH has no inflexa")
    func firstFolderWins() throws {
        let box = try Sandbox()
        try box.fakeShell(loginPath: "\(box.root)/login-bin")
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa")
        try box.fakeInflexa(at: "\(box.searchDirs[1])/inflexa")

        #expect(box.launcher(shell: box.shell).launch() == nil)
        #expect(box.recorded("inflexa.path") == "\(box.searchDirs[0])/inflexa\n")
    }

    @Test("the search folders come before the PATH of macOS, and inflexa gui inherits that PATH")
    func searchDirsBeforeInheritedPath() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[2])/inflexa")
        try box.fakeInflexa(at: "\(box.macPath)/inflexa")
        let inherited = "\(box.macPath):/usr/bin:/bin"

        #expect(box.launcher(inheritedPath: inherited).launch() == nil)
        #expect(box.recorded("inflexa.path") == "\(box.searchDirs[2])/inflexa\n")
        #expect(box.recorded("inflexa.env-path") == (box.searchDirs + [inherited]).joined(separator: ":"))
    }

    @Test("an inflexa only in the PATH of macOS runs with no install")
    func onlyInInheritedPath() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.macPath)/inflexa")
        try box.fakeInstaller("")

        #expect(box.launcher(inheritedPath: "\(box.macPath):/usr/bin:/bin").launch() == nil)
        #expect(box.recorded("inflexa.path") == "\(box.macPath)/inflexa\n")
        #expect(box.recorded("installer.ran") == nil)
    }

    @Test("an empty inherited PATH adds no empty folder to the PATH of a child")
    func emptyInheritedPath() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa")

        #expect(box.launcher(inheritedPath: "").launch() == nil)
        #expect(box.recorded("inflexa.env-path") == box.searchDirs.joined(separator: ":"))
    }

    @Test("the search skips a folder named inflexa and an inflexa that is not executable")
    func skipsDirectoryAndNonExecutable() throws {
        let box = try Sandbox()
        try FileManager.default.createDirectory(atPath: "\(box.searchDirs[0])/inflexa", withIntermediateDirectories: false)
        try box.write("\(box.searchDirs[1])/inflexa", "#!/bin/bash\n")
        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: "\(box.searchDirs[1])/inflexa")
        try box.write("\(box.searchDirs[2])/inflexa", "#!/bin/bash\n")

        #expect(findExecutable("inflexa", path: box.searchDirs.joined(separator: ":")) == "\(box.searchDirs[2])/inflexa")
        #expect(findExecutable("inflexa", path: box.searchDirs[0]) == nil)
    }
}

@Suite("macos-launcher: the app installs a missing inflexa")
struct InstallTests {
    @Test("scenario: first open on a Mac without inflexa — install, then gui with the inflexa in ~/.local/bin")
    func firstOpen() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.stash)/inflexa")
        try box.fakeInstaller("cp \(box.quote("\(box.stash)/inflexa")) \(box.quote("\(box.searchDirs[0])/inflexa"))\necho installed")

        let failure = box.launcher().launch()

        #expect(failure == nil)
        #expect(box.recorded("installer.ran") == "")
        #expect(box.recorded("installer.env-path") == (box.searchDirs + ["/usr/bin:/bin"]).joined(separator: ":"))
        #expect(box.recorded("inflexa.path") == "\(box.searchDirs[0])/inflexa\n")
        #expect(box.calls() == ["gui"])
        #expect(try box.tempFiles() == [])
    }
}

@Suite("macos-launcher: a failed step shows its error output")
struct FailureTests {
    @Test("the temporary file that holds the output of a step has mode 0600")
    func logMode() throws {
        let box = try Sandbox()
        try box.write("\(box.searchDirs[0])/inflexa", "#!/bin/bash\nstat -f %Lp \(box.quote(box.tempDir))/inflexa-pro.* >\(box.quote("\(box.records)/log.mode"))\n")

        #expect(box.launcher().launch() == nil)
        #expect(box.recorded("log.mode") == "600\n")
    }

    @Test("success — the start and the open give no failure and remove the temporary file")
    func successRemovesLog() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", output: "opened\n")

        #expect(box.launcher().launch() == nil)
        #expect(try box.tempFiles() == [])
    }

    @Test("scenario: the app cannot make a temporary file — dialog 'Start' with no output, and no search")
    func noTempFile() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa")
        try box.fakeInstaller("")

        let failure = box.launcher(tempDir: "\(box.root)/missing").launch()

        #expect(failure == Failure(step: .start, message: "The app cannot make a temporary file."))
        #expect(box.calls() == nil)
        #expect(box.recorded("installer.ran") == nil)
    }

    @Test("scenario: the install fails — dialog 'Install' with the output of install.sh, no gui")
    func installFails() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.stash)/inflexa")
        try box.fakeInstaller("""
        cp \(box.quote("\(box.stash)/inflexa")) \(box.quote("\(box.searchDirs[0])/inflexa"))
        echo "curl: (6) Could not resolve host" >&2
        exit 3
        """)

        let failure = box.launcher().launch()

        #expect(failure == Failure(step: .install, message: "The install of Inflexa failed:\n\ncurl: (6) Could not resolve host"))
        #expect(box.calls() == nil)
        #expect(try box.tempFiles() == [])
    }

    @Test("install.sh that hangs past the upgrade limit — dialog 'Install' with its output, and no gui")
    func installHangs() throws {
        try untilHangReached(from: 0.2) { limit in
            let box = try Sandbox()
            let printed = "\(box.records)/install.printed"
            try box.fakeInstaller("echo 'Downloading inflexa'\ntouch \(box.quote(printed))\nexec sleep 60")
            let limits = Limits(loginShell: 60, version: 60, upgrade: limit, stop: 60, open: 60, grace: sigtermGrace)

            let begin = Date()
            let failure = try #require(box.launcher(limits: limits).launch())
            let elapsed = Date().timeIntervalSince(begin)

            #expect(failure.step == .install)
            #expect(failure.message.hasPrefix("The install of Inflexa failed:"))
            #expect(box.calls() == nil)
            #expect(elapsed >= limits.upgrade)
            #expect(elapsed < 30)
            #expect(try box.tempFiles() == [])
            guard FileManager.default.fileExists(atPath: printed) else { return false }
            #expect(failure == Failure(step: .install, message: "The install of Inflexa failed:\n\nDownloading inflexa"))
            return true
        }
    }

    @Test("the install fails with no output — the dialog shows only the message")
    func installFailsSilently() throws {
        let box = try Sandbox()
        try box.fakeInstaller("exit 1")

        #expect(box.launcher().launch() == Failure(step: .install, message: "The install of Inflexa failed:"))
    }

    @Test("the install dialog shows the last 20 lines of a longer output")
    func installLast20Lines() throws {
        let box = try Sandbox()
        try box.fakeInstaller("for ((n = 1; n <= 25; n++)); do echo \"line $n\"; done\nexit 1")

        let last20 = (6 ... 25).map { "line \($0)" }.joined(separator: "\n")
        #expect(box.launcher().launch() == Failure(step: .install, message: "The install of Inflexa failed:\n\n\(last20)"))
    }

    @Test("scenario: the install succeeds but no inflexa is found — the dialog names the folders")
    func installNoInflexa() throws {
        let box = try Sandbox()
        try box.fakeInstaller("echo \"installed to /somewhere/else\"")

        let failure = box.launcher().launch()

        let dirs = box.searchDirs.joined(separator: ":")
        #expect(failure == Failure(step: .install, message: "The install ended, but Inflexa is not in \(dirs).\n\ninstalled to /somewhere/else"))
        #expect(box.calls() == nil)
    }

    @Test("the install succeeds with no output and no inflexa — the dialog shows only the message")
    func installNoInflexaNoOutput() throws {
        let box = try Sandbox()
        try box.fakeInstaller("")

        let dirs = box.searchDirs.joined(separator: ":")
        #expect(box.launcher().launch() == Failure(step: .install, message: "The install ended, but Inflexa is not in \(dirs)."))
    }

    @Test("the bundled install.sh is missing — dialog 'Install' with the error of bash")
    func installerMissing() throws {
        let box = try Sandbox()

        let failure = try #require(box.launcher().launch())

        #expect(failure.step == .install)
        #expect(failure.message.hasPrefix("The install of Inflexa failed:\n\n"))
        #expect(failure.message.contains("No such file or directory"))
    }

    @Test("scenario: inflexa gui fails — dialog 'Open' with the output of inflexa gui")
    func guiFails() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", output: "Error: no container runtime (docker or podman)\n", status: 2)

        let failure = box.launcher().launch()

        #expect(failure == Failure(step: .open, message: "Inflexa could not open Inflexa Pro:\n\nError: no container runtime (docker or podman)"))
        #expect(box.calls() == ["gui"])
        #expect(try box.tempFiles() == [])
    }

    @Test("the install succeeds with output, then inflexa gui fails — the dialog shows only the output of inflexa gui")
    func installOutputThenGuiFails() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.stash)/inflexa", output: "gui broke\n", status: 1)
        try box.fakeInstaller("""
        for ((n = 1; n <= 10; n++)); do echo "install step $n of 10: some progress text"; done
        cp \(box.quote("\(box.stash)/inflexa")) \(box.quote("\(box.searchDirs[0])/inflexa"))
        """)

        let failure = box.launcher().launch()

        #expect(box.recorded("installer.ran") == "")
        #expect(box.calls() == ["gui"])
        #expect(failure == Failure(step: .open, message: "Inflexa could not open Inflexa Pro:\n\ngui broke"))
        #expect(try box.tempFiles() == [])
    }

    @Test("inflexa cannot start — dialog 'Open' with the error of the start")
    func guiCannotStart() throws {
        let box = try Sandbox()
        // Executable, but neither Mach-O nor a script, so that the kernel refuses to start it.
        try box.write("\(box.searchDirs[0])/inflexa", "\u{0}\u{1}\u{2}\u{3}")

        let failure = try #require(box.launcher().launch())

        #expect(failure == Failure(step: .open, message: "Inflexa could not open Inflexa Pro:\n\n\(box.searchDirs[0])/inflexa: Exec format error"))
        #expect(try box.tempFiles() == [])
    }

    @Test("scenario: the output is very long — the dialog shows the message of the step and the last 4 KiB of the output")
    func veryLongOutput() throws {
        let box = try Sandbox()
        try box.write("\(box.searchDirs[0])/inflexa", """
        #!/bin/bash
        head -c 2097152 /dev/zero | tr '\\0' x
        printf '\\nlast line\\n'
        exit 1

        """)

        let failure = box.launcher().launch()

        // The last 4096 bytes are 4085 x and "\nlast line\n", and the dialog drops the final newline.
        #expect(failure == Failure(step: .open, message: "Inflexa could not open Inflexa Pro:\n\n\(String(repeating: "x", count: 4085))\nlast line"))
    }

    @Test("scenario: the output holds bytes that are not UTF-8 — the dialog shows the output without those bytes")
    func invalidUTF8ThroughRun() throws {
        let box = try Sandbox()
        try box.write("\(box.searchDirs[0])/inflexa", "#!/bin/bash\nprintf 'valid line one\\n\\377\\376valid line two \u{2014} end\\n'\nexit 1\n")

        let failure = box.launcher().launch()

        #expect(failure == Failure(step: .open, message: "Inflexa could not open Inflexa Pro:\n\nvalid line one\nvalid line two \u{2014} end"))
    }

    @Test("scenario: the output holds quotes — output with \" and AppleScript text reaches the message unchanged")
    func quotesUnchanged() throws {
        let box = try Sandbox()
        let hostile = "say \"boom\" & quit\n\" & (do shell script \"touch /tmp/x\") & \"\nend run 'single' $HOME `id`"
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", output: hostile, status: 1)

        let failure = box.launcher().launch()

        #expect(failure == Failure(step: .open, message: "Inflexa could not open Inflexa Pro:\n\n\(hostile)"))
    }
}

@Suite("macos-launcher: logTail")
struct LogTailTests {
    @Test("empty output gives an empty text")
    func empty() {
        #expect(logTail(Data()) == "")
        #expect(logTail(Data("\n\n".utf8)) == "")
    }

    @Test("the final newlines go, and the inner newlines stay")
    func trailingNewlines() {
        #expect(logTail(Data("a\n\nb\n\n\n".utf8)) == "a\n\nb")
    }

    @Test("20 lines stay whole, and 21 lines lose the first")
    func lineLimit() {
        let twenty = (1 ... 20).map { "l\($0)" }.joined(separator: "\n")
        #expect(logTail(Data("\(twenty)\n".utf8)) == twenty)
        let twentyOne = (0 ... 20).map { "l\($0)" }.joined(separator: "\n")
        #expect(logTail(Data(twentyOne.utf8)) == twenty)
    }

    @Test("4096 bytes stay whole, and 4097 bytes lose the first")
    func byteLimit() {
        let full = String(repeating: "y", count: logTailBytes)
        #expect(logTail(Data(full.utf8)) == full)
        #expect(logTail(Data(("z" + full).utf8)) == full)
    }

    @Test("scenario: the output holds bytes that are not UTF-8 — the decoder drops them")
    func invalidUTF8() {
        var data = Data("valid line one\n".utf8)
        data.append(contentsOf: [0xFF, 0xFE])
        data.append(Data("valid line two \u{2014} end\n".utf8))

        #expect(logTail(data) == "valid line one\nvalid line two \u{2014} end")
    }

    @Test("a byte cut that divides a character drops that character")
    func cutCharacter() {
        let dash = Array("\u{2014}".utf8)
        var data = Data(dash)
        data.append(Data(String(repeating: "a", count: logTailBytes - 1).utf8))

        #expect(logTail(data) == String(repeating: "a", count: logTailBytes - 1))
    }
}

/// The output of a clack spinner when stdout is not a TTY: the guide bar, a first frame, then
/// each next frame and the stop line after ESC [ 1 G (column 1) and ESC [ J (erase down).
let spinnerOutput = "\u{1B}[90m│\u{1B}[39m\n"
    + "\u{1B}[35m◒\u{1B}[39m  Reading the newest release"
    + "\u{1B}[1G\u{1B}[J\u{1B}[35m◐\u{1B}[39m  Reading the newest release."
    + "\u{1B}[1G\u{1B}[J\u{1B}[35m◓\u{1B}[39m  Reading the newest release.."
    + "\u{1B}[1G\u{1B}[J\u{1B}[35m◑\u{1B}[39m  Reading the newest release..."
    + "\u{1B}[1G\u{1B}[J\u{1B}[32m◇\u{1B}[39m  Read the newest release\n"

@Suite("macos-launcher: logTail removes terminal escape sequences")
struct EscapeTests {
    @Test("scenario: the output holds escape sequences — CSI color codes go")
    func colors() {
        #expect(logTail(Data("\u{1B}[31mred\u{1B}[0m and \u{1B}[1;38;5;208mbold\u{1B}[m".utf8)) == "red and bold")
    }

    @Test("scenario: the output holds escape sequences — cursor codes go")
    func cursor() {
        #expect(logTail(Data("\u{1B}[?25lhidden\u{1B}[?25h".utf8)) == "hidden")
        #expect(logTail(Data("one\u{1B}[1G\u{1B}[Jtwo".utf8)) == "two")
        #expect(logTail(Data("keep\none\u{1B}[1G\u{1B}[Jtwo".utf8)) == "keep\ntwo")
    }

    @Test("a clack spinner — only the stop line of the frames stays")
    func spinner() {
        #expect(logTail(Data(spinnerOutput.utf8)) == "│\n◇  Read the newest release")
    }

    @Test("a bare CR redraws the line, as a terminal shows it")
    func carriageReturnRedraw() {
        #expect(logTail(Data("50%\r100%\n".utf8)) == "100%")
        #expect(logTail(Data("start\n10%\r50%\r100%\ndone\n".utf8)) == "start\n100%\ndone")
    }

    @Test("a CR or ESC [ G only moves to column 1 — the line stays until text or an erase follows")
    func columnOneMove() {
        #expect(logTail(Data("line\r\r\n".utf8)) == "line")
        #expect(logTail(Data("100%\r\u{1B}[?25h".utf8)) == "100%")
        #expect(logTail(Data("done\u{1B}[1G".utf8)) == "done")
        #expect(logTail(Data("a\ndone\u{1B}[1G\nb".utf8)) == "a\ndone\nb")
    }

    @Test("a CR, then a color code and text, replaces the line")
    func carriageReturnColorText() {
        #expect(logTail(Data("a\n50%\r\u{1B}[32m100%\u{1B}[39m\n".utf8)) == "a\n100%")
    }

    @Test("a CR, then ESC [ K or ESC [ J, clears the line before the text")
    func carriageReturnErase() {
        #expect(logTail(Data("a\nlonger line\r\u{1B}[Kshort".utf8)) == "a\nshort")
        #expect(logTail(Data("a\nlonger line\r\u{1B}[K".utf8)) == "a")
        #expect(logTail(Data("a\nlonger line\u{1B}[1G\u{1B}[J".utf8)) == "a")
    }

    @Test("ESC [ K in the middle of a line does not clear it")
    func eraseNotAtColumnOne() {
        #expect(logTail(Data("keep\u{1B}[Kthis".utf8)) == "keepthis")
    }

    @Test("a CR at the very end keeps the text of its line")
    func carriageReturnAtEnd() {
        #expect(logTail(Data("100%\r".utf8)) == "100%")
        #expect(logTail(Data("a\n100%\r".utf8)) == "a\n100%")
    }

    @Test("an ESC and one character that is not [ go together")
    func loneEscape() {
        #expect(logTail(Data("a\u{1B}7b\u{1B}8c\u{1B}=d".utf8)) == "abcd")
    }

    @Test("a lone ESC before a control character keeps that character")
    func escBeforeControl() {
        #expect(logTail(Data("a\u{1B}\nb".utf8)) == "a\nb")
        #expect(logTail(Data("a\u{1B}\tb".utf8)) == "a\tb")
        #expect(logTail(Data("a\u{1B}\u{1F}b".utf8)) == "a\u{1F}b")
        #expect(logTail(Data("a\u{1B} b".utf8)) == "ab")
    }

    @Test("an escape after the last newline leaves no final newline")
    func escapeAfterLastNewline() {
        #expect(logTail(Data("line\n\u{1B}[?25h".utf8)) == "line")
        #expect(logTail(Data("a\n\u{1B}[?25h\n\u{1B}[0m\n".utf8)) == "a")
        #expect(logTail(Data("\u{1B}[?25l\n\u{1B}[?25h\n".utf8)) == "")
    }

    @Test("the 20 lines count after the escapes go — a final line of escapes costs no line")
    func lineLimitAfterEscapes() {
        let twenty = (1 ... 20).map { "l\($0)" }.joined(separator: "\n")
        #expect(logTail(Data("\(twenty)\n\u{1B}[?25h\n".utf8)) == twenty)
        let twentyOne = (0 ... 20).map { "\u{1B}[90ml\($0)\u{1B}[39m" }.joined(separator: "\n")
        #expect(logTail(Data(twentyOne.utf8)) == twenty)
    }

    @Test("CRLF output splits into lines without the CR — the final newline goes, and 21 lines lose the first")
    func crlfLines() {
        #expect(logTail(Data("a\r\nb\r\n".utf8)) == "a\nb")
        let twenty = (1 ... 20).map { "l\($0)" }.joined(separator: "\n")
        let twentyOne = (0 ... 20).map { "l\($0)\r\n" }.joined()
        #expect(logTail(Data(twentyOne.utf8)) == twenty)
    }

    @Test("CRLF output with final empty lines — the empty lines go")
    func crlfFinalEmptyLines() {
        #expect(logTail(Data("a\r\n\r\n\r\n".utf8)) == "a")
    }

    @Test("an ESC at the end, and a CSI with no final byte, go")
    func truncatedEscape() {
        #expect(logTail(Data("text\u{1B}".utf8)) == "text")
        #expect(logTail(Data("text\u{1B}[".utf8)) == "text")
        #expect(logTail(Data("text\u{1B}[12;3".utf8)) == "text")
    }

    @Test("text without escapes stays unchanged, brackets too")
    func noEscapes() {
        let text = "plain [text] with [31m brackets \u{2014} and ~ @ ^"
        #expect(logTail(Data(text.utf8)) == text)
    }
}

/// The path with each symbolic link resolved, as `installChannel` sees it. The temporary folder of macOS is
/// under `/var`, a link to `/private/var`.
func resolved(_ path: String) -> String {
    realpath(path, nil).map { pointer in
        defer { free(pointer) }
        return String(cString: pointer)
    } ?? path
}

/// Runs `attempt` with a limit that doubles from `first`, until an attempt returns true: its fake child recorded that
/// it reached its hang. The limit counts from the spawn, and under load bash can need more than a short limit to
/// start, thus the app can end the child before its first line. Only the record of the fake shows that the hang,
/// and not the start, used the limit. A fast machine stops at the first attempt. From 0.2 s, the cap of 8 attempts
/// ends at a limit of 25.6 s, the last limit that the `elapsed < 30` checks of the callers permit.
func untilHangReached(from first: Double, _ attempt: (Double) throws -> Bool) rethrows {
    var limit = first
    for _ in 0..<8 {
        if try attempt(limit) { return }
        limit *= 2
    }
    Issue.record("the fake child did not reach its hang before the limit, from \(first) s to \(limit / 2) s")
}

/// The grace of a test that proves the SIGTERM. After the limit the app waits up to the grace for the exit of the child,
/// and the fake child sleeps 60 s with no trap. Thus the `elapsed < 30` check passes only when the SIGTERM ends it.
let sigtermGrace: Double = 60

/// Expects that no process has `pid`: `kill(pid, 0)` fails with ESRCH. A child that ended and that no one reaped is a
/// zombie, and `kill` on it succeeds, thus the check also proves the reap. A failed check sends no signal: after a reap
/// that the test did not see, the pid can belong to a different process of the user. A fake child that a failed check
/// leaves ends by itself, or gets SIGHUP when the test process ends and the process group of the child is orphaned.
func expectGone(_ pid: pid_t, sourceLocation: SourceLocation = #_sourceLocation) {
    #expect(kill(pid, 0) == -1 && errno == ESRCH, "pid \(pid) still exists after the app returned", sourceLocation: sourceLocation)
}

/// Runs `body` on a thread of its own and gives its result, or nil when `body` does not return within `seconds`. Thus a
/// call that hangs fails the test and does not stop the run. The thread of a call that hangs stays blocked until the
/// test process ends.
func bounded<T: Sendable>(_ seconds: Double, _ body: @escaping @Sendable () -> T) -> T? {
    let received = Received<T>()
    Thread { received.append(body()) }.start()
    return received.next(within: seconds) ? received.values.first : nil
}

@Suite("macos-launcher: the app reads the PATH of the login shell")
struct LoginPathTests {
    @Test("scenario: inflexa is in a Homebrew prefix that is not standard — the app runs ~/homebrew/bin/inflexa gui and no installer")
    func nonStandardHomebrewPrefix() throws {
        let box = try Sandbox()
        let loginPath = "\(box.root)/homebrew/bin:/usr/bin:/bin"
        try box.fakeShell(loginPath: loginPath)
        try box.fakeInflexa(at: "\(box.root)/homebrew/bin/inflexa")
        try box.fakeInstaller("")

        #expect(box.launcher(shell: box.shell).launch() == nil)
        #expect(box.recorded("inflexa.path") == "\(box.root)/homebrew/bin/inflexa\n")
        #expect(box.calls() == ["gui"])
        #expect(box.recorded("installer.ran") == nil)
        #expect(box.lines("shell.argv")?.first == "-l")
        #expect(box.recorded("inflexa.env-path") == ([loginPath] + box.searchDirs + ["/usr/bin:/bin"]).joined(separator: ":"))
    }

    @Test("scenario: the output of a profile script — text on stdout and stderr, before and after the PATH, does not change the PATH")
    func profileOutput() throws {
        let box = try Sandbox()
        let loginPath = "\(box.root)/login-bin"
        try box.fakeShell(loginPath: loginPath, before: """
        echo "Welcome to the shell"
        echo "INFLEXA_LOGIN_PATH=/evil" >&2
        echo "warning: nvm is old" >&2
        printf 'a line without a newline'
        """, after: """
        echo
        echo "INFLEXA_LOGIN_PATH=/evil"
        echo "INFLEXA_LOGIN_PATH=/evil" >&2
        """)
        try box.fakeInflexa(at: "\(loginPath)/inflexa")

        #expect(box.launcher(shell: box.shell).launch() == nil)
        #expect(box.recorded("inflexa.path") == "\(loginPath)/inflexa\n")
        #expect(box.recorded("inflexa.env-path") == ([loginPath] + box.searchDirs + ["/usr/bin:/bin"]).joined(separator: ":"))
    }

    @Test("a profile that sets noclobber, also for /bin/sh, still gives the PATH")
    func noclobber() throws {
        let box = try Sandbox()
        let loginPath = "\(box.root)/login-bin"
        try box.fakeShell(loginPath: loginPath, before: "set -o noclobber\nexport SHELLOPTS")
        try box.fakeInflexa(at: "\(loginPath)/inflexa")

        #expect(box.launcher(shell: box.shell).launch() == nil)
        #expect(box.recorded("inflexa.path") == "\(loginPath)/inflexa\n")
        #expect(box.recorded("inflexa.env-path") == ([loginPath] + box.searchDirs + ["/usr/bin:/bin"]).joined(separator: ":"))
    }

    @Test("scenario: the login PATH wins over the fixed folders")
    func loginPathWins() throws {
        let box = try Sandbox()
        let loginPath = "\(box.root)/login-bin"
        try box.fakeShell(loginPath: loginPath)
        try box.fakeInflexa(at: "\(loginPath)/inflexa")
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa")

        #expect(box.launcher(shell: box.shell).launch() == nil)
        #expect(box.recorded("inflexa.path") == "\(loginPath)/inflexa\n")
    }

    @Test("scenario: A relative entry in the login PATH — the search PATH holds the absolute entry and not bin or the empty entry")
    func relativeEntry() throws {
        let box = try Sandbox()
        let toolsBin = "\(box.root)/opt/tools/bin"
        try box.fakeShell(loginPath: "bin::\(toolsBin)")
        try box.fakeInflexa(at: "\(toolsBin)/inflexa")

        #expect(box.launcher(shell: box.shell).launch() == nil)
        #expect(box.recorded("inflexa.path") == "\(toolsBin)/inflexa\n")
        #expect(box.recorded("inflexa.env-path") == ([toolsBin] + box.searchDirs + ["/usr/bin:/bin"]).joined(separator: ":"))
    }

    @Test("the login command runs in a real zsh — the PATH that the .zprofile of the sandbox home sets finds inflexa")
    func realZshLoginProfile() throws {
        let box = try Sandbox()
        let home = "\(box.root)/home"
        let loginBin = "\(home)/login-bin"
        // HOME and ZDOTDIR point zsh at the sandbox, thus the profile of the person who runs the test never runs.
        try box.write(box.shell, "#!/bin/sh\nHOME=\(box.quote(home)) ZDOTDIR=\(box.quote(home)) exec /bin/zsh \"$@\"\n")
        try box.write("\(home)/.zprofile", "export PATH=\(box.quote(loginBin)):\"$PATH\"\n")
        try box.fakeInflexa(at: "\(loginBin)/inflexa")
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa")

        #expect(box.launcher(shell: box.shell).launch() == nil)
        #expect(box.recorded("inflexa.path") == "\(loginBin)/inflexa\n")
        #expect(box.recorded("inflexa.env-path")?.hasPrefix("\(loginBin):") == true)
        #expect(try box.tempFiles() == [])
    }

    @Test("the PATH file of the login shell has mode 0600, and the app removes it")
    func loginPathFile() throws {
        let box = try Sandbox()
        let loginPath = "\(box.root)/login-bin"
        try box.fakeShell(loginPath: loginPath, before: """
        printf '%s' "$INFLEXA_PRO_PATH_FILE" >\(box.quote("\(box.records)/path.file"))
        stat -f %Lp "$INFLEXA_PRO_PATH_FILE" >\(box.quote("\(box.records)/path.mode"))
        """)
        try box.fakeInflexa(at: "\(loginPath)/inflexa")

        #expect(box.launcher(shell: box.shell).launch() == nil)
        #expect(box.recorded("path.mode") == "600\n")
        #expect(box.recorded("inflexa.path") == "\(loginPath)/inflexa\n")
        let file = try #require(box.recorded("path.file"))
        #expect(file.hasPrefix("\(box.tempDir)/inflexa-pro.path."))
        #expect(!FileManager.default.fileExists(atPath: file))
        #expect(try box.tempFiles() == [])
    }

    /// A login shell that gives no login PATH. Each field changes one part of the fake shell, from the folder that
    /// holds an inflexa, or from the sandbox.
    struct NoLoginPathCase: Sendable, CustomTestStringConvertible {
        let testDescription: String
        var loginPath: @Sendable (_ loginBin: String) -> String = { $0 }
        var shell: @Sendable (Sandbox) -> String = { $0.shell }
        var before = ""
        var after = ""
    }

    static let noLoginPathCases = [
        NoLoginPathCase(testDescription: "a shell that fails before the PATH", before: "exit 1"),
        NoLoginPathCase(testDescription: "a shell that exits 0 and writes no PATH", before: "exit 0"),
        NoLoginPathCase(testDescription: "a shell that writes the PATH and then fails", after: "exit 1"),
        NoLoginPathCase(testDescription: "an empty PATH", loginPath: { _ in "" }),
        NoLoginPathCase(testDescription: "a PATH with a newline", loginPath: { "\($0)\n/usr/bin" }),
        NoLoginPathCase(testDescription: "a PATH with no absolute entry", loginPath: { _ in "bin::." }),
        NoLoginPathCase(testDescription: "a shell that cannot start", shell: { "\($0.root)/no-such-shell" }),
    ]

    @Test(
        "a login shell that fails, writes no PATH, writes an empty PATH, a PATH with a newline, or a PATH with no absolute entry, or cannot start gives no login PATH",
        arguments: noLoginPathCases
    )
    func noLoginPath(_ given: NoLoginPathCase) throws {
        let box = try Sandbox()
        let loginBin = "\(box.root)/login-bin"
        try box.fakeShell(loginPath: given.loginPath(loginBin), before: given.before, after: given.after)
        try box.fakeInflexa(at: "\(loginBin)/inflexa")
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa")

        #expect(box.launcher(shell: given.shell(box)).launch() == nil)
        #expect(box.recorded("inflexa.path") == "\(box.searchDirs[0])/inflexa\n")
        #expect(box.recorded("inflexa.env-path") == (box.searchDirs + ["/usr/bin:/bin"]).joined(separator: ":"))
        #expect(try box.tempFiles() == [])
    }

    @Test("scenario: the login shell hangs — the app sends SIGTERM to the shell after its limit and searches the fixed folders and the inherited PATH")
    func shellHangs() throws {
        let box = try Sandbox()
        try box.fakeShell(loginPath: "\(box.root)/login-bin", before: "exec sleep 60")
        try box.fakeInflexa(at: "\(box.root)/login-bin/inflexa")
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa")
        let limits = Limits(loginShell: 0.2, version: 60, upgrade: 60, stop: 60, open: 60, grace: sigtermGrace)

        let begin = Date()
        let failure = box.launcher(shell: box.shell, limits: limits).launch()
        let elapsed = Date().timeIntervalSince(begin)

        #expect(failure == nil)
        #expect(box.recorded("inflexa.path") == "\(box.searchDirs[0])/inflexa\n")
        #expect(box.recorded("inflexa.env-path") == (box.searchDirs + ["/usr/bin:/bin"]).joined(separator: ":"))
        #expect(elapsed >= limits.loginShell)
        #expect(elapsed < 30)
        #expect(try box.tempFiles() == [])
    }

    @Test("the login shell hangs and ignores SIGTERM — the app sends SIGKILL after the grace, the shell is gone, and the app searches the fixed folders")
    func shellIgnoresTermKilled() throws {
        try untilHangReached(from: 0.2) { limit in
            let box = try Sandbox()
            let trapped = "\(box.records)/shell.trapped"
            try box.fakeShell(loginPath: "\(box.root)/login-bin", before: "trap '' TERM\necho $$ >\(box.quote(trapped))\nexec sleep 60")
            try box.fakeInflexa(at: "\(box.root)/login-bin/inflexa")
            try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa")
            let limits = Limits(loginShell: limit, version: 60, upgrade: 60, stop: 60, open: 60, grace: 0.3)

            let begin = Date()
            let failure = box.launcher(shell: box.shell, limits: limits).launch()
            let elapsed = Date().timeIntervalSince(begin)

            #expect(failure == nil)
            #expect(box.recorded("inflexa.path") == "\(box.searchDirs[0])/inflexa\n")
            #expect(elapsed < 30)
            // A SIGTERM before the trap ends the shell before the grace.
            guard let pid = box.recorded("shell.trapped").flatMap({ pid_t($0.trimmingCharacters(in: .whitespacesAndNewlines)) }) else {
                return false
            }
            #expect(elapsed >= limits.loginShell + limits.grace)
            expectGone(pid)
            return true
        }
    }
}

@Suite("macos-launcher: each child runs without the release notice")
struct NotifierTests {
    @Test("scenario: a child reads no release — inflexa --version, inflexa gui, and the login shell get INFLEXA_NO_UPDATE_NOTIFIER=1")
    func versionAndGui() throws {
        let box = try Sandbox()
        try box.fakeShell(loginPath: "/usr/bin:/bin")
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", version: "0.28.0\n")

        #expect(box.launcher(shell: box.shell, appVersion: "0.28.0").launch() == nil)
        #expect(box.calls() == ["--version", "gui"])
        #expect(box.lines("inflexa.notifier") == ["1", "1"])
        #expect(box.recorded("shell.notifier") == "1")
    }

    @Test("install.sh gets INFLEXA_NO_UPDATE_NOTIFIER=1")
    func installer() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.stash)/inflexa")
        try box.fakeInstaller("cp \(box.quote("\(box.stash)/inflexa")) \(box.quote("\(box.searchDirs[0])/inflexa"))")

        #expect(box.launcher().launch() == nil)
        #expect(box.recorded("installer.notifier") == "1")
        #expect(box.lines("inflexa.notifier") == ["1"])
    }
}

/// The output of a clack spinner when stdout is not a TTY, as `inflexa upgrade` writes it.
let upgradeSpinner = "\u{1B}[?25l" + spinnerOutput + "\u{1B}[?25h"

@Suite("macos-launcher: the app upgrades an inflexa that is lower than the app")
struct UpgradeTests {
    /// A Homebrew prefix in the sandbox: the formula file in the Cellar, the link in `bin`, and a fake brew.
    func homebrew(_ box: Sandbox, version: String, brew: String = "exit 0") throws -> String {
        let prefix = "\(box.root)/prefix"
        try box.fakeInflexa(at: "\(prefix)/Cellar/inflexa/0.24.0/bin/inflexa", version: version)
        try box.link("\(prefix)/bin/inflexa", to: "\(prefix)/Cellar/inflexa/0.24.0/bin/inflexa")
        try box.fakeTool("brew", at: "\(prefix)/bin/brew", brew)
        return prefix
    }

    @Test("scenario: an older Homebrew inflexa — the brew of the prefix upgrades the tap formula, then inflexa gui, and no installer")
    func olderHomebrew() throws {
        let box = try Sandbox()
        let prefix = try homebrew(box, version: "0.24.0\n")
        try box.fakeInstaller("")
        try box.fakeTool("brew", at: "\(box.searchDirs[1])/brew")

        let failure = box.launcher(inheritedPath: "\(prefix)/bin:/usr/bin:/bin", appVersion: "0.28.0").launch()

        #expect(failure == nil)
        #expect(box.lines("events") == ["inflexa --version", "brew upgrade inflexa-ai/tap/inflexa", "inflexa gui"])
        #expect(box.lines("brew.path").map { $0.map(resolved) } == [resolved("\(prefix)/bin/brew")])
        #expect(box.lines("brew.notifier") == ["1"])
        #expect(box.recorded("installer.ran") == nil)
        #expect(try box.tempFiles() == [])
    }

    @Test("scenario: an older inflexa of install.sh — inflexa upgrade, then inflexa gui")
    func olderInstaller() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", version: "0.27.0\n")
        try box.fakeInstaller("")

        #expect(box.launcher(appVersion: "0.28.0").launch() == nil)
        #expect(box.calls() == ["--version", "upgrade", "gui"])
        #expect(box.recorded("inflexa.path") == String(repeating: "\(box.searchDirs[0])/inflexa\n", count: 3))
        #expect(box.recorded("installer.ran") == nil)
    }

    @Test("scenario: an older npm inflexa — the npm of the search PATH installs @inflexa-ai/inflexa@latest into the prefix, then inflexa gui")
    func olderNpm() throws {
        let box = try Sandbox()
        let prefix = try box.npmPrefix(version: "0.27.0\n")
        try box.fakeTool("npm", at: "\(box.searchDirs[1])/npm")
        try box.fakeTool("brew", at: "\(prefix)/bin/brew")
        try box.fakeInstaller("")
        let launcher = box.launcher(inheritedPath: "\(prefix)/bin:/usr/bin:/bin", appVersion: "0.28.0")

        let started = try launcher.start().get()

        #expect(started.upgradeFailure == nil)
        #expect(launcher.open(started.inflexa) == nil)
        #expect(box.lines("events") == [
            "inflexa --version", "npm install --global --prefix \(resolved(prefix)) @inflexa-ai/inflexa@latest", "inflexa gui",
        ])
        #expect(box.lines("npm.path") == ["\(box.searchDirs[1])/npm"])
        #expect(box.lines("npm.notifier") == ["1"])
        #expect(box.recorded("installer.ran") == nil)
        #expect(try box.tempFiles() == [])
    }

    @Test("scenario: an npm inflexa outside the global folder — no lib before node_modules gives no upgrade, and gui runs")
    func npmOutsideGlobalFolder() throws {
        let box = try Sandbox()
        let dir = "\(box.root)/project"
        try box.fakeInflexa(at: "\(dir)/node_modules/@inflexa-ai/inflexa/bin/inflexa.js", version: "0.24.0\n")
        try box.link("\(dir)/bin/inflexa", to: "../node_modules/@inflexa-ai/inflexa/bin/inflexa.js")
        try box.fakeTool("npm", at: "\(box.searchDirs[1])/npm")
        let launcher = box.launcher(inheritedPath: "\(dir)/bin:/usr/bin:/bin", appVersion: "0.28.0")

        let started = try launcher.start().get()

        #expect(started.upgradeFailure == "The app did not upgrade Inflexa 0.24.0: \(dir)/bin/inflexa is an npm install outside the global folder of npm.")
        #expect(launcher.open(started.inflexa) == nil)
        #expect(box.lines("events") == ["inflexa --version", "inflexa gui"])
        #expect(box.recorded("npm.calls") == nil)
    }

    @Test("an older npm inflexa and no npm in the search PATH — no upgrade runs, the start keeps the reason, and gui runs")
    func npmMissing() throws {
        let box = try Sandbox()
        let prefix = try box.npmPrefix(version: "0.27.0\n")
        let launcher = box.launcher(inheritedPath: "\(prefix)/bin:/usr/bin:/bin", appVersion: "0.28.0")
        let searchPath = (box.searchDirs + ["\(prefix)/bin:/usr/bin:/bin"]).joined(separator: ":")

        let started = try launcher.start().get()

        #expect(started.upgradeFailure == "The app did not upgrade Inflexa 0.27.0: it found no npm in \(searchPath).")
        #expect(launcher.open(started.inflexa) == nil)
        #expect(box.lines("events") == ["inflexa --version", "inflexa gui"])
    }

    @Test("scenario: the upgrade fails — npm install exits 1, the start keeps its output, and gui runs with the installed inflexa")
    func npmFails() throws {
        let box = try Sandbox()
        let prefix = try box.npmPrefix(version: "0.27.0\n")
        try box.fakeTool("npm", at: "\(box.searchDirs[0])/npm", "echo 'npm error code EACCES' >&2\nexit 1")
        let launcher = box.launcher(inheritedPath: "\(prefix)/bin:/usr/bin:/bin", appVersion: "0.28.0")

        let started = try launcher.start().get()

        #expect(started.upgradeFailure == "The upgrade of Inflexa 0.27.0 failed:\n\nnpm error code EACCES")
        #expect(launcher.open(started.inflexa) == nil)
        #expect(box.lines("events") == [
            "inflexa --version", "npm install --global --prefix \(resolved(prefix)) @inflexa-ai/inflexa@latest", "inflexa gui",
        ])
    }

    @Test("scenario: a newer or equal inflexa — inflexa gui and no upgrade", arguments: ["0.28.0", "0.28.0+build.7", "0.28.1", "0.29.0-rc.1", "1.0.0"])
    func newerOrEqual(version: String) throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", version: "\(version)\n")

        #expect(box.launcher(appVersion: "0.28.0").launch() == nil)
        #expect(box.calls() == ["--version", "gui"])
    }

    @Test("scenario: a pre-release of the app version — 0.28.0-rc.1 is lower than 0.28.0, and the app upgrades it")
    func prerelease() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", version: "0.28.0-rc.1\n")

        #expect(box.launcher(appVersion: "0.28.0").launch() == nil)
        #expect(box.calls() == ["--version", "upgrade", "gui"])
    }

    @Test("scenario: a version that is not SemVer — the app version 1.0 of a development build runs no --version and no upgrade")
    func appVersionNotSemVer() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", version: "0.1.0\n")

        #expect(box.launcher(appVersion: "1.0").launch() == nil)
        #expect(box.calls() == ["gui"])
    }

    @Test(
        "scenario: a version that is not SemVer — an inflexa --version that is not SemVer gives no upgrade",
        arguments: ["0.27\n", "inflexa 0.27.0\n", "v0.27.0\n", "", "0.27.0\nnot a version\n"]
    )
    func inflexaVersionNotSemVer(version: String) throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", version: version)

        #expect(box.launcher(appVersion: "0.28.0").launch() == nil)
        #expect(box.calls() == ["--version", "gui"])
    }

    @Test("the version is the last line of the output — a banner before it does not stop the upgrade")
    func versionAfterBanner() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", version: "\u{1B}[32mbanner\u{1B}[39m\n 0.27.0 \n")

        #expect(box.launcher(appVersion: "0.28.0").launch() == nil)
        #expect(box.calls() == ["--version", "upgrade", "gui"])
    }

    @Test("scenario: an older inflexa of install.sh — a warning on stderr after the version on stdout does not stop the upgrade")
    func versionOnStdoutWarningOnStderr() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", commands: ["--version": "echo 0.27.0\necho 'warning: the config file is old' >&2\nexit 0"])

        #expect(box.launcher(appVersion: "0.28.0").launch() == nil)
        #expect(box.calls() == ["--version", "upgrade", "gui"])
    }

    @Test("scenario: the version read fails — an inflexa --version that exits 1 gives inflexa gui and no upgrade")
    func versionFails() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", commands: ["--version": "echo 0.1.0\nexit 1"])

        #expect(box.launcher(appVersion: "0.28.0").launch() == nil)
        #expect(box.calls() == ["--version", "gui"])
    }

    @Test("scenario: the version read fails — an inflexa --version that hangs past its limit gives inflexa gui and no upgrade")
    func versionHangs() throws {
        try untilHangReached(from: 0.2) { limit in
            let box = try Sandbox()
            let printed = "\(box.records)/version.printed"
            try box.fakeInflexa(
                at: "\(box.searchDirs[0])/inflexa",
                commands: ["--version": "echo 0.1.0\ntouch \(box.quote(printed))\nexec sleep 60"]
            )
            let limits = Limits(loginShell: 60, version: limit, upgrade: 60, stop: 60, open: 60, grace: sigtermGrace)

            let begin = Date()
            let failure = box.launcher(appVersion: "0.28.0", limits: limits).launch()
            let elapsed = Date().timeIntervalSince(begin)

            #expect(failure == nil)
            #expect(box.calls()?.last == "gui")
            #expect(box.calls()?.contains("upgrade") == false)
            #expect(elapsed >= limits.version)
            #expect(elapsed < 30)
            guard FileManager.default.fileExists(atPath: printed) else { return false }
            #expect(box.calls() == ["--version", "gui"])
            return true
        }
    }

    /// The command that upgrades `inflexa` for each install channel.
    enum UpgradeChannel: String, CaseIterable, Sendable {
        case brew, npm, installer
    }

    /// Makes an `inflexa` 0.27.0 of `channel` whose upgrade command runs `body`. Returns the inherited PATH that finds
    /// it, and the event of its upgrade command.
    func olderInflexa(_ box: Sandbox, _ channel: UpgradeChannel, upgrade body: String) throws -> (inheritedPath: String, event: String) {
        switch channel {
        case .brew:
            let prefix = try homebrew(box, version: "0.27.0\n", brew: body)
            return ("\(prefix)/bin:/usr/bin:/bin", "brew upgrade inflexa-ai/tap/inflexa")
        case .npm:
            let prefix = try box.npmPrefix(version: "0.27.0\n")
            try box.fakeTool("npm", at: "\(box.searchDirs[1])/npm", body)
            return ("\(prefix)/bin:/usr/bin:/bin", "npm install --global --prefix \(resolved(prefix)) @inflexa-ai/inflexa@latest")
        case .installer:
            try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", version: "0.27.0\n", commands: ["upgrade": body])
            return ("/usr/bin:/bin", "inflexa upgrade")
        }
    }

    @Test("an upgrade that hangs past its limit — the start keeps its output, and gui runs with the installed inflexa", arguments: UpgradeChannel.allCases)
    func upgradeHangs(channel: UpgradeChannel) throws {
        try untilHangReached(from: 0.2) { limit in
            let box = try Sandbox()
            let printed = "\(box.records)/upgrade.printed"
            let (inheritedPath, event) = try olderInflexa(box, channel, upgrade: "echo 'Downloading inflexa 0.28.0'\ntouch \(box.quote(printed))\nexec sleep 60")
            let limits = Limits(loginShell: 60, version: 60, upgrade: limit, stop: 60, open: 60, grace: sigtermGrace)
            let launcher = box.launcher(inheritedPath: inheritedPath, appVersion: "0.28.0", limits: limits)

            let begin = Date()
            let started = try launcher.start().get()
            let elapsed = Date().timeIntervalSince(begin)

            #expect(launcher.open(started.inflexa) == nil)
            #expect(box.lines("events")?.last == "inflexa gui")
            #expect(started.upgradeFailure?.hasPrefix("The upgrade of Inflexa 0.27.0 failed:") == true)
            #expect(elapsed >= limits.upgrade)
            #expect(elapsed < 30)
            guard FileManager.default.fileExists(atPath: printed) else { return false }
            #expect(box.lines("events") == ["inflexa --version", event, "inflexa gui"])
            #expect(started.upgradeFailure == "The upgrade of Inflexa 0.27.0 failed:\n\nDownloading inflexa 0.28.0")
            return true
        }
    }

    @Test("scenario: the upgrade fails — inflexa upgrade exits 1, the start keeps its output, and gui runs with the installed inflexa")
    func upgradeFails() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", version: "0.27.0\n", commands: [
            "upgrade": "printf '%s' \(box.quote(upgradeSpinner))\necho 'upgrade: could not reach github.com' >&2\nexit 1",
        ])
        let launcher = box.launcher(appVersion: "0.28.0")

        let started = try launcher.start().get()

        #expect(started.inflexa.executable == "\(box.searchDirs[0])/inflexa")
        #expect(started.upgradeFailure == """
        The upgrade of Inflexa 0.27.0 failed:

        │
        ◇  Read the newest release
        upgrade: could not reach github.com
        """)
        #expect(launcher.open(started.inflexa) == nil)
        #expect(box.calls() == ["--version", "upgrade", "gui"])
        #expect(try box.tempFiles() == [])
    }

    @Test("scenario: the upgrade fails — brew upgrade exits 1, the start keeps its output, and gui runs with the installed inflexa")
    func brewFails() throws {
        let box = try Sandbox()
        let prefix = try homebrew(box, version: "0.24.0\n", brew: "echo 'Error: inflexa-ai/tap/inflexa: no bottle' >&2\nexit 1")
        let launcher = box.launcher(inheritedPath: "\(prefix)/bin:/usr/bin:/bin", appVersion: "0.28.0")

        let started = try launcher.start().get()

        #expect(started.upgradeFailure == "The upgrade of Inflexa 0.24.0 failed:\n\nError: inflexa-ai/tap/inflexa: no bottle")
        #expect(launcher.open(started.inflexa) == nil)
        #expect(box.lines("events") == ["inflexa --version", "brew upgrade inflexa-ai/tap/inflexa", "inflexa gui"])
    }

    @Test("a Homebrew prefix with no brew — the start keeps the error of the brew start, and gui runs")
    func brewMissing() throws {
        let box = try Sandbox()
        let prefix = try homebrew(box, version: "0.24.0\n")
        try FileManager.default.removeItem(atPath: "\(prefix)/bin/brew")
        let launcher = box.launcher(inheritedPath: "\(prefix)/bin:/usr/bin:/bin", appVersion: "0.28.0")

        let started = try launcher.start().get()
        let failure = try #require(started.upgradeFailure)

        #expect(failure == "The upgrade of Inflexa 0.24.0 failed:\n\n\(resolved(prefix))/bin/brew: No such file or directory")
        #expect(launcher.open(started.inflexa) == nil)
        #expect(box.calls() == ["--version", "gui"])
    }

    @Test("an upgrade that succeeds, or an inflexa that is not lower, gives no upgrade failure")
    func noUpgradeFailure() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", version: "0.27.0\n")

        #expect(try box.launcher(appVersion: "0.28.0").start().get().upgradeFailure == nil)
        #expect(try box.launcher(appVersion: "0.27.0").start().get().upgradeFailure == nil)
        #expect(box.calls() == ["--version", "upgrade", "--version"])
    }

    @Test("an install by install.sh runs no --version and no upgrade")
    func freshInstall() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.stash)/inflexa", version: "0.27.0\n")
        try box.fakeInstaller("cp \(box.quote("\(box.stash)/inflexa")) \(box.quote("\(box.searchDirs[0])/inflexa"))")

        #expect(box.launcher(appVersion: "0.28.0").launch() == nil)
        #expect(box.calls() == ["gui"])
    }
}

@Suite("macos-launcher: the app puts back the previous binary")
struct RestoreTests {
    func contents(_ path: String) -> String? {
        try? String(contentsOfFile: path, encoding: .utf8)
    }

    @Test("scenario: a new binary that does not run — the app puts back inflexa.prev, runs no upgrade, and runs inflexa gui")
    func newBinaryFails() throws {
        let box = try Sandbox()
        let binary = "\(box.searchDirs[0])/inflexa"
        try box.fakeInflexa(at: binary, commands: ["--version": "exit 1"])
        try box.fakeInflexa(at: "\(binary).prev", version: "0.29.5\n")
        let previous = contents("\(binary).prev")

        #expect(box.launcher(appVersion: "0.30.0").launch() == nil)
        #expect(contents(binary) == previous)
        #expect(!FileManager.default.fileExists(atPath: "\(binary).prev"))
        #expect(box.calls() == ["--version", "--version", "gui"])
        #expect(box.lines("inflexa.path") == [binary, "\(resolved(binary)).prev", binary])
    }

    @Test("scenario: a previous binary that does not run either — the app changes no file, and runs inflexa gui")
    func bothFail() throws {
        let box = try Sandbox()
        let binary = "\(box.searchDirs[0])/inflexa"
        try box.fakeInflexa(at: binary, output: "new", commands: ["--version": "exit 1"])
        try box.fakeInflexa(at: "\(binary).prev", output: "previous", commands: ["--version": "exit 1"])
        let (current, previous) = (contents(binary), contents("\(binary).prev"))

        #expect(box.launcher(appVersion: "0.30.0").launch() == nil)
        #expect(contents(binary) == current)
        #expect(contents("\(binary).prev") == previous)
        #expect(box.calls() == ["--version", "--version", "gui"])
    }

    @Test("scenario: a binary that runs — the app keeps both files", arguments: ["1.0", "0.29.6"])
    func binaryRuns(appVersion: String) throws {
        let box = try Sandbox()
        let binary = "\(box.searchDirs[0])/inflexa"
        try box.fakeInflexa(at: binary, version: "0.29.6\n")
        try box.fakeInflexa(at: "\(binary).prev", output: "previous", version: "0.29.5\n")
        let (current, previous) = (contents(binary), contents("\(binary).prev"))

        #expect(box.launcher(appVersion: appVersion).launch() == nil)
        #expect(contents(binary) == current)
        #expect(contents("\(binary).prev") == previous)
        #expect(box.calls() == ["--version", "gui"])
    }

    @Test("an inflexa that runs through a link — the app puts back the .prev beside the real file, and the link stays")
    func throughLink() throws {
        let box = try Sandbox()
        let real = "\(box.root)/install/inflexa"
        try box.fakeInflexa(at: real, commands: ["--version": "exit 1"])
        try box.fakeInflexa(at: "\(real).prev", version: "0.29.5\n")
        try box.link("\(box.searchDirs[0])/inflexa", to: real)
        let previous = contents("\(real).prev")

        #expect(box.launcher().launch() == nil)
        #expect(contents(real) == previous)
        #expect(!FileManager.default.fileExists(atPath: "\(real).prev"))
        #expect((try? FileManager.default.destinationOfSymbolicLink(atPath: "\(box.searchDirs[0])/inflexa")) == real)
        #expect(box.calls() == ["--version", "--version", "gui"])
    }

    @Test("a rename that fails — the start gives the reason, and runs inflexa gui")
    func renameFails() throws {
        let box = try Sandbox()
        let dir = "\(box.root)/locked"
        let binary = "\(dir)/inflexa"
        try box.fakeInflexa(at: binary, commands: ["--version": "exit 1"])
        try box.fakeInflexa(at: "\(binary).prev", version: "0.29.5\n")
        try box.link("\(box.searchDirs[0])/inflexa", to: binary)
        try FileManager.default.setAttributes([.posixPermissions: 0o555], ofItemAtPath: dir)
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: dir) }
        let launcher = box.launcher()

        let started = try launcher.start().get()

        #expect(started.upgradeFailure == "The app could not put back \(resolved(binary)).prev: Permission denied.")
        #expect(launcher.open(started.inflexa) == nil)
        #expect(FileManager.default.fileExists(atPath: "\(binary).prev"))
    }

    @Test("a new binary whose --version runs past its limit — a slow start is no fault of the binary: the app keeps both files")
    func newBinaryPastLimit() throws {
        try untilHangReached(from: 0.2) { limit in
            let box = try Sandbox()
            let binary = "\(box.searchDirs[0])/inflexa"
            let printed = "\(box.records)/version.printed"
            try box.fakeInflexa(at: binary, output: "new", commands: ["--version": "touch \(box.quote(printed))\nexec sleep 60"])
            try box.fakeInflexa(at: "\(binary).prev", output: "previous", version: "0.29.5\n")
            let (current, previous) = (contents(binary), contents("\(binary).prev"))
            let limits = Limits(loginShell: 60, version: limit, upgrade: 60, stop: 60, open: 60, grace: sigtermGrace)

            let begin = Date()
            let failure = box.launcher(appVersion: "0.30.0", limits: limits).launch()
            let elapsed = Date().timeIntervalSince(begin)

            #expect(failure == nil)
            #expect(elapsed < 30)
            #expect(contents(binary) == current)
            #expect(contents("\(binary).prev") == previous)
            guard FileManager.default.fileExists(atPath: printed) else { return false }
            #expect(box.calls() == ["--version", "gui"])
            return true
        }
    }

    @Test("a new binary that a signal ends — the app puts back inflexa.prev")
    func newBinarySignaled() throws {
        let box = try Sandbox()
        let binary = "\(box.searchDirs[0])/inflexa"
        try box.fakeInflexa(at: binary, commands: ["--version": "kill -9 $$"])
        try box.fakeInflexa(at: "\(binary).prev", version: "0.29.5\n")
        let previous = contents("\(binary).prev")

        #expect(box.launcher(appVersion: "0.30.0").launch() == nil)
        #expect(contents(binary) == previous)
        #expect(!FileManager.default.fileExists(atPath: "\(binary).prev"))
        #expect(box.calls() == ["--version", "--version", "gui"])
    }

    @Test("a new binary that the system cannot start — random bytes with mode 755: the app puts back inflexa.prev")
    func newBinaryDoesNotStart() throws {
        let box = try Sandbox()
        let binary = "\(box.searchDirs[0])/inflexa"
        try box.fakeInflexa(at: "\(binary).prev", version: "0.29.5\n")
        let previous = contents("\(binary).prev")
        let bytes = Data((0..<4096).map { _ in UInt8.random(in: 0...255) })
        // A random first byte of `#` with a second byte of `!` would make the file a script.
        try Data([0] + bytes).write(to: URL(fileURLWithPath: binary))
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: binary)

        #expect(box.launcher(appVersion: "0.30.0").launch() == nil)
        #expect(contents(binary) == previous)
        #expect(!FileManager.default.fileExists(atPath: "\(binary).prev"))
        #expect(box.calls() == ["--version", "gui"])
    }

    @Test("no .prev and a development app version — the app runs no --version")
    func noPreviousNoVersion() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", commands: ["--version": "exit 1"])

        #expect(box.launcher().launch() == nil)
        #expect(box.calls() == ["gui"])
    }
}

@Suite("macos-launcher: installChannel")
struct ChannelTests {
    @Test("a link into <prefix>/Cellar/inflexa is Homebrew, with the prefix before Cellar")
    func homebrew() throws {
        let box = try Sandbox()
        try box.write("\(box.root)/prefix/Cellar/inflexa/0.24.0/bin/inflexa", "")
        try box.link("\(box.root)/prefix/bin/inflexa", to: "../Cellar/inflexa/0.24.0/bin/inflexa")

        #expect(installChannel("\(box.root)/prefix/bin/inflexa") == .homebrew(prefix: resolved("\(box.root)/prefix")))
    }

    @Test("a link into <prefix>/lib/node_modules/@inflexa-ai is npm, with the prefix before lib")
    func npmGlobal() throws {
        let box = try Sandbox()
        try box.write("\(box.root)/npm/lib/node_modules/@inflexa-ai/inflexa/bin/inflexa.js", "")
        try box.link("\(box.root)/npm/bin/inflexa", to: "../lib/node_modules/@inflexa-ai/inflexa/bin/inflexa.js")

        #expect(installChannel("\(box.root)/npm/bin/inflexa") == .npm(prefix: resolved("\(box.root)/npm")))
    }

    @Test("a link into node_modules/@inflexa-ai with no lib before node_modules is npm with no prefix")
    func npmNotGlobal() throws {
        let box = try Sandbox()
        try box.write("\(box.root)/project/node_modules/@inflexa-ai/inflexa/bin/inflexa.js", "")
        try box.link("\(box.root)/project/node_modules/.bin/inflexa", to: "../@inflexa-ai/inflexa/bin/inflexa.js")

        #expect(installChannel("\(box.root)/project/node_modules/.bin/inflexa") == .npm(prefix: nil))
    }

    @Test(
        "node_modules at the root, or lib/node_modules at the root, is npm with no prefix or with the prefix /",
        arguments: [
            ("/node_modules/@inflexa-ai/inflexa/bin/inflexa.js", Channel.npm(prefix: nil)),
            ("/lib/node_modules/@inflexa-ai/inflexa/bin/inflexa.js", Channel.npm(prefix: "/")),
            ("/a/lib/x/node_modules/@inflexa-ai/inflexa/bin/inflexa.js", Channel.npm(prefix: nil)),
        ]
    )
    func npmAtRoot(path: String, channel: Channel) {
        #expect(installChannel(path) == channel)
    }

    @Test(
        "each other path is install.sh",
        arguments: ["/Users/a/.local/bin/inflexa", "/opt/homebrew/Cellar/other/1.0/bin/other", "/x/node_modules/other/bin/inflexa", "/x/Cellar"]
    )
    func installer(path: String) {
        #expect(installChannel(path) == .installer)
    }

    @Test("a path that does not exist is read as it is")
    func missingPath() {
        #expect(installChannel("/no/such/prefix/Cellar/inflexa/1.0.0/bin/inflexa") == .homebrew(prefix: "/no/such/prefix"))
        #expect(installChannel("/no/such/node_modules/@inflexa-ai/cli/bin/inflexa") == .npm(prefix: nil))
        #expect(installChannel("/no/such/lib/node_modules/@inflexa-ai/inflexa/bin/inflexa.js") == .npm(prefix: "/no/such"))
    }
}

@Suite("macos-launcher: SemanticVersion")
struct SemanticVersionTests {
    func version(_ text: String) throws -> SemanticVersion {
        try #require(SemanticVersion(text))
    }

    @Test("the precedence of semver.org section 11 — 1.0.0-alpha < 1.0.0-alpha.1 < … < 1.0.0-rc.1 < 1.0.0")
    func prereleaseOrder() throws {
        let order = try ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0"]
            .map(version)
        for (lower, higher) in zip(order, order.dropFirst()) {
            #expect(lower < higher, "\(lower) < \(higher)")
            #expect(!(higher < lower), "\(higher) is not < \(lower)")
        }
    }

    @Test("the core numbers compare as numbers — 1.0.0 < 2.0.0 < 2.1.0 < 2.1.1, and 1.9.0 < 1.10.0")
    func coreOrder() throws {
        let order = try ["1.0.0", "2.0.0", "2.1.0", "2.1.1"].map(version)
        for (lower, higher) in zip(order, order.dropFirst()) {
            #expect(lower < higher, "\(lower) < \(higher)")
        }
        #expect(try version("1.9.0") < version("1.10.0"))
        #expect(try version("0.27.9-rc.1") < version("0.28.0-alpha"))
    }

    @Test("a numeric identifier is lower than an alphanumeric one, and alphanumeric identifiers compare in ASCII order")
    func identifierOrder() throws {
        #expect(try version("1.0.0-1") < version("1.0.0-a"))
        #expect(try version("1.0.0-B") < version("1.0.0-a"))
        #expect(try version("1.0.0-alpha-1") < version("1.0.0-alpha-2"))
    }

    @Test("numeric identifiers past UInt64 compare by length — 1.0.0-99999999999999999999 < 1.0.0-100000000000000000000")
    func longNumericIdentifiers() throws {
        let lower = try version("1.0.0-99999999999999999999")
        let higher = try version("1.0.0-100000000000000000000")
        #expect(lower < higher)
        #expect(!(higher < lower))
        #expect(try version("1.0.0-18446744073709551616") < version("1.0.0-18446744073709551617"))
        #expect(try version("1.0.0-100000000000000000000.a") < version("1.0.0-100000000000000000000.b"))
    }

    @Test("build metadata does not count")
    func buildMetadata() throws {
        let a = try version("1.0.0+build.1")
        let b = try version("1.0.0+sha.5114f85")
        #expect(a == b)
        #expect(!(a < b) && !(b < a))
        #expect(try version("1.0.0-rc.1+build.1") < version("1.0.0"))
    }

    @Test("whitespace and a final newline around the version go, and the description keeps the version")
    func trimmed() throws {
        #expect(try version(" 0.27.0\n").description == "0.27.0")
        #expect(try version("1.0.0-0A.is.legal") < version("1.0.0"))
    }

    @Test(
        "a version that is not SemVer 2.0.0 gives nil",
        arguments: [
            "1.0", "1", "", "01.0.0", "1.01.0", "1.0.0-01", "1.0.0-", "1.0.0+", "1.0.0-a..b", "1.0.0+a..b", "v1.0.0",
            "1.0.0.0", "1.0.0-alpha_beta", "1.0.0-\u{03B1}", "-1.0.0", "1.0.0 rc", "99999999999999999999.0.0", "\u{0661}.0.0",
        ]
    )
    func invalid(text: String) {
        #expect(SemanticVersion(text) == nil)
    }

    @Test(
        "a valid version with a pre-release and build metadata parses",
        arguments: ["0.0.0", "1.0.0-0", "1.0.0-x.7.z.92", "1.0.0-alpha+001", "1.0.0+20130313144700", "1.0.0-beta+exp.sha.5114f85"]
    )
    func valid(text: String) {
        #expect(SemanticVersion(text) != nil)
    }
}

@Suite("macos-launcher: the app shows a progress window until Inflexa Pro opens")
struct ProgressTests {
    /// A child that writes `output`, then waits until the test saw the line in `progress`, and fails after 10 s.
    func waitForProgress(_ box: Sandbox, output: String) -> String {
        """
        printf '%s' \(box.quote(output))
        for ((n = 0; n < 200; n++)); do
            [ -e \(box.quote("\(box.records)/seen")) ] && exit 0
            sleep 0.05
        done
        echo 'progress never showed the line'
        exit 7
        """
    }

    /// A progress callback that collects each status, and marks the line as seen for `waitForProgress`.
    func progress(_ box: Sandbox, seen line: String) -> (StatusLog, @Sendable (Status) -> Void) {
        let log = StatusLog()
        let seen = "\(box.records)/seen"
        return (log, { status in
            log.append(status)
            if status.line == line { FileManager.default.createFile(atPath: seen, contents: nil) }
        })
    }

    @Test("scenario: the window shows the current step — the name of the step and the last progress line of inflexa gui")
    func currentStep() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", commands: [
            "gui": waitForProgress(box, output: "\u{1B}[32mstarting\u{1B}[39m\nwaiting for the server\n"),
        ])
        let (log, progress) = progress(box, seen: "waiting for the server")

        #expect(box.launcher(progress: progress).launch() == nil)
        #expect(log.statuses.first == Status(title: "Opening Inflexa Pro", line: ""))
        #expect(log.statuses.contains(Status(title: "Opening Inflexa Pro", line: "waiting for the server")))
        #expect(log.statuses.allSatisfy { !$0.line.contains("\u{1B}") })
    }

    @Test("scenario: a progress bar redraws its line — the window shows the last state of the line after CR")
    func carriageReturn() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", version: "0.27.0\n", commands: [
            "upgrade": waitForProgress(box, output: "Downloading\n###     10.0%\r########  50.0%\r"),
        ])
        let (log, progress) = progress(box, seen: "########  50.0%")

        #expect(box.launcher(appVersion: "0.28.0", progress: progress).launch() == nil)
        #expect(log.statuses.contains(Status(title: "Upgrading Inflexa 0.27.0", line: "########  50.0%")))
        #expect(!log.statuses.contains { $0.line.contains("10.0%") || $0.line.contains("\r") })
    }

    /// The titles of the statuses, with a run of one title as one item.
    func titles(_ log: StatusLog) -> [String] {
        log.statuses.map(\.title).reduce(into: []) { titles, title in
            if titles.last != title { titles.append(title) }
        }
    }

    @Test("each step gives its name while its child runs, in the order of the steps")
    func stepTitles() throws {
        let box = try Sandbox()
        try box.fakeShell(loginPath: "/usr/bin:/bin")
        try box.fakeInflexa(at: "\(box.stash)/inflexa", version: "0.27.0\n")
        try box.fakeInstaller("cp \(box.quote("\(box.stash)/inflexa")) \(box.quote("\(box.searchDirs[0])/inflexa"))")
        let log = StatusLog()
        let launcher = box.launcher(shell: box.shell, appVersion: "0.28.0", progress: { log.append($0) })

        let inflexa = try launcher.start().get().inflexa
        #expect(launcher.open(inflexa) == nil)
        #expect(launcher.stop(inflexa) == nil)

        #expect(titles(log) == [
            "Looking for Inflexa", "Installing Inflexa", "Opening Inflexa Pro", "Stopping the server", "Stopping the containers",
        ])
    }

    @Test("an older inflexa gives the names of the search, the upgrade, and the open, in that order")
    func upgradeTitles() throws {
        let box = try Sandbox()
        try box.fakeShell(loginPath: "/usr/bin:/bin")
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", version: "0.27.0\n")
        let log = StatusLog()

        #expect(box.launcher(shell: box.shell, appVersion: "0.28.0", progress: { log.append($0) }).launch() == nil)
        #expect(titles(log) == [
            "Looking for Inflexa", "Upgrading Inflexa 0.27.0", "Opening Inflexa Pro",
        ])
    }

    @Test("lastLine gives the last line without escapes, and an empty text for no output")
    func lastLineOfOutput() {
        #expect(lastLine(Data()) == "")
        #expect(lastLine(Data("\n\n".utf8)) == "")
        #expect(lastLine(Data("one\ntwo\n".utf8)) == "two")
        #expect(lastLine(Data("a\n10%\r\u{1B}[K100%".utf8)) == "100%")
    }
}

@Suite("macos-launcher: the app owns the server while it runs")
struct ServerTests {
    func inflexa(_ box: Sandbox) -> Inflexa {
        Inflexa(executable: "\(box.searchDirs[0])/inflexa", searchPath: (box.searchDirs + ["/usr/bin:/bin"]).joined(separator: ":"))
    }

    @Test("scenario: Quit stops the server and the containers — inflexa server stop --drain, then inflexa down")
    func quitStops() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa")

        #expect(box.launcher().stop(inflexa(box)) == nil)
        #expect(box.calls() == ["server stop --drain", "down"])
        #expect(try box.tempFiles() == [])
    }

    @Test("scenario: the stop fails — dialog 'Stop' with the output of the stop, and no inflexa down")
    func stopFails() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", commands: [
            "server stop --drain": "echo 'The Inflexa server (pid 42) does not answer at port 8435.' >&2\nexit 1",
        ])

        let failure = box.launcher().stop(inflexa(box))

        #expect(failure == Failure(step: .stop, message: "Inflexa could not stop the server:\n\nThe Inflexa server (pid 42) does not answer at port 8435."))
        #expect(box.calls() == ["server stop --drain"])
        #expect(try box.tempFiles() == [])
    }

    /// A command of the stop that hangs, the message of its dialog, and the calls of the stop.
    struct StopHang: Sendable, CustomTestStringConvertible {
        let command: String
        let message: String
        let calls: [String]
        var testDescription: String { command }
    }

    @Test(
        "scenario: the stop hangs — the app sends SIGTERM to the command of the stop after the stop limit, dialog 'Stop', and runs no command after it",
        arguments: [
            StopHang(command: "server stop --drain", message: "Inflexa could not stop the server:", calls: ["server stop --drain"]),
            StopHang(command: "down", message: "Inflexa could not stop the containers:", calls: ["server stop --drain", "down"]),
        ]
    )
    func stopHangs(_ given: StopHang) throws {
        try untilHangReached(from: 0.2) { limit in
            let box = try Sandbox()
            let printed = "\(box.records)/stop.printed"
            try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", commands: [
                given.command: "echo 'Waiting for the end.'\ntouch \(box.quote(printed))\nexec sleep 60",
            ])
            let limits = Limits(loginShell: 60, version: 60, upgrade: 60, stop: limit, open: 60, grace: sigtermGrace)

            let begin = Date()
            let failure = try #require(box.launcher(limits: limits).stop(inflexa(box)))
            let elapsed = Date().timeIntervalSince(begin)

            // The limit is the same for each command of the stop. Under load the app can end a command before its
            // first line, `server stop --drain` too, thus only the record of the hang shows which command it ended.
            #expect(failure.step == .stop)
            #expect(failure.message.hasPrefix("Inflexa could not stop the "))
            #expect(given.calls.starts(with: box.calls() ?? []))
            #expect(elapsed >= limits.stop)
            #expect(elapsed < 30)
            #expect(try box.tempFiles() == [])
            guard FileManager.default.fileExists(atPath: printed) else { return false }
            #expect(box.calls() == given.calls)
            #expect(failure == Failure(step: .stop, message: "\(given.message)\n\nWaiting for the end."))
            return true
        }
    }

    @Test("scenario: inflexa gui hangs — the app sends SIGTERM to inflexa gui after the open limit, and dialog 'Open'")
    func guiHangs() throws {
        try untilHangReached(from: 0.2) { limit in
            let box = try Sandbox()
            let printed = "\(box.records)/gui.printed"
            try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", commands: [
                "gui": "echo 'Waiting for the server.'\ntouch \(box.quote(printed))\nexec sleep 60",
            ])
            let limits = Limits(loginShell: 60, version: 60, upgrade: 60, stop: 60, open: limit, grace: sigtermGrace)

            let begin = Date()
            let failure = try #require(box.launcher(limits: limits).open(inflexa(box)))
            let elapsed = Date().timeIntervalSince(begin)

            #expect(failure.step == .open)
            #expect(failure.message.hasPrefix("Inflexa could not open Inflexa Pro:"))
            #expect(elapsed >= limits.open)
            #expect(elapsed < 30)
            #expect(try box.tempFiles() == [])
            guard FileManager.default.fileExists(atPath: printed) else { return false }
            #expect(box.calls() == ["gui"])
            #expect(failure == Failure(step: .open, message: "Inflexa could not open Inflexa Pro:\n\nWaiting for the server."))
            return true
        }
    }

    @Test("scenario: a child ignores SIGTERM — the app sends SIGTERM to inflexa gui, then SIGKILL after the grace, and the command ended before the dialog 'Open' shows")
    func guiIgnoresTerm() throws {
        try untilHangReached(from: 0.2) { limit in
            let box = try Sandbox()
            let trapped = "\(box.records)/gui.trapped"
            // A signal set to SIG_IGN stays ignored across exec, thus the sleep ignores SIGTERM and keeps the pid of the child.
            try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", commands: [
                "gui": "trap '' TERM\necho $$ >\(box.quote(trapped))\nexec sleep 60",
            ])
            let limits = Limits(loginShell: 60, version: 60, upgrade: 60, stop: 60, open: limit, grace: 0.3)

            let begin = Date()
            let failure = try #require(box.launcher(limits: limits).launch())
            let elapsed = Date().timeIntervalSince(begin)

            #expect(failure.step == .open)
            #expect(failure.message.hasPrefix("Inflexa could not open Inflexa Pro:"))
            #expect(elapsed < 30)
            #expect(try box.tempFiles() == [])
            // A SIGTERM before the trap ends the child before the grace.
            guard let pid = box.recorded("gui.trapped").flatMap({ pid_t($0.trimmingCharacters(in: .whitespacesAndNewlines)) }) else {
                return false
            }
            #expect(box.calls() == ["gui"])
            #expect(elapsed >= limits.open + limits.grace)
            expectGone(pid)
            return true
        }
    }

    @Test("scenario: A child stops — inflexa gui stops itself, the app sends SIGKILL after the grace, the dialog 'Open' comes within the limit and two graces, and the command ended")
    func guiStopsItself() throws {
        try untilHangReached(from: 0.2) { limit in
            let box = try Sandbox()
            let stopping = "\(box.records)/gui.stopping"
            // The trap drops a SIGTERM that comes between the record and the stop. A stopped child holds each later
            // SIGTERM until a SIGCONT, thus only SIGKILL ends it.
            try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", commands: [
                "gui": "trap '' TERM\necho $$ >\(box.quote(stopping))\nkill -STOP $$",
            ])
            let limits = Limits(loginShell: 60, version: 60, upgrade: 60, stop: 60, open: limit, grace: 0.3)
            let launcher = box.launcher(limits: limits)
            let bound = limits.open + 2 * limits.grace + childExitLimit

            let begin = Date()
            let returned = try #require(bounded(bound) { launcher.launch() }, "launch() did not return within \(bound) s")
            let elapsed = Date().timeIntervalSince(begin)

            #expect(returned == Failure(step: .open, message: "Inflexa could not open Inflexa Pro:"))
            #expect(try box.tempFiles() == [])
            // A SIGTERM before the trap ends the child before the grace.
            guard let pid = box.recorded("gui.stopping").flatMap({ pid_t($0.trimmingCharacters(in: .whitespacesAndNewlines)) }) else {
                return false
            }
            #expect(box.calls() == ["gui"])
            #expect(elapsed >= limits.open + limits.grace)
            expectGone(pid)
            return true
        }
    }

    @Test("the production limits are the ones of the spec — upgrade 900 s, stop 180 s, gui 300 s, grace 2 s, login shell 5 s, version 10 s")
    func productionLimits() {
        let limits = Limits.production
        #expect([limits.upgrade, limits.stop, limits.open, limits.grace, limits.loginShell, limits.version] == [900, 180, 300, 2, 5, 10])
    }

    @Test("scenario: inflexa down fails — dialog 'Stop' with the output of inflexa down")
    func downFails() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", commands: [
            "server stop --drain": "echo 'Stopped the Inflexa server (pid 42).'\nexit 0",
            "down": "echo 'Cannot connect to the Docker daemon.' >&2\nexit 1",
        ])

        let failure = box.launcher().stop(inflexa(box))

        #expect(failure == Failure(step: .stop, message: "Inflexa could not stop the containers:\n\nCannot connect to the Docker daemon."))
        #expect(box.calls() == ["server stop --drain", "down"])
    }

    @Test("the stop and the open with no temporary file — the dialog names the step of the call, and no child runs")
    func noTempFile() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa")
        let launcher = box.launcher(tempDir: "\(box.root)/missing")

        #expect(launcher.stop(inflexa(box)) == Failure(step: .stop, message: "The app cannot make a temporary file."))
        #expect(launcher.open(inflexa(box)) == Failure(step: .open, message: "The app cannot make a temporary file."))
        #expect(box.calls() == nil)
    }
}

/// The values that a callback of `Session` gets, from the thread of the queue.
final class Received<T: Sendable>: @unchecked Sendable {
    // The lock guards `items`, thus the class is safe to share across threads.
    private let lock = NSLock()
    private var items: [T] = []
    private let arrived = DispatchSemaphore(value: 0)

    func append(_ item: T) {
        lock.lock()
        items.append(item)
        lock.unlock()
        arrived.signal()
    }

    var values: [T] {
        lock.lock()
        defer { lock.unlock() }
        return items
    }

    /// Waits for the next value. The limit only ends a test that hangs, and a run that passes never reaches it.
    func next(within seconds: Double = 60) -> Bool {
        arrived.wait(timeout: .now() + seconds) == .success
    }
}

/// The failure that a `done` of `Session` got, and the calls of the fake inflexa at that time.
struct Done: Equatable, Sendable {
    let failure: Failure?
    let calls: [String]?
}

@Suite("macos-launcher: the app owns the server while it runs, through Session")
struct SessionTests {
    func done(_ box: Sandbox, into received: Received<Done>) -> @Sendable (Failure?) -> Void {
        { failure in received.append(Done(failure: failure, calls: box.calls())) }
    }

    /// A child body that waits for the file `release`, then runs `then`. It exits 9 after 60 s, thus a test that
    /// never releases it ends.
    func untilReleased(_ box: Sandbox, then: String) -> String {
        """
        for ((n = 0; n < 1200; n++)); do
            if [ -e \(box.quote("\(box.records)/release")) ]; then
                \(then)
            fi
            sleep 0.05
        done
        exit 9
        """
    }

    /// An install.sh that records its start, waits for the file `release`, then copies the fake inflexa into
    /// ~/.local/bin. With `fails`, it prints an error and exits 3 after the release, and copies nothing.
    func blockingInstaller(_ box: Sandbox, fails: Bool = false) throws {
        try box.fakeInflexa(at: "\(box.stash)/inflexa")
        let then = fails
            ? "echo 'curl: (6) Could not resolve host' >&2; exit 3"
            : "cp \(box.quote("\(box.stash)/inflexa")) \(box.quote("\(box.searchDirs[0])/inflexa")); exit 0"
        try box.fakeInstaller(untilReleased(box, then: then))
    }

    /// Waits until the file `name` of the records exists.
    func waitFor(_ box: Sandbox, _ name: String) throws {
        let deadline = Date().addingTimeInterval(60)
        while box.recorded(name) == nil {
            try #require(Date() < deadline, "\(name) never appeared")
            Thread.sleep(forTimeInterval: 0.02)
        }
    }

    func release(_ box: Sandbox) {
        FileManager.default.createFile(atPath: "\(box.records)/release", contents: nil)
    }

    /// Starts the session and waits for the `done` of the launch.
    func launched(_ box: Sandbox, _ session: Session) throws -> Done {
        let launch = Received<Done>()
        session.launch(done: done(box, into: launch))
        try #require(launch.next(), "the launch never called done")
        return launch.values[0]
    }

    /// Quits the session and waits for its `done`.
    func quit(_ box: Sandbox, _ session: Session) throws -> Done {
        let quit = Received<Done>()
        session.quit(done: done(box, into: quit))
        try #require(quit.next(), "the quit never called done")
        return quit.values[0]
    }

    @Test("scenario: a click opens a tab — a click after the first open runs inflexa gui again and returns true")
    func clickOpensTab() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa")
        let session = Session(launcher: box.launcher())
        let failed = Received<Failure>()

        #expect(try launched(box, session) == Done(failure: nil, calls: ["gui"]))
        #expect(session.reopen { failed.append($0) })
        // The quit runs after the click on the serial queue, thus its done comes after the gui of the click.
        #expect(try quit(box, session) == Done(failure: nil, calls: ["gui", "gui", "server stop --drain", "down"]))
        #expect(failed.values == [])
        #expect(box.lines("inflexa.notifier") == ["1", "1", "1", "1"])
        #expect(box.recorded("inflexa.env-path") == (box.searchDirs + ["/usr/bin:/bin"]).joined(separator: ":"))
    }

    @Test("a click whose inflexa gui fails gives the failure of the open to failed, and the session stays open")
    func clickFails() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", commands: [
            "gui": """
            if [ -e \(box.quote("\(box.records)/gui.once")) ]; then echo 'Error: the server does not answer' >&2; exit 1; fi
            touch \(box.quote("\(box.records)/gui.once"))
            exit 0
            """,
        ])
        let session = Session(launcher: box.launcher())
        let failed = Received<Failure>()

        #expect(try launched(box, session).failure == nil)
        #expect(session.reopen { failed.append($0) })
        #expect(failed.next())
        #expect(failed.values == [Failure(step: .open, message: "Inflexa could not open Inflexa Pro:\n\nError: the server does not answer")])
        #expect(session.reopen { failed.append($0) })
        #expect(try quit(box, session) == Done(failure: nil, calls: ["gui", "gui", "gui", "server stop --drain", "down"]))
    }

    @Test("scenario: inflexa gui hangs — a click whose gui hangs gives the failure of the open, and a Quit after it still runs the stop")
    func clickGuiHangs() throws {
        try untilHangReached(from: 0.2) { limit in
            let box = try Sandbox()
            let printed = "\(box.records)/gui.printed"
            try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", commands: [
                "gui": """
                if [ ! -e \(box.quote("\(box.records)/gui.once")) ]; then touch \(box.quote("\(box.records)/gui.once")); exit 0; fi
                echo 'Waiting for the server.'
                touch \(box.quote(printed))
                exec sleep 60
                """,
            ])
            let limits = Limits(loginShell: 60, version: 60, upgrade: 60, stop: 60, open: limit, grace: sigtermGrace)
            let session = Session(launcher: box.launcher(limits: limits))
            let failed = Received<Failure>()

            // Under load the first gui can pass a short limit before its first line. That attempt does not count.
            guard try launched(box, session).failure == nil else { return false }
            let begin = Date()
            #expect(session.reopen { failed.append($0) })
            let gave = failed.next()
            let elapsed = Date().timeIntervalSince(begin)
            #expect(elapsed >= limits.open)
            #expect(elapsed < 30)
            try #require(gave, "the click never gave its failure")
            let quitDone = try quit(box, session)

            #expect(failed.values.map(\.step) == [.open])
            #expect(quitDone.failure == nil)
            #expect(quitDone.calls?.suffix(2) == ["server stop --drain", "down"])
            guard FileManager.default.fileExists(atPath: printed) else { return false }
            #expect(failed.values == [Failure(step: .open, message: "Inflexa could not open Inflexa Pro:\n\nWaiting for the server.")])
            #expect(quitDone.calls == ["gui", "gui", "server stop --drain", "down"])
            return true
        }
    }

    @Test("scenario: a click fails after a Quit — no failure of the open, and the Quit runs the stop")
    func clickFailsAfterQuit() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", commands: [
            "gui": """
            if [ ! -e \(box.quote("\(box.records)/gui.once")) ]; then touch \(box.quote("\(box.records)/gui.once")); exit 0; fi
            touch \(box.quote("\(box.records)/gui.ran"))
            \(untilReleased(box, then: "echo 'Error: the server does not answer' >&2; exit 1"))
            """,
        ])
        let session = Session(launcher: box.launcher())
        let failed = Received<Failure>()
        let quit = Received<Done>()

        #expect(try launched(box, session).failure == nil)
        #expect(session.reopen { failed.append($0) })
        try waitFor(box, "gui.ran")
        session.quit(done: done(box, into: quit))
        release(box)
        try #require(quit.next(), "the quit never called done")

        #expect(quit.values == [Done(failure: nil, calls: ["gui", "gui", "server stop --drain", "down"])])
        // The click ran before the quit on the serial queue, thus a failure of the click would be here already.
        #expect(failed.values == [])
    }

    @Test("scenario: a click before the first open — reopen returns false and runs no inflexa gui")
    func clickBeforeFirstOpen() throws {
        let box = try Sandbox()
        try blockingInstaller(box)
        let session = Session(launcher: box.launcher())
        let launch = Received<Done>()
        let failed = Received<Failure>()

        session.launch(done: done(box, into: launch))
        try waitFor(box, "installer.ran")
        #expect(!session.reopen { failed.append($0) })
        release(box)
        try #require(launch.next())

        #expect(launch.values == [Done(failure: nil, calls: ["gui"])])
        #expect(try quit(box, session) == Done(failure: nil, calls: ["gui", "server stop --drain", "down"]))
        #expect(failed.values == [])
    }

    @Test("scenario: Quit stops the server and the containers — inflexa server stop --drain, then inflexa down")
    func quitStops() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa")
        let session = Session(launcher: box.launcher())

        #expect(try launched(box, session).failure == nil)
        #expect(try quit(box, session) == Done(failure: nil, calls: ["gui", "server stop --drain", "down"]))
        #expect(!session.reopen { _ in })
        #expect(try box.tempFiles() == [])
    }

    @Test("scenario: Quit while the start runs — no inflexa gui, then the stop after the install, and no done of the launch")
    func quitWhileStartRuns() throws {
        let box = try Sandbox()
        try blockingInstaller(box)
        let session = Session(launcher: box.launcher())
        let launch = Received<Done>()
        let quit = Received<Done>()

        session.launch(done: done(box, into: launch))
        try waitFor(box, "installer.ran")
        session.quit(done: done(box, into: quit))
        #expect(!session.reopen { _ in })
        release(box)
        try #require(quit.next(), "the quit never called done")

        #expect(quit.values == [Done(failure: nil, calls: ["server stop --drain", "down"])])
        // The launch ran before the quit on the serial queue, thus a done of the launch would be here already.
        #expect(launch.values == [])
        #expect(box.recorded("inflexa.path") == String(repeating: "\(box.searchDirs[0])/inflexa\n", count: 2))
    }

    @Test("scenario: the start fails after a Quit — no done of the launch, and the Quit runs no stop")
    func startFailsAfterQuit() throws {
        let box = try Sandbox()
        try blockingInstaller(box, fails: true)
        let session = Session(launcher: box.launcher())
        let launch = Received<Done>()
        let quit = Received<Done>()

        session.launch(done: done(box, into: launch))
        try waitFor(box, "installer.ran")
        session.quit(done: done(box, into: quit))
        release(box)
        try #require(quit.next(), "the quit never called done")

        #expect(quit.values == [Done(failure: nil, calls: nil)])
        // The launch ran before the quit on the serial queue, thus a done of the launch would be here already.
        #expect(launch.values == [])
    }

    /// Starts the session with a first `inflexa gui` that waits for the release, quits while it runs, then releases it
    /// to run `then`. Returns each `done` of the launch and the `done` of the Quit, after the Quit's `done` came.
    func quitDuringFirstOpen(_ box: Sandbox, gui then: String, commands: [String: String] = [:]) throws -> (launch: [Done], quit: Done) {
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", commands: commands.merging([
            "gui": "touch \(box.quote("\(box.records)/gui.ran"))\n" + untilReleased(box, then: then),
        ]) { _, gui in gui })
        let session = Session(launcher: box.launcher())
        let launch = Received<Done>()
        let quit = Received<Done>()

        session.launch(done: done(box, into: launch))
        try waitFor(box, "gui.ran")
        session.quit(done: done(box, into: quit))
        #expect(!session.reopen { _ in })
        release(box)
        try #require(quit.next(), "the quit never called done")
        // The launch ran before the quit on the serial queue, thus a done of the launch would be here already.
        return (launch.values, quit.values[0])
    }

    @Test("scenario: the first open fails after a Quit — no done of the launch, and the Quit runs the stop one time")
    func firstOpenFailsAfterQuit() throws {
        let box = try Sandbox()

        let (launch, quit) = try quitDuringFirstOpen(box, gui: "echo 'Error: no container runtime (docker or podman)' >&2; exit 2")

        #expect(launch == [])
        #expect(quit == Done(failure: nil, calls: ["gui", "server stop --drain", "down"]))
    }

    @Test("scenario: the first open fails after a Quit — the stop fails, and the done of the Quit gets the failure of the stop")
    func firstOpenFailsAfterQuitStopFails() throws {
        let box = try Sandbox()

        let (launch, quit) = try quitDuringFirstOpen(
            box,
            gui: "echo 'Error: no container runtime (docker or podman)' >&2; exit 2",
            commands: ["server stop --drain": "echo 'The Inflexa server (pid 42) does not answer at port 8435.' >&2\nexit 1"]
        )

        #expect(launch == [])
        #expect(quit == Done(
            failure: Failure(step: .stop, message: "Inflexa could not stop the server:\n\nThe Inflexa server (pid 42) does not answer at port 8435."),
            calls: ["gui", "server stop --drain"]
        ))
    }

    /// Starts the session with a first `inflexa gui` that exits 2, quits while the `inflexa server stop --drain` of
    /// the failed open runs, then releases that stop to run `then`. Returns each `done` of the launch and each `done`
    /// of the Quit, after the first `done` of the Quit came.
    func quitDuringStopOfFailedOpen(_ box: Sandbox, stop then: String) throws -> (launch: [Done], quit: [Done]) {
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", commands: [
            "gui": "echo 'Error: no container runtime (docker or podman)' >&2\nexit 2",
            "server stop --drain": "touch \(box.quote("\(box.records)/stop.ran"))\n" + untilReleased(box, then: then),
        ])
        let session = Session(launcher: box.launcher())
        let launch = Received<Done>()
        let quit = Received<Done>()

        session.launch(done: done(box, into: launch))
        try waitFor(box, "stop.ran")
        session.quit(done: done(box, into: quit))
        release(box)
        try #require(quit.next(), "the quit never called done")
        // The launch ran before the quit on the serial queue, thus a done of the launch would be here already.
        return (launch.values, quit.values)
    }

    @Test("scenario: a Quit during the stop after a failed first open — the Quit gets the result of that stop, and no second stop runs")
    func quitDuringStopOfFailedOpen() throws {
        let box = try Sandbox()

        let (launch, quit) = try quitDuringStopOfFailedOpen(box, stop: "exit 0")

        #expect(launch == [])
        #expect(quit == [Done(failure: nil, calls: ["gui", "server stop --drain", "down"])])
    }

    @Test("scenario: a Quit during the stop after a failed first open — that stop fails, and the done of the Quit gets the failure of the stop")
    func quitDuringStopOfFailedOpenStopFails() throws {
        let box = try Sandbox()

        let (launch, quit) = try quitDuringStopOfFailedOpen(
            box,
            stop: "echo 'The Inflexa server (pid 42) does not answer at port 8435.' >&2; exit 1"
        )

        #expect(launch == [])
        #expect(quit == [Done(
            failure: Failure(step: .stop, message: "Inflexa could not stop the server:\n\nThe Inflexa server (pid 42) does not answer at port 8435."),
            calls: ["gui", "server stop --drain"]
        )])
    }

    @Test("a Quit while the first open succeeds — no done of the launch, and the Quit runs the stop after the open")
    func firstOpenSucceedsAfterQuit() throws {
        let box = try Sandbox()

        let (launch, quit) = try quitDuringFirstOpen(box, gui: "exit 0")

        #expect(launch == [])
        #expect(quit == Done(failure: nil, calls: ["gui", "server stop --drain", "down"]))
    }

    @Test("scenario: the first open fails — the stop runs, then done gets the failure of the open")
    func firstOpenFails() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", commands: [
            "gui": "echo 'Error: no container runtime (docker or podman)' >&2\nexit 2",
        ])
        let session = Session(launcher: box.launcher())

        #expect(try launched(box, session) == Done(
            failure: Failure(step: .open, message: "Inflexa could not open Inflexa Pro:\n\nError: no container runtime (docker or podman)"),
            calls: ["gui", "server stop --drain", "down"]
        ))
        #expect(!session.reopen { _ in })
        #expect(try box.tempFiles() == [])
    }

    @Test("scenario: the first open fails — the stop fails, the dialog of the open shows the output of gui, then the output of the stop, and no inflexa down")
    func firstOpenFailsStopFails() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", commands: [
            "gui": "echo 'Error: no container runtime (docker or podman)' >&2\nexit 2",
            "server stop --drain": "echo 'The Inflexa server (pid 42) does not answer at port 8435.' >&2\nexit 1",
        ])
        let session = Session(launcher: box.launcher())
        let launch = Received<Done>()

        session.launch(done: done(box, into: launch))
        try #require(launch.next(), "the launch never called done")

        #expect(launch.values == [Done(
            failure: Failure(step: .open, message: """
            Inflexa could not open Inflexa Pro:

            Error: no container runtime (docker or podman)

            Inflexa could not stop the server:

            The Inflexa server (pid 42) does not answer at port 8435.
            """),
            calls: ["gui", "server stop --drain"]
        )])
        #expect(!session.reopen { _ in })
        #expect(try box.tempFiles() == [])
    }

    @Test("scenario: the first open fails — the upgrade and the stop fail too, and the dialog shows gui, then the upgrade, then the stop")
    func upgradeOpenAndStopFail() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", version: "0.27.0\n", commands: [
            "upgrade": "echo 'upgrade: could not reach github.com' >&2\nexit 1",
            "gui": "echo 'Error: no container runtime (docker or podman)' >&2\nexit 2",
            "server stop --drain": "echo 'The Inflexa server (pid 42) does not answer at port 8435.' >&2\nexit 1",
        ])
        let session = Session(launcher: box.launcher(appVersion: "0.28.0"))

        #expect(try launched(box, session) == Done(
            failure: Failure(step: .open, message: """
            Inflexa could not open Inflexa Pro:

            Error: no container runtime (docker or podman)

            The upgrade of Inflexa 0.27.0 failed:

            upgrade: could not reach github.com

            Inflexa could not stop the server:

            The Inflexa server (pid 42) does not answer at port 8435.
            """),
            calls: ["--version", "upgrade", "gui", "server stop --drain"]
        ))
    }

    @Test("scenario: the upgrade fails and the open fails — the dialog shows the output of gui, then the output of the upgrade")
    func upgradeAndOpenFail() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", version: "0.27.0\n", commands: [
            "upgrade": "echo 'upgrade: could not reach github.com' >&2\nexit 1",
            "gui": "echo 'Error: no container runtime (docker or podman)' >&2\nexit 2",
        ])
        let session = Session(launcher: box.launcher(appVersion: "0.28.0"))

        #expect(try launched(box, session) == Done(
            failure: Failure(step: .open, message: """
            Inflexa could not open Inflexa Pro:

            Error: no container runtime (docker or podman)

            The upgrade of Inflexa 0.27.0 failed:

            upgrade: could not reach github.com
            """),
            calls: ["--version", "upgrade", "gui", "server stop --drain", "down"]
        ))
    }

    @Test("an older npm inflexa, no npm in the PATH, and a failed open — the dialog holds the output of gui, then the reason of no upgrade")
    func npmMissingAndOpenFails() throws {
        let box = try Sandbox()
        let prefix = try box.npmPrefix(version: "0.27.0\n")
        try box.fakeInflexa(at: "\(prefix)/lib/node_modules/@inflexa-ai/inflexa/bin/inflexa.js", version: "0.27.0\n", commands: [
            "gui": "echo 'Error: no container runtime (docker or podman)' >&2\nexit 2",
        ])
        let session = Session(launcher: box.launcher(inheritedPath: "\(prefix)/bin:/usr/bin:/bin", appVersion: "0.28.0"))
        let searchPath = (box.searchDirs + ["\(prefix)/bin:/usr/bin:/bin"]).joined(separator: ":")

        #expect(try launched(box, session) == Done(
            failure: Failure(step: .open, message: """
            Inflexa could not open Inflexa Pro:

            Error: no container runtime (docker or podman)

            The app did not upgrade Inflexa 0.27.0: it found no npm in \(searchPath).
            """),
            calls: ["--version", "gui", "server stop --drain", "down"]
        ))
    }

    @Test("scenario: the upgrade fails — done gets nil after gui opens with the installed inflexa")
    func upgradeFailsOpenSucceeds() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", version: "0.27.0\n", commands: [
            "upgrade": "echo 'upgrade: could not reach github.com' >&2\nexit 1",
        ])
        let session = Session(launcher: box.launcher(appVersion: "0.28.0"))

        #expect(try launched(box, session) == Done(failure: nil, calls: ["--version", "upgrade", "gui"]))
    }

    @Test("a failed start gives its failure to done, and a later Quit runs no child")
    func startFails() throws {
        let box = try Sandbox()
        try box.fakeInstaller("echo 'curl: (6) Could not resolve host' >&2\nexit 3")
        let session = Session(launcher: box.launcher())

        #expect(try launched(box, session) == Done(
            failure: Failure(step: .install, message: "The install of Inflexa failed:\n\ncurl: (6) Could not resolve host"),
            calls: nil
        ))
        #expect(!session.reopen { _ in })
        #expect(try quit(box, session) == Done(failure: nil, calls: nil))
    }

    @Test("scenario: the stop fails — Quit gives the failure of the stop and runs no inflexa down")
    func stopFails() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", commands: [
            "server stop --drain": "echo 'The Inflexa server (pid 42) does not answer at port 8435.' >&2\nexit 1",
        ])
        let session = Session(launcher: box.launcher())

        #expect(try launched(box, session).failure == nil)
        #expect(try quit(box, session) == Done(
            failure: Failure(step: .stop, message: "Inflexa could not stop the server:\n\nThe Inflexa server (pid 42) does not answer at port 8435."),
            calls: ["gui", "server stop --drain"]
        ))
    }

    @Test("scenario: inflexa down fails — Quit gives the failure of inflexa down")
    func downFails() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", commands: [
            "down": "echo 'Cannot connect to the Docker daemon.' >&2\nexit 1",
        ])
        let session = Session(launcher: box.launcher())

        #expect(try launched(box, session).failure == nil)
        #expect(try quit(box, session) == Done(
            failure: Failure(step: .stop, message: "Inflexa could not stop the containers:\n\nCannot connect to the Docker daemon."),
            calls: ["gui", "server stop --drain", "down"]
        ))
    }
}

/// The output file of one child: the child writes to `fd`, and the test reads `text`. The file goes at deinit.
final class ChildOutput {
    let path: String
    let fd: Int32

    init() throws {
        path = FileManager.default.temporaryDirectory.appendingPathComponent("inflexa-pro-child-\(UUID().uuidString)").path
        fd = open(path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0o600)
        let error = errno
        try #require(fd >= 0, "open \(path): \(String(cString: strerror(error)))")
    }

    deinit {
        close(fd)
        unlink(path)
    }

    var text: String { (try? String(contentsOfFile: path, encoding: .utf8)) ?? "" }
}

/// Far above the exit of a short child under load. A child that a signal must end and that does not end makes the
/// test wait this long, then fail.
let childExitLimit: Double = 10

@Suite("macos-launcher: a child that the app spawns and reaps itself")
struct ChildTests {
    /// Spawns `/bin/sh -c script` with stdout and stderr to `output`.
    func shell(_ script: String, _ output: ChildOutput, stderr: Bool = true) throws -> Child {
        try Child("/bin/sh", ["-c", script], environment: ["PATH": "/usr/bin:/bin"], stdout: output.fd, stderr: stderr ? output.fd : nil)
    }

    @Test("scenario: A child ends at its limit — after the reap, signal(SIGTERM) returns false and calls no kill")
    func noSignalAfterReap() throws {
        let output = try ChildOutput()
        let child = try Child("/usr/bin/true", [], environment: [:], stdout: output.fd, stderr: nil)

        #expect(child.wait(until: .now() + childExitLimit))
        #expect(child.status == 0)
        // A kill on the freed pid sets errno to ESRCH, thus an errno that stays 0 shows that signal called no kill.
        errno = 0
        let sent = child.signal(SIGTERM)
        let error = errno
        #expect(!sent)
        #expect(error == 0)
        // The reap freed the pid: no zombie keeps it.
        expectGone(child.pid)
    }

    @Test("scenario: A child ends at its limit — before the exit, signal(SIGTERM) returns true, the child ends, and the status is nil")
    func signalBeforeReap() throws {
        let output = try ChildOutput()
        let child = try Child("/bin/sleep", ["60"], environment: [:], stdout: output.fd, stderr: nil)
        defer {
            child.signal(SIGKILL)
            _ = child.wait(until: .now() + childExitLimit)
        }

        #expect(!child.wait(until: .now() + 0.05))
        #expect(child.status == nil)
        #expect(child.signal(SIGTERM))
        #expect(child.wait(until: .now() + childExitLimit))
        #expect(child.status == nil)
        #expect(!child.signal(SIGTERM))
        expectGone(child.pid)
    }

    @Test("wait stays true after the reap — each later call returns true at once")
    func waitAfterReap() throws {
        let output = try ChildOutput()
        let child = try Child("/usr/bin/true", [], environment: [:], stdout: output.fd, stderr: nil)

        #expect(child.wait(until: .now() + childExitLimit))
        #expect(child.wait(until: .now()))
        #expect(child.wait(until: .now()))
    }

    @Test("the status is the exit status of the child, 0 to 255", arguments: [0, 1, 7, 255])
    func exitStatus(_ code: Int32) throws {
        let output = try ChildOutput()
        let child = try shell("exit \(code)", output)

        #expect(child.wait(until: .now() + childExitLimit))
        #expect(child.status == code)
    }

    @Test("a spawn of a missing executable throws SpawnError with the executable and the text of ENOENT")
    func missingExecutable() throws {
        let output = try ChildOutput()
        let missing = FileManager.default.temporaryDirectory.appendingPathComponent("inflexa-pro-missing-\(UUID().uuidString)").path

        let error = try #require(throws: SpawnError.self) {
            try Child(missing, [], environment: [:], stdout: output.fd, stderr: nil)
        }
        #expect(error.executable == missing)
        #expect(error.code == ENOENT)
        #expect(error.localizedDescription == "\(missing): No such file or directory")
    }

    @Test("a stdout that is not a descriptor throws SpawnError with the executable and the text of EBADF before the spawn")
    func badStdout() throws {
        let error = try #require(throws: SpawnError.self) {
            try Child("/usr/bin/true", [], environment: [:], stdout: -1, stderr: nil)
        }
        #expect(error.executable == "/usr/bin/true")
        #expect(error.code == EBADF)
        #expect(error.localizedDescription == "/usr/bin/true: Bad file descriptor")
    }

    @Test("the child gets stdin from /dev/null, stdout and stderr to the given descriptor, and its environment")
    func standardDescriptors() throws {
        let output = try ChildOutput()
        let child = try Child(
            "/bin/sh", ["-c", "[ /dev/fd/0 -ef /dev/null ] && echo stdin-null; echo out; echo err >&2; echo \"$MARK\""],
            environment: ["MARK": "given"], stdout: output.fd, stderr: output.fd
        )

        #expect(child.wait(until: .now() + childExitLimit))
        #expect(child.status == 0)
        #expect(output.text == "stdin-null\nout\nerr\ngiven\n")
    }

    @Test("with no stderr descriptor, stderr goes to /dev/null and not to stdout")
    func stderrToDevNull() throws {
        let output = try ChildOutput()
        let child = try shell("[ /dev/fd/2 -ef /dev/null ] && echo stderr-null; echo out; echo err >&2", output, stderr: false)

        #expect(child.wait(until: .now() + childExitLimit))
        #expect(output.text == "stderr-null\nout\n")
    }

    @Test("the child gets no descriptor of the app except 0, 1, and 2 — also one without O_CLOEXEC")
    func noInheritedDescriptor() throws {
        let output = try ChildOutput()
        let leak = open("/dev/null", O_RDONLY)
        try #require(leak > 2)
        defer { close(leak) }
        try #require(fcntl(leak, F_GETFD) & FD_CLOEXEC == 0)

        let child = try shell("for n in 0 1 2 \(leak); do if [ -e /dev/fd/$n ]; then echo \"$n open\"; else echo \"$n closed\"; fi; done", output)

        #expect(child.wait(until: .now() + childExitLimit))
        #expect(output.text == "0 open\n1 open\n2 open\n\(leak) closed\n")
    }

    @Test("the child leads a process group of its own")
    func ownProcessGroup() throws {
        let output = try ChildOutput()
        let child = try Child("/bin/sleep", ["60"], environment: [:], stdout: output.fd, stderr: nil)
        defer {
            child.signal(SIGKILL)
            _ = child.wait(until: .now() + childExitLimit)
        }

        #expect(getpgid(child.pid) == child.pid)
        #expect(getpgrp() != child.pid)
    }

    @Test("the child blocks no signal — a SIGTERM that the spawning thread blocks still ends the child")
    func emptySignalMask() throws {
        let output = try ChildOutput()
        // The signal mask is a state of the thread, thus this block changes no other test. posix_spawn copies the mask
        // of this thread unless the app sets the mask of the child.
        var term = sigset_t()
        var previous = sigset_t()
        sigemptyset(&term)
        sigaddset(&term, SIGTERM)
        try #require(pthread_sigmask(SIG_BLOCK, &term, &previous) == 0)
        let child: Child
        do {
            defer { pthread_sigmask(SIG_SETMASK, &previous, nil) }
            child = try Child("/bin/sleep", ["60"], environment: [:], stdout: output.fd, stderr: nil)
        }
        defer {
            child.signal(SIGKILL)
            _ = child.wait(until: .now() + childExitLimit)
        }

        #expect(child.signal(SIGTERM))
        #expect(child.wait(until: .now() + childExitLimit))
        #expect(child.status == nil)
    }

    @Test("the child gets the default action for each signal — a SIGUSR2 that the app ignores still ends the child")
    func defaultSignalActions() throws {
        let output = try ChildOutput()
        // An ignored signal stays ignored across exec, thus posix_spawn copies SIG_IGN of the app unless the app sets the
        // default action of the child. No other test uses SIGUSR2, thus the short change of the action of the process
        // changes no other test.
        var ignore = sigaction()
        ignore.__sigaction_u.__sa_handler = SIG_IGN
        var previous = sigaction()
        try #require(sigaction(SIGUSR2, &ignore, &previous) == 0)
        let child: Child
        do {
            defer { sigaction(SIGUSR2, &previous, nil) }
            child = try Child("/bin/sleep", ["60"], environment: [:], stdout: output.fd, stderr: nil)
        }
        defer {
            child.signal(SIGKILL)
            _ = child.wait(until: .now() + childExitLimit)
        }

        #expect(child.signal(SIGUSR2))
        #expect(child.wait(until: .now() + childExitLimit))
        #expect(child.status == nil)
    }

    @Test("scenario: A child stops — a child that stops itself gives no exit, signal(SIGKILL) returns at once and ends it, and the status is nil")
    func stoppedChild() throws {
        let output = try ChildOutput()
        let child = try shell("kill -STOP $$; sleep 60", output)
        let pid = child.pid

        // WNOWAIT leaves the stop to the child type, and the call returns at the stop.
        let stop = try #require(bounded(childExitLimit) {
            var info = siginfo_t()
            while waitid(P_PID, id_t(pid), &info, WSTOPPED | WEXITED | WNOWAIT) == -1, errno == EINTR {}
            return info.si_code
        }, "the child did not stop itself within \(childExitLimit) s")
        try #require(stop == CLD_STOPPED)

        let early = try #require(bounded(childExitLimit) { child.wait(until: .now() + 0.05) } as Bool?, "wait(until:) did not return at its deadline")
        #expect(!early)
        let sent = try #require(bounded(childExitLimit) { child.signal(SIGKILL) } as Bool?, "signal(SIGKILL) did not return within \(childExitLimit) s")
        #expect(sent)
        let ended = try #require(bounded(childExitLimit) { child.wait(until: .now() + childExitLimit) } as Bool?, "wait(until:) did not return at its deadline")
        #expect(ended)
        #expect(child.status == nil)
        expectGone(pid)
    }

    /// Spawns `executable` with posix_spawn and not with `Child`, thus the test owns the reap and no registration of
    /// the exit occurs before the test makes one. The child gets no descriptor of the test process, thus it holds no
    /// pipe of a different test open.
    func spawnUnregistered(_ executable: String, _ arguments: [String] = []) throws -> pid_t {
        var attributes: posix_spawnattr_t?
        posix_spawnattr_init(&attributes)
        defer { posix_spawnattr_destroy(&attributes) }
        try #require(posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_CLOEXEC_DEFAULT)) == 0)
        let argv = ([executable] + arguments).map { strdup($0) }
        defer { argv.forEach { free($0) } }
        var pid: pid_t = 0
        let code = posix_spawn(&pid, executable, nil, &attributes, argv + [nil], [nil])
        try #require(code == 0, "posix_spawn \(executable): \(String(cString: strerror(code)))")
        return pid
    }

    @Test("registerExit on a live child returns 0, and the queue reports the exit after a SIGKILL")
    func registerExitLive() throws {
        let queue = kqueue()
        try #require(queue >= 0)
        defer { close(queue) }
        let pid = try spawnUnregistered("/bin/sleep", ["60"])
        var raw: Int32 = 0
        defer {
            kill(pid, SIGKILL)
            while waitpid(pid, &raw, 0) == -1, errno == EINTR {}
        }

        #expect(Child.registerExit(queue, pid) == 0)
        var event = kevent()
        var now = timespec(tv_sec: 0, tv_nsec: 0)
        #expect(kevent(queue, nil, 0, &event, 1, &now) == 0, "the queue reported an exit of a live child")
        try #require(kill(pid, SIGKILL) == 0)
        var limit = timespec(tv_sec: Int(childExitLimit), tv_nsec: 0)
        #expect(kevent(queue, nil, 0, &event, 1, &limit) == 1, "the queue did not report the exit within \(childExitLimit) s")
        #expect(event.ident == UInt(pid))
        #expect(event.filter == Int16(EVFILT_PROC))
        #expect(event.fflags & NOTE_EXIT != 0)
    }

    @Test("registerExit on a child that exited and that no one reaped returns ESRCH, and the queue reports nothing")
    func registerExitZombie() throws {
        let queue = kqueue()
        try #require(queue >= 0)
        defer { close(queue) }
        let pid = try spawnUnregistered("/usr/bin/true")
        var raw: Int32 = 0
        defer {
            while waitpid(pid, &raw, 0) == -1, errno == EINTR {}
        }

        // WNOWAIT returns at the exit and leaves the child a zombie, thus its pid stays until the reap above.
        let exit = try #require(bounded(childExitLimit) {
            var info = siginfo_t()
            while waitid(P_PID, id_t(pid), &info, WEXITED | WNOWAIT) == -1, errno == EINTR {}
            return info.si_code
        }, "the child did not exit within \(childExitLimit) s")
        try #require(exit == CLD_EXITED)

        #expect(Child.registerExit(queue, pid) == ESRCH)
        var event = kevent()
        var now = timespec(tv_sec: 0, tv_nsec: 0)
        #expect(kevent(queue, nil, 0, &event, 1, &now) == 0)
    }

    @Test("a child that goes away before the reap — a thread of its own reaps the child, and no zombie keeps the pid")
    func reapAfterDeinit() throws {
        let output = try ChildOutput()
        var child: Child? = try Child("/usr/bin/true", [], environment: [:], stdout: output.fd, stderr: nil)
        let pid = try #require(child?.pid)
        child = nil

        // The reap occurs on a thread of the child type, which gives no event. The poll ends at the first ESRCH, thus
        // only a new process with the same pid within one poll interval can hide the end.
        let deadline = Date() + childExitLimit
        while kill(pid, 0) == 0, Date() < deadline {
            usleep(10_000)
        }
        expectGone(pid)
    }

    @Test("reapLater returns at once for a child that still runs, thus a failed registration does not hold the queue of the caller, and the reap occurs after the SIGKILL")
    func reapLaterReturnsAtOnce() throws {
        let pid = try spawnUnregistered("/bin/sleep", ["60"])

        let returned = bounded(childExitLimit) { Child.reapLater(pid); return true }
        // The SIGKILL comes before each expectation, thus a reap on the calling thread also ends, and no child stays.
        let running = kill(pid, 0) == 0
        let killed = kill(pid, SIGKILL) == 0
        #expect(returned == true, "reapLater did not return at once for a child that still runs")
        #expect(running, "the child ended before the SIGKILL")
        #expect(killed)

        let deadline = Date() + childExitLimit
        while kill(pid, 0) == 0, Date() < deadline {
            usleep(10_000)
        }
        expectGone(pid)
    }
}
