import AppKit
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
    /// about 185/1024. Finder shows `.VolumeIcon.icns` as it is, and the app reads `AppIcon.icns` only where a
    /// reader ignores `CFBundleIconName`.
    /// (0.12, 0.12) and its mirrors are in the margin square of a corner but outside the rounded corner.
    static let transparentPoints: [(Double, Double)] = [
        (0, 0), (0.05, 0.5), (0.5, 0.05), (0.95, 0.5), (0.5, 0.95), (0.12, 0.12), (0.88, 0.12), (0.12, 0.88), (0.88, 0.88),
    ]
    static let opaquePoints: [(Double, Double)] = [(0.5, 0.5), (0.15, 0.5), (0.5, 0.15), (0.85, 0.5), (0.5, 0.85)]

    @Test("scenario: each image entry has the rounded shape and the margin", arguments: icons)
    func roundedShapeWithMargin(icon: String) throws {
        let file = try Data(contentsOf: Self.macosDir.appendingPathComponent(icon))
        let images = try icnsEntries(file).filter { !Self.nonImageTypes.contains($0.type) }
        try #require(!images.isEmpty)
        for entry in images {
            try expectRoundedShape(alphaPlane(entry.data), marginLimit: 8, "\(icon) \(entry.type)")
        }
    }

    static let catalog = macosDir.appendingPathComponent("Inflexa Pro.app/Contents/Resources/Assets.car")

    /// macOS 13 to 15 read these bitmaps of `Assets.car` through `CFBundleIconName`. actool renders them from
    /// `AppIcon.icon`, thus a change of that source can change their shape. actool adds a drop shadow, which reaches an
    /// alpha of about 56 in the margin of the 32 px bitmap. A full square has 255 there, thus the limit of 128 keeps the
    /// shadow and refuses a square. `NSImage` gives the 32, 64, 256, 512, and 1024 px representations of the catalog.
    @Test("scenario: each representation of the AppIcon image of the catalog has the rounded shape and the margin")
    func catalogRoundedShapeWithMargin() throws {
        try #require(FileManager.default.fileExists(atPath: Self.catalog.path), "run compile-icon.sh first")
        // Without the catalog, Bundle.image(forResource:) gives AppIcon.icns, thus the bundle holds only the catalog.
        let catalogOnly = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString).appendingPathComponent("Catalog.app")
        let resources = catalogOnly.appendingPathComponent("Contents/Resources")
        try FileManager.default.createDirectory(at: resources, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: catalogOnly.deletingLastPathComponent()) }
        try FileManager.default.copyItem(
            at: Self.macosDir.appendingPathComponent("Inflexa Pro.app/Contents/Info.plist"),
            to: catalogOnly.appendingPathComponent("Contents/Info.plist")
        )
        try FileManager.default.copyItem(at: Self.catalog, to: resources.appendingPathComponent("Assets.car"))
        let app = try #require(Bundle(url: catalogOnly))
        let image = try #require(app.image(forResource: "AppIcon"))
        try #require(!image.representations.isEmpty)
        for rep in image.representations {
            var rect = CGRect(x: 0, y: 0, width: rep.pixelsWide, height: rep.pixelsHigh)
            let cgImage = try #require(rep.cgImage(forProposedRect: &rect, context: nil, hints: nil))
            try expectRoundedShape(alphaPlane(cgImage), marginLimit: 128, "\(rep.pixelsWide) px")
        }
    }

    /// macOS 26 and later show the layers of the catalog. assetutil writes `LayerHasLightingEffects` (the glass) and
    /// `LayerHasSpecular` only for a layer that has them.
    @Test("scenario: the source and the catalog have no glass — no layer of the catalog has glass or a specular highlight")
    func catalogLayersWithoutGlass() throws {
        try #require(FileManager.default.fileExists(atPath: Self.catalog.path), "run compile-icon.sh first")
        let assetutil = Process()
        assetutil.executableURL = URL(fileURLWithPath: "/usr/bin/xcrun")
        assetutil.arguments = ["assetutil", "--info", Self.catalog.path]
        let output = Pipe()
        assetutil.standardOutput = output
        try assetutil.run()
        let info = output.fileHandleForReading.readDataToEndOfFile()
        assetutil.waitUntilExit()
        try #require(assetutil.terminationStatus == 0)
        let assets = try #require(JSONSerialization.jsonObject(with: info) as? [[String: Any]])
        // The layer keys are in the `Layers` array of each IconGroup and IconImageStack, thus the walk visits each level.
        var layers: [[String: Any]] = []
        func visit(_ value: Any) {
            if let object = value as? [String: Any] {
                layers.append(object)
                object.values.forEach(visit)
            } else if let array = value as? [Any] {
                array.forEach(visit)
            }
        }
        visit(assets)
        try #require(layers.contains { $0["AssetType"] as? String == "IconImageStack" })
        let glass = layers.filter { $0["LayerHasLightingEffects"] as? Bool == true || $0["LayerHasSpecular"] as? Bool == true }
            .map { "\($0["Name"] ?? "?")" }
        #expect(glass == [], "layers with glass or a specular highlight")
    }
}

/// The transparent points hold at most `marginLimit` of alpha, and the opaque points are opaque.
func expectRoundedShape(
    _ alpha: AlphaPlane, marginLimit: UInt8, _ label: String, sourceLocation: SourceLocation = #_sourceLocation
) {
    #expect(
        IconTests.transparentPoints.filter { alpha.at($0) > marginLimit }.isEmpty,
        "\(label): opaque at the corner or in the margin", sourceLocation: sourceLocation
    )
    #expect(
        IconTests.opaquePoints.filter { alpha.at($0) < 247 }.isEmpty,
        "\(label): transparent inside the rectangle", sourceLocation: sourceLocation
    )
}

/// The alpha of each pixel of a square image, row by row.
struct AlphaPlane {
    let side: Int
    let bytes: [UInt8]

    /// The alpha at a point given in fractions of the side.
    func at(_ point: (Double, Double)) -> UInt8 {
        bytes[Int(point.1 * Double(side)) * side + Int(point.0 * Double(side))]
    }
}

func alphaPlane(_ png: Data) throws -> AlphaPlane {
    let source = try #require(CGImageSourceCreateWithData(png as CFData, nil))
    return try alphaPlane(#require(CGImageSourceCreateImageAtIndex(source, 0, nil)))
}

func alphaPlane(_ image: CGImage) throws -> AlphaPlane {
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
