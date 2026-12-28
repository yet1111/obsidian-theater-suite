// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "ZhijianTheaterMac",
    platforms: [
        .macOS(.v14)
    ],
    products: [
        .library(name: "ZhijianCore", targets: ["ZhijianCore"]),
        .executable(name: "ZhijianTheaterApp", targets: ["ZhijianTheaterApp"])
    ],
    targets: [
        .target(
            name: "ZhijianCore",
            path: "Sources/ZhijianCore"
        ),
        .executableTarget(
            name: "ZhijianTheaterApp",
            dependencies: ["ZhijianCore"],
            path: "Sources/ZhijianTheaterApp"
        ),
        .testTarget(
            name: "ZhijianCoreTests",
            dependencies: ["ZhijianCore", "ZhijianTheaterApp"],
            path: "Tests/ZhijianCoreTests"
        )
    ]
)
