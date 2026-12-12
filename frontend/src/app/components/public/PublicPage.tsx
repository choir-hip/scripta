import type { ReactNode } from "react";
import type { OperatorFacts } from "@/app/lib/publicSite";
import { publicLinkClassName } from "./PublicShell";

/** The text a page prints while the operator has not configured a fact. */
export const NOT_CONFIGURED = "not configured on this server yet";
/** The same, standing alone (a value in the operator facts list). */
export const NOT_CONFIGURED_VALUE = "Not configured on this server yet";

/**
 * The visible marker on draft legal text. One setting drives it
 * (`PUBLIC_SITE_LEGAL_DRAFT`, docs/public-pages.md).
 */
export function DraftNotice({ show }: { show: boolean }) {
    if (!show) return null;
    return (
        <p
            data-testid="legal-draft-notice"
            className="mb-6 text-sm font-medium text-amber-800"
        >
            Draft — not yet reviewed. This text has not been approved by the
            operator or reviewed by counsel, and may change.
        </p>
    );
}

/** A public page's title block and body; the body reads as prose. */
export function PublicPage({
    title,
    intro,
    draft = false,
    updated,
    children,
}: {
    title: string;
    intro?: ReactNode;
    draft?: boolean;
    /** When the text last changed (`LEGAL_TEXT_UPDATED`), for the legal pages. */
    updated?: string;
    children: ReactNode;
}) {
    return (
        <article className="pt-6 md:pt-10">
            <h1 className="mb-3 text-4xl font-medium font-serif text-gray-950">
                {title}
            </h1>
            <DraftNotice show={draft} />
            {updated && (
                <p className="mb-6 text-xs text-gray-500">
                    Last updated {updated}
                </p>
            )}
            {intro && (
                <div className="mb-8 text-[0.9375rem] leading-relaxed text-gray-700">
                    {intro}
                </div>
            )}
            <div className="space-y-8 text-[0.9375rem] leading-relaxed text-gray-700 [overflow-wrap:anywhere]">
                {children}
            </div>
        </article>
    );
}

export function PublicSection({
    title,
    children,
}: {
    title: string;
    children: ReactNode;
}) {
    return (
        <section className="space-y-3">
            <h2 className="text-xl font-medium font-serif text-gray-950">
                {title}
            </h2>
            {children}
        </section>
    );
}

export function BulletList({ children }: { children: ReactNode }) {
    return <ul className="list-disc space-y-2 pl-5">{children}</ul>;
}

/** The operator's name, or a plain description when it is not configured. */
export function operatorLabel(operator: OperatorFacts): string {
    return operator.name ?? "the organisation that runs this server";
}

/** The same, at the start of a sentence. */
export function operatorSubject(operator: OperatorFacts): string {
    return operator.name ?? "The organisation that runs this server";
}

/** The operator's contact address as a link, or a plain statement that there is none yet. */
export function ContactAddress({
    operator,
    subject,
}: {
    operator: OperatorFacts;
    subject?: string;
}) {
    if (!operator.contactEmail) {
        return (
            <span data-testid="missing-contact">
                (a contact address is {NOT_CONFIGURED}; ask the person who
                gave you your account)
            </span>
        );
    }
    const href = subject
        ? `mailto:${operator.contactEmail}?subject=${encodeURIComponent(subject)}`
        : `mailto:${operator.contactEmail}`;
    return (
        <a href={href} className={publicLinkClassName}>
            {operator.contactEmail}
        </a>
    );
}

/**
 * The operator facts the legal pages rely on, each on its own line. A fact
 * the operator has not set prints exactly `NOT_CONFIGURED_VALUE`.
 */
export function OperatorFactsList({ operator }: { operator: OperatorFacts }) {
    const rows: [string, ReactNode][] = [
        ["Operator", operator.name ?? NOT_CONFIGURED_VALUE],
        [
            "Contact",
            operator.contactEmail ? (
                <ContactAddress key="contact" operator={operator} />
            ) : (
                NOT_CONFIGURED_VALUE
            ),
        ],
        ["Governing law", operator.jurisdiction ?? NOT_CONFIGURED_VALUE],
        ["Postal address", operator.postalAddress ?? NOT_CONFIGURED_VALUE],
    ];
    return (
        <dl className="space-y-3">
            {rows.map(([term, value]) => (
                <div key={term} className="min-w-0">
                    <dt className="text-xs font-medium text-gray-500">{term}</dt>
                    <dd
                        data-testid={`operator-fact-${term}`}
                        className="text-gray-900 [overflow-wrap:anywhere]"
                    >
                        {value}
                    </dd>
                </div>
            ))}
        </dl>
    );
}
