import Foundation

/// The step of the launch that failed. The raw value is the name that the error dialog shows.
public enum Step: String, Sendable {
    case start = "Start"
    case install = "Install"
    case open = "Open"
    case stop = "Stop"
}

/// A failed step and the text of its error dialog.
public struct Failure: Error, Equatable, Sendable {
    public let step: Step
    public let message: String

    public init(step: Step, message: String) {
        self.step = step
        self.message = message
    }
}

/// What the window shows while a child runs: the name of the step and the last line of its output.
public struct Status: Equatable, Sendable {
    public let title: String
    public let line: String

    public init(title: String, line: String) {
        self.title = title
        self.line = line
    }
}

/// The folders that the app searches after the PATH of the login shell and before the PATH that macOS gives
/// it: the default folder of install.sh, then Homebrew on Apple silicon, then Homebrew on Intel.
public func defaultSearchDirs(home: String) -> [String] {
    ["\(home)/.local/bin", "/opt/homebrew/bin", "/usr/local/bin"]
}

/// The `inflexa` that the start found, and the PATH of each of its children.
public struct Inflexa: Equatable, Sendable {
    public let executable: String
    public let searchPath: String
}

/// The result of a start: the `inflexa` to open, and the dialog text of an upgrade, or of a put-back of the previous
/// binary, that failed. Such a failure does not stop the open, because the installed `inflexa` can work.
public struct Started: Equatable, Sendable {
    public let inflexa: Inflexa
    public let upgradeFailure: String?
}

/// The time limits of the children that can hang, in seconds.
public struct Limits: Sendable {
    /// The login shell. A shell that hangs costs this at each open.
    public let loginShell: Double
    /// `inflexa --version`.
    public let version: Double
    /// The upgrade through `brew`, npm, or `inflexa upgrade`, with its download.
    public let upgrade: Double
    /// Each command of the stop. `inflexa server stop --drain` itself waits up to 120 s for the exit of the server.
    public let stop: Double
    /// `inflexa gui`. Its longest normal run replaces an older idle server: the drain stop waits up to 120 s, the
    /// start command up to 45 s, and the answer up to 30 s, thus 195 s.
    public let open: Double
    /// The time that a child past its limit gets after SIGTERM, before SIGKILL, and again after SIGKILL.
    public let grace: Double

    public init(loginShell: Double, version: Double, upgrade: Double, stop: Double, open: Double, grace: Double) {
        self.loginShell = loginShell
        self.version = version
        self.upgrade = upgrade
        self.stop = stop
        self.open = open
        self.grace = grace
    }

    public static let production = Limits(loginShell: 5, version: 10, upgrade: 900, stop: 180, open: 300, grace: 2)
}

/// Finds, installs, or upgrades `inflexa`, opens Inflexa Pro with `inflexa gui`, and stops the server and the
/// containers. Each call blocks until its children end.
public struct Launcher: Sendable {
    /// The folders that go after the login PATH and before the inherited PATH, in the order of the search.
    public let searchDirs: [String]
    /// The PATH that macOS gives the app. Finder gives `/usr/bin:/bin:/usr/sbin:/sbin`.
    public let inheritedPath: String
    /// The install.sh that the release copied into the app, so that the app never runs a script that it
    /// downloads.
    public let installer: String
    /// The folder of the temporary file that holds the output of a step.
    public let tempDir: String
    /// The login shell of the user, or nil to search without the login PATH.
    public let shell: String?
    /// `CFBundleShortVersionString` of the app. The source Info.plist holds `1.0`, which is not SemVer, thus a
    /// development build never upgrades.
    public let appVersion: String
    /// Gets the step and the last output line while a child runs, on the queue of the call.
    public let progress: @Sendable (Status) -> Void
    public let limits: Limits

