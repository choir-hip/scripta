import Link from "next/link";
import type { ReactNode } from "react";
import { brand } from "@/app/lib/brand";
import { MikeIcon } from "@/app/components/chat/mike-icon";
import { pillButtonUIClassName } from "@/shared/ui/PillButtonUI.styles";
import { textButtonUIClassName } from "@/shared/ui/TextButtonUI.styles";
import { PublicFooterNav } from "./PublicFooterNav";

/**
 * An inline link in the pages' body text: the design system's text link,
 * made inline so a long address can wrap mid-sentence at narrow widths
 * (`inline-flex` would keep it as one unbreakable box), in the body's size,
 * and blue and underlined on hover so it reads as a link inside prose.
 */
export const publicLinkClassName = textButtonUIClassName({
    className:
        "inline px-0 text-[length:inherit] text-blue-600 underline-offset-2 hover:text-blue-700 hover:underline [overflow-wrap:anywhere]",
});

/**
 * The frame every public page shares: the name and a way to sign in at the
 * top, the other pages at the bottom. Server-rendered, no session needed.
 */
export function PublicShell({ children }: { children: ReactNode }) {
    return (
        <div className="flex min-h-dvh flex-col bg-app-background text-gray-900">
            <header className="mx-auto flex w-full max-w-3xl flex-wrap items-center justify-between gap-3 px-4 pt-[calc(env(safe-area-inset-top,0px)+1.25rem)] pb-4 sm:px-6">
                <Link
                    href="/"
                    className={textButtonUIClassName({
                        className:
                            "gap-1.5 px-0 text-2xl font-light font-serif text-gray-950 hover:text-gray-950 hover:opacity-80",
                    })}
                >
                    <span
                        aria-hidden="true"
                        className="inline-flex shrink-0 items-center leading-none"
                    >
                        <MikeIcon size={22} />
                    </span>
                    <span>{brand.name}</span>
                </Link>
                <Link
                    href="/login"
                    className={pillButtonUIClassName({
                        tone: "white",
                        size: "sm",
                    })}
                >
                    Sign in
                </Link>
            </header>
            <main className="mx-auto w-full max-w-3xl flex-1 px-4 pb-12 sm:px-6">
                {children}
            </main>
            <footer className="mx-auto w-full max-w-3xl px-4 pb-[calc(env(safe-area-inset-bottom,0px)+1.5rem)] sm:px-6">
                <PublicFooterNav />
            </footer>
        </div>
    );
}
