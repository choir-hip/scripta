import type { Metadata, Viewport } from "next";
import { Suspense } from "react";
import { brand } from "@/app/lib/brand";
// Self-hosted Inter and EB Garamond; sets --font-inter and --font-eb-garamond.
import "./fonts/fonts.css";
import "./globals.css";
import { ChatFlagBridge } from "@/app/components/ChatFlagBridge";
import { FullScreenLoader } from "@/app/components/shared/FullScreenLoader";

export const metadata: Metadata = {
    // The deployment's address, from packages/brand/brand.json (`website`).
    metadataBase: new URL(brand.website),
    title: brand.title,
    description: brand.description,
    icons: {
        icon: [
            { url: "/icon.svg", type: "image/svg+xml" },
            { url: "/favicon.ico" },
        ],
        apple: "/apple-touch-icon.png",
    },
    openGraph: {
        type: "website",
        url: brand.website,
        siteName: brand.name,
        title: brand.title,
        description: brand.description,
        images: [
            {
                url: "/link-image.jpg",
                width: 1200,
                height: 651,
                alt: brand.name,
            },
        ],
    },
    twitter: {
        card: "summary_large_image",
        title: brand.title,
        description: brand.description,
        images: ["/link-image.jpg"],
    },
};

// `cover` lets the iPhone app's page run under the status bar and home
// indicator; layouts pad with env(safe-area-inset-*) where they must clear it.
export const viewport: Viewport = {
    width: "device-width",
    initialScale: 1,
    viewportFit: "cover",
};

export default function RootLayout({
    children,
}: Readonly<{
    children: React.ReactNode;
}>) {
    return (
        <html lang="en">
            <body
                className="font-sans antialiased"
            >
                <Suspense fallback={<FullScreenLoader />}>
                    <ChatFlagBridge>{children}</ChatFlagBridge>
                </Suspense>
            </body>
        </html>
    );
}
