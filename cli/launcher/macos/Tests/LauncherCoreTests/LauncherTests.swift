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

    /// A fake inflexa: it records its path, its argv, and its PATH, then writes the output and exits.
    func fakeInflexa(at path: String, output: String = "", status: Int32 = 0) throws {
        try write(path, """
        #!/bin/bash
        printf '%s\\n' "$0" >\(quote("\(records)/inflexa.path"))
        printf '%s\\n' "$@" >\(quote("\(records)/inflexa.argv"))
        printf '%s' "$PATH" >\(quote("\(records)/inflexa.env-path"))
        printf '%s' \(quote(output))
        exit \(status)

        """)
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
        #expect(box.recorded("inflexa.argv") == "gui\n")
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
        #expect(box.recorded("inflexa.argv") == "gui\n")
        #expect(try box.tempFiles() == [])
    }
}

@Suite("macos-launcher: a failed step shows its error output")
struct FailureTests {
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
        #expect(box.recorded("inflexa.argv") == nil)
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
        #expect(box.recorded("inflexa.argv") == nil)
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
        #expect(box.recorded("inflexa.argv") == nil)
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
        #expect(box.recorded("inflexa.argv") == "gui\n")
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
        #expect(box.recorded("inflexa.argv") == "gui\n")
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
