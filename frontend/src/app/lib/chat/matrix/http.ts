// One HTTP exchange with the homeserver: the fetch options, a body read with
// a bound while it streams, and the mapping of an answer onto a Failure.
// Web platform APIs only (no window, no DOM): it runs in a worker too.

import type { HomeserverBase } from "./baseUrl";
import { ENDPOINTS, endpointUrl, type Endpoint } from "./endpoints";
import { failure, knownErrcode, type Failure } from "./result";

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export type JsonObject = { readonly [key: string]: unknown };

/** An injectable clock, so tests never wait on real time. */
export interface Clock {
    now(): number;
    setTimeout(callback: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
}

export const systemClock: Clock = {
    now: () => Date.now(),
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Waits `ms`; resolves false at once if `signal` aborts first. */
export function sleep(clock: Clock, ms: number, signal: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
        if (signal.aborted) return resolve(false);
        const onAbort = () => {
            clock.clearTimeout(handle);
            resolve(false);
        };
        const handle = clock.setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve(true);
        }, ms);
        signal.addEventListener("abort", onAbort, { once: true });
    });
}

/** The bound on an error answer's body: only `errcode` and a few fields are read from it. */
const MAX_ERROR_BODY = 65_536;
const MAX_RETRY_AFTER_MS = 86_400_000;

/**
 * Parses a JSON object. Anything else (not JSON, an array, a string, nesting
 * deep enough to exhaust the parser) is null. `__proto__` keys are dropped,
 * so the value is safe to copy with assignment.
 */
export function parseObject(text: string): JsonObject | null {
    try {
        const value: unknown = JSON.parse(text, (key, v: unknown) => (key === "__proto__" ? undefined : v));
        return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : null;
    } catch {
        return null;
    }
}

/** An own property of a parsed object (never one from its prototype). */
export function own(o: JsonObject, key: string): unknown {
    return Object.prototype.hasOwnProperty.call(o, key) ? o[key] : undefined;
}

const ignore = () => undefined;

/** Cancels a body or its reader; a cancel that fails changes nothing (the request is over). */
function discard(body: { cancel(): Promise<void> } | null): void {
    body?.cancel().then(ignore, ignore);
}

type Read = { ok: true; text: string } | { ok: false; code: "response-too-large" | "network" | "bad-response" | "aborted" };

/** Reads the body as UTF-8, refusing it as soon as it passes `max` bytes. */
async function readBounded(response: Response, max: number, signal: AbortSignal): Promise<Read> {
    const declared = response.headers.get("content-length");
    if (declared !== null && /^\d+$/.test(declared) && Number(declared) > max) {
        discard(response.body);
        return { ok: false, code: "response-too-large" };
    }
    if (response.body === null) return { ok: true, text: "" };
    const reader = response.body.getReader();
    const onAbort = () => discard(reader);
    signal.addEventListener("abort", onAbort, { once: true });
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (signal.aborted) return { ok: false, code: "aborted" };
            if (done) break;
            size += value.byteLength;
            if (size > max) {
                discard(reader);
                return { ok: false, code: "response-too-large" };
            }
            chunks.push(value);
        }
    } catch {
        return { ok: false, code: signal.aborted ? "aborted" : "network" };
    } finally {
        signal.removeEventListener("abort", onAbort);
    }
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, at);
        at += chunk.byteLength;
    }
    try {
        return { ok: true, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
    } catch {
        return { ok: false, code: "bad-response" };
    }
}

export type Exchange =
    | { readonly ok: true; readonly status: number; readonly text: string; readonly json: JsonObject }
    | { readonly ok: false; readonly failure: Failure; readonly softLogout: boolean };

const fail = (f: Failure, softLogout = false): Exchange => ({ ok: false, failure: f, softLogout });

function retryAfter(json: JsonObject | null, header: string | null): number | null {
    const ms = json ? own(json, "retry_after_ms") : undefined;
    // Bounded: a server asking for a longer wait gets the bound, which no caller waits out.
    if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0) return Math.min(Math.ceil(ms), MAX_RETRY_AFTER_MS);
    if (header !== null && /^\d{1,5}$/.test(header)) return Math.min(Number(header) * 1000, MAX_RETRY_AFTER_MS);
    return null;
}

