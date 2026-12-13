import { domainToUnicode } from "node:url";
import { describe, expect, it } from "vitest";
import {
    decodePunycodeHostname,
    decodePunycodeLabel,
    describeEmbedHost,
    formatEmbedHost,
} from "./punycode";

describe("punycode and embed host formatting", () => {
    it.each([
        ["bcher-kva", "bücher"],
        ["e1afmkfd", "пример"],
        ["p1ai", "рф"],
        ["nxasmq6b", "βόλοσ"],
        ["ls8h", "💩"],
        ["fsqu00a", "例子"],
        ["0zwm56d", "测试"],
        ["d1acpjx3f", "яндекс"],
        ["abc-dma", "abc\u00e9"],
    ])("decodes RFC 3492 label xn--%s identically to Node domainToUnicode", (encoded, expected) => {
        expect(decodePunycodeLabel(encoded)).toBe(expected);
        expect(domainToUnicode(`xn--${encoded}`)).toBe(expected);
    });

    it("handles uppercase labels in decodePunycodeLabel and multi-label hostnames", () => {
        expect(decodePunycodeLabel("BCHER-KVA")).toBe("BüCHER");
        expect(decodePunycodeHostname("docs.xn--BCHER-KVA.xn--p1ai")).toBe("docs.bücher.рф");
        expect(decodePunycodeHostname("PLAIN.EXAMPLE.COM")).toBe("plain.example.com");
        expect(decodePunycodeHostname("")).toBe("");
    });

    it("rejects empty, malformed, overflowing, surrogate, and unsafe punycode labels", () => {
        expect(decodePunycodeLabel("")).toBeNull();
        expect(decodePunycodeLabel("bücher-kva")).toBeNull(); // non-ASCII in basic part
        expect(decodePunycodeLabel("a")).toBeNull(); // truncated variable-length integer
        expect(decodePunycodeLabel("abc!")).toBeNull(); // invalid digit
        expect(decodePunycodeLabel("999999999999")).toBeNull(); // i overflow
        expect(decodePunycodeLabel("999999999999999")).toBeNull(); // w overflow when baseMinusT=35
        expect(decodePunycodeLabel("zzzzzzzzzzzz")).toBeNull(); // w/i overflow
        expect(decodePunycodeLabel("00000000")).toBeNull(); // deltaN / n overflow
        expect(decodePunycodeLabel("999999a")).toBeNull(); // n > MAX_CODE_POINT
        expect(decodePunycodeLabel("ib9b")).toBeNull(); // surrogate U+D800
        expect(decodePunycodeLabel("zug")).toBeNull(); // unsafe U+200B zero-width space
        expect(decodePunycodeLabel("02b")).toBe("ष"); // valid non-ASCII char passes
    });

    it("falls back safely when a punycode label in a hostname is invalid", () => {
        expect(decodePunycodeHostname("xn--invalid!.example")).toBe("xn--invalid!.example");
        expect(decodePunycodeHostname("xn--a.example")).toBe("xn--a.example");
        expect(formatEmbedHost("https://xn--a.example/path")).toBe("");
    });

    it("formats standard and punycode HTTPS URLs without leaking path, query, or fragment", () => {
        const plain = "https://pub.content.example/secret-token/doc.pdf?auth=123#frag";
        expect(describeEmbedHost(plain)).toEqual({
            asciiHost: "pub.content.example",
            decodedHost: "pub.content.example",
            isPunycode: false,
            display: "pub.content.example",
        });
        expect(formatEmbedHost(plain)).toBe("pub.content.example");

        const idn = "https://xn--bcher-kva.example/private/path?secret=prose";
        expect(describeEmbedHost(idn)).toEqual({
            asciiHost: "xn--bcher-kva.example",
            decodedHost: "bücher.example",
            isPunycode: true,
            display: "bücher.example (xn--bcher-kva.example)",
        });
        expect(formatEmbedHost(idn)).toBe("bücher.example (xn--bcher-kva.example)");
        expect(formatEmbedHost(idn)).not.toContain("private");
        expect(formatEmbedHost(idn)).not.toContain("secret");

        const withPort = "https://xn--bcher-kva.example:8443/a";
        expect(formatEmbedHost(withPort)).toBe("bücher.example:8443 (xn--bcher-kva.example:8443)");
    });

    it("rejects non-HTTP(S) and malformed URLs cleanly", () => {
        expect(describeEmbedHost("")).toBeNull();
        expect(describeEmbedHost("not-a-url")).toBeNull();
        expect(describeEmbedHost("javascript:alert(1)")).toBeNull();
        expect(describeEmbedHost("file:///etc/passwd")).toBeNull();
        expect(formatEmbedHost("ftp://files.example/a")).toBe("");
        expect(formatEmbedHost("https://")).toBe("");
        expect(formatEmbedHost("http://example.com/ok")).toBe("example.com");
    });
});
