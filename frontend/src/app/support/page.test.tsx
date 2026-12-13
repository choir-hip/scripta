import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { redirect, connection } = vi.hoisted(() => ({
    redirect: vi.fn((to: string) => {
        throw new Error(`NEXT_REDIRECT ${to}`);
    }),
    connection: vi.fn(async () => {}),
}));

vi.mock("next/navigation", () => ({
    redirect,
    usePathname: () => "/contact",
}));
vi.mock("next/server", () => ({ connection }));

import ContactPage from "@/app/(public)/contact/page";
import SupportPage from "./page";

describe("/support", () => {
    beforeEach(() => {
        redirect.mockClear();
        connection.mockClear();
        document.cookie = "";
        vi.stubGlobal(
            "fetch",
            vi.fn(() => Promise.reject(new Error("no network in this test"))),
        );
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
    });

    it("redirects signed-out visitors to /contact, where the configured email is reachable without signing in", async () => {
        vi.stubEnv("PUBLIC_SITE_CONTACT_EMAIL", "support@example.com");

        expect(() => SupportPage()).toThrow("NEXT_REDIRECT /contact");
        expect(redirect).toHaveBeenCalledWith("/contact");
        expect(fetch).not.toHaveBeenCalled();

        render(await ContactPage());
        const mailLinks = screen.getAllByRole("link", {
            name: "support@example.com",
        });
        expect(mailLinks).toHaveLength(2);
        expect(mailLinks[0]).toHaveAttribute(
            "href",
            "mailto:support@example.com?subject=Support",
        );
        expect(fetch).not.toHaveBeenCalled();
    });

    it("says plainly when the contact address is not configured for signed-out visitors", async () => {
        expect(() => SupportPage()).toThrow("NEXT_REDIRECT /contact");

        render(await ContactPage());
        expect(screen.getByTestId("missing-contact")).toHaveTextContent(
            /not configured on this server yet/i,
        );
        expect(document.querySelector('a[href^="mailto:"]')).toBeNull();
    });

    it("redirects signed-in visitors to /contact without posting to /api/support", async () => {
        document.cookie = "__Host-mike-session=active";
        vi.stubEnv("PUBLIC_SITE_CONTACT_EMAIL", "support@example.com");

        expect(() => SupportPage()).toThrow("NEXT_REDIRECT /contact");
        expect(redirect).toHaveBeenCalledWith("/contact");
        expect(fetch).not.toHaveBeenCalled();

        render(await ContactPage());
        expect(
            screen.getAllByRole("link", { name: "support@example.com" })[0],
        ).toHaveAttribute("href", "mailto:support@example.com?subject=Support");
        expect(fetch).not.toHaveBeenCalled();
    });
});
