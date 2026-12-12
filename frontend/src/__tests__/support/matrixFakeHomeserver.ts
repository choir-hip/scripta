// A fake Matrix homeserver for the chat transport's unit tests: a `fetch`
// double that records every request and answers from scripted handlers, and
// a manual clock. No network, no real timers.

import type { Clock, FetchLike } from "@/app/lib/chat/matrix/http";

export const BASE = "https://hs.example";
export const USER = "@alice:hs.example";
export const DEVICE = "ALICEDEVICE";
export const LOGIN_TOKEN = "LOGIN.JWT.SECRET";

export interface Seen {
    readonly url: string;
    readonly method: string;
    /** The path below the base, decoded segment by segment is up to the test. */
    readonly path: string;
    readonly query: URLSearchParams;
    readonly headers: Record<string, string>;
    readonly body: string | null;
    readonly init: RequestInit;
    /** Whether the request's signal was aborted while the fake held it. */
    aborted: boolean;
}

export interface Reply {
    readonly status?: number;
    /** Serialised with JSON.stringify unless `text` or `stream` is given. */
    readonly json?: unknown;
    readonly text?: string;
    readonly stream?: ReadableStream<Uint8Array>;
    readonly headers?: Record<string, string>;
    readonly redirected?: boolean;
    readonly type?: ResponseType;
}

export type Handler = (request: Seen) => Reply | Promise<Reply>;

const abortError = () => new DOMException("The operation was aborted.", "AbortError");

/** A handler that holds the request until its signal aborts (then fetch rejects). */
export const HANG: Handler = () => new Promise<Reply>(() => undefined);

/** Every request any fake saw in this test file (module state is per file). */
const EVERY_REQUEST: Seen[] = [];

/**
 * The invariants over every request of a test file: no credential in a URL,
 * no `auth` field in any body (nothing completes interactive auth), and the
 * access token only in the Authorization header.
 */
export function assertFileInvariants(): void {
    for (const s of EVERY_REQUEST) {
        if (/SECRET|access-|refresh-|access_token/i.test(s.url)) throw new Error(`a credential in a URL: ${s.method} ${s.path}`);
        if (s.body !== null && /"auth"\s*:/.test(s.body)) throw new Error(`an auth field in a body: ${s.method} ${s.path}`);
        for (const [name, value] of Object.entries(s.headers)) {
            if (name !== "authorization" && /SECRET/.test(value)) throw new Error(`a token in header ${name}`);
        }
        if (s.init.redirect !== "error" || s.init.credentials !== "omit") throw new Error("redirects or credentials allowed");
    }
}

export function everyRequest(): readonly Seen[] {
    return EVERY_REQUEST;
}

export class FakeHomeserver {
    readonly seen: Seen[] = [];
    readonly #once = new Map<string, Handler[]>();
    readonly #always = new Map<string, Handler>();
    /** Access tokens the server accepts. */
    readonly valid = new Set<string>();
    #issued = 0;
    /** What the server does with a request carrying an unknown token: soft (expired) or hard (device gone). */
    unknownToken: "soft" | "hard" = "soft";
    /** Whether /login issues a refresh token. */
    issueRefreshTokens = true;
    readonly refreshTokens = new Set<string>();

    constructor() {
        this.on("POST", "/_matrix/client/v3/login", (r) => {
            const body = JSON.parse(r.body ?? "{}") as { device_id?: string; token?: string };
            if (body.token !== LOGIN_TOKEN) return { status: 403, json: { errcode: "M_FORBIDDEN", error: "bad token" } };
            const access = this.issue();
            const out: Record<string, unknown> = { user_id: USER, device_id: body.device_id ?? DEVICE, access_token: access, expires_in_ms: 900_000 };
            if (this.issueRefreshTokens) {
                const refresh = `refresh-${this.#issued}`;
                this.refreshTokens.add(refresh);
                out.refresh_token = refresh;
            }
            return { json: out };
        });
        this.on("POST", "/_matrix/client/v3/refresh", (r) => {
            const { refresh_token } = JSON.parse(r.body ?? "{}") as { refresh_token?: string };
            if (!refresh_token || !this.refreshTokens.delete(refresh_token)) {
                return { status: 401, json: { errcode: "M_UNKNOWN_TOKEN", error: "refresh token does not exist", soft_logout: true } };
            }
            const next = `refresh-${this.#issued + 1}`;
            this.refreshTokens.add(next);
            return { json: { access_token: this.issue(), refresh_token: next, expires_in_ms: 900_000 } };
        });
    }

    issue(): string {
        this.#issued += 1;
        const token = `access-${this.#issued}-SECRET`;
        this.valid.add(token);
        return token;
    }