    public init(
        searchDirs: [String],
        inheritedPath: String,
        installer: String,
        tempDir: String,
        shell: String?,
        appVersion: String,
        progress: @escaping @Sendable (Status) -> Void = { _ in },
        limits: Limits = .production
    ) {
        self.searchDirs = searchDirs
        self.inheritedPath = inheritedPath
        self.installer = installer
        self.tempDir = tempDir
        self.shell = shell
        self.appVersion = appVersion
        self.progress = progress
        self.limits = limits
    }

    /// Finds `inflexa` through the login PATH and the fixed folders. It installs a missing one, and upgrades one
    /// whose version is lower than the app.
    public func start() -> Result<Started, Failure> {
        let path = searchPath(loginPath())
        return withLog(.start) { log in
            guard let found = findExecutable("inflexa", path: path) else {
                if run("Installing Inflexa", "/bin/bash", [installer], path: path, log: log, limit: limits.upgrade) != .exited(0) {
                    return .failure(Failure(step: .install, message: log.withOutput("The install of Inflexa failed:")))
                }
                guard let installed = findExecutable("inflexa", path: path) else {
                    let dirs = searchDirs.joined(separator: ":")
                    return .failure(Failure(step: .install, message: log.withOutput("The install ended, but Inflexa is not in \(dirs).")))
                }
                return .success(Started(inflexa: Inflexa(executable: installed, searchPath: path), upgradeFailure: nil))
            }
            let inflexa = Inflexa(executable: found, searchPath: path)
            return .success(Started(inflexa: inflexa, upgradeFailure: restoreOrUpgrade(inflexa, log: log)))
        }
    }

    /// Runs `inflexa gui`, which starts a server when none runs, and opens a signed-in tab.
    public func open(_ inflexa: Inflexa) -> Failure? {
        step(.open, "Opening Inflexa Pro", "Inflexa could not open Inflexa Pro:", inflexa, ["gui"], limit: limits.open)
    }

    /// Stops the server, then the containers. `inflexa down` refuses while a server answers, thus the order is
    /// fixed, and a failed stop runs no `down`.
    public func stop(_ inflexa: Inflexa) -> Failure? {
        step(.stop, "Stopping the server", "Inflexa could not stop the server:", inflexa, ["server", "stop", "--drain"], limit: limits.stop)
            ?? step(.stop, "Stopping the containers", "Inflexa could not stop the containers:", inflexa, ["down"], limit: limits.stop)
    }

    private func step(_ step: Step, _ title: String, _ message: String, _ inflexa: Inflexa, _ arguments: [String], limit: Double? = nil) -> Failure? {
        let result: Result<Void, Failure> = withLog(step) { log in
            run(title, inflexa.executable, arguments, path: inflexa.searchPath, log: log, limit: limit) == .exited(0)
                ? .success(())
                : .failure(Failure(step: step, message: log.withOutput(message)))
        }
        if case let .failure(failure) = result { return failure }
        return nil
    }

    /// The search PATH: the login PATH, the fixed folders, then the inherited PATH. Each child gets it, thus the
    /// server that `inflexa gui` starts finds `docker` in the same folders.
    func searchPath(_ loginPath: String?) -> String {
        ([loginPath ?? ""] + searchDirs + [inheritedPath]).filter { !$0.isEmpty }.joined(separator: ":")
    }

    /// The PATH of the login shell. The login shell runs `/bin/sh`, which writes the PATH into a file of the app. The
    /// output of a profile script goes to the log, not into that file, thus it cannot change the PATH. A profile script
    /// can read the name of the file from the environment: the file is no boundary against a process of the same
    /// user. The command has no positional parameter, thus it parses in zsh, bash, and fish alike, and `>|` writes
    /// also under `noclobber`. A shell that fails, or that does not end within the limit, gives nil.
    private func loginPath() -> String? {
        guard let shell else { return nil }
        let file = (tempDir as NSString).appendingPathComponent("inflexa-pro.path.\(UUID().uuidString)")
        guard FileManager.default.createFile(atPath: file, contents: nil, attributes: [.posixPermissions: 0o600]) else { return nil }
        defer { try? FileManager.default.removeItem(atPath: file) }
        let ran: Result<RunEnd, Failure> = withLog(.start) { log in
            .success(run(
                "Looking for Inflexa", shell, ["-l", "-c", loginPathCommand],
                path: inheritedPath, environment: [loginPathFileVariable: file], log: log, limit: limits.loginShell
            ))
        }
        guard case .success(.exited(0)) = ran, let handle = FileHandle(forReadingAtPath: file) else { return nil }
        defer { try? handle.close() }
        let path = String(decoding: (try? handle.read(upToCount: loginPathBytes)) ?? Data(), as: UTF8.self)
        guard !path.contains("\n") else { return nil }
        // A relative entry, or an empty one, names the working folder of the app, which no profile means.
        let absolute = path.split(separator: ":").filter { $0.hasPrefix("/") }.joined(separator: ":")
        return absolute.isEmpty ? nil : absolute
    }

