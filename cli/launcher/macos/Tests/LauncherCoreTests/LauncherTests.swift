import Foundation
import Testing
@testable import LauncherCore

/// A temp tree for one test: the search folders, a folder of the inherited PATH, the records of
/// the fakes, the temp folder of the log, and the path of install.sh. The tree goes at deinit.
final class Sandbox {
    let root: String
    let searchDirs: [String]
    let macPath: String
    let records: String
    let stash: String
    let tempDir: String
    let installer: String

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
        for dir in searchDirs + [macPath, records, stash, tempDir] {
            try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        }
    }

    deinit {
        try? FileManager.default.removeItem(atPath: root)
    }

    func launcher(inheritedPath: String = "/usr/bin:/bin", tempDir: String? = nil) -> Launcher {
        Launcher(searchDirs: searchDirs, inheritedPath: inheritedPath, installer: installer, tempDir: tempDir ?? self.tempDir)
    }

    func write(_ path: String, _ text: String) throws {
        try Data(text.utf8).write(to: URL(fileURLWithPath: path))
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: path)
    }

    /// A fake inflexa: it appends its path and its argv to the records of the calls, and records its
    /// PATH. `--help` writes `help` and exits `helpStatus`, `upgrade` runs the shell `upgrade`, and
    /// each other command writes `output` and exits `status`.
    func fakeInflexa(
        at path: String,
        output: String = "",
        status: Int32 = 0,
        help: String = Help.current,
        helpStatus: Int32 = 0,
        upgrade: String = "exit 0"
    ) throws {
        try write(path, """
        #!/bin/bash
        printf '%s\\n' "$0" >>\(quote("\(records)/inflexa.path"))
        printf '%s\\n' "$*" >>\(quote("\(records)/inflexa.calls"))
        printf '%s' "$PATH" >\(quote("\(records)/inflexa.env-path"))
        case "$1" in
        --help)
            printf '%s' \(quote(help))
            exit \(helpStatus)
            ;;
        upgrade)
            \(upgrade)
            ;;
        esac
        printf '%s' \(quote(output))
        exit \(status)

        """)
    }

    /// The argv of each call of a fake inflexa, in order, or nil when no fake inflexa ran.
    func calls() -> [String]? {
        recorded("inflexa.calls").map { $0.split(separator: "\n", omittingEmptySubsequences: false).dropLast().map(String.init) }
    }

    /// A fake command that records that it ran.
    func fakeCommand(at path: String) throws {
        try write(path, "#!/bin/bash\ntouch \(quote("\(records)/\((path as NSString).lastPathComponent).ran"))\n")
    }

    /// A fake install.sh: it records that it ran and its PATH, runs the body, and exits.
    func fakeInstaller(_ body: String) throws {
        try write(installer, """
        #!/bin/bash
        touch \(quote("\(records)/installer.ran"))
        printf '%s' "$PATH" >\(quote("\(records)/installer.env-path"))
        \(body)

        """)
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

        let failure = box.launcher().run()

        #expect(failure == nil)
        #expect(box.recorded("inflexa.path") == "\(box.searchDirs[0])/inflexa\n")
        #expect(box.calls() == ["gui"])
        #expect(box.recorded("installer.ran") == nil)
    }

    @Test("scenario: the first folder wins — ~/.local/bin before /opt/homebrew/bin")
    func firstFolderWins() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa")
        try box.fakeInflexa(at: "\(box.searchDirs[1])/inflexa")

        #expect(box.launcher().run() == nil)
        #expect(box.recorded("inflexa.path") == "\(box.searchDirs[0])/inflexa\n")
    }

    @Test("the search folders come before the PATH of macOS, and inflexa gui inherits that PATH")
    func searchDirsBeforeInheritedPath() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[2])/inflexa")
        try box.fakeInflexa(at: "\(box.macPath)/inflexa")
        let inherited = "\(box.macPath):/usr/bin:/bin"

        #expect(box.launcher(inheritedPath: inherited).run() == nil)
        #expect(box.recorded("inflexa.path") == "\(box.searchDirs[2])/inflexa\n")
        #expect(box.recorded("inflexa.env-path") == (box.searchDirs + [inherited]).joined(separator: ":"))
    }

    @Test("an inflexa only in the PATH of macOS runs with no install")
    func onlyInInheritedPath() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.macPath)/inflexa")
        try box.fakeInstaller("")

        #expect(box.launcher(inheritedPath: "\(box.macPath):/usr/bin:/bin").run() == nil)
        #expect(box.recorded("inflexa.path") == "\(box.macPath)/inflexa\n")
        #expect(box.recorded("installer.ran") == nil)
    }

    @Test("an empty inherited PATH adds no empty folder to the PATH of a child")
    func emptyInheritedPath() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa")

        #expect(box.launcher(inheritedPath: "").run() == nil)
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

        let failure = box.launcher().run()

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

        #expect(box.launcher().run() == nil)
        #expect(box.recorded("log.mode") == "600\n")
    }

    @Test("success — run returns nil and removes the temporary file")
    func successRemovesLog() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", output: "opened\n")

        #expect(box.launcher().run() == nil)
        #expect(try box.tempFiles() == [])
    }

    @Test("scenario: the app cannot make a temporary file — dialog 'Start' with no output, and no search")
    func noTempFile() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa")
        try box.fakeInstaller("")

        let failure = box.launcher(tempDir: "\(box.root)/missing").run()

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

        let failure = box.launcher().run()

        #expect(failure == Failure(step: .install, message: "The install of Inflexa failed:\n\ncurl: (6) Could not resolve host"))
        #expect(box.calls() == nil)
        #expect(try box.tempFiles() == [])
    }

    @Test("the install fails with no output — the dialog shows only the message")
    func installFailsSilently() throws {
        let box = try Sandbox()
        try box.fakeInstaller("exit 1")

        #expect(box.launcher().run() == Failure(step: .install, message: "The install of Inflexa failed:"))
    }

    @Test("the install dialog shows the last 20 lines of a longer output")
    func installLast20Lines() throws {
        let box = try Sandbox()
        try box.fakeInstaller("for ((n = 1; n <= 25; n++)); do echo \"line $n\"; done\nexit 1")

        let last20 = (6 ... 25).map { "line \($0)" }.joined(separator: "\n")
        #expect(box.launcher().run() == Failure(step: .install, message: "The install of Inflexa failed:\n\n\(last20)"))
    }

    @Test("scenario: the install succeeds but no inflexa is found — the dialog names the folders")
    func installNoInflexa() throws {
        let box = try Sandbox()
        try box.fakeInstaller("echo \"installed to /somewhere/else\"")

        let failure = box.launcher().run()

        let dirs = box.searchDirs.joined(separator: ":")
        #expect(failure == Failure(step: .install, message: "The install ended, but Inflexa is not in \(dirs).\n\ninstalled to /somewhere/else"))
        #expect(box.calls() == nil)
    }

    @Test("the install succeeds with no output and no inflexa — the dialog shows only the message")
    func installNoInflexaNoOutput() throws {
        let box = try Sandbox()
        try box.fakeInstaller("")

        let dirs = box.searchDirs.joined(separator: ":")
        #expect(box.launcher().run() == Failure(step: .install, message: "The install ended, but Inflexa is not in \(dirs)."))
    }

    @Test("the bundled install.sh is missing — dialog 'Install' with the error of bash")
    func installerMissing() throws {
        let box = try Sandbox()

        let failure = try #require(box.launcher().run())

        #expect(failure.step == .install)
        #expect(failure.message.hasPrefix("The install of Inflexa failed:\n\n"))
        #expect(failure.message.contains("No such file or directory"))
    }

    @Test("scenario: inflexa gui fails — dialog 'Open' with the output of inflexa gui")
    func guiFails() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", output: "Error: no container runtime (docker or podman)\n", status: 2)

        let failure = box.launcher().run()

        #expect(failure == Failure(step: .open, message: "Inflexa could not open Inflexa Pro:\n\nError: no container runtime (docker or podman)"))
        #expect(box.calls() == ["gui", "--help"])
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

        let failure = box.launcher().run()

        #expect(box.recorded("installer.ran") == "")
        #expect(box.calls() == ["gui", "--help"])
        #expect(failure == Failure(step: .open, message: "Inflexa could not open Inflexa Pro:\n\ngui broke"))
        #expect(try box.tempFiles() == [])
    }

    @Test("inflexa cannot start — dialog 'Open' with the error of the start")
    func guiCannotStart() throws {
        let box = try Sandbox()
        // Executable, but neither Mach-O nor a script, so that the kernel refuses to start it.
        try box.write("\(box.searchDirs[0])/inflexa", "\u{0}\u{1}\u{2}\u{3}")

        let failure = try #require(box.launcher().run())

        #expect(failure.step == .open)
        #expect(failure.message.hasPrefix("Inflexa could not open Inflexa Pro:\n\n"))
        #expect(failure.message.contains("Exec format error"))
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

        let failure = box.launcher().run()

        // The last 4096 bytes are 4085 x and "\nlast line\n", and the dialog drops the final newline.
        #expect(failure == Failure(step: .open, message: "Inflexa could not open Inflexa Pro:\n\n\(String(repeating: "x", count: 4085))\nlast line"))
    }

    @Test("scenario: the output holds bytes that are not UTF-8 — the dialog shows the output without those bytes")
    func invalidUTF8ThroughRun() throws {
        let box = try Sandbox()
        try box.write("\(box.searchDirs[0])/inflexa", "#!/bin/bash\nprintf 'valid line one\\n\\377\\376valid line two \u{2014} end\\n'\nexit 1\n")

        let failure = box.launcher().run()

        #expect(failure == Failure(step: .open, message: "Inflexa could not open Inflexa Pro:\n\nvalid line one\nvalid line two \u{2014} end"))
    }

    @Test("scenario: the output holds quotes — output with \" and AppleScript text reaches the message unchanged")
    func quotesUnchanged() throws {
        let box = try Sandbox()
        let hostile = "say \"boom\" & quit\n\" & (do shell script \"touch /tmp/x\") & \"\nend run 'single' $HOME `id`"
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", output: hostile, status: 1)

        let failure = box.launcher().run()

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

/// The shapes of `inflexa --help`: 0.24.0 lists the commands under "Commands:" and has no gui, and
/// 0.27.0 lists them under group headings with gui under "Server:".
enum Help {
    static let old = """
    Usage: inflexa [options] [command]

    Launch the interactive TUI (default), or run one of the commands below.

    Options:
      -V, --version                           output the version number
      -h, --help                              display help for command

    Commands:
      config                                  View and change settings
      serve [options]                         Run the local Inflexa server in the foreground (Ctrl+C stops it), or in the background with --detach
      server                                  Inspect and stop the local Inflexa server
      upgrade                                 Install the newest inflexa release, or name the command that does
      up                                      Start the inflexa infrastructure containers (proxy + Postgres)

    Paths:
      logs              /Users/someone/.local/share/inflexa/logs  one file per local day, 7-day retention

    """

    static let current = """
    Usage: inflexa [options] [command]

    Launch the interactive TUI (default), or run one of the commands below.

    Options:
      -V, --version                           output the version number
      -h, --help                              display help for command

    Analyses:
      new [options] [name] [paths...]         Create an analysis anchored at the current directory and open its chat

    Server:
      gui                                     Open the web page of the local server in the browser, signed in with a one-time link
      server                                  Start, inspect, and stop the local Inflexa server

    Setup:
      upgrade                                 Install the newest inflexa release, or name the command that does
      help [topic]                            Show the help of a command, or `inflexa help env` for the paths and the environment variables

    """
}

/// The error of 0.24.0 for `inflexa gui`: commander reads gui as an argument of the default action.
let oldGuiError = "error: too many arguments. Expected 0 arguments but got 1: gui.\n"

/// The output of a clack spinner when stdout is not a TTY: the guide bar, a first frame, then
/// each next frame and the stop line after ESC [ 1 G (column 1) and ESC [ J (erase down).
let spinnerOutput = "\u{1B}[90m│\u{1B}[39m\n"
    + "\u{1B}[35m◒\u{1B}[39m  Reading the newest release"
    + "\u{1B}[1G\u{1B}[J\u{1B}[35m◐\u{1B}[39m  Reading the newest release."
    + "\u{1B}[1G\u{1B}[J\u{1B}[35m◓\u{1B}[39m  Reading the newest release.."
    + "\u{1B}[1G\u{1B}[J\u{1B}[35m◑\u{1B}[39m  Reading the newest release..."
    + "\u{1B}[1G\u{1B}[J\u{1B}[32m◇\u{1B}[39m  Read the newest release\n"

@Suite("macos-launcher: the app upgrades an inflexa that has no gui command")
struct UpgradeTests {
    @Test("no inflexa — install.sh, then gui, and no --help and no upgrade")
    func noneInstalled() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.stash)/inflexa")
        try box.fakeInstaller("cp \(box.quote("\(box.stash)/inflexa")) \(box.quote("\(box.searchDirs[0])/inflexa"))")

        #expect(box.launcher().run() == nil)
        #expect(box.recorded("installer.ran") == "")
        #expect(box.calls() == ["gui"])
    }

    @Test("scenario: a current inflexa — gui exits 0, and the app runs only inflexa gui")
    func current() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa")

        #expect(box.launcher().run() == nil)
        #expect(box.calls() == ["gui"])
    }

    @Test("scenario: an old inflexa that the upgrade fixes — gui, --help, upgrade, gui, with the same inflexa")
    func oldFixedByUpgrade() throws {
        let box = try Sandbox()
        let inflexa = "\(box.searchDirs[0])/inflexa"
        try box.fakeInflexa(at: "\(box.stash)/inflexa")
        try box.fakeInflexa(
            at: inflexa,
            output: oldGuiError,
            status: 1,
            help: Help.old,
            upgrade: """
            cp \(box.quote("\(box.stash)/inflexa")) "$0.new" && mv "$0.new" "$0"
            echo "inflexa 0.27.0 is installed."
            exit 0
            """
        )

        #expect(box.launcher().run() == nil)
        #expect(box.calls() == ["gui", "--help", "upgrade", "gui"])
        #expect(box.recorded("inflexa.path") == String(repeating: "\(inflexa)\n", count: 4))
        #expect(try box.tempFiles() == [])
    }

    @Test("scenario: an old Homebrew inflexa — no brew, and the dialog shows gui, then the upgrade without escapes")
    func oldHomebrew() throws {
        let box = try Sandbox()
        try box.fakeCommand(at: "\(box.searchDirs[1])/brew")
        let esc = "\u{1B}"
        let upgradeOutput = "\(esc)[?25l" + spinnerOutput + "\(esc)[90m│\(esc)[39m\n"
            + "\(esc)[90m└\(esc)[39m  inflexa 0.27.0 is out. This install is managed by another tool, so update it with:\n\n"
            + "  \(esc)[36mbrew upgrade inflexa\(esc)[39m\n"
        try box.fakeInflexa(
            at: "\(box.searchDirs[1])/inflexa",
            output: oldGuiError,
            status: 1,
            help: Help.old,
            upgrade: "printf '%s' \(box.quote(upgradeOutput))\nexit 0"
        )

        let failure = try #require(box.launcher().run())

        #expect(box.calls() == ["gui", "--help", "upgrade", "gui"])
        #expect(box.recorded("brew.ran") == nil)
        #expect(failure.step == .open)
        #expect(failure.message.hasPrefix("This Inflexa had no gui command. The app ran inflexa upgrade, but Inflexa could not open Inflexa Pro:"))
        #expect(failure.message.contains("brew upgrade inflexa"))
        #expect(!failure.message.contains("Reading the newest release"))
        #expect(!failure.message.contains(esc))
        #expect(failure == Failure(step: .open, message: """
        This Inflexa had no gui command. The app ran inflexa upgrade, but Inflexa could not open Inflexa Pro:

        error: too many arguments. Expected 0 arguments but got 1: gui.

        inflexa upgrade:

        │
        ◇  Read the newest release
        │
        └  inflexa 0.27.0 is out. This install is managed by another tool, so update it with:

          brew upgrade inflexa
        """))
        #expect(try box.tempFiles() == [])
    }

    @Test("the upgrade fails and prints its error — the app ignores the status, runs gui again, and shows the error")
    func upgradeFails() throws {
        let box = try Sandbox()
        try box.fakeInflexa(
            at: "\(box.searchDirs[0])/inflexa",
            output: oldGuiError,
            status: 1,
            help: Help.old,
            upgrade: "echo 'upgrade: could not reach github.com' >&2\nexit 1"
        )

        let failure = box.launcher().run()

        #expect(box.calls() == ["gui", "--help", "upgrade", "gui"])
        #expect(failure == Failure(step: .open, message: """
        This Inflexa had no gui command. The app ran inflexa upgrade, but Inflexa could not open Inflexa Pro:

        error: too many arguments. Expected 0 arguments but got 1: gui.

        inflexa upgrade:

        upgrade: could not reach github.com
        """))
    }

    @Test("the upgrade adds gui, but the new gui fails for another reason — the dialog shows that error")
    func upgradeAddsGuiThatFails() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.stash)/inflexa", output: "Error: no container runtime (docker or podman)\n", status: 2)
        try box.fakeInflexa(
            at: "\(box.searchDirs[0])/inflexa",
            output: oldGuiError,
            status: 1,
            help: Help.old,
            upgrade: """
            cp \(box.quote("\(box.stash)/inflexa")) "$0.new" && mv "$0.new" "$0"
            echo "inflexa 0.27.0 is installed."
            exit 0
            """
        )

        let failure = try #require(box.launcher().run())

        #expect(box.calls() == ["gui", "--help", "upgrade", "gui"])
        #expect(failure.step == .open)
        #expect(failure.message.hasPrefix("This Inflexa had no gui command. The app ran inflexa upgrade, but Inflexa could not open Inflexa Pro:"))
        #expect(failure.message.contains("Error: no container runtime (docker or podman)"))
        #expect(!failure.message.contains("too many arguments"))
        #expect(failure == Failure(step: .open, message: """
        This Inflexa had no gui command. The app ran inflexa upgrade, but Inflexa could not open Inflexa Pro:

        Error: no container runtime (docker or podman)

        inflexa upgrade:

        inflexa 0.27.0 is installed.
        """))
    }

    @Test("the upgrade prints nothing — the dialog has no part for the upgrade")
    func upgradeSilent() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", output: oldGuiError, status: 1, help: Help.old)

        let failure = box.launcher().run()

        #expect(box.calls() == ["gui", "--help", "upgrade", "gui"])
        #expect(failure == Failure(step: .open, message: """
        This Inflexa had no gui command. The app ran inflexa upgrade, but Inflexa could not open Inflexa Pro:

        error: too many arguments. Expected 0 arguments but got 1: gui.
        """))
    }

    @Test("scenario: a current inflexa whose gui fails — no upgrade, and the dialog shows the output of gui")
    func currentGuiFails() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", output: "Error: no container runtime (docker or podman)\n", status: 2)

        let failure = box.launcher().run()

        #expect(box.calls() == ["gui", "--help"])
        #expect(failure == Failure(step: .open, message: "Inflexa could not open Inflexa Pro:\n\nError: no container runtime (docker or podman)"))
    }

    @Test("a help line that is only '  gui' counts as the gui command")
    func bareGuiLine() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", output: "gui broke\n", status: 1, help: "Commands:\n  gui\n  server   Start the server\n")

        let failure = box.launcher().run()

        #expect(box.calls() == ["gui", "--help"])
        #expect(failure == Failure(step: .open, message: "Inflexa could not open Inflexa Pro:\n\ngui broke"))
    }

    @Test("gui only in a description, in a longer command name, or with a deeper indent is no gui command — the app upgrades")
    func guiNotACommand() throws {
        let box = try Sandbox()
        let help = "Usage: inflexa gui\n\nCommands:\n  guide    Show the guide\n  server   Start the server for the gui\n    gui    an indented option\n"
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", output: oldGuiError, status: 1, help: help)

        _ = box.launcher().run()

        #expect(box.calls() == ["gui", "--help", "upgrade", "gui"])
    }

    /// A help of `size` bytes: "Commands:", one long line of x, then `tail`.
    func help(size: Int, tail: String = "") -> String {
        let head = "Commands:\n"
        return head + String(repeating: "x", count: size - head.utf8.count - tail.utf8.count - 1) + "\n" + tail
    }

    @Test("a help of 65535 bytes without gui is read whole — the app upgrades")
    func helpBelowLimit() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", output: oldGuiError, status: 1, help: help(size: 65535))

        _ = box.launcher().run()

        #expect(box.calls() == ["gui", "--help", "upgrade", "gui"])
    }

    @Test("a help of 65536 bytes is not read whole — it counts as a gui command, and the app does not upgrade")
    func helpAtLimit() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", output: oldGuiError, status: 1, help: help(size: 65536))

        let failure = box.launcher().run()

        #expect(box.calls() == ["gui", "--help"])
        #expect(failure == Failure(step: .open, message: "Inflexa could not open Inflexa Pro:\n\nerror: too many arguments. Expected 0 arguments but got 1: gui."))
    }

    @Test("a help of more than 64 KiB that lists gui only after the cut — no upgrade")
    func helpGuiAfterCut() throws {
        let box = try Sandbox()
        let tail = "  gui                                     Open the web page of the local server in the browser\n"
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", output: "gui broke\n", status: 1, help: help(size: 70000, tail: tail))

        let failure = box.launcher().run()

        #expect(box.calls() == ["gui", "--help"])
        #expect(failure == Failure(step: .open, message: "Inflexa could not open Inflexa Pro:\n\ngui broke"))
    }

    @Test("the help cannot be read (--help exits 1) — no upgrade, and the dialog shows the output of gui")
    func helpUnreadable() throws {
        let box = try Sandbox()
        try box.fakeInflexa(at: "\(box.searchDirs[0])/inflexa", output: oldGuiError, status: 1, help: "error: unknown option '--help'\n", helpStatus: 1)

        let failure = box.launcher().run()

        #expect(box.calls() == ["gui", "--help"])
        #expect(failure == Failure(step: .open, message: "Inflexa could not open Inflexa Pro:\n\nerror: too many arguments. Expected 0 arguments but got 1: gui."))
    }
}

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
