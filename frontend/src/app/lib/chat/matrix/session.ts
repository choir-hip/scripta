// The session with the homeserver: sign-in with the backend bridge's
// short-lived login token, renewal of the access token, and every
// authenticated request.
//
// The access and refresh tokens live in this object's private fields only:
// never in a URL, a log line, a failure, storage, or anything returned. The
// owner of a session is the chat's owner tab (or its worker); a session is
// not shared between tabs, so two refreshes never race (design A.4).

import { checkHomeserverBase, type BaseUrlPolicy, type HomeserverBase } from "./baseUrl";
import { ENDPOINTS, type Endpoint } from "./endpoints";
import { exchange, own, sleep, systemClock, type Clock, type FetchLike, type JsonObject } from "./http";
import { failure, ok, type Failure, type Logger, type Result } from "./result";
import { isCount, isCredential, isDeviceId, isUserId } from "./validate";

/** What the backend bridge's `POST /matrix/session` answers (the fields read here). */
export interface BridgeSession {
    readonly homeserver_base_url: string;
    readonly user_id: string;
    readonly login_token: string;
}

/**
 * The backend bridge, injected so the layer runs in a worker: the page calls
 * `createMatrixSession` (mikeApi.ts) and hands the answer across. On a
 * failure the page forwards a plain `{ status }` (an error object loses its
 * fields across `postMessage`); a rejection is `bridge-failed`, and only a
 * numeric `status` of it is read, never anything else.
 */
export interface MatrixBridge {
    session(signal: AbortSignal): Promise<BridgeSession>;
}

export interface SessionOptions {
    readonly bridge: MatrixBridge;
    readonly fetch?: FetchLike;
    readonly clock?: Clock;
    readonly baseUrlPolicy?: BaseUrlPolicy;
    /** This device's id from an earlier sign-in. Every later sign-in keeps it, so the keys and the store still match. */
    readonly deviceId?: string | null;
    /** Sent at the first sign-in only. Contacts see it (design H10: a generic name). */
    readonly deviceDisplayName?: string;
    readonly log?: Logger;
    /** The deadline for one request, retries and renewal included. At most the crypto transport's 120 s. */
    readonly deadlineMs?: number;
    /** The longest wait for a rate limit, and how many waits per request. */
    readonly maxRateLimitWaitMs?: number;
    readonly maxRateLimitRetries?: number;
}

export interface Answer {
    readonly status: number;
    /** The body as received. */
    readonly text: string;
    readonly json: JsonObject;
}

export const DEFAULT_DEADLINE_MS = 120_000;
const LOGIN_TYPE = "org.matrix.login.jwt";

/** A bridge rejection's status, if numeric. */
function bridgeStatus(error: unknown): number | null {
    const status = error !== null && typeof error === "object" ? (error as { status?: unknown }).status : undefined;
    return isCount(status, 599) ? status : null;
}

export class MatrixSession {
    readonly #bridge: MatrixBridge;
    readonly #fetch: FetchLike;
    readonly #clock: Clock;
    readonly #policy: BaseUrlPolicy;
    readonly #displayName: string;
    readonly #log: Logger;
    readonly #deadlineMs: number;
    readonly #maxWaitMs: number;
    readonly #maxWaits: number;

    #base: HomeserverBase | null = null;
    #userId: string | null = null;
    #deviceId: string | null;
    #access: string | null = null;
    #refresh: string | null = null;
    /** Bumped at every new access token, so a request that failed with an old one does not renew again. */
    #generation = 0;
    #renewing: Promise<Failure | null> | null = null;
    /** The sign-in in flight, shared by concurrent `start()` calls (one device, not two). */
    #starting: Promise<Result<{ userId: string; deviceId: string }>> | null = null;
    #ended: "logged-out" | null = null;
    /** Set by `logout()`: from then on the token may be refreshed (for the sign-out request) but never signed in again. */
    #signingOut = false;
    #lifetime = new AbortController();

    constructor(options: SessionOptions) {
        this.#bridge = options.bridge;
        this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
        this.#clock = options.clock ?? systemClock;
        this.#policy = options.baseUrlPolicy ?? {};
        this.#deviceId = options.deviceId ?? null;
        this.#displayName = options.deviceDisplayName ?? "Web browser";
        this.#log = options.log ?? (() => undefined);
        this.#deadlineMs = Math.min(options.deadlineMs ?? DEFAULT_DEADLINE_MS, DEFAULT_DEADLINE_MS);
        this.#maxWaitMs = options.maxRateLimitWaitMs ?? 30_000;
        this.#maxWaits = options.maxRateLimitRetries ?? 2;
    }

