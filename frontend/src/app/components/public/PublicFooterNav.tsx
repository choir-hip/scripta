"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { textButtonUIClassName } from "@/shared/ui/TextButtonUI.styles";

/** The public pages' routes, in the order the footer lists them. */
export const PUBLIC_PAGES = [
    { href: "/privacy", label: "Privacy" },
    { href: "/terms", label: "Terms" },
    { href: "/contact", label: "Contact" },
    { href: "/delete-account", label: "Delete your account" },
] as const;

/** The footer's links to the other public pages; the current one is marked. */
export function PublicFooterNav() {
    const pathname = usePathname();
    return (
        <nav aria-label="Site">
            <ul className="-mx-1.5 flex flex-wrap gap-x-3 gap-y-2">
                {PUBLIC_PAGES.map((page) => {
                    const current = pathname === page.href;
                    return (
                        <li key={page.href}>
                            <Link
                                href={page.href}
                                aria-current={current ? "page" : undefined}
                                className={textButtonUIClassName({
                                    size: "xs",
                                    className: current
                                        ? "font-medium text-foreground"
                                        : undefined,
                                })}
                            >
                                {page.label}
                            </Link>
                        </li>
                    );
                })}
            </ul>
        </nav>
    );
}
