// A server component that runs once per request: the React Compiler's
// memoisation buys nothing here, and opting out lets the tests call it.
"use no memo";

import type { Metadata } from "next";
import Link from "next/link";
import { connection } from "next/server";
import {
    BulletList,
    ContactAddress,
    NOT_CONFIGURED,
    OperatorFactsList,
    PublicPage,
    PublicSection,
    operatorLabel,
    operatorSubject,
} from "@/app/components/public/PublicPage";
import { publicLinkClassName } from "@/app/components/public/PublicShell";
import {
    LEGAL_TEXT_UPDATED,
    publicPageMetadata,
    readPublicSiteConfig,
} from "@/app/lib/publicSite";

// Draft text. The acceptable-use section is what the app stores require for
// user-generated content; the in-app report and block controls it mentions
// are not built yet (docs/app-store-readiness.md, section 2), so it describes
// reporting by email until they are.

export async function generateMetadata(): Promise<Metadata> {
    await connection();
    return publicPageMetadata(
        readPublicSiteConfig(),
        "Terms of Use",
        "The terms for using this server, including what is not allowed.",
        "/terms",
    );
}

export default async function TermsPage() {
    await connection();
    const { operator, legalDraft } = readPublicSiteConfig();
    const who = operatorLabel(operator);
    const Who = operatorSubject(operator);

    return (
        <PublicPage
            title="Terms of Use"
            draft={legalDraft}
            updated={LEGAL_TEXT_UPDATED}
            intro={
                <p>
                    These terms govern your use of this server, which is run by{" "}
                    {who} for its own people and the clients it works with. By
                    creating an account or signing in you agree to them.
                </p>
            }
        >
            <PublicSection title="Who you are agreeing with">
                <OperatorFactsList operator={operator} />
            </PublicSection>

            <PublicSection title="Accounts">
                <BulletList>
                    <li>
                        Accounts are for the people {who} serves. {Who} may
                        close accounts it did not intend to create.
                    </li>
                    <li>
                        Keep your sign-in details to yourself; you are
                        responsible for what is done with your account.
                    </li>
                    <li>
                        {Who} may suspend or close an account that breaks these
                        terms, or when your access to it ends, for example at
                        the end of an engagement.
                    </li>
                </BulletList>
            </PublicSection>

            <PublicSection title="Acceptable use">
                <p>
                    There is no tolerance for objectionable content or abusive
                    users. You must not use this server to:
                </p>
                <BulletList>
                    <li>
                        harass, threaten, bully or intimidate anyone, or
                        contact people who have asked you not to;
                    </li>
                    <li>
                        share content that is unlawful, sexually explicit,
                        hateful, violent, or that exploits or endangers
                        children;
                    </li>
                    <li>
                        impersonate anyone, or present content written by the
                        assistant as written by a person;
                    </li>
                    <li>
                        share other people&apos;s confidential or personal
                        information without the right to do so, or infringe
                        anyone&apos;s rights;
                    </li>
                    <li>
                        send spam, malware, or attempts to get into accounts or
                        systems you are not allowed to use;
                    </li>
                    <li>
                        get around limits, security controls or another
                        person&apos;s block.
                    </li>
                </BulletList>
            </PublicSection>

            <PublicSection title="Reporting content and people">
                <p>
                    To report content or a person, write to{" "}
                    <ContactAddress operator={operator} subject="Report" /> with
                    what happened, where, and when. {Who} reviews reports and
                    may remove content it can reach, and warn, suspend or close
                    the account that posted it. Encrypted messages already
                    delivered stay on recipients&apos; devices. {Who} may pass a
                    report about another server&apos;s user to that server, and
                    may stop this server talking to a server that does not act
                    on reports.
                </p>
                <p>
                    Where chat between people is turned on, messages are
                    end-to-end encrypted, so the server cannot read them. A
                    report therefore needs to include the content you are
                    reporting.
                </p>
            </PublicSection>

            <PublicSection title="Your content">
                <p>
                    What you upload and write stays yours. You give {who} only
                    the permission needed to store it, process it and show it
                    to the people you share it with. The assistant&apos;s
                    output can be wrong: check it before you rely on it,
                    especially for legal, financial or medical decisions.
                </p>
            </PublicSection>

            <PublicSection title="Privacy and deletion">
                <p>
                    How your data is handled is set out in the{" "}
                    <Link href="/privacy" className={publicLinkClassName}>
                        Privacy Policy
                    </Link>
                    . You can delete your account at any time; see{" "}
                    <Link href="/delete-account" className={publicLinkClassName}>
                        how to delete your account
                    </Link>
                    .
                </p>
            </PublicSection>

            <PublicSection title="The service and changes">
                <p>
                    The service is provided as it is, without promises that it
                    will always be available or free of errors, to the extent
                    the law allows. {Who} may change these terms and will say
                    so on this page before the changes apply; the date at the
                    top says when they last changed.
                </p>
                <p>
                    These terms are governed by the law of{" "}
                    {operator.jurisdiction ?? `a jurisdiction ${NOT_CONFIGURED}`}.
                </p>
            </PublicSection>
        </PublicPage>
    );
}
