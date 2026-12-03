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
/// install.sh first, then searches again.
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
        guard FileManager.default.createFile(atPath: logPath, contents: nil),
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

        if run(inflexa, ["gui"], log: log) != 0 {
            return Failure(step: .open, message: withOutput("Inflexa could not open Inflexa Pro:", log))
        }
        return nil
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

private func readTail(_ log: FileHandle) -> Data {
    guard let end = try? log.seekToEnd() else { return Data() }
    let start = end > UInt64(logTailBytes) ? end - UInt64(logTailBytes) : 0
    guard (try? log.seek(toOffset: start)) != nil else { return Data() }
    return (try? log.readToEnd()) ?? Data()
}

/// The text of the dialog from the last bytes of the output: the last 20 lines, without the
/// final newlines, and without the bytes that are not valid UTF-8. The byte cut can divide a
/// character, and the decoder drops that character too.
public func logTail(_ data: Data) -> String {
    var bytes = data.suffix(logTailBytes)
    while bytes.last == UInt8(ascii: "\n") {
        bytes.removeLast()
    }
    var newlines = 0
    var start = bytes.startIndex
    for index in bytes.indices.reversed() where bytes[index] == UInt8(ascii: "\n") {
        newlines += 1
        if newlines == logTailLines {
            start = bytes.index(after: index)
            break
        }
    }
    var scalars = String.UnicodeScalarView()
    var iterator = bytes[start...].makeIterator()
    var decoder = UTF8()
    decoding: while true {
        switch decoder.decode(&iterator) {
        case let .scalarValue(scalar): scalars.append(scalar)
        case .emptyInput: break decoding
        case .error: continue
        }
    }
    return String(scalars)
}
