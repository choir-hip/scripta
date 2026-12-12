// A server component that runs once per request: the React Compiler's
// memoisation buys nothing here, and opting out lets the tests call it.
"use no memo";

import type { Metadata } from "next";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { brand } from "@/app/lib/brand";
import { LandingPage } from "@/app/components/public/LandingPage";
import {
    publicPageMetadata,
    readPublicSiteConfig,
    rootDestination,
} from "@/app/lib/publicSite";

// The site root. src/proxy.ts decides first and answers a 307 to the app
// unless the public pages are on and the visitor has no session; this page
// repeats the decision so it never shows the landing page on its own
// (docs/public-pages.md).

export async function generateMetadata(): Promise<Metadata> {
    await connection();
    const config = readPublicSiteConfig();
    return publicPageMetadata(config, brand.title, brand.description, "/");
}

export default async function RootPage() {
    await connection();
    const config = readPublicSiteConfig();
    const jar = await cookies();
    const names = jar.getAll().map((cookie) => cookie.name);
    if (rootDestination(config, names) === "app") redirect("/assistant");
    return (
        <LandingPage operator={config.operator} signupOpen={config.signupOpen} />
    );
}