/** Maps a non-2xx answer onto a Failure. Reads only `errcode`, `flows`, `session`, `soft_logout` and the wait. */
function classify(status: number, json: JsonObject | null, retryAfterHeader: string | null): Exchange {
    const errcode = json ? knownErrcode(own(json, "errcode")) : null;
    const extra = { status, errcode };
    if (status === 401) {
        // Interactive auth: refused on every endpoint, whatever the errcode says.
        if (json && (own(json, "flows") !== undefined || own(json, "session") !== undefined)) {
            return fail(failure("interactive-auth-required", false, extra));
        }
        if (errcode === "M_UNKNOWN_TOKEN") {
            return fail(failure("token-rejected", true, extra), json !== null && own(json, "soft_logout") === true);
        }
        // The token never arrived (a proxy stripped the header): not the token's fault, so nothing is renewed or ended.
        if (errcode === "M_MISSING_TOKEN") return fail(failure("token-missing", true, extra));
        return fail(failure("refused", false, extra));
    }
    if (status === 429 || errcode === "M_LIMIT_EXCEEDED") {
        return fail(failure("rate-limited", true, { ...extra, retryAfterMs: retryAfter(json, retryAfterHeader) }));
    }
    if (status === 403) return fail(failure("forbidden", false, extra));
    if (status === 404) return fail(failure("not-found", false, extra));
    if (status >= 400 && status < 500) return fail(failure("refused", false, extra));
    return fail(failure("server-error", true, extra));
}

export interface ExchangeInput {
    readonly fetch: FetchLike;
    readonly base: HomeserverBase;
    readonly endpoint: Endpoint;
    /** The JSON body, sent byte for byte; null for none. */
    readonly body: string | null;
    readonly token: string | null;
    readonly signal: AbortSignal;
}

/** One request and its answer. Never throws; an abort answers `aborted` once fetch has settled. */
export async function exchange(input: ExchangeInput): Promise<Exchange> {
    const spec = ENDPOINTS[input.endpoint.name];
    let url: string;
    try {
        url = endpointUrl(input.base, input.endpoint);
    } catch {
        return fail(failure("invalid-argument", false, { argument: "path" }));
    }
    const headers: Record<string, string> = { Accept: "application/json" };
    if (input.body !== null) headers["Content-Type"] = "application/json";
    if (input.token !== null) headers.Authorization = `Bearer ${input.token}`;
    let response: Response;
    try {
        response = await input.fetch(url, {
            method: spec.method,
            headers,
            body: input.body,
            signal: input.signal,
            // "manual": a redirect is not followed (so nothing, the
            // Authorization header included, reaches another origin) and
            // comes back as an opaque or 3xx response, refused below.
            redirect: "manual",
            credentials: "omit",
            cache: "no-store",
            mode: "cors",
            referrerPolicy: "no-referrer",
        });
    } catch {
        // The thrown error is never read: a browser's message can quote the URL.
        // A redirect whose answer has no CORS headers lands here too: the
        // browser fails the fetch (nothing followed), so it reads as `network`.
        return fail(failure(input.signal.aborted ? "aborted" : "network", true));
    }
    const status = response.status;
    if (response.type === "opaqueredirect" || response.redirected || (status >= 300 && status < 400)) {
        discard(response.body);
        return fail(failure("redirect", false, { status }));
    }
    const success = status >= 200 && status < 300;
    const read = await readBounded(response, success ? spec.maxResponse : Math.min(spec.maxResponse, MAX_ERROR_BODY), input.signal);
    if (!read.ok) {
        if (read.code === "aborted" || read.code === "network") return fail(failure(read.code, true, { status }));
        // An error answer whose body is unreadable is still that error.
        if (!success) return classify(status, null, response.headers.get("retry-after"));
        return fail(failure(read.code, false, { status }));
    }
    const json = parseObject(read.text);
    if (!success) return classify(status, json, response.headers.get("retry-after"));
    if (json === null) return fail(failure("bad-response", false, { status }));
    return { ok: true, status, text: read.text, json };
}
