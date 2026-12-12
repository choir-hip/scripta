import { describe, expect, it } from "vitest";
import {
    hasSessionCookie,
    publicPageMetadata,
    publicRobots,
    readPublicSiteConfig,
    rootDestination,
} from "./publicSite";

describe("readPublicSiteConfig", () => {
    it("is off, marked draft, and has no operator facts by default", () => {
        expect(readPublicSiteConfig({})).toEqual({
            enabled: false,
            legalDraft: true,
            signupOpen: true,
            siteUrl: undefined,
            operator: {
                name: undefined,
                contactEmail: undefined,
                jurisdiction: undefined,
                postalAddress: undefined,
                retention: undefined,
            },
        });
    });

    it("turns on only for an explicit true", () => {
        expect(readPublicSiteConfig({ PUBLIC_SITE_ENABLED: "true" }).enabled).toBe(true);
        expect(readPublicSiteConfig({ PUBLIC_SITE_ENABLED: " TRUE " }).enabled).toBe(true);
        for (const value of ["", "1", "yes", "false", "on"]) {
            expect(readPublicSiteConfig({ PUBLIC_SITE_ENABLED: value }).enabled).toBe(false);
        }
    });

    it("clears the draft line only for an explicit false", () => {
        expect(readPublicSiteConfig({ PUBLIC_SITE_LEGAL_DRAFT: "false" }).legalDraft).toBe(false);
        for (const value of ["", "0", "no", "true", "off"]) {
            expect(readPublicSiteConfig({ PUBLIC_SITE_LEGAL_DRAFT: value }).legalDraft).toBe(true);
        }
    });

    it("reads the operator facts and drops an address that is not one", () => {
        const config = readPublicSiteConfig({
            PUBLIC_SITE_OPERATOR_NAME: "  Example   Firm LLP ",
            PUBLIC_SITE_CONTACT_EMAIL: "privacy@example.com",
            PUBLIC_SITE_JURISDICTION: "England and Wales",
            PUBLIC_SITE_POSTAL_ADDRESS: "1 Example Street, London",
            PUBLIC_SITE_RETENTION: "Backups are kept for 35 days.",
        });
        expect(config.operator).toEqual({
            name: "Example Firm LLP",
            contactEmail: "privacy@example.com",
            jurisdiction: "England and Wales",
            postalAddress: "1 Example Street, London",
            retention: "Backups are kept for 35 days.",
        });
        for (const bad of ["not an address", "a@b", "<x@example.com>", "a b@example.com"]) {
            expect(
                readPublicSiteConfig({ PUBLIC_SITE_CONTACT_EMAIL: bad }).operator.contactEmail,
            ).toBeUndefined();
        }
    });

    it("treats an absurdly long value as missing", () => {
        expect(
            readPublicSiteConfig({ PUBLIC_SITE_OPERATOR_NAME: "x".repeat(201) }).operator.name,
        ).toBeUndefined();
    });
});

describe("hasSessionCookie", () => {
    it("recognises the API's session cookie in each of its forms", () => {
        expect(hasSessionCookie(["mike-session"])).toBe(true);
        expect(hasSessionCookie(["__Host-mike-session"])).toBe(true);
        expect(hasSessionCookie(["other", "__Host-mike-session.0"])).toBe(true);
    });

    it("ignores other cookies, including the sign-in flow's verifier", () => {
        expect(hasSessionCookie([])).toBe(false);
        expect(hasSessionCookie(["mike-session-code-verifier"])).toBe(false);
        expect(hasSessionCookie(["mike_gate", "theme"])).toBe(false);
    });
});

describe("robots", () => {
    it("asks search engines to stay away until the pages are turned on", () => {
        expect(publicRobots(readPublicSiteConfig({}))).toEqual({ index: false, follow: false });
        expect(publicRobots(readPublicSiteConfig({ PUBLIC_SITE_ENABLED: "true" }))).toEqual({
            index: true,
            follow: true,
        });
        expect(publicPageMetadata(readPublicSiteConfig({}), "Terms", "d", "/terms").robots).toEqual({
            index: false,
            follow: false,
        });
    });
});

describe("sign-up", () => {
    it("is open unless the auth service's own setting closes it", () => {
        expect(readPublicSiteConfig({}).signupOpen).toBe(true);
        expect(readPublicSiteConfig({ GOTRUE_DISABLE_SIGNUP: "false" }).signupOpen).toBe(true);
        expect(readPublicSiteConfig({ GOTRUE_DISABLE_SIGNUP: "yes" }).signupOpen).toBe(true);
        expect(readPublicSiteConfig({ GOTRUE_DISABLE_SIGNUP: "true" }).signupOpen).toBe(false);
        expect(readPublicSiteConfig({ GOTRUE_DISABLE_SIGNUP: " TRUE " }).signupOpen).toBe(false);
    });
});

describe("rootDestination", () => {
    const off = readPublicSiteConfig({});
    const on = readPublicSiteConfig({ PUBLIC_SITE_ENABLED: "true" });
    it("always sends to the app when the pages are off", () => {
        expect(rootDestination(off, [])).toBe("app");
        expect(rootDestination(off, ["__Host-mike-session"])).toBe("app");
    });
    it("shows the landing page only to a visitor without a session", () => {
        expect(rootDestination(on, [])).toBe("landing");
        expect(rootDestination(on, ["theme"])).toBe("landing");
        expect(rootDestination(on, ["mike-session.0"])).toBe("app");
    });
});

describe("canonical and link-preview address", () => {
    it("uses only PUBLIC_SITE_URL, never the brand's website", () => {
        const without = publicPageMetadata(readPublicSiteConfig({}), "Terms", "d", "/terms");
        expect(without.alternates).toBeUndefined();
        expect(without.metadataBase).toBeUndefined();
        expect(JSON.stringify(without)).not.toMatch(/https?:/);

        const withUrl = publicPageMetadata(
            readPublicSiteConfig({ PUBLIC_SITE_URL: "https://pages.example.com/ignored/path" }),
            "Terms",
            "d",
            "/terms",
        );
        expect(withUrl.alternates?.canonical).toBe("https://pages.example.com/terms");
        expect((withUrl.openGraph as { url?: string }).url).toBe("https://pages.example.com/terms");
        expect(String(withUrl.metadataBase)).toBe("https://pages.example.com/");
    });

    it("ignores a value that is not an http(s) address", () => {
        for (const bad of ["pages.example.com", "javascript:alert(1)", "ftp://x.example", " "]) {
            expect(readPublicSiteConfig({ PUBLIC_SITE_URL: bad }).siteUrl).toBeUndefined();
        }
    });
});
