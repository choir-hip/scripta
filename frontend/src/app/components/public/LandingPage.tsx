import Link from "next/link";
import { FileText, Lock, Server } from "lucide-react";
import type { ReactNode } from "react";
import { brand } from "@/app/lib/brand";
import type { OperatorFacts } from "@/app/lib/publicSite";
import { pillButtonUIClassName } from "@/shared/ui/PillButtonUI.styles";
import { GlassCardUI } from "@/shared/ui/GlassCardUI";
import { PublicShell, publicLinkClassName } from "./PublicShell";
import { operatorLabel } from "./PublicPage";

// What a signed-out visitor sees at the site root when the operator turns the
// public pages on (docs/public-pages.md). Say only what the code on main does:
// person-to-person chat is not shipped, so it is described as being built.

function Point({
    icon,
    title,
    children,
}: {
    icon: ReactNode;
    title: string;
    children: ReactNode;
}) {
    return (
        <GlassCardUI>
            <div className="flex h-full min-w-0 flex-col gap-2 p-5">
                <span aria-hidden="true" className="text-gray-500">
                    {icon}
                </span>
                <h2 className="text-base font-medium text-gray-950">{title}</h2>
                <p className="text-sm leading-relaxed text-gray-600">
                    {children}
                </p>
            </div>
        </GlassCardUI>
    );
}

export function LandingPage({
    operator,
    signupOpen,
}: {
    operator: OperatorFacts;
    /** Whether `/signup` creates accounts here (`GOTRUE_DISABLE_SIGNUP`). */
    signupOpen: boolean;
}) {
    const who = operatorLabel(operator);
    return (
        <PublicShell>
            <section className="pt-10 pb-10 md:pt-16">
                <h1 className="mb-4 text-4xl font-medium font-serif text-gray-950 md:text-5xl">
                    {brand.name}
                </h1>
                <p className="mb-3 max-w-2xl text-lg leading-relaxed text-gray-700">
                    {brand.description}
                </p>
                <p className="mb-8 max-w-2xl text-[0.9375rem] leading-relaxed text-gray-600">
                    This server is run by {who} for its own people and the
                    clients it works with.
                    {!signupOpen && <> Accounts are given out by {who}.</>}
                </p>
                <div className="flex flex-wrap items-center gap-3">
                    <Link
                        href="/login"
                        className={pillButtonUIClassName({
                            tone: "black",
                            size: "normal",
                        })}
                    >
                        Sign in
                    </Link>
                    <Link href="/contact" className={publicLinkClassName}>
                        Contact the operator
                    </Link>
                </div>
            </section>

            <section
                aria-label="How it works"
                className="grid grid-cols-1 gap-4 pb-6 sm:grid-cols-3"
            >
                <Point
                    icon={<Server className="h-5 w-5" />}
                    title="Run by your organisation"
                >
                    Each organisation runs its own server and decides who has
                    an account, which AI models are used and where its data is
                    kept.
                </Point>
                <Point
                    icon={<FileText className="h-5 w-5" />}
                    title="Documents and research"
                >
                    An assistant for research, analysis and writing that works
                    with your documents, in the browser and in Word.
                </Point>
                <Point
                    icon={<Lock className="h-5 w-5" />}
                    title="Chat between servers you trust"
                >
                    Chat between people is being built to be end-to-end
                    encrypted, and to connect only servers that have agreed to
                    talk to each other.
                </Point>
            </section>
        </PublicShell>
    );
}