    get userId(): string | null {
        return this.#userId;
    }
    /** This device's id once signed in: keep it, and pass it to the next session. */
    get deviceId(): string | null {
        return this.#deviceId;
    }
    get homeserver(): HomeserverBase | null {
        return this.#base;
    }
    get signedIn(): boolean {
        return this.#access !== null;
    }

    /**
     * Signs in through the bridge (keeping this device's id when it has one).
     * Signed in already: answers at once, sending nothing. Concurrent calls
     * share one sign-in. The sign-in runs under the session's lifetime and
     * the deadline; a caller's abort stops that caller waiting, not the
     * sign-in (use `abortAll()` to stop it).
     */
    async start(signal?: AbortSignal): Promise<Result<{ userId: string; deviceId: string }>> {
        if (signal?.aborted) return this.#logged("login", failure("aborted", true));
        if (this.#ended) return this.#logged("login", failure(this.#ended, false));
        if (this.#access !== null) return ok({ userId: this.#userId!, deviceId: this.#deviceId! });
        if (this.#starting === null) {
            const starting: Promise<Result<{ userId: string; deviceId: string }>> = this.#underDeadline(undefined, async (s) => {
                const f = await this.#login(s);
                return f ?? ok({ userId: this.#userId!, deviceId: this.#deviceId! });
            }).finally(() => {
                if (this.#starting === starting) this.#starting = null;
            });
            this.#starting = starting;
        }
        return this.#logged("login", await untilAborted(this.#starting, signal));
    }

    /**
     * One request to an allowed endpoint. Renews the token once when the
     * homeserver soft-logs the device out, then repeats the request once.
     * A 401 with interactive-auth flows is answered as a non-retryable
     * failure and nothing more is sent.
     */
    request(endpoint: Endpoint, body: string | null, signal?: AbortSignal): Promise<Result<Answer>> {
        return this.#bounded(signal, endpoint.name, async (s, stopped) => {
            const auth = ENDPOINTS[endpoint.name].auth;
            let renewed = false;
            for (;;) {
                // No homeserver address before the first sign-in (the bridge gives it).
                if (this.#base === null || (auth && this.#access === null)) return this.#notSignedIn();
                const generation = this.#generation;
                const r = await this.#limited(endpoint, body, auth ? this.#access : null, s);
                if (r.ok) return ok({ status: r.status, text: r.text, json: r.json });
                if (!auth || r.failure.code !== "token-rejected") return r.failure;
                if (!r.softLogout) return this.#endAsLoggedOut(r.failure);
                if (renewed) return r.failure;
                const f = await Promise.race([this.#renew(generation), stopped]);
                if (f) return f;
                renewed = true;
            }
        });
    }

    /**
     * Signs this device out (`POST /logout`), which deletes the device on the
     * homeserver. Every other request in flight is aborted first, and no
     * token is taken after this (so a renewal racing the sign-out cannot
     * sign the device in again). The tokens are forgotten whatever the
     * answer; on a failure the device is left for removal through the bridge.
     */
    async logout(signal?: AbortSignal): Promise<Result<null>> {
        if (this.#access === null) return this.#notSignedIn();
        this.abortAll();
        this.#signingOut = true;
        const r = await this.request({ name: "logout" }, "{}", signal);
        this.#forget();
        this.#ended = "logged-out";
        return r.ok ? ok(null) : r;
    }

    /**
     * Aborts every request in flight, a renewal or sign-in included (a
     * hand-over or a sign-out). The session stays usable: a later request
     * renews on its own, never waiting on the aborted renewal.
     */
    abortAll(): void {
        const old = this.#lifetime;
        this.#lifetime = new AbortController();
        this.#renewing = null;
        this.#starting = null;
        old.abort();
    }

    #forget(): void {
        this.#access = null;
        this.#refresh = null;
        this.#generation += 1;
    }

    #notSignedIn(): Failure {
        return failure(this.#ended ?? "not-signed-in", false);
    }

    #endAsLoggedOut(f: Failure): Failure {
        // A hard logout: the device was removed. Signing in again with its id
        // would make an empty device under the old name; the client destroys
        // its store instead (design C.3).
        this.#forget();
        this.#ended = "logged-out";
        return failure("logged-out", false, { status: f.status, errcode: f.errcode });
    }

    /** Runs `work` under the caller's signal, the session's lifetime and the deadline; logs a failure. */
    async #bounded<T>(signal: AbortSignal | undefined, name: string, work: Work<T>): Promise<Result<T>> {
        if (signal?.aborted) return this.#logged(name, failure("aborted", true));
        return this.#logged(name, await this.#underDeadline(signal, work));
    }

    #logged<T>(name: string, r: Result<T>): Result<T> {
        if (!r.ok) this.#log({ event: "request-failed", endpoint: name, code: r.code, status: r.status, errcode: r.errcode });
        return r;
    }

    /**
     * Aborts `work`'s signal when the caller's signal or the session's
     * lifetime aborts, or the deadline passes; answers only once `work` has
     * settled (fetch let go of the request), `deadline` when the deadline
     * was the cause.
     */
    async #underDeadline<T>(signal: AbortSignal | undefined, work: Work<T>): Promise<Result<T>> {
        const controller = new AbortController();
        // Made while the controller is fresh, so it never misses an abort.
        const stopped = new Promise<Failure>((resolve) => {
            controller.signal.addEventListener("abort", () => resolve(failure("aborted", true)), { once: true });
        });
        const lifetime = this.#lifetime.signal;
        let late = false;
        const abort = () => controller.abort();
        signal?.addEventListener("abort", abort, { once: true });
        lifetime.addEventListener("abort", abort, { once: true });
        const timer = this.#clock.setTimeout(() => {
            late = true;
            controller.abort();
        }, this.#deadlineMs);
        try {
            const r = await work(controller.signal, stopped);
            return !r.ok && r.code === "aborted" && late ? failure("deadline", true) : r;
        } finally {
            this.#clock.clearTimeout(timer);
            signal?.removeEventListener("abort", abort);
            lifetime.removeEventListener("abort", abort);
        }
    }

    /** One exchange, waiting out rate limits within their bound and the deadline. */
    async #limited(endpoint: Endpoint, body: string | null, token: string | null, signal: AbortSignal) {
        const deadline = this.#clock.now() + this.#deadlineMs;
        for (let waits = 0; ; waits += 1) {
            const r = await exchange({ fetch: this.#fetch, base: this.#base!, endpoint, body, token, signal });
            if (r.ok || r.failure.code !== "rate-limited") return r;
            const wait = r.failure.retryAfterMs ?? 1000;
            if (waits >= this.#maxWaits || wait > this.#maxWaitMs || this.#clock.now() + wait >= deadline) return r;
            this.#log({ event: "rate-limited-wait", endpoint: endpoint.name, code: null, status: r.failure.status, errcode: r.failure.errcode });
            if (!(await sleep(this.#clock, wait, signal))) return { ok: false as const, failure: failure("aborted", true), softLogout: false };
        }
    }

    /**
     * Renews once for all requests that failed with the same token. The
     * renewal runs under the session's lifetime and its own deadline, not one
     * caller's signal; a caller that aborts stops waiting for it at once (its
     * own request is not in flight meanwhile).
     */
    async #renew(generation: number): Promise<Failure | null> {
        if (generation !== this.#generation) return null;
        if (this.#renewing === null) {
            const renewing: Promise<Failure | null> = this.#underDeadline(undefined, async (s) => {
                const f = await this.#renewNow(s);
                return f ?? ok(null);
            })
                .then((r) => (r.ok ? null : this.#renewFailed(r)))
                .finally(() => {
                    if (this.#renewing === renewing) this.#renewing = null;
                });
            this.#renewing = renewing;
        }
        return this.#renewing;
    }

    /**
     * Refreshes the access token, or signs in again as this device when the
     * refresh token is dead. What Synapse 1.167 answers on `/refresh`: an
     * expired or already used refresh token is 403 `M_FORBIDDEN`; an unknown
     * one (the device was removed) is 401 `M_UNKNOWN_TOKEN` without
     * `soft_logout`. A server that answers 401 with `soft_logout: true` is
     * treated as the expired case.
     */
    async #renewNow(signal: AbortSignal): Promise<Failure | null> {
        if (this.#refresh !== null) {
            const r = await this.#limited({ name: "refresh" }, JSON.stringify({ refresh_token: this.#refresh }), null, signal);
            if (r.ok) {
                const access = own(r.json, "access_token");
                const refresh = own(r.json, "refresh_token");
                if (!isCredential(access) || (refresh !== undefined && !isCredential(refresh))) {
                    return failure("bad-response", false, { status: r.status });
                }
                // A refresh for a request made during the sign-out, landing after it: take nothing.
                if (this.#ended) return failure(this.#ended, false);
                this.#access = access;
                // The server rotates the refresh token: the old one is spent.
                if (refresh !== undefined) this.#refresh = refresh;
                this.#generation += 1;
                this.#log({ event: "token-renewed", endpoint: "refresh", code: null, status: r.status, errcode: null });
                return null;
            }
            const f = r.failure;
            if (f.code === "token-rejected" && !r.softLogout) return this.#endAsLoggedOut(f);
            if (f.status !== 403 && f.code !== "token-rejected") return f;
            // The refresh token is dead (expired or spent): sign in again below, as this device.
            this.#refresh = null;
        }
        const f = await this.#login(signal);
        if (f) return f;
        this.#log({ event: "token-renewed", endpoint: "login", code: null, status: null, errcode: null });
        return null;
    }

    /**
     * A renewal's failure under its own code, so a caller can tell it from
     * the endpoint's own refusal. Kept as they are: the session ended, a
     * mismatch, an abort, the deadline.
     */
    #renewFailed(f: Failure): Failure {
        this.#log({ event: "renew-failed", endpoint: "renew", code: f.code, status: f.status, errcode: f.errcode });
        if (f.code === "logged-out" || f.code === "session-mismatch" || f.code === "aborted" || f.code === "deadline") return f;
        return failure("renewal-failed", f.retryable, { status: f.status, errcode: f.errcode, retryAfterMs: f.retryAfterMs });
    }

    /** Asks the bridge for a login token and signs in with it. */
    async #login(signal: AbortSignal): Promise<Failure | null> {
        if (this.#ended) return failure(this.#ended, false);
        // Never sign in while signing out: a sign-in after the device was
        // removed would make an empty device under its id.
        if (this.#signingOut) return failure("logged-out", false);
        let session: BridgeSession;
        try {
            session = await this.#bridge.session(signal);
        } catch (error) {
            if (signal.aborted) return failure("aborted", true);
            const status = bridgeStatus(error);
            return failure("bridge-failed", status === null || status >= 500 || status === 429, { status });
        }
        if (signal.aborted) return failure("aborted", true);
        const base = checkHomeserverBase(session?.homeserver_base_url, this.#policy);
        if (base === null) return failure("invalid-homeserver", false);
        if (!isUserId(session.user_id) || !isCredential(session.login_token)) return failure("bridge-failed", false);
        if ((this.#base !== null && this.#base !== base) || (this.#userId !== null && this.#userId !== session.user_id)) {
            return failure("session-mismatch", false);
        }
        this.#base = base;
        const body: Record<string, unknown> = {
            type: LOGIN_TYPE,
            token: session.login_token,
            refresh_token: true,
            initial_device_display_name: this.#displayName,
        };
        if (this.#deviceId !== null) body.device_id = this.#deviceId;
        const r = await this.#limited({ name: "login" }, JSON.stringify(body), null, signal);
        if (!r.ok) return r.failure;
        const userId = own(r.json, "user_id");
        const deviceId = own(r.json, "device_id");
        const access = own(r.json, "access_token");
        const refresh = own(r.json, "refresh_token");
        if (!isDeviceId(deviceId) || !isCredential(access) || (refresh !== undefined && !isCredential(refresh))) {
            return failure("bad-response", false, { status: r.status });
        }
        if (userId !== session.user_id || (this.#deviceId !== null && deviceId !== this.#deviceId)) {
            // The server made a device we will not use: sign it out again (one try, best effort).
            await exchange({ fetch: this.#fetch, base, endpoint: { name: "logout" }, body: "{}", token: access, signal });
            return failure("session-mismatch", false);
        }
        this.#userId = userId;
        this.#deviceId = deviceId;
        this.#access = access;
        this.#refresh = refresh === undefined ? null : refresh;
        this.#generation += 1;
        return null;
    }
}

/** Work under a request's signal; `stopped` settles `aborted` when that signal aborts. */
type Work<T> = (signal: AbortSignal, stopped: Promise<Failure>) => Promise<Result<T>>;

/** `p`, or `aborted` as soon as `signal` aborts (the signal is not aborted on entry). */
function untilAborted<T>(p: Promise<Result<T>>, signal: AbortSignal | undefined): Promise<Result<T>> {
    if (signal === undefined) return p;
    let onAbort!: () => void;
    const aborted = new Promise<Failure>((resolve) => {
        onAbort = () => resolve(failure("aborted", true));
        signal.addEventListener("abort", onAbort, { once: true });
    });
    return Promise.race([p, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}
