import Foundation
import ImageIO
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

    /// The macOS 11 grid puts an 824/1024 rounded rectangle in the middle of the canvas, with a corner radius of
    /// about 185/1024. macOS 13 to 15 show the icon as it is, and macOS 26 recognizes the shape and shows its own.
    /// (0.12, 0.12) is in the margin square of the corner but outside the rounded corner.
    static let transparentPoints: [(Double, Double)] = [(0, 0), (0.05, 0.5), (0.5, 0.05), (0.12, 0.12), (0.88, 0.88)]
    static let opaquePoints: [(Double, Double)] = [(0.5, 0.5), (0.15, 0.5), (0.5, 0.15), (0.85, 0.5), (0.5, 0.85)]

    @Test("scenario: each image entry has the rounded shape and the margin", arguments: icons)
    func roundedShapeWithMargin(icon: String) throws {
        let file = try Data(contentsOf: Self.macosDir.appendingPathComponent(icon))
        let images = try icnsEntries(file).filter { !Self.nonImageTypes.contains($0.type) }
        try #require(!images.isEmpty)
        for entry in images {
            let alpha = try alphaPlane(entry.data)
            func at(_ point: (Double, Double)) -> UInt8 {
                alpha.value(Int(point.0 * Double(alpha.side)), Int(point.1 * Double(alpha.side)))
            }
            #expect(Self.transparentPoints.filter { at($0) > 8 }.isEmpty, "\(icon) \(entry.type): opaque at the corner or in the margin")
            #expect(Self.opaquePoints.filter { at($0) < 247 }.isEmpty, "\(icon) \(entry.type): transparent inside the rectangle")
        }
    }
}

/// The alpha of each pixel of a square PNG, row by row.
struct AlphaPlane {
    let side: Int
    let bytes: [UInt8]

    func value(_ x: Int, _ y: Int) -> UInt8 {
        bytes[y * side + x]
    }
}

func alphaPlane(_ png: Data) throws -> AlphaPlane {
    let source = try #require(CGImageSourceCreateWithData(png as CFData, nil))
    let image = try #require(CGImageSourceCreateImageAtIndex(source, 0, nil))
    try #require(image.width == image.height)
    let side = image.width
    var bytes = [UInt8](repeating: 0, count: side * side)
    // The context writes into the buffer after its init returns, thus the pointer must outlive the context.
    try bytes.withUnsafeMutableBytes { buffer in
        let context = try #require(CGContext(
            data: buffer.baseAddress, width: side, height: side, bitsPerComponent: 8, bytesPerRow: side,
            space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.alphaOnly.rawValue
        ))
        context.draw(image, in: CGRect(x: 0, y: 0, width: side, height: side))
    }
    return AlphaPlane(side: side, bytes: bytes)
}
