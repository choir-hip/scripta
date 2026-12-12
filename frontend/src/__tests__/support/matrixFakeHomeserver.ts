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
        if (s.init.redirect !== "manual" || s.init.credentials !== "omit") throw new Error("redirects or credentials allowed");
    }
}

export function everyRequest(): readonly Seen[] {
    return EVERY_REQUEST;
}

export class FakeHomeserver {
    readonly seen: Seen[] = [];
    readonly #once = new Map<string, Handler[]>();
    readonly #always = new Map<string, Handler>();
    readonly #prefixes: Array<{ readonly method: string; readonly prefix: string; readonly handler: Handler }> = [];
    /** Access tokens the server accepts. */
    readonly valid = new Set<string>();
    #issued = 0;
    /** What the server does with a request carrying an unknown token: soft (expired) or hard (device gone). */
    unknownToken: "soft" | "hard" = "soft";
    /** Whether /login issues a refresh token. */
    issueRefreshTokens = true;
    /** Refresh tokens the server accepts. */
    readonly refreshTokens = new Set<string>();
    /** Refresh tokens issued and since expired or spent (rotated away). */
    readonly spentRefreshTokens = new Set<string>();
    /**
     * What `/refresh` answers for an expired or spent refresh token.
     * "synapse": 403 M_FORBIDDEN, as Synapse 1.167 does (the default).
     * "soft-logout": 401 M_UNKNOWN_TOKEN with soft_logout, as another server might.
     * An unknown refresh token is always 401 M_UNKNOWN_TOKEN without soft_logout (Synapse).
     */
    deadRefresh: "synapse" | "soft-logout" = "synapse";
    /**
     * Another server's behaviour, not Synapse 1.167's: a refresh revokes
     * every access token issued before it, and a revoked token answers a
     * hard 401 (no soft logout). Synapse keeps the old token valid until it
     * expires, as a soft logout.
     */
    revokeOnRefresh = false;
    /** Access tokens revoked (answered 401 without soft logout). */
    readonly revoked = new Set<string>();
    /**
     * When set, an aborted fetch rejects only after this many ms of the
     * clock (a network that takes time to let go of a request).
     */
    abortLatency: { readonly clock: Clock; readonly ms: number } | null = null;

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
            if (refresh_token && this.spentRefreshTokens.has(refresh_token)) {
                return this.deadRefresh === "synapse"
                    ? { status: 403, json: { errcode: "M_FORBIDDEN", error: "refresh token isn't valid anymore" } }
                    : { status: 401, json: { errcode: "M_UNKNOWN_TOKEN", error: "refresh token expired", soft_logout: true } };
            }
            if (!refresh_token || !this.refreshTokens.delete(refresh_token)) {
                return { status: 401, json: { errcode: "M_UNKNOWN_TOKEN", error: "refresh token does not exist" } };
            }
            this.spentRefreshTokens.add(refresh_token);
            if (this.revokeOnRefresh) {
                for (const t of this.valid) this.revoked.add(t);
                this.valid.clear();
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

    /** Makes every refresh token so far expire (403 from Synapse). */
    expireRefreshTokens(): void {
        for (const t of this.refreshTokens) this.spentRefreshTokens.add(t);
        this.refreshTokens.clear();
    }

    /** Forgets every refresh token, as when the device was removed (401 without soft logout). */
    forgetRefreshTokens(): void {
        this.refreshTokens.clear();
        this.spentRefreshTokens.clear();
    }

    /** A handler for every request to `method path` (after any `once` handlers). */
    on(method: string, path: string, handler: Handler): this {
        this.#always.set(`${method} ${path}`, handler);
        return this;
    }

    /** A handler for every request to a path below `prefix` that has no exact handler (paths with a transaction id). */
    onPrefix(method: string, prefix: string, handler: Handler): this {
        this.#prefixes.push({ method, prefix, handler });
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
        let handler = scripted ?? this.#always.get(key) ?? this.#prefixes.find((p) => p.method === seen.method && seen.path.startsWith(p.prefix))?.handler;
        const auth = headers.authorization;
        const token = auth?.replace(/^Bearer /, "");
        if (scripted === undefined && token !== undefined && !this.valid.has(token)) {
            const soft = !this.revoked.has(token) && this.unknownToken === "soft";
            handler = () => ({ status: 401, json: { errcode: "M_UNKNOWN_TOKEN", error: "Access token has expired", soft_logout: soft } });
        }
        handler ??= () => ({ status: 404, json: { errcode: "M_UNRECOGNIZED", error: "Unrecognized request" } });
        const reply = await new Promise<Reply>((resolve, reject) => {
            const onAbort = () => {
                seen.aborted = true;
                if (this.abortLatency) this.abortLatency.clock.setTimeout(() => reject(abortError()), this.abortLatency.ms);
                else reject(abortError());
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

/** Lets pending promise callbacks run, and the platform's stream callbacks (a few event-loop turns, no timers). */
export async function flush(times = 20): Promise<void> {
    for (let i = 0; i < times; i += 1) await Promise.resolve();
    for (let i = 0; i < 3; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    for (let i = 0; i < times; i += 1) await Promise.resolve();
}

export const PENDING = Symbol("pending");

/**
 * What `p` has settled to after the work that is ready has run, or PENDING.
 * Use it where a hang is the failure: the assertion fails at once instead of
 * at the test timeout.
 */
export async function outcome<T>(p: Promise<T>): Promise<T | typeof PENDING> {
    let value: T | typeof PENDING = PENDING;
    void p.then((v) => {
        value = v;
    });
    await flush();
    return value;
}

/**
 * A body of exactly `size` bytes, made as it is read from one reused chunk
 * (nothing of that size is allocated by the fake), then closed. `pulls`
 * counts the chunks handed out; it stops by itself, so a reader that does
 * not stop at a bound still finishes.
 */
export function lazyBody(size: number, prefix = "", chunk = 1_048_576): { stream: ReadableStream<Uint8Array>; pulls: () => number; cancelled: () => boolean } {
    const head = new TextEncoder().encode(prefix);
    const filler = new Uint8Array(chunk).fill(0x78);
    let sent = 0;
    let pulls = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>(
        {
            pull(controller) {
                if (sent >= size) return controller.close();
                pulls += 1;
                const part = sent === 0 && head.length > 0 ? head : filler.subarray(0, Math.min(chunk, size - sent));
                sent += part.byteLength;
                controller.enqueue(part);
            },
            cancel() {
                cancelled = true;
            },
        },
        { highWaterMark: 0 },
    );
    return { stream, pulls: () => pulls, cancelled: () => cancelled };
}

/**
 * An object whose fields answer a different value at each read (the last
 * one from then on), and count their reads: to prove a caller's object is
 * read once at a public boundary.
 */
export function shifting<T extends object>(values: { readonly [K in keyof T]: readonly unknown[] }): { readonly object: T; readonly reads: Record<string, number> } {
    const reads: Record<string, number> = {};
    const object = {} as T;
    for (const key of Object.keys(values)) {
        const list = (values as Record<string, readonly unknown[]>)[key];
        reads[key] = 0;
        Object.defineProperty(object, key, {
            enumerable: true,
            get: () => list[Math.min(reads[key]++, list.length - 1)],
        });
    }
    return { object, reads };
}
