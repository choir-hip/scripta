// @vitest-environment node
import { describe, expect, it } from "vitest";
import { checkHomeserverBase } from "./baseUrl";

describe("checkHomeserverBase", () => {
    it.each([
        ["https://hs.example", "https://hs.example"],
        ["https://hs.example/", "https://hs.example"],
        ["https://hs.example:8448", "https://hs.example:8448"],
        ["https://hs.example/matrix", "https://hs.example/matrix"],
        ["https://hs.example/a/b-c_d.e~f/", "https://hs.example/a/b-c_d.e~f"],
        ["https://[2001:db8::1]", "https://[2001:db8::1]"],
    ])("accepts %s", (raw, base) => {
        expect(checkHomeserverBase(raw)).toBe(base);
    });

    it.each([
        ["not a string", 42],
        ["empty", ""],
        ["too long", `https://hs.example/${"a".repeat(2050)}`],
        ["plain http", "http://hs.example"],
        ["another scheme", "ftp://hs.example"],
        ["javascript", "javascript:alert(1)"],
        ["data", "data:text/plain,x"],
        ["credentials", "https://user:pass@hs.example"],
        ["a user only", "https://user@hs.example"],
        ["a query", "https://hs.example/?x=1"],
        ["a fragment", "https://hs.example/#x"],
        ["a percent-escape", "https://hs.example/%2e%2e/admin"],
        ["a dot segment", "https://hs.example/a/../_synapse"],
        ["a single dot segment", "https://hs.example/./a"],
        ["an empty segment", "https://hs.example//a"],
        ["a backslash", "https:\\\\hs.example"],
        ["whitespace", "https://hs.example /a"],
        ["a control character", "https://hs.example/\u0000"],
        ["not a URL", "hs.example"],
        ["a rewritten host", "https://HS.example。com"],
        ["a default port the parser drops", "https://hs.example:443"],
        ["a rewritten IPv4", "https://0x7f.1"],
    ])("refuses %s", (_, raw) => {
        expect(checkHomeserverBase(raw)).toBeNull();
    });

    it("allows plain http only to loopback, and only when the policy says so", () => {
        expect(checkHomeserverBase("http://localhost:8008")).toBeNull();
        const dev = { allowLoopbackHttp: true };
        expect(checkHomeserverBase("http://localhost:8008", dev)).toBe("http://localhost:8008");
        expect(checkHomeserverBase("http://127.0.0.1:8008", dev)).toBe("http://127.0.0.1:8008");
        expect(checkHomeserverBase("http://[::1]:8008", dev)).toBe("http://[::1]:8008");
        expect(checkHomeserverBase("http://hs.example", dev)).toBeNull();
        expect(checkHomeserverBase("http://localhost.hs.example", dev)).toBeNull();
        expect(checkHomeserverBase("http://127.0.0.1.hs.example", dev)).toBeNull();
    });
});
