// The switch a production build throws to make the test doubles (the
// `testing` entry point) refuse to construct. `FakeCrypto` also refuses
// when NODE_ENV is "production".

const KEY = Symbol.for("chat-crypto.forbid-test-doubles");

/** Call once at the start of a production build: every test double then throws when constructed. */
export function forbidTestDoubles(): void {
    (globalThis as Record<symbol, unknown>)[KEY] = true;
}

export function testDoublesForbidden(): boolean {
    if ((globalThis as Record<symbol, unknown>)[KEY] === true) return true;
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
    return env?.NODE_ENV === "production";
}
