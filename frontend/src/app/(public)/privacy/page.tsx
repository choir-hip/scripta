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
import { SENTRY_ADDRESS_SENTENCE } from "@/app/components/public/sentryAddress";
import {
    LEGAL_TEXT_UPDATED,
    publicPageMetadata,
    readPublicSiteConfig,
} from "@/app/lib/publicSite";

// Draft text, derived from docs/privacy-inventory.md and
// docs/deletion-policy.md. Change those first, then this page, then
// LEGAL_TEXT_UPDATED.

export async function generateMetadata(): Promise<Metadata> {
    await connection();
    return publicPageMetadata(
        readPublicSiteConfig(),
        "Privacy Policy",
        "What this server collects, why, where it goes, and how to have it deleted.",
        "/privacy",
    );
}

function Lead({ children }: { children: string }) {
    return <strong className="font-medium text-gray-900">{children}</strong>;
}

export default async function PrivacyPage() {
    await connection();
    const { operator, legalDraft } = readPublicSiteConfig();
    const who = operatorLabel(operator);
    const Who = operatorSubject(operator);

    return (
        <PublicPage
            title="Privacy Policy"
            draft={legalDraft}
            updated={LEGAL_TEXT_UPDATED}
            intro={
                <p>
                    This server is run by {who}, which decides how it is
                    configured and is responsible for the personal data it
                    holds. There is no central service behind it. The people
                    who make the software do not receive your documents or
                    messages; unless {who} has turned it off, they do receive
                    error reports (below).
                </p>
            }
        >
            <PublicSection title="Who is responsible">
                <OperatorFactsList operator={operator} />
            </PublicSection>

            <PublicSection title="What this server keeps, and why">
                <BulletList>
                    <li>
                        <Lead>Your account</Lead>: email address, password
                        (stored as a hash), any second sign-in factor, your
                        sessions, and a record of changes to your sign-in
                        details. Used to sign you in, keep your account secure,
                        and send you sign-in and password emails.
                    </li>
                    <li>
                        <Lead>Your profile</Lead>: display name and the
                        organisation and role details you enter. Used to show
                        who you are to the people you work with.
                    </li>
                    <li>
                        <Lead>What you put in</Lead>: uploaded documents and
                        their text, generated documents, chats with the
                        assistant, notes the assistant keeps as memory, and
                        anything you publish at a link. Used to provide the
                        service you ask for.
                    </li>
                    <li>
                        <Lead>Records of activity</Lead>: an audit log of
                        chats, documents, publications and organisation
                        changes, including chat titles, your email, the model
                        used and its cost. Used for security, accountability
                        and billing within your organisation.
                    </li>
                    <li>
                        <Lead>Server logs and backups</Lead>, kept for periods{" "}
                        {who} sets. Used to keep the service running and to
                        recover from failures.{" "}
                        <span data-testid="retention">
                            {operator.retention ??
                                `How long backups and logs are kept is ${NOT_CONFIGURED}.`}
                        </span>
                    </li>
                </BulletList>
            </PublicSection>

            <PublicSection title="In your browser and on your phone">
                <p>
                    Signing in sets a session cookie (stored in several parts
                    when long), needed to keep you signed in. Opening a
                    password-protected or members-only published page sets a
                    cookie for that page that lasts up to 12 hours. The app
                    also keeps unsent message drafts, some display preferences
                    and, if you use in-browser voice, downloaded speech models
                    in your browser&apos;s storage. There are no advertising or analytics cookies.
                </p>
                <p>
                    The phone app asks for the microphone, the camera and your
                    photo library only when you dictate, scan a document, or
                    attach or save a picture.
                </p>
            </PublicSection>

            <PublicSection title="Who else receives data">
                <p>
                    Which of these apply depends on how {who} has configured
                    this server and on what you use:
                </p>
                <BulletList>
                    <li>
                        <Lead>Error reports.</Lead> Unless {who} has turned this
                        off or chosen its own service, the browser app, the
                        server and the Word add-in send error reports to the
                        software makers&apos; account at Sentry, a service in
                        the United States. Before a report is sent, its contents
                        are stripped of document text, messages, email addresses
                        and the details of the request that failed; they keep
                        internal record numbers that only this server can link
                        to a person. {SENTRY_ADDRESS_SENTENCE}
                    </li>
                    <li>
                        <Lead>AI model providers.</Lead> When you use the
                        assistant, your messages and the documents and memory
                        it needs are sent to the model provider configured for
                        this server, or to the one whose key you added
                        yourself. Each provider&apos;s own terms govern what it
                        keeps.
                    </li>
                    <li>
                        <Lead>Search and research services.</Lead> Search
                        queries the assistant writes, and the pages it reads,
                        go to the search provider configured here and to those
                        web sites.
                    </li>
                    <li>
                        <Lead>Speech.</Lead> Server-side transcription and
                        read-aloud send audio or text to a speech provider.
                        In-browser voice and the phone app&apos;s on-device
                        voice keep your audio on your device; they download
                        their models and speech engine from public hosts
                        (Hugging Face and the jsDelivr CDN) the first time.
                    </li>
                    <li>
                        <Lead>Fonts and viewer files.</Lead> Viewing some PDFs
                        loads standard fonts from the unpkg CDN. The Word
                        add-in loads Microsoft&apos;s Office library and its
                        fonts from Google Fonts each time it opens. These
                        requests carry your network address and browser
                        details, not your documents.
                    </li>
                    <li>
                        <Lead>Published pages.</Lead> A page you publish can
                        embed video or audio players (YouTube, Vimeo, Spotify,
                        SoundCloud); people who open it then connect to those
                        sites.
                    </li>
                    <li>
                        <Lead>Services you connect.</Lead> If you connect
                        another service, the assistant reads from it and sends
                        requests to it on your behalf.
                    </li>
                    <li>
                        <Lead>Email.</Lead> Sign-up, password-reset and
                        invitation emails are sent through the mail service{" "}
                        {who} uses.
                    </li>
                </BulletList>
            </PublicSection>

            <PublicSection title="Transfers to other countries">
                <p>
                    Error reports, unless turned off, go to the United States.
                    The model, search, speech and mail providers {who} chooses,
                    and the services you connect, may be in other countries
                    than yours; ask {who} which are used here and what
                    safeguards apply.
                </p>
            </PublicSection>

            <PublicSection title="Chat between people">
                <p>
                    Where chat between people is turned on, messages are
                    end-to-end encrypted: the keys stay on your devices, and
                    the chat servers involved store only encrypted messages
                    they cannot read.
                </p>
                <p>
                    Where chat is turned on, chat servers can still see some
                    things, because the messages have to be delivered. The
                    operator of this chat server, and of any other server a
                    conversation includes, can see:
                </p>
                <BulletList>
                    <li>
                        who is in which conversation, who writes to whom, and
                        when;
                    </li>
                    <li>
                        each account&apos;s devices, display name and picture;
                    </li>
                    <li>conversation names and topics;</li>
                    <li>
                        chat addresses, server names and the network addresses
                        that connect to the server.
                    </li>
                </BulletList>
                <p>
                    Where chat is turned on, they cannot see the content of
                    encrypted messages.
                </p>
            </PublicSection>

            <PublicSection title="Security">
                <p>
                    Where {who} serves this site over HTTPS, as it should,
                    connections to it are encrypted in transit.
                    Passwords are stored only as hashes, and a second sign-in
                    factor can be added. Session cookies cannot be read by
                    scripts in the page. Access to documents and chats is
                    limited to their owner and the people and organisations
                    they share with. How the server itself is hosted, secured
                    and backed up is up to {who}.
                </p>
            </PublicSection>

            <PublicSection title="How long data is kept, and deletion">
                <p>
                    Data is kept while your account exists. Deleting your
                    account removes your account, documents, memory and the
                    app&apos;s chat records from this server. Some copies are
                    not removed today: the assistant&apos;s stored
                    conversation history, saved copies of sources it cited,
                    files on workstation computers, and backups until they
                    expire. Messages you sent to other people stay on their
                    devices and on other servers. See{" "}
                    <Link href="/delete-account" className={publicLinkClassName}>
                        how to delete your account
                    </Link>{" "}
                    for the full detail.
                </p>
            </PublicSection>

            <PublicSection title="Children">
                <p>
                    This service is for people {who} gives access to in the
                    course of its work. It is not meant for children, and{" "}
                    {who} does not knowingly hold children&apos;s data.
                </p>
            </PublicSection>

            <PublicSection title="Your rights and questions">
                <p>
                    Depending on where you live, you may have the right to see,
                    correct, export or delete your data, and to object to how
                    it is used. These requests are answered by {who}. Write
                    to{" "}
                    <ContactAddress operator={operator} subject="Privacy request" />
                    .
                </p>
            </PublicSection>

            <PublicSection title="Changes to this policy">
                <p>
                    {Who} may change this policy. The date at the top says when
                    it last changed; significant changes will be announced on
                    this page before they apply.
                </p>
            </PublicSection>
        </PublicPage>
    );
}