    /// Runs `inflexa --version` once, when the app can use the answer: to put back the binary of the last update, or to
    /// upgrade an `inflexa` whose SemVer version is lower than the app. Each value is local, thus a normal open makes no
    /// network call.
    ///
    /// An update of install.sh keeps the binary that ran before it at `<binary>.prev`. When the new binary does not run,
    /// and `.prev` runs, `.prev` goes back to its place, and the open runs no upgrade: the upgrade would install the
    /// release that does not run again. When neither runs, the fault is outside the binary, for example a bad
    /// `config.json`, and the app changes no file. A `--version` past its limit is no proof of a bad binary: the first
    /// run of a new binary can be slow, for example while macOS scans it. Thus a timeout changes no file.
    private func restoreOrUpgrade(_ inflexa: Inflexa, log: Log) -> String? {
        let app = SemanticVersion(appVersion)
        let previous = previousBinary(inflexa.executable)
        guard app != nil || previous != nil else { return nil }
        switch run("Looking for Inflexa", inflexa.executable, ["--version"], path: inflexa.searchPath, log: log, limit: limits.version, stderr: false) {
        case .exited(0): break
        case .pastLimit: return nil
        case .exited, .broken: return previous.flatMap { restore($0, inflexa, log: log) }
        }
        guard let app, let installed = SemanticVersion(lastLine(log.tail(logTailBytes))), installed < app else { return nil }

        let title = "Upgrading Inflexa \(installed)"
        let failed = "The upgrade of Inflexa \(installed) failed:"
        let status: RunEnd
        switch installChannel(inflexa.executable) {
        case let .homebrew(prefix):
            status = run(title, "\(prefix)/bin/brew", ["upgrade", homebrewFormula], path: inflexa.searchPath, log: log, limit: limits.upgrade)
        case let .npm(prefix):
            // `--prefix` keeps the upgrade in the folder of the found install, also when the npm of the login PATH
            // belongs to a different Node.js, thus no second copy appears.
            guard let prefix else {
                return "The app did not upgrade Inflexa \(installed): \(inflexa.executable) is an npm install outside the global folder of npm."
            }
            guard let npm = findExecutable("npm", path: inflexa.searchPath) else {
                return "The app did not upgrade Inflexa \(installed): it found no npm in \(inflexa.searchPath)."
            }
            status = run(title, npm, ["install", "--global", "--prefix", prefix, npmPackage], path: inflexa.searchPath, log: log, limit: limits.upgrade)
        case .installer:
            status = run(title, inflexa.executable, ["upgrade"], path: inflexa.searchPath, log: log, limit: limits.upgrade)
        }
        return status == .exited(0) ? nil : log.withOutput(failed)
    }

    /// Puts `previous.previous` in the place of `previous.binary` when `--version` of it succeeds. Returns the reason
    /// for the dialog when the rename fails.
    private func restore(_ previous: PreviousBinary, _ inflexa: Inflexa, log: Log) -> String? {
        guard run("Looking for Inflexa", previous.previous, ["--version"], path: inflexa.searchPath, log: log, limit: limits.version, stderr: false) == .exited(0)
        else { return nil }
        guard rename(previous.previous, previous.binary) == 0 else {
            return "The app could not put back \(previous.previous): \(String(cString: strerror(errno)))."
        }
        return nil
    }

