import Foundation

/// The step of the launch that failed. The raw value is the name that the error dialog shows.
public enum Step: String, Sendable {
    case start = "Start"
    case install = "Install"
    case open = "Open"
}

/// A failed step and the text of its error dialog.
public struct Failure: Equatable, Sendable {
    public let step: Step
    public let message: String

    public init(step: Step, message: String) {
        self.step = step
        self.message = message
    }
}

/// The folders that the app searches before the PATH that macOS gives it: the default folder of
/// install.sh, then Homebrew on Apple silicon, then Homebrew on Intel.
public func defaultSearchDirs(home: String) -> [String] {
    ["\(home)/.local/bin", "/opt/homebrew/bin", "/usr/local/bin"]
}

/// Finds `inflexa` and runs `inflexa gui`. When no `inflexa` is found, it runs the bundled
/// install.sh first, then searches again. When an old `inflexa` has no gui command, it runs
/// `inflexa upgrade` once, then `inflexa gui` again.
public struct Launcher: Sendable {
    /// The folders that go before the inherited PATH, in the order of the search.
    public let searchDirs: [String]
    /// The PATH that macOS gives the app. Finder gives `/usr/bin:/bin:/usr/sbin:/sbin`.
    public let inheritedPath: String
    /// The install.sh that the release copied into the app, so that the app never runs a script
    /// that it downloads.
    public let installer: String
    /// The folder of the temporary file that holds the output of a step.
    public let tempDir: String

    public init(searchDirs: [String], inheritedPath: String, installer: String, tempDir: String) {
        self.searchDirs = searchDirs
        self.inheritedPath = inheritedPath
        self.installer = installer
        self.tempDir = tempDir
    }

    /// The PATH of the search and of each child. The server that `inflexa gui` starts inherits it,
    /// so it also finds a container runtime in these folders.
    public var path: String {
        (searchDirs + [inheritedPath]).filter { !$0.isEmpty }.joined(separator: ":")
    }

    /// Runs the steps and blocks until `inflexa gui` ends. Returns nil on success.
    public func run() -> Failure? {
        let logPath = (tempDir as NSString).appendingPathComponent("inflexa-pro.\(UUID().uuidString)")
        guard FileManager.default.createFile(atPath: logPath, contents: nil, attributes: [.posixPermissions: 0o600]),
              let log = FileHandle(forUpdatingAtPath: logPath)
        else {
            return Failure(step: .start, message: "The app cannot make a temporary file.")
        }
        defer {
            try? log.close()
            try? FileManager.default.removeItem(atPath: logPath)
        }

        let inflexa: String
        if let found = findExecutable("inflexa", path: path) {
            inflexa = found
        } else {
            if run("/bin/bash", [installer], log: log) != 0 {
                return Failure(step: .install, message: withOutput("The install of Inflexa failed:", log))
            }
            guard let found = findExecutable("inflexa", path: path) else {
                let dirs = searchDirs.joined(separator: ":")
                return Failure(step: .install, message: withOutput("The install ended, but Inflexa is not in \(dirs).", log))
            }
            inflexa = found
        }

        if run(inflexa, ["gui"], log: log) == 0 {
            return nil
        }
        let guiFailure = withOutput("Inflexa could not open Inflexa Pro:", log)
        guard !hasGuiCommand(inflexa, log: log) else {
            return Failure(step: .open, message: guiFailure)
        }

        // An inflexa older than the gui command (0.24.2). `inflexa upgrade` decides by the channel
        // of the install: it replaces an install.sh copy, and only names the command for Homebrew
        // or npm. The app runs no package manager, thus the dialog shows that command.
        _ = run(inflexa, ["upgrade"], log: log)
        let upgradeOutput = logTail(readTail(log))
        if run(inflexa, ["gui"], log: log) == 0 {
            return nil
        }
        let message = withOutput("This Inflexa had no gui command. The app ran inflexa upgrade, but Inflexa could not open Inflexa Pro:", log)
        return Failure(
            step: .open,
            message: upgradeOutput.isEmpty ? message : "\(message)\n\ninflexa upgrade:\n\n\(upgradeOutput)"
        )
    }

    /// True when `inflexa --help` lists a `gui` command, or when the help cannot be read whole, so that
    /// only a readable help without `gui` leads to an upgrade. The command list is the contract of
    /// the CLI, and the text of the error of an unknown command is not. The list puts each command
    /// at the start of a line with an indent of two spaces, under "Commands:" in 0.24.0 and under
    /// group headings in later versions, thus the app reads each line and no heading.
    private func hasGuiCommand(_ inflexa: String, log: FileHandle) -> Bool {
        guard run(inflexa, ["--help"], log: log) == 0,
              (try? log.seek(toOffset: 0)) != nil,
              let data = try? log.read(upToCount: helpBytes),
              data.count < helpBytes
        else { return true }
        return String(decoding: data, as: UTF8.self)
            .split(separator: "\n")
            .contains { $0.hasPrefix("  gui ") || $0 == "  gui" }
    }

