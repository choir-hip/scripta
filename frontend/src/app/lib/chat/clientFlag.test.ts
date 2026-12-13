import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CHAT_CLIENT_ENV, chatClientEnabled } from "./clientFlag";

describe("chatClientEnabled", () => {
    it("is off unless the setting says true", () => {
        expect(chatClientEnabled({})).toBe(false);
        for (const value of ["", "false", "1", "yes", "on", "truee", "0"]) {
            expect(chatClientEnabled({ [CHAT_CLIENT_ENV]: value }), value).toBe(false);
        }
    });

    it("is on for true in any case, around whitespace", () => {
        for (const value of ["true", "TRUE", " True "]) {
            expect(chatClientEnabled({ [CHAT_CLIENT_ENV]: value }), value).toBe(true);
        }
    });

    it("reads the server's environment by default", () => {
        vi.stubEnv(CHAT_CLIENT_ENV, "true");
        expect(chatClientEnabled()).toBe(true);
        vi.stubEnv(CHAT_CLIENT_ENV, "");
        expect(chatClientEnabled()).toBe(false);
    });

    it("is on for exactly true, in any case, around whitespace, and nothing near it", () => {
        for (const value of ["true", "TRUE", "tRuE", " true", "true\n", "\ttrue "]) {
            expect(chatClientEnabled({ [CHAT_CLIENT_ENV]: value }), JSON.stringify(value)).toBe(true);
        }
        for (const value of ["t", "tru", "true1", "true true", "'true'", '"true"', "yes"]) {
            expect(chatClientEnabled({ [CHAT_CLIENT_ENV]: value }), JSON.stringify(value)).toBe(false);
        }
    });

    it("reads the variable by a computed key, so Next does not inline it at build time", () => {
        const source = readFileSync(join(__dirname, "clientFlag.ts"), "utf8").replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, "");
        expect(source).not.toMatch(/process\.env\.CHAT_CLIENT_ENABLED|process\.env\[["'`]CHAT_CLIENT_ENABLED/);
        expect(source).toMatch(/env\[CHAT_CLIENT_ENV\]/);
    });
});