    /// Runs a child with stdout in the log, which it empties first, and with stderr there too unless `stderr` is
    /// false. While the child runs, it sends the last output line to `progress`. Past the limit, the app sends SIGTERM,
    /// then SIGKILL after the grace, and returns at most one more grace later.
    private func run(
        _ title: String, _ executable: String, _ arguments: [String], path: String, environment: [String: String] = [:], log: Log,
        limit: Double? = nil, stderr: Bool = true
    ) -> RunEnd {
        progress(Status(title: title, line: ""))
        let child: Child
        do {
            try log.writer.truncate(atOffset: 0)
            var env = ProcessInfo.processInfo.environment.merging(environment) { _, given in given }
            env["PATH"] = path
            // Each run of the compiled CLI reads the newest release from GitHub for its notice.
            env["INFLEXA_NO_UPDATE_NOTIFIER"] = "1"
            let output = log.writer.fileDescriptor
            child = try Child(executable, arguments, environment: env, stdout: output, stderr: stderr ? output : nil)
        } catch {
            try? log.writer.write(contentsOf: Data("\(error.localizedDescription)\n".utf8))
            return .broken
        }
        let deadline = limit.map { DispatchTime.now() + $0 }
        while !child.wait(until: .now() + progressSeconds) {
            if let deadline, DispatchTime.now() >= deadline {
                child.signal(SIGTERM)
                if !child.wait(until: .now() + limits.grace) {
                    child.signal(SIGKILL)
                    _ = child.wait(until: .now() + limits.grace)
                }
                return .pastLimit
            }
            progress(Status(title: title, line: lastLine(log.tail(logTailBytes))))
        }
        return child.status.map(RunEnd.exited) ?? .broken
    }

    /// Makes the temporary output file, gives it to `body`, and deletes it. A file that the app cannot make fails
    /// `step`.
    private func withLog<T>(_ step: Step, _ body: (Log) -> Result<T, Failure>) -> Result<T, Failure> {
        let path = (tempDir as NSString).appendingPathComponent("inflexa-pro.\(UUID().uuidString)")
        guard FileManager.default.createFile(atPath: path, contents: nil, attributes: [.posixPermissions: 0o600]) else {
            return .failure(Failure(step: step, message: "The app cannot make a temporary file."))
        }
        defer { try? FileManager.default.removeItem(atPath: path) }
        guard let writer = FileHandle(forWritingAtPath: path), let reader = FileHandle(forReadingAtPath: path) else {
            return .failure(Failure(step: step, message: "The app cannot make a temporary file."))
        }
        defer {
            try? writer.close()
            try? reader.close()
        }
        return body(Log(writer: writer, reader: reader))
    }
}

/// How a child of `run` ended.
enum RunEnd: Equatable {
    /// The child exited with this status.
    case exited(Int32)
    /// The child did not start, or a signal ended it.
    case broken
    /// The child ran past its limit, and the app ended it.
    case pastLimit
}

/// The app as the owner of the server. The start, each click, and Quit run on one serial queue, one after the other,
/// thus a Quit during the start stops what the start started.
public final class Session: @unchecked Sendable {
    private let launcher: Launcher
    private let queue = DispatchQueue(label: "ai.inflexa.pro.session")
    /// Guards `quitting` and `opened`, which the main thread and the queue read.
    private let lock = NSLock()
    private var quitting = false
    private var opened = false
    /// Read and written on `queue` only.
    private var inflexa: Inflexa?
    /// The result of the stop that a failed first open ran. Read and written on `queue` only.
    private var stopFailure: Failure?

    public init(launcher: Launcher) {
        self.launcher = launcher
    }

    private var isQuitting: Bool { lock.withLock { quitting } }

