// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "ClientCast",
    platforms: [.macOS(.v13)],
    targets: [
        .target(name: "ClientCastKit", path: "Sources/ClientCastKit"),
        .executableTarget(name: "ClientCast", dependencies: ["ClientCastKit"], path: "Sources/ClientCast"),
        .executableTarget(name: "ClientCastKitTests", dependencies: ["ClientCastKit"], path: "Sources/ClientCastKitTests"),
    ]
)
