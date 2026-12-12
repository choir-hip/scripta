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

// Every statement here comes from docs/deletion-policy.md ("What deletion
// does today") and docs/matrix-identity.md ("Account deletion"). When either
// changes, change this page with it.

export async function generateMetadata(): Promise<Metadata> {
    await connection();
    return publicPageMetadata(
        readPublicSiteConfig(),
        "Delete your account",
        "How to delete your account, and what deletion does and does not remove.",
        "/delete-account",
    );
}

export default async function DeleteAccountPage() {
    await connection();
    const { operator, legalDraft } = readPublicSiteConfig();
    const who = operatorLabel(operator);
    const Who = operatorSubject(operator);

    return (
        <PublicPage
            title="Delete your account"
            draft={legalDraft}
            updated={LEGAL_TEXT_UPDATED}
            intro={
                <p>
                    You can delete your account yourself in the app, or ask{" "}
                    {who} to do it for you.
                </p>
            }
        >
            <PublicSection title="In the app">
                <p>
                    <Link href="/login" className={publicLinkClassName}>
                        Sign in
                    </Link>
                    , open Settings, and choose Delete account at the bottom of
                    the page. If you use a second sign-in factor you will be
                    asked for it. If you are the only administrator of an
                    organisation, you will be asked first to make another member
                    an administrator or to delete the organisation.
                </p>
            </PublicSection>

            <PublicSection title="Without the app">
                <p>
                    Write to{" "}
                    <ContactAddress
                        operator={operator}
                        subject="Account deletion request"
                    />{" "}
                    from the email address your account uses, and say that you
                    want your account deleted. {Who} may need to confirm that
                    the request is yours before acting on it.
                </p>
            </PublicSection>

            <PublicSection title="What is erased on this server">
                <BulletList>
                    <li>Your account, profile and sign-in details.</li>
                    <li>
                        Your documents, projects, memory, and the app&apos;s
                        records of your chats with the assistant.
                    </li>
                    <li>Your entries in the audit log.</li>
                    <li>
                        Where chat is turned on, your chat account is closed
                        first: every device is signed out and its keys are
                        removed, and the account is deactivated and its profile
                        erased. A record with no name, email or password stays,
                        only so that the account&apos;s random id is never
                        given to anyone else.
                    </li>
                </BulletList>
            </PublicSection>

            <PublicSection title="What deletion does not remove today">
                <BulletList>
                    <li>
                        The assistant&apos;s stored conversation history, and
                        saved copies of sources it cited.
                    </li>
                    <li>
                        Files on workstation computers the assistant used for
                        you.
                    </li>
                    <li>
                        Backups, until they expire on the schedule{" "}
                        {who} sets.
                    </li>
                    <li>
                        What AI model providers received while you used the
                        assistant; their own policies govern it.
                    </li>
                    <li>
                        Where chat is turned on, chat messages and files you
                        sent to other people. They stay on the recipients&apos;
                        devices, where they can still read them, and other
                        servers in the conversation keep their encrypted
                        copies. This server also keeps the encrypted messages
                        and uploaded files. None of this can be recalled.
                    </li>
                </BulletList>
                <p>
                    Where chat is turned on, closing a chat account is not
                    final against the chat server&apos;s operator: someone with administrator access
                    to the chat server can technically reactivate an erased
                    account.
                </p>
            </PublicSection>

            <PublicSection title="How long what is kept stays">
                <p data-testid="retention">
                    {operator.retention ??
                        `How long backups and logs are kept is ${NOT_CONFIGURED}.`}
                </p>
            </PublicSection>

            <PublicSection title="If deletion cannot finish">
                <p>
                    When you delete your account you are signed out
                    everywhere at once. Where chat is turned on and the chat
                    server cannot be reached, the rest of the deletion waits and is retried rather than
                    leaving your chat account open; until it completes, your
                    account and data remain. If you can still sign in a day
                    after deleting, tell{" "}
                    <ContactAddress operator={operator} subject="Account deletion" />
                    .
                </p>
            </PublicSection>
        </PublicPage>
    );
}