    /// Finds, installs, or upgrades `inflexa`, then runs `inflexa gui`. `done` gets nil after the open, or the failure.
    /// A Quit before the last read of the Quit flag gets no `done`: the Quit ends the app, and its stop reports the
    /// result. A Quit after that read can still get `done`, thus the caller reads its own Quit flag too. A Quit before
    /// the open skips `inflexa gui`. A failed open with no Quit stops the server that `inflexa gui` can start, because the
    /// app ends after the dialog and no Quit can stop it.
    public func launch(done: @escaping @Sendable (Failure?) -> Void) {
        queue.async { [self] in
            let started: Started
            switch launcher.start() {
            case let .success(value): started = value
            case let .failure(failure):
                if !isQuitting { done(failure) }
                return
            }
            inflexa = started.inflexa
            // `quit` sets the flag under the lock before it queues its stop. Thus a Quit before this read skips the
            // open, and a Quit after it waits on the queue and stops the server after the open.
            guard !isQuitting else { return }
            guard let failure = launcher.open(started.inflexa) else {
                let quit = lock.withLock { opened = true; return quitting }
                if !quit { done(nil) }
                return
            }
            // A Quit that waits on the queue runs the one stop and reports its result.
            guard !isQuitting else { return }
            stopFailure = launcher.stop(started.inflexa)
            inflexa = nil
            // A Quit during this stop reports the result of this stop.
            guard !isQuitting else { return }
            let more = [started.upgradeFailure, stopFailure?.message].compactMap { $0 }
            done(Failure(step: failure.step, message: ([failure.message] + more).joined(separator: "\n\n")))
        }
    }

    /// Runs `inflexa gui` again after an open, and gives a failure to `failed` when no Quit came before the read of
    /// the Quit flag. A later Quit can still get `failed`, thus the caller reads its own Quit flag too. Returns false,
    /// and runs nothing, before the first open and after a Quit.
    public func reopen(failed: @escaping @Sendable (Failure) -> Void) -> Bool {
        guard lock.withLock({ opened && !quitting }) else { return false }
        queue.async { [self] in
            if let inflexa, let failure = launcher.open(inflexa), !isQuitting { failed(failure) }
        }
        return true
    }

    /// Stops the server and the containers after the work on the queue. `done` gets nil, or the failure of the stop.
    /// When a failed first open ran the stop already, `done` gets the result of that stop.
    public func quit(done: @escaping @Sendable (Failure?) -> Void) {
        lock.withLock { quitting = true }
        queue.async { [self] in
            done(inflexa.map { launcher.stop($0) } ?? stopFailure)
        }
    }
}

/// A child that the app starts with `posix_spawn` and reaps itself. The thread that owns the child waits, reaps, and
/// signals it, thus each `signal` occurs before the reap or sees it. A pid stays reserved until the reap, so a signal
/// never reaches a different process that got the pid of an ended child. This holds only while no other code of the
/// app reaps a child and SIGCHLD keeps its default action: with SIG_IGN, the kernel frees the pid at the exit.
final class Child {
    let pid: pid_t
    /// A kqueue that reports the exit of the child. A stop of the child gives no event, but `waitid` returns for a
    /// stop on Darwin, also with `WEXITED` only.
    private let exits: Int32
    private var exited = false
    private var reaped = false
    /// The exit status, or nil before the reap and for a child that a signal ended.
    private(set) var status: Int32?

