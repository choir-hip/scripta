// A server component that runs once per request: the React Compiler's
// memoisation buys nothing here, and opting out lets the tests call it.
"use no memo";

import type { Metadata } from "next";
import Link from "next/link";
import { connection } from "next/server";
import {
    ContactAddress,
    OperatorFactsList,
    PublicPage,
    PublicSection,
    operatorLabel,
} from "@/app/components/public/PublicPage";
import { publicLinkClassName } from "@/app/components/public/PublicShell";
import { publicPageMetadata, readPublicSiteConfig } from "@/app/lib/publicSite";

export async function generateMetadata(): Promise<Metadata> {
    await connection();
    return publicPageMetadata(
        readPublicSiteConfig(),
        "Contact and support",
        "How to reach the people who run this server.",
        "/contact",
    );
}

export default async function ContactPage() {
    await connection();
    const { operator } = readPublicSiteConfig();
    const who = operatorLabel(operator);

    return (
        <PublicPage
            title="Contact and support"
            intro={
                <p>
                    This server is run by {who}. For help with your account,
                    questions about your data, or to report a problem, write to{" "}
                    <ContactAddress operator={operator} subject="Support" />.
                </p>
            }
        >
            <PublicSection title="The operator">
                <OperatorFactsList operator={operator} />
            </PublicSection>

            <PublicSection title="Other requests">
                <p>
                    To report content or a person, see{" "}
                    <Link href="/terms" className={publicLinkClassName}>
                        the Terms of Use
                    </Link>
                    . To delete your account, see{" "}
                    <Link href="/delete-account" className={publicLinkClassName}>
                        how to delete your account
                    </Link>
                    . For how your data is handled, see{" "}
                    <Link href="/privacy" className={publicLinkClassName}>
                        the Privacy Policy
                    </Link>
                    .
                </p>
            </PublicSection>
        </PublicPage>
    );
}