    /// Runs a child with stdout and stderr in the log, which it empties first. Returns the exit
    /// status, or nil when the child cannot start.
    private func run(_ executable: String, _ arguments: [String], log: FileHandle) -> Int32? {
        do {
            try log.truncate(atOffset: 0)
            let process = Process()
            process.executableURL = URL(fileURLWithPath: executable)
            process.arguments = arguments
            var env = ProcessInfo.processInfo.environment
            env["PATH"] = path
            process.environment = env
            process.standardInput = FileHandle.nullDevice
            process.standardOutput = log
            process.standardError = log
            try process.run()
            process.waitUntilExit()
            return process.terminationStatus
        } catch {
            try? log.write(contentsOf: Data("\(error.localizedDescription)\n".utf8))
            return nil
        }
    }

    private func withOutput(_ message: String, _ log: FileHandle) -> String {
        let tail = logTail(readTail(log))
        return tail.isEmpty ? message : "\(message)\n\n\(tail)"
    }
}

/// The first executable regular file with this name in the folders of `path`.
public func findExecutable(_ name: String, path: String) -> String? {
    for dir in path.split(separator: ":") {
        let candidate = "\(dir)/\(name)"
        var isDir: ObjCBool = false
        if FileManager.default.fileExists(atPath: candidate, isDirectory: &isDir), !isDir.boolValue,
           FileManager.default.isExecutableFile(atPath: candidate)
        {
            return candidate
        }
    }
    return nil
}

/// The maximum of output bytes that the error dialog reads. A step can write a line of some MiB.
public let logTailBytes = 4096
/// The maximum of output lines that the error dialog shows.
public let logTailLines = 20
/// The maximum of bytes that the app reads of `inflexa --help`, which is some KiB.
let helpBytes = 65536

private func readTail(_ log: FileHandle) -> Data {
    guard let end = try? log.seekToEnd() else { return Data() }
    let start = end > UInt64(logTailBytes) ? end - UInt64(logTailBytes) : 0
    guard (try? log.seek(toOffset: start)) != nil else { return Data() }
    return (try? log.readToEnd()) ?? Data()
}

/// The text of the dialog from the last bytes of the output: the last 20 lines, without the
/// final newlines, without the bytes that are not valid UTF-8, and without terminal escape
/// sequences. The byte cut can divide a character, and the decoder drops that character too.
public func logTail(_ data: Data) -> String {
    var scalars = String.UnicodeScalarView()
    var iterator = data.suffix(logTailBytes).makeIterator()
    var decoder = UTF8()
    decoding: while true {
        switch decoder.decode(&iterator) {
        case let .scalarValue(scalar): scalars.append(scalar)
        case .emptyInput: break decoding
        case .error: continue
        }
    }
    // The escapes go before the cut of the final newlines and of the lines, because the prompts
    // library ends its output with an escape after the last newline.
    // withoutEscapes turns "\r\n" into "\n", and the split is on the scalar.
    var lines = withoutEscapes(scalars).split(separator: "\n", omittingEmptySubsequences: false)
    while lines.last?.isEmpty == true {
        lines.removeLast()
    }
    return lines.suffix(logTailLines).map { String(String.UnicodeScalarView($0)) }.joined(separator: "\n")
}

// The prompts library of inflexa writes colors and cursor moves also when stdout is a file, and
// an NSAlert shows them as text. A CSI sequence is ESC [, parameter bytes, then a final byte in
// 0x40...0x7E. Each other escape is ESC and one more printable character. A spinner redraws its
// line: "\r" or ESC [ G moves to column 1, then text or ESC [ J / ESC [ K replaces the line. Thus,
// as on a terminal, the line goes only when text or an erase follows the move, and a "\n" ends
// the move.
private func withoutEscapes(_ scalars: String.UnicodeScalarView) -> String.UnicodeScalarView {
    var result = String.UnicodeScalarView()
    var atColumnOne = false
    func clearLine() {
        if let newline = result.lastIndex(of: "\n") {
            result.removeSubrange(result.index(after: newline)...)
        } else {
            result.removeAll()
        }
    }
    func write(_ scalar: Unicode.Scalar) {
        if scalar == "\n" {
            atColumnOne = false
        } else if atColumnOne {
            clearLine()
            atColumnOne = false
        }
        result.append(scalar)
    }
    var iterator = scalars.makeIterator()
    while let scalar = iterator.next() {
        if scalar == "\r" {
            atColumnOne = true
            continue
        }
        guard scalar == "\u{1B}" else {
            write(scalar)
            continue
        }
        guard let next = iterator.next() else { break }
        if next == "[" {
            while let byte = iterator.next() {
                guard (0x40...0x7E).contains(byte.value) else { continue }
                if byte == "G" { atColumnOne = true }
                if (byte == "J" || byte == "K"), atColumnOne { clearLine() }
                break
            }
        } else if next.value < 0x20 {
            write(next)
        }
    }
    return result
}