    /// Starts `executable` with stdin from /dev/null, stdout to `stdout`, and stderr to `stderr` or to /dev/null. The
    /// child gets no other descriptor of the app, the default action for each signal, and a process group of its own,
    /// thus a signal of a terminal to the group of the app does not reach it.
    init(_ executable: String, _ arguments: [String], environment: [String: String], stdout: Int32, stderr: Int32?) throws {
        let queue = kqueue()
        guard queue >= 0 else { throw SpawnError(executable: executable, code: errno) }
        var spawned = false
        defer { if !spawned { close(queue) } }
        var actions: posix_spawn_file_actions_t?
        var attributes: posix_spawnattr_t?
        posix_spawn_file_actions_init(&actions)
        posix_spawnattr_init(&attributes)
        defer {
            posix_spawn_file_actions_destroy(&actions)
            posix_spawnattr_destroy(&attributes)
        }
        var noSignals = sigset_t()
        var allSignals = sigset_t()
        sigemptyset(&noSignals)
        sigfillset(&allSignals)
        let flags = POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETPGROUP
        let setup = [
            posix_spawn_file_actions_addopen(&actions, STDIN_FILENO, "/dev/null", O_RDONLY, 0),
            posix_spawn_file_actions_adddup2(&actions, stdout, STDOUT_FILENO),
            stderr.map { posix_spawn_file_actions_adddup2(&actions, $0, STDERR_FILENO) }
                ?? posix_spawn_file_actions_addopen(&actions, STDERR_FILENO, "/dev/null", O_WRONLY, 0),
            posix_spawnattr_setflags(&attributes, Int16(flags)),
            posix_spawnattr_setsigmask(&attributes, &noSignals),
            posix_spawnattr_setsigdefault(&attributes, &allSignals),
            posix_spawnattr_setpgroup(&attributes, 0),
        ]
        if let code = setup.first(where: { $0 != 0 }) { throw SpawnError(executable: executable, code: code) }
        let argv = ([executable] + arguments).map { strdup($0) }
        let envp = environment.map { strdup("\($0.key)=\($0.value)") }
        defer { (argv + envp).forEach { free($0) } }
        // A nil from strdup would end the list early, and the child would start with fewer arguments.
        guard !(argv + envp).contains(nil) else { throw SpawnError(executable: executable, code: ENOMEM) }
        var pid: pid_t = 0
        let code = posix_spawn(&pid, executable, &actions, &attributes, argv + [nil], envp + [nil])
        guard code == 0 else { throw SpawnError(executable: executable, code: code) }
        let registered = Child.registerExit(queue, pid)
        guard registered == 0 || registered == ESRCH else {
            // With no report of the exit, the app cannot wait for the child, thus it ends the child. A child that
            // SIGKILL does not end at once must not hold the queue of the caller.
            kill(pid, SIGKILL)
            Child.reapLater(pid)
            throw SpawnError(executable: executable, code: registered)
        }
        spawned = true
        self.pid = pid
        exits = queue
        exited = registered == ESRCH
    }

    /// Adds the exit of `pid` to `queue`, and returns 0 or the error code. The pid of a child that the app did not
    /// reap exists until the reap, thus ESRCH means that the child exited before the registration.
    static func registerExit(_ queue: Int32, _ pid: pid_t) -> Int32 {
        var change = kevent(ident: UInt(pid), filter: Int16(EVFILT_PROC), flags: UInt16(EV_ADD | EV_ONESHOT), fflags: NOTE_EXIT, data: 0, udata: nil)
        return kevent(queue, &change, 1, nil, 0, nil) == -1 ? errno : 0
    }

    deinit {
        close(exits)
        if !reaped { Child.reapLater(pid) }
    }

    /// Reaps `pid` on a thread of its own, when the child ends. The app sends that child no more signals, thus the reap
    /// there needs no guard.
    static func reapLater(_ pid: pid_t) {
        Thread {
            var raw: Int32 = 0
            while waitpid(pid, &raw, 0) == -1, errno == EINTR {}
        }.start()
    }

    /// True when the child ended before `deadline`. The call that sees the exit reaps the child.
    func wait(until deadline: DispatchTime) -> Bool {
        while !exited {
            let now = DispatchTime.now()
            guard now < deadline else { return false }
            let left = deadline.uptimeNanoseconds - now.uptimeNanoseconds
            var timeout = timespec(tv_sec: Int(left / 1_000_000_000), tv_nsec: Int(left % 1_000_000_000))
            var event = kevent()
            exited = kevent(exits, nil, 0, &event, 1, &timeout) > 0
        }
        if !reaped { reap() }
        return true
    }

    /// Sends `number` to the child, and returns false with no `kill` after the reap.
    @discardableResult
    func signal(_ number: Int32) -> Bool {
        !reaped && kill(pid, number) == 0
    }

