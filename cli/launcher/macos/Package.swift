// swift-tools-version:5.9
import PackageDescription

// macOS 13 is the minimum of the inflexa binary that the app installs and starts.
let package = Package(
    name: "InflexaPro",
    platforms: [.macOS(.v13)],
    targets: [
        .target(name: "LauncherCore"),
        .executableTarget(name: "InflexaPro", dependencies: ["LauncherCore"]),
        .testTarget(name: "LauncherCoreTests", dependencies: ["LauncherCore"]),
    ]
)
