// The switch a production build throws to make the test doubles (the
// `testing` entry point) refuse to construct, and the check they run.
//
// Two signals, either enough:
// - `process.env.NODE_ENV === "production"`, read literally, so that a
//   bundler (esbuild, webpack, Vite, Next) replaces it with the build's
//   value: a production browser bundle refuses even with no `process`
//   at run time (test/fake-crypto.test.ts builds one with esbuild and
//   checks);
// - `forbidTestDoubles()`, which sets a flag on this realm's global object.
//   Per realm: a worker, an iframe or a Node `vm` context each have their
//   own, so call it in each realm that could construct a test double.

const KEY = Symbol.for("chat-crypto.forbid-test-doubles");

/** Call once at the start of a production build (in each realm): every test double then throws when constructed. */
export function forbidTestDoubles(): void {
    (globalThis as Record<symbol, unknown>)[KEY] = true;
}

declare const process: { env: Record<string, string | undefined> };

export function testDoublesForbidden(): boolean {
    if ((globalThis as Record<symbol, unknown>)[KEY] === true) return true;
    try {
        // Literal, for bundlers to inline. Where there is no `process` this throws, and the flag above decides.
        if (process.env.NODE_ENV === "production") return true;
    } catch {
        // No `process` at run time and none inlined: not a production signal.
    }
    return false;
}