    /// After the exit event the child is a zombie, thus `waitpid` returns at once.
    private func reap() {
        var raw: Int32 = 0
        var result: pid_t
        repeat { result = waitpid(pid, &raw, 0) } while result == -1 && errno == EINTR
        // `WIFEXITED` and `WEXITSTATUS` are C macros, which Swift does not import.
        status = result == pid && raw & 0x7F == 0 ? (raw >> 8) & 0xFF : nil
        reaped = true
    }
}

/// An error code of the start of `executable`: from `kqueue`, the spawn setup, `strdup`, `posix_spawn`, or the
/// registration of the exit. Its text names the executable and gives the text of `strerror`, for example
/// "/opt/homebrew/bin/brew: No such file or directory".
struct SpawnError: LocalizedError {
    let executable: String
    let code: Int32

    var errorDescription: String? { "\(executable): \(String(cString: strerror(code)))" }
}

/// The output file of a step. The child writes through `writer`, and the app reads only through `reader`. The two
/// handles have separate offsets, thus a read never moves the place of the next write of the child.
struct Log {
    let writer: FileHandle
    let reader: FileHandle

    /// The last `bytes` bytes of the file.
    func tail(_ bytes: Int) -> Data {
        guard let end = try? reader.seekToEnd() else { return Data() }
        let start = end > UInt64(bytes) ? end - UInt64(bytes) : 0
        guard (try? reader.seek(toOffset: start)) != nil else { return Data() }
        return (try? reader.read(upToCount: bytes)) ?? Data()
    }

    func withOutput(_ message: String) -> String {
        let tail = logTail(tail(logTailBytes))
        return tail.isEmpty ? message : "\(message)\n\n\(tail)"
    }
}

/// How the found `inflexa` reached the Mac, from its path with the links resolved. The rule is the one of
/// `installChannel` in `cli/src/modules/update/channel.ts`.
enum Channel: Equatable {
    /// Under `<prefix>/Cellar/inflexa/`. Only the `brew` of that prefix may replace the file.
    case homebrew(prefix: String)
    /// Under `node_modules/@inflexa-ai/`. Only npm may replace the file. The prefix is the folder before
    /// `lib/node_modules`, the global layout of npm, or nil for a different layout, which the app does not upgrade.
    case npm(prefix: String?)
    /// Each other path: install.sh put the binary there, and `inflexa upgrade` replaces it.
    case installer
}

func installChannel(_ executable: String) -> Channel {
    let parts = resolvedPath(executable).split(separator: "/").map(String.init)
    if let modules = parts.firstIndex(of: "node_modules"), parts[(modules + 1)...].contains("@inflexa-ai") {
        let global = modules > 0 && parts[modules - 1] == "lib"
        return .npm(prefix: global ? "/" + parts[..<(modules - 1)].joined(separator: "/") : nil)
    }
    if let cellar = parts.firstIndex(of: "Cellar"), parts[(cellar + 1)...].contains("inflexa") {
        return .homebrew(prefix: "/" + parts[..<cellar].joined(separator: "/"))
    }
    return .installer
}

/// `path` with its links resolved, or `path` when it does not resolve.
func resolvedPath(_ path: String) -> String {
    realpath(path, nil).map { pointer in
        defer { free(pointer) }
        return String(cString: pointer)
    } ?? path
}

/// The binary of an install.sh install, and the binary that ran before its last update. The rule is the one of
/// `previousBinary` in `cli/src/modules/update/apply.ts`: `<binary>.prev` beside the binary with its links resolved.
struct PreviousBinary: Equatable {
    let binary: String
    let previous: String
}

/// The previous binary of `executable`, or nil when no `.prev` is there. Homebrew and npm keep no `.prev`.
func previousBinary(_ executable: String) -> PreviousBinary? {
    let binary = resolvedPath(executable)
    let previous = "\(binary).prev"
    return FileManager.default.isExecutableFile(atPath: previous) ? PreviousBinary(binary: binary, previous: previous) : nil
}

