import type { Metadata } from "next";
import { brand } from "@/app/lib/brand";

/**
 * The public pages' settings (docs/public-pages.md), read from the Next
 * server's environment at request time, so one image serves an install with
 * the pages on and one with them off. Every page that reads this calls
 * `connection()` first, otherwise Next would read the variables once at build
 * time.
 *
 * Nothing here is a secret and nothing is sent to the browser except what a
 * page prints.
 */

export interface OperatorFacts {
    /** The organisation that runs this server and answers for it. */
    name?: string;
    /** Where people write about privacy, support and deletion. */
    contactEmail?: string;
    /** Whose law governs the terms, for example "England and Wales". */
    jurisdiction?: string;
    /** A postal address, when the operator chooses to publish one. */
    postalAddress?: string;
    /** How long data kept after an account is deleted (backups, logs) stays, in the operator's words. */
    retention?: string;
}

export interface PublicSiteConfig {
    /** `PUBLIC_SITE_ENABLED=true`: the landing page replaces the root redirect for signed-out visitors, and the pages may be indexed. */
    enabled: boolean;
    /** The legal pages carry the "Draft — not yet reviewed" line until `PUBLIC_SITE_LEGAL_DRAFT=false`. */
    legalDraft: boolean;
    /**
     * Whether anyone can create an account (`/signup`). Read from
     * `GOTRUE_DISABLE_SIGNUP`, the variable that configures the auth service;
     * Compose hands the same value to the frontend (docker-compose.yml). Open
     * unless that says `true`, so the pages never claim sign-up is closed when
     * the frontend was not told.
     */
    signupOpen: boolean;
    /** `PUBLIC_SITE_URL`: the public pages' canonical origin, when set. */
    siteUrl?: string;
    operator: OperatorFacts;
}

export const PUBLIC_SITE_ENV = {
    enabled: "PUBLIC_SITE_ENABLED",
    legalDraft: "PUBLIC_SITE_LEGAL_DRAFT",
    operatorName: "PUBLIC_SITE_OPERATOR_NAME",
    contactEmail: "PUBLIC_SITE_CONTACT_EMAIL",
    jurisdiction: "PUBLIC_SITE_JURISDICTION",
    postalAddress: "PUBLIC_SITE_POSTAL_ADDRESS",
    retention: "PUBLIC_SITE_RETENTION",
    siteUrl: "PUBLIC_SITE_URL",
    signupDisabled: "GOTRUE_DISABLE_SIGNUP",
} as const;

/**
 * When the policy text last changed. Change it with the text, by hand: it is
 * not the build time.
 */
export const LEGAL_TEXT_UPDATED = "12 December 2026";

type Env = Record<string, string | undefined>;

function text(env: Env, key: string, max = 300): string | undefined {
    const value = env[key]?.trim().replace(/\s+/g, " ");
    if (!value) return undefined;
    return value.length > max ? undefined : value;
}

// A plain address only: anything else would print as a broken mailto link,
// so the pages say the contact is not configured instead.
const EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

// An http(s) origin only; anything else leaves the pages without a canonical
// address rather than pointing at the wrong site.
function origin(value: string | undefined): string | undefined {
    if (!value?.trim()) return undefined;
    try {
        const url = new URL(value.trim());
        return url.protocol === "https:" || url.protocol === "http:"
            ? url.origin
            : undefined;
    } catch {
        return undefined;
    }
}

export function readPublicSiteConfig(env: Env = process.env): PublicSiteConfig {
    const email = text(env, PUBLIC_SITE_ENV.contactEmail, 254);
    return {
        enabled: env[PUBLIC_SITE_ENV.enabled]?.trim().toLowerCase() === "true",
        // Fail toward the draft line: only an explicit "false" clears it.
        legalDraft:
            env[PUBLIC_SITE_ENV.legalDraft]?.trim().toLowerCase() !== "false",
        signupOpen:
            env[PUBLIC_SITE_ENV.signupDisabled]?.trim().toLowerCase() !== "true",
        siteUrl: origin(env[PUBLIC_SITE_ENV.siteUrl]),
        operator: {
            name: text(env, PUBLIC_SITE_ENV.operatorName, 200),
            contactEmail: email && EMAIL.test(email) ? email : undefined,
            jurisdiction: text(env, PUBLIC_SITE_ENV.jurisdiction, 200),
            postalAddress: text(env, PUBLIC_SITE_ENV.postalAddress, 500),
            retention: text(env, PUBLIC_SITE_ENV.retention, 500),
        },
    };
}

/**
 * The API's session cookie: `mike-session`, or `__Host-mike-session` over
 * HTTPS, split into `.0`, `.1`, ... when long (backend/src/lib/authSession.ts).
 * Only its presence is read here; the app checks it on arrival, and a stale
 * one ends at the sign-in page as it does today.
 */
const SESSION_COOKIE = /^(?:__Host-)?mike-session(?:\.\d+)?$/;

export function hasSessionCookie(names: Iterable<string>): boolean {
    for (const name of names) if (SESSION_COOKIE.test(name)) return true;
    return false;
}

/** Index the public pages only when the operator has turned them on. */
export function publicRobots(config: PublicSiteConfig) {
    return config.enabled
        ? { index: true, follow: true }
        : { index: false, follow: false };
}

/**
 * Where `/` sends a request, decided before anything renders (src/proxy.ts):
 * into the app unless the pages are on and the visitor has no session.
 */
export function rootDestination(
    config: PublicSiteConfig,
    cookieNames: Iterable<string>,
): "app" | "landing" {
    return config.enabled && !hasSessionCookie(cookieNames) ? "landing" : "app";
}

/**
 * A public page's metadata: its own title, indexable only when turned on,
 * and a canonical and link-preview address only from `PUBLIC_SITE_URL`.
 * Replacing `openGraph` and `twitter` here keeps the root layout's, which
 * point at the brand's website, off these pages: an install advertises its
 * own address or none.
 */
export function publicPageMetadata(
    config: PublicSiteConfig,
    title: string,
    description: string,
    path: string,
): Metadata {
    // The root's title is the brand's own; every other page names itself.
    const fullTitle = path === "/" ? title : `${title} · ${brand.name}`;
    const preview = { title: fullTitle, description };
    if (!config.siteUrl) {
        return {
            title: fullTitle,
            description,
            robots: publicRobots(config),
            openGraph: { type: "website", siteName: brand.name, ...preview },
            twitter: { card: "summary", ...preview },
        };
    }
    const url = new URL(path, config.siteUrl).toString();
    return {
        metadataBase: new URL(config.siteUrl),
        title: fullTitle,
        description,
        robots: publicRobots(config),
        alternates: { canonical: url },
        openGraph: { type: "website", siteName: brand.name, url, ...preview },
        twitter: { card: "summary", ...preview },
    };
}
