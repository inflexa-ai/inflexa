import Foundation
import Testing

/// One entry of an `.icns` file: the 4-byte type and the data after the 8-byte header.
struct IcnsEntry {
    let type: String
    let data: Data
}

/// The `.icns` layout: `icns`, a big-endian total length, then entries of a type, a big-endian
/// length that includes the 8-byte header, and the data.
func icnsEntries(_ file: Data) throws -> [IcnsEntry] {
    let bytes = [UInt8](file)
    func uint32(_ at: Int) -> Int {
        bytes[at ..< at + 4].reduce(0) { $0 << 8 | Int($1) }
    }
    try #require(bytes.count >= 8)
    try #require(String(decoding: bytes[0 ..< 4], as: UTF8.self) == "icns")
    try #require(uint32(4) == bytes.count)
    var entries: [IcnsEntry] = []
    var offset = 8
    while offset < bytes.count {
        try #require(offset + 8 <= bytes.count)
        let length = uint32(offset + 4)
        try #require(length >= 8 && offset + length <= bytes.count)
        entries.append(IcnsEntry(
            type: String(decoding: bytes[offset ..< offset + 4], as: UTF8.self),
            data: Data(bytes[offset + 8 ..< offset + length])
        ))
        offset += length
    }
    return entries
}

@Suite("macos-launcher: the icons of the app and of the disk image")
struct IconTests {
    static let macosDir = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    static let icons = [
        "Inflexa Pro.app/Contents/Resources/AppIcon.icns",
        "VolumeIcon.icns",
    ]
    static let pngSignature = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
    static let nonImageTypes: Set<String> = ["TOC ", "icnV", "name", "info"]

    /// macOS 26 decodes the ARGB data of `ic04` and `ic05` with yellow pixels.
    @Test("scenario: the icons hold only PNG entries", arguments: icons)
    func onlyPngEntries(icon: String) throws {
        let file = try Data(contentsOf: Self.macosDir.appendingPathComponent(icon))
        let images = try icnsEntries(file).filter { !Self.nonImageTypes.contains($0.type) }
        try #require(!images.isEmpty)
        let notPng = images.filter { !$0.data.starts(with: Self.pngSignature) }
            .map { "\($0.type) (\(String(decoding: $0.data.prefix(4), as: UTF8.self)))" }
        #expect(notPng == [], "\(icon): image entries without the PNG signature")
        #expect(images.map(\.type).filter { $0 == "ic04" || $0 == "ic05" } == [], "\(icon): entries ic04 or ic05")
    }
}