/// A SemVer 2.0.0 version (https://semver.org/spec/v2.0.0.html). The order is the precedence of section 11, and
/// the build metadata does not count.
struct SemanticVersion: Comparable, CustomStringConvertible {
    let core: [UInt64]
    let prerelease: [Substring]
    let description: String

    init?(_ text: String) {
        let version = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let build = version.split(separator: "+", maxSplits: 1, omittingEmptySubsequences: false)
        if build.count == 2, !Self.identifiers(build[1], numericRule: false) { return nil }
        let parts = build[0].split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
        let numbers = parts[0].split(separator: ".", omittingEmptySubsequences: false)
        guard numbers.count == 3, numbers.allSatisfy(Self.isNumber) else { return nil }
        let core = numbers.compactMap { UInt64($0) }
        guard core.count == 3 else { return nil }
        if parts.count == 2, !Self.identifiers(parts[1], numericRule: true) { return nil }
        self.core = core
        prerelease = parts.count == 2 ? parts[1].split(separator: ".") : []
        description = version
    }

    static func < (lhs: Self, rhs: Self) -> Bool {
        if lhs.core != rhs.core { return lhs.core.lexicographicallyPrecedes(rhs.core) }
        if lhs.prerelease.isEmpty || rhs.prerelease.isEmpty { return !lhs.prerelease.isEmpty && rhs.prerelease.isEmpty }
        for (left, right) in zip(lhs.prerelease, rhs.prerelease) where left != right {
            // A numeric identifier has ASCII digits only and no leading zero, thus the longer one is the larger.
            switch (left.allSatisfy(\.isNumber), right.allSatisfy(\.isNumber)) {
            case (true, true): return (left.count, left) < (right.count, right)
            case (true, false): return true
            case (false, true): return false
            case (false, false): return left < right
            }
        }
        return lhs.prerelease.count < rhs.prerelease.count
    }

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.core == rhs.core && lhs.prerelease == rhs.prerelease
    }

    /// ASCII digits with no leading zero.
    private static func isNumber(_ text: Substring) -> Bool {
        !text.isEmpty && text.allSatisfy { $0.isASCII && $0.isNumber } && (text == "0" || text.first != "0")
    }

    /// Dot-separated identifiers of `[0-9A-Za-z-]`, none empty. With `numericRule`, an identifier of digits only
    /// has no leading zero, as a pre-release identifier must.
    private static func identifiers(_ text: Substring, numericRule: Bool) -> Bool {
        text.split(separator: ".", omittingEmptySubsequences: false).allSatisfy { identifier in
            guard !identifier.isEmpty, identifier.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }) else {
                return false
            }
            return !numericRule || !identifier.allSatisfy(\.isNumber) || isNumber(identifier)
        }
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

/// The formula of the tap that `.github/workflows/homebrew.yml` publishes.
let homebrewFormula = "inflexa-ai/tap/inflexa"
/// The variable that names the file of the login PATH for `loginPathCommand`.
let loginPathFileVariable = "INFLEXA_PRO_PATH_FILE"
/// The login shell runs this to write its PATH. `exec` hands the PATH to a `/bin/sh` that reads no profile.
let loginPathCommand = "exec /bin/sh -c 'printf %s \"$PATH\" >| \"$\(loginPathFileVariable)\"'"
/// The package of the npm channel, at its newest version, as `upgradeInstruction` of `cli/src/modules/update/channel.ts`
/// names it.
let npmPackage = "@inflexa-ai/inflexa@latest"
/// The bytes of the login PATH that the app reads. A PATH is some hundred bytes.
let loginPathBytes = 65536
/// The interval at which the window gets the last output line.
let progressSeconds = 0.25

/// The maximum of output bytes that the error dialog reads. A step can write a line of some MiB.
public let logTailBytes = 4096
/// The maximum of output lines that the error dialog shows.
public let logTailLines = 20

/// The last line of the output, as the window shows it.
func lastLine(_ data: Data) -> String {
    logTail(data).split(separator: "\n").last.map(String.init) ?? ""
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
