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
});
