// swift-tools-version: 5.9
import PackageDescription

// Local native SQLite hybrid chat cryptography plugin derived from "@mike/chat-crypto".
let package = Package(
    name: "MikeChatCrypto",
    platforms: [.iOS(.v16)],
    products: [
        .library(
            name: "MikeChatCrypto",
            targets: ["ChatCryptoPlugin"])
    ],
    dependencies: [
        .package(url: "https://github.com/ionic-team/capacitor-swift-pm.git", from: "8.0.0")
    ],
    targets: [
        .target(
            name: "ChatCryptoPlugin",
            dependencies: [
                .product(name: "Capacitor", package: "capacitor-swift-pm"),
                .product(name: "Cordova", package: "capacitor-swift-pm")
            ],
            path: "ios/Sources/ChatCryptoPlugin")
    ]
)