    /** Makes every access token so far expire (the next use answers soft logout). */
    expireTokens(): void {
        this.valid.clear();
    }

    /** A handler for every request to `method path` (after any `once` handlers). */
    on(method: string, path: string, handler: Handler): this {
        this.#always.set(`${method} ${path}`, handler);
        return this;
    }

    /** A handler for the next request to `method path` only. */
    once(method: string, path: string, handler: Handler): this {
        const key = `${method} ${path}`;
        this.#once.set(key, [...(this.#once.get(key) ?? []), handler]);
        return this;
    }

    /** Requests to a path, in order. */
    to(path: string): Seen[] {
        return this.seen.filter((s) => s.path === path);
    }

    readonly fetch: FetchLike = async (input, init) => {
        const url = new URL(input);
        const headers: Record<string, string> = {};
        new Headers(init.headers).forEach((value, key) => {
            headers[key] = value;
        });
        const seen: Seen = {
            url: input,
            method: init.method ?? "GET",
            path: url.pathname,
            query: url.searchParams,
            headers,
            body: typeof init.body === "string" ? init.body : null,
            init,
            aborted: false,
        };
        this.seen.push(seen);
        EVERY_REQUEST.push(seen);
        const signal = init.signal ?? undefined;
        if (signal?.aborted) {
            seen.aborted = true;
            throw abortError();
        }
        const key = `${seen.method} ${seen.path}`;
        // A scripted `once` answer is given whatever the token; the standing
        // handlers answer only a valid token.
        const scripted = this.#once.get(key)?.shift();
        let handler = scripted ?? this.#always.get(key);
        const auth = headers.authorization;
        if (scripted === undefined && auth !== undefined && !this.valid.has(auth.replace(/^Bearer /, ""))) {
            handler = () => ({
                status: 401,
                json: { errcode: "M_UNKNOWN_TOKEN", error: "Access token has expired", soft_logout: this.unknownToken === "soft" },
            });
        }
        handler ??= () => ({ status: 404, json: { errcode: "M_UNRECOGNIZED", error: "Unrecognized request" } });
        const reply = await new Promise<Reply>((resolve, reject) => {
            const onAbort = () => {
                seen.aborted = true;
                reject(abortError());
            };
            signal?.addEventListener("abort", onAbort, { once: true });
            Promise.resolve(handler(seen)).then(
                (r) => {
                    signal?.removeEventListener("abort", onAbort);
                    resolve(r);
                },
                reject,
            );
        });
        return respond(reply);
    };
}

export function respond(reply: Reply): Response {
    const status = reply.status ?? 200;
    const nullBody = status === 204 || status === 304 || (status >= 100 && status < 200);
    const body = nullBody ? null : (reply.stream ?? reply.text ?? JSON.stringify(reply.json ?? {}));
    // Response refuses 3xx with a body in some runtimes; build with 200 and override the status.
    const response = new Response(body, { status: status >= 300 && status < 400 ? 200 : status, headers: reply.headers });
    if (status >= 300 && status < 400) Object.defineProperty(response, "status", { value: status });
    if (reply.redirected) Object.defineProperty(response, "redirected", { value: true });
    if (reply.type) Object.defineProperty(response, "type", { value: reply.type });
    return response;
}

/** A stream that sends `chunks`, then errors (a connection cut mid-body) or closes. */
export function streamOf(chunks: readonly string[], end: "close" | "error" = "close"): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    let i = 0;
    return new ReadableStream<Uint8Array>({
        pull(controller) {
            if (i < chunks.length) controller.enqueue(encoder.encode(chunks[i++]));
            else if (end === "error") controller.error(new TypeError("network error https://hs.example/?access_token=SECRET"));
            else controller.close();
        },
    });
}

/** A manual clock: timers fire only when the test advances time. */
export class FakeClock implements Clock {
    #now = 0;
    #next = 1;
    readonly #timers = new Map<number, { at: number; callback: () => void }>();

    now(): number {
        return this.#now;
    }
    setTimeout(callback: () => void, ms: number): unknown {
        const id = this.#next++;
        this.#timers.set(id, { at: this.#now + ms, callback });
        return id;
    }
    clearTimeout(handle: unknown): void {
        this.#timers.delete(handle as number);
    }
    get pending(): number {
        return this.#timers.size;
    }
    /** Moves time on by `ms`, firing due timers in order. */
    advance(ms: number): void {
        const until = this.#now + ms;
        for (;;) {
            const due = [...this.#timers.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
            if (!due) break;
            this.#timers.delete(due[0]);
            this.#now = due[1].at;
            due[1].callback();
        }
        this.#now = until;
    }
}

/** Lets pending promise callbacks run. */
export async function flush(times = 20): Promise<void> {
    for (let i = 0; i < times; i += 1) await Promise.resolve();
}
