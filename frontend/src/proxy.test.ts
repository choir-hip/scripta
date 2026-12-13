import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { config, proxy } from "./proxy";

function request(cookie?: string, path = "/?next=elsewhere") {
    return new NextRequest(`http://internal-host:3000${path}`, {
        headers: cookie ? { cookie } : {},
    });
}

describe("the root proxy", () => {
    afterEach(() => vi.unstubAllEnvs());

    it("runs for the root and chat routes only", () => {
        expect(config.matcher).toEqual(["/", "/chat", "/chat/:path*"]);
    });

    it("answers 307 to /assistant when the public pages are off (the default)", () => {
        for (const cookie of [undefined, "__Host-mike-session=x"]) {
            const response = proxy(request(cookie));
            expect(response.status).toBe(307);
            // Never cached: the answer changes when the setting does.
            expect(response.headers.get("cache-control")).toBe("no-store");
            // Same origin as the request; Next relativizes it when it answers.
            const location = new URL(response.headers.get("location") ?? "");
            expect(location.origin).toBe("http://internal-host:3000");
            expect(location.pathname + location.search).toBe("/assistant");
            expect(response.headers.get("x-middleware-next")).toBeNull();
        }
    });

    it("leaves /index and every other path alone, setting on or off", () => {
        for (const enabled of ["false", "true"]) {
            vi.stubEnv("PUBLIC_SITE_ENABLED", enabled);
            for (const path of ["/index", "/index.json", "/privacy"]) {
                const response = proxy(request("__Host-mike-session=x", path));
                expect(response.headers.get("x-middleware-next")).toBe("1");
                expect(response.headers.get("location")).toBeNull();
            }
        }
    });

    it("lets a visitor without a session through to the landing page when on", () => {
        vi.stubEnv("PUBLIC_SITE_ENABLED", "true");
        const response = proxy(request("theme=dark"));
        expect(response.headers.get("x-middleware-next")).toBe("1");
        expect(response.headers.get("location")).toBeNull();
    });

    it("sends a visitor with a session to the app when on", () => {
        vi.stubEnv("PUBLIC_SITE_ENABLED", "true");
        const response = proxy(request("mike-session.0=a; mike-session.1=b"));
        expect(response.status).toBe(307);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(new URL(response.headers.get("location") ?? "").pathname).toBe("/assistant");
    });

    it("rewrites /chat and /chat/* to 404 when CHAT_CLIENT_ENABLED is off", () => {
        vi.stubEnv("CHAT_CLIENT_ENABLED", "false");
        for (const path of ["/chat", "/chat/!r1%3Ahome"]) {
            const response = proxy(request(undefined, path));
            expect(response.status).toBe(404);
            expect(response.headers.get("cache-control")).toBe("no-store");
            expect(response.headers.get("x-middleware-next")).toBeNull();
        }
    });

    it("passes /chat and /chat/* through when CHAT_CLIENT_ENABLED is true", () => {
        vi.stubEnv("CHAT_CLIENT_ENABLED", "true");
        for (const path of ["/chat", "/chat/!r1%3Ahome"]) {
            const response = proxy(request(undefined, path));
            expect(response.headers.get("x-middleware-next")).toBe("1");
        }
    });
});
