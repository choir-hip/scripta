// The session with the homeserver: sign-in with the backend bridge's
// short-lived login token, renewal of the access token, and every
// authenticated request.
//
// The access and refresh tokens live in this object's private fields only:
// never in a URL, a log line, a failure, storage, or anything returned. The
// owner of a session is the chat's owner tab (or its worker); a session is
// not shared between tabs, so two refreshes never race (design A.4).

import { checkHomeserverBase, type BaseUrlPolicy, type HomeserverBase } from "./baseUrl";
import { ENDPOINTS, SESSION_ENDPOINTS, snapshotEndpoint, type Endpoint, type RequestEndpoint } from "./endpoints";
import { exchange, own, sleep, systemClock, type Clock, type FetchLike, type JsonObject } from "./http";
import { failure, invalid, ok, type DeviceLeftOver, type Failure, type Logger, type Result } from "./result";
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

/** A bridge rejection's status, if numeric (read once; a getter that throws reads as none). */
function bridgeStatus(error: unknown): number | null {
    try {
        const status = error !== null && typeof error === "object" ? (error as { status?: unknown }).status : undefined;
        return isCount(status, 599) ? status : null;
    } catch {
        return null;
    }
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
    /** Bumped at every new access token and at the end, so a request can tell whether the token it used is still the current one. */
    #generation = 0;
    #renewing: Promise<Failure | null> | null = null;
    /** The sign-in in flight, shared by concurrent `start()` calls (one device, not two). */
    #starting: Promise<Result<{ userId: string; deviceId: string }>> | null = null;
    /** Set once, by `#end`: from then on nothing is sent for this session and no token is taken. */
    #ended: EndCode | null = null;
    #lifetime = new AbortController();
    /** Every `#login` in flight, its clean-up included: `leftovers()` waits for them. */
    readonly #inflight = new Set<Promise<unknown>>();
    /** Devices a clean-up `/logout` failed to remove, and devices one did remove. */
    readonly #leftovers: string[] = [];
    readonly #cleaned = new Set<string>();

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
     * sign-in (`abortAll()` stops it; so does the end, and a waiting caller
     * then answers the end's code). The whole start is bounded by the
     * deadline, and so is the sign-in itself: the bridge call and `/login`
     * share one deadline from the sign-in's start.
     */
    async start(signal?: AbortSignal): Promise<Result<{ userId: string; deviceId: string }>> {
        if (signal?.aborted) return this.#logged("login", failure("aborted", true));
        if (this.#ended) return this.#logged("login", failure(this.#ended, false));
        if (this.#access !== null) return ok({ userId: this.#userId!, deviceId: this.#deviceId! });
        if (this.#starting === null) {
            const starting: Promise<Result<{ userId: string; deviceId: string }>> = this.#underDeadline(undefined, async (s, stopped) => {
                // `stopped`: the start answers at its deadline (or the end)
                // even while a sent `/login` is still being read to its end.
                const f = await Promise.race([this.#login(s), stopped]); // await:start-login
                return f ?? ok({ userId: this.#userId!, deviceId: this.#deviceId! });
            }).finally(() => {
                if (this.#starting === starting) this.#starting = null;
            });
            this.#starting = starting;
        }
        // The caller stops waiting at its own abort; every caller answers at
        // the end, `abortAll()` or the deadline (the sign-in races `stopped`).
        const r = await untilAborted(this.#starting, signal); // await:start-wait
        return this.#logged("login", this.#settled(r, signal));
    }

    /**
     * One request to an allowed endpoint. Renews the token once when the
     * homeserver soft-logs the device out, then repeats the request once.
     * A 401 with interactive-auth flows is answered as a non-retryable
     * failure and nothing more is sent.
     */
    request(endpoint: RequestEndpoint, body: string | null, signal?: AbortSignal): Promise<Result<Answer>> {
        // The session's own endpoints are its alone (a `/login` through here
        // would sign in after the end and hand out the token): refused, nothing sent.
        // The caller's object is read once, into a frozen record of
        // checked primitives; nothing after this line reads `endpoint`
        // (a getter could answer differently on a second read).
        const e = snapshotEndpoint(endpoint);
        if (e === null || SESSION_ENDPOINTS.has(e.name)) return Promise.resolve(this.#logged(e?.name ?? "request", invalid("endpoint")));
        return this.#run(signal, e.name, async (s, stopped) => {
            const auth = ENDPOINTS[e.name].auth;
            let renewed = false;
            let repeatedStale = false;
            for (;;) {
                // Checked before every send: no homeserver address before the
                // first sign-in (the bridge gives it), no token after the end.
                const base = this.#base;
                if (base === null || (auth && this.#access === null)) return this.#notSignedIn();
                if (e.name === "agent-grant-state" && e.stateKey !== this.#userId) return invalid("stateKey");
                if (e.name === "account-data-put" && e.userId !== this.#userId) return invalid("userId");
                const generation = this.#generation;
                const r = await this.#limited(base, e, body, auth ? this.#access : null, s); // await:request-exchange
                if (r.ok) return ok({ status: r.status, text: r.text, json: r.json });
                if (!auth || r.failure.code !== "token-rejected") return r.failure;
                if (!r.softLogout) {
                    // Only a hard 401 for the current token ends the session.
                    // One for a token replaced meanwhile says nothing about
                    // the device (a server that revokes the old token at a
                    // refresh answers so; Synapse 1.167 does not): the request
                    // is repeated once with the current token, and a second
                    // such answer is `token-rejected` (retryable).
                    if (generation === this.#generation) return this.#endWith("logged-out", r.failure);
                    if (repeatedStale) return r.failure;
                    repeatedStale = true;
                    continue;
                }
                if (renewed) return r.failure;
                const f = await Promise.race([this.#renew(generation), stopped]); // await:request-renewal
                if (f) return f;
                renewed = true;
            }
        });
    }

    /**
     * Ends the session at any time, signed in or not, and signs this device
     * out (`POST /logout`, which deletes the device on the homeserver) when
     * it holds a token. Ending aborts everything in flight, a sign-in or
     * renewal included; no token is taken after it, and a sign-in whose
     * answer arrives anyway is signed out again: `logout()` waits for that
     * clean-up and answers `device-left-over`, with the device ids, when it
     * failed. The tokens are forgotten whatever the answer; on any other
     * failure (never retryable: the object is spent) this device is left for
     * removal through the bridge.
     */
    async logout(signal?: AbortSignal): Promise<Result<null> | DeviceLeftOver> {
        const base = this.#base;
        const access = this.#access;
        const refresh = this.#refresh;
        const device = this.#deviceId;
        this.#end("logged-out");
        if (signal?.aborted) return this.#logged("logout", failure("aborted", false));
        let r: Result<null> | DeviceLeftOver = ok(null);
        if (base !== null && access !== null) {
            const out = await this.#underDeadline(signal, (s) => this.#signOut(base, access, refresh, s)); // await:logout-run
            r = out.ok ? out : { ...out, retryable: false };
        }
        // A sign-in that was out when the session ended is read to its end
        // and cleaned up: wait for that, unless the caller aborts (the
        // clean-up goes on; a later `leftovers()` answers its result).
        const left = await this.leftovers(signal); // await:logout-leftovers
        if (!left.ok) return this.#logged("logout", { ...left, retryable: false });
        if (left.value.length > 0) {
            const leftOver: DeviceLeftOver = { ...failure("device-left-over", false), code: "device-left-over", deviceIds: left.value };
            return this.#logged("logout", leftOver);
        }
        // This device removed by a clean-up (a re-sign-in had brought it back): the sign-out is done.
        if (!r.ok && device !== null && this.#cleaned.has(device)) return ok(null);
        return this.#logged("logout", r);
    }

    /**
     * Waits until no sign-in is in flight (each is bounded: the bridge call
     * and `/login` together by 120 s from the sign-in's start, its clean-up
     * `/logout` by 120 s more), then answers the ids of the devices a
     * clean-up failed to remove: devices on the server with no keys that
     * no session will use. After any end (`logged-out`, `session-mismatch`,
     * or `logout()`), the session package calls this before it destroys the
     * store or makes a new session, and removes each id through the backend
     * bridge. Empty when nothing is left over. Every call answers every id
     * so far (nothing is drained); in memory only. `signal` stops the wait
     * (`aborted`), not the clean-up.
     */
    async leftovers(signal?: AbortSignal): Promise<Result<readonly string[]>> {
        // Loops: a sign-in may start while it waits (before the end). Each
        // round waits only for sign-ins not waited for yet, so it never spins.
        // Defence in depth: a settled sign-in also leaves `#inflight`
        // (`#login`), so either guard alone ends the loop; no test can
        // remove one alone and see a difference (only memory).
        const waited = new Set<Promise<unknown>>();
        for (;;) {
            const pending = [...this.#inflight].filter((p) => !waited.has(p));
            if (pending.length === 0) return ok([...this.#leftovers]);
            if (signal?.aborted) return failure("aborted", true);
            const r = await untilAborted(Promise.all(pending).then(() => ok(null)), signal); // await:leftovers-wait
            if (!r.ok) return r;
            for (const p of pending) waited.add(p);
        }
    }

    /**
     * Aborts every request in flight, a renewal or sign-in included (a
     * hand-over). The session stays usable: a later request renews on its
     * own, never waiting on the aborted renewal, and a later `start()`
     * begins a new sign-in.
     */
    abortAll(): void {
        const old = this.#lifetime;
        this.#lifetime = new AbortController();
        this.#renewing = null;
        this.#starting = null;
        old.abort();
    }

    /**
     * The one way a session ends (`logged-out`, `logout()`, `session-mismatch`):
     * the tokens are forgotten, every renewal, bridge call, `/refresh` and
     * `/login` in flight is aborted, and every later step finds `#ended` set
     * (each re-checks it after its awaits, before sending or storing). The
     * first end's code stays.
     */
    #end(code: EndCode): void {
        this.#ended ??= code;
        this.#access = null;
        this.#refresh = null;
        this.#generation += 1;
        // Defence in depth: every later entry point checks `#ended` first,
        // so dropping the shared renewal and sign-in changes nothing today.
        this.#renewing = null;
        this.#starting = null;
        this.#lifetime.abort();
    }

    #endWith(code: EndCode, f: Failure): Failure {
        // A hard logout: the device was removed. Signing in again with its id
        // would make an empty device under the old name; the client destroys
        // its store instead (design C.3).
        this.#end(code);
        return failure(this.#ended!, false, { status: f.status, errcode: f.errcode });
    }

    #notSignedIn(): Failure {
        return failure(this.#ended ?? "not-signed-in", false);
    }

    /**
     * The session's end, or the work's own abort, if either has happened:
     * checked after each await. Defence in depth: the end aborts the work's
     * signal (the lifetime), so `signal.aborted` alone stops the work today;
     * the `#ended` check keeps the end's code and holds if that ever changes.
     */
    #halted(signal: AbortSignal): Failure | null {
        if (this.#ended) return failure(this.#ended, false);
        return signal.aborted ? failure("aborted", true) : null;
    }

    /** A failure that settled after the session ended answers the end, unless the caller aborted it. */
    #settled<T>(r: Result<T>, signal: AbortSignal | undefined): Result<T> {
        if (r.ok || this.#ended === null || r.code === this.#ended || signal?.aborted) return r;
        return failure(this.#ended, false);
    }

    /** Runs `work` under the caller's signal, the session's lifetime and the deadline; logs a failure. */
    async #run<T>(signal: AbortSignal | undefined, name: string, work: Work<T>): Promise<Result<T>> {
        if (signal?.aborted) return this.#logged(name, failure("aborted", true));
        // After the end nothing is sent, unauthenticated endpoints included.
        if (this.#ended) return this.#logged(name, failure(this.#ended, false));
        const r = await this.#underDeadline(signal, work); // await:run
        return this.#logged(name, this.#settled(r, signal));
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
            const r = await work(controller.signal, stopped); // await:work
            return !r.ok && r.code === "aborted" && late ? failure("deadline", true) : r;
        } finally {
            this.#clock.clearTimeout(timer);
            signal?.removeEventListener("abort", abort);
            lifetime.removeEventListener("abort", abort);
        }
    }

    /**
     * One exchange, waiting out rate limits within their bound and the
     * deadline. `signal` stops the waits and every send after the first;
     * `sending` stops the exchange itself (the same signal, but for `/login`).
     */
    async #limited(base: HomeserverBase, endpoint: Endpoint, body: string | null, token: string | null, signal: AbortSignal, sending = signal) {
        const deadline = this.#clock.now() + this.#deadlineMs;
        for (let waits = 0; ; waits += 1) {
            const r = await exchange({ fetch: this.#fetch, base, endpoint, body, token, signal: sending }); // await:limited-exchange
            if (r.ok || r.failure.code !== "rate-limited") return r;
            const wait = r.failure.retryAfterMs ?? 1000;
            if (waits >= this.#maxWaits || wait > this.#maxWaitMs || this.#clock.now() + wait >= deadline) return r;
            this.#log({ event: "rate-limited-wait", endpoint: endpoint.name, code: null, status: r.failure.status, errcode: r.failure.errcode });
            // The end aborts `signal`: a wait never outlives the session, and
            // nothing is sent again once it has ended (checked after the wait too).
            const waited = await sleep(this.#clock, wait, signal); // await:limited-sleep
            if (!waited || signal.aborted) return { ok: false as const, failure: failure("aborted", true), softLogout: false };
        }
    }

    /** A signal that aborts at the deadline only, for work that must not stop at the session's end. */
    #ownDeadline(): { readonly signal: AbortSignal; done(): void } {
        const controller = new AbortController();
        const timer = this.#clock.setTimeout(() => controller.abort(), this.#deadlineMs);
        return { signal: controller.signal, done: () => this.#clock.clearTimeout(timer) };
    }

    /**
     * Signs out with the token the session held when it ended. An expired
     * token is refreshed for this request alone (the answer is stored
     * nowhere). A hard 401 means the device is gone already.
     */
    async #signOut(base: HomeserverBase, access: string, refresh: string | null, signal: AbortSignal): Promise<Result<null>> {
        const r = await this.#limited(base, { name: "logout" }, "{}", access, signal); // await:signout-logout
        if (r.ok || (r.failure.code === "token-rejected" && !r.softLogout)) return ok(null);
        if (r.failure.code !== "token-rejected" || refresh === null) return r.failure;
        const renewed = await this.#limited(base, { name: "refresh" }, JSON.stringify({ refresh_token: refresh }), null, signal); // await:signout-refresh
        const fresh = renewed.ok ? own(renewed.json, "access_token") : undefined;
        if (!isCredential(fresh)) return r.failure;
        const again = await this.#limited(base, { name: "logout" }, "{}", fresh, signal); // await:signout-logout-again
        return again.ok ? ok(null) : again.failure;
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
                const f = await this.#renewNow(s); // await:renew-now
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
            const r = await this.#limited(this.#base!, { name: "refresh" }, JSON.stringify({ refresh_token: this.#refresh }), null, signal); // await:refresh
            // Ended meanwhile: take nothing (the answer may have arrived anyway).
            if (this.#ended) return failure(this.#ended, false);
            if (r.ok) {
                const access = own(r.json, "access_token");
                const refresh = own(r.json, "refresh_token");
                if (!isCredential(access) || (refresh !== undefined && !isCredential(refresh))) {
                    return failure("bad-response", false, { status: r.status });
                }
                this.#access = access;
                // The server rotates the refresh token: the old one is spent.
                if (refresh !== undefined) this.#refresh = refresh;
                this.#generation += 1;
                this.#log({ event: "token-renewed", endpoint: "refresh", code: null, status: r.status, errcode: null });
                return null;
            }
            const f = r.failure;
            if (f.code === "token-rejected" && !r.softLogout) return this.#endWith("logged-out", f);
            if (f.status !== 403 && f.code !== "token-rejected") return f;
            // The refresh token is dead (expired or spent): never send it
            // again, and sign in again below, as this device.
            this.#refresh = null;
        }
        const f = await this.#login(signal); // await:renew-login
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

    /**
     * Asks the bridge for a login token and signs in with it. The session's
     * end is checked after the bridge call and after `/login`:
     * never a sign-in after the end (Synapse would re-create a removed
     * device, with no keys, under its id).
     */
    #login(signal: AbortSignal): Promise<Failure | null> {
        // One deadline for the whole sign-in, the bridge call and `/login`
        // together, from now: a slow bridge leaves the `/login` less time.
        const sending = this.#ownDeadline();
        const p: Promise<Failure | null> = this.#loginNow(signal, sending.signal).finally(() => {
            sending.done();
            this.#inflight.delete(p);
        });
        this.#inflight.add(p);
        return p;
    }

    /** Never throws: a bridge answer is read once into primitives, inside the bridge's own try. */
    async #loginNow(signal: AbortSignal, sendingSignal: AbortSignal): Promise<Failure | null> {
        // Entered only straight from a fresh start or renewal (no await
        // before it since its own checks), so the first check is after the bridge.
        let session: { readonly homeserver_base_url: unknown; readonly user_id: unknown; readonly login_token: unknown };
        try {
            // Stops waiting when `signal` aborts, whether or not the bridge honours it.
            const answer: BridgeSession | null = await orAbort(this.#bridge.session(signal), signal); // await:bridge
            session = { homeserver_base_url: answer?.homeserver_base_url, user_id: answer?.user_id, login_token: answer?.login_token };
        } catch (error) {
            const status = bridgeStatus(error);
            // Defence in depth: the end aborts `signal`, so the halted check answers before the bridge's status.
            return this.#halted(signal) ?? failure("bridge-failed", status === null || status >= 500 || status === 429, { status });
        }
        const afterBridge = this.#halted(signal);
        if (afterBridge) return afterBridge;
        const base = checkHomeserverBase(session.homeserver_base_url, this.#policy);
        if (base === null) return failure("invalid-homeserver", false);
        if (!isUserId(session.user_id) || !isCredential(session.login_token)) return failure("bridge-failed", false);
        if ((this.#base !== null && this.#base !== base) || (this.#userId !== null && this.#userId !== session.user_id)) {
            return this.#endWith("session-mismatch", failure("session-mismatch", false));
        }
        this.#base = base;
        const known = this.#deviceId;
        const body: Record<string, unknown> = {
            type: LOGIN_TYPE,
            token: session.login_token,
            refresh_token: true,
            initial_device_display_name: this.#displayName,
        };
        if (known !== null) body.device_id = known;
        // Once sent, a `/login` is read to its end (only the sign-in's own
        // deadline stops it), even when the session ends meanwhile: aborting it would
        // not unsend it, and its answer is the one way to sign out the
        // device it made or brought back. Waits and resends stop at the end.
        const r = await this.#limited(base, { name: "login" }, JSON.stringify(body), null, signal, sendingSignal); // await:login
        if (!r.ok) return this.#halted(signal) ?? r.failure;
        const userId = own(r.json, "user_id");
        const deviceId = own(r.json, "device_id");
        const access = own(r.json, "access_token");
        const refresh = own(r.json, "refresh_token");
        if (!isDeviceId(deviceId) || !isCredential(access) || (refresh !== undefined && !isCredential(refresh))) {
            return this.#halted(signal) ?? failure("bad-response", false, { status: r.status });
        }
        const mismatch = userId !== session.user_id || (known !== null && deviceId !== known);
        // Defence in depth with the discard condition below: the end aborts
        // `signal`, so `halted` is non-null after the end even without `#ended`.
        const halted = this.#halted(signal);
        if (halted === null && !mismatch) {
            this.#userId = userId;
            this.#deviceId = deviceId;
            this.#access = access;
            this.#refresh = refresh === undefined ? null : refresh;
            this.#generation += 1;
            return null;
        }
        if (halted === null) this.#end("session-mismatch");
        // Nothing is stored. The device this sign-in made or brought back is
        // signed out again (one bounded try), unless it is this session's own
        // and the session goes on (an `abortAll()`, not the end).
        if (this.#ended !== null || known === null || mismatch) await this.#discard(base, access, deviceId); // await:discard
        return halted ?? failure("session-mismatch", false);
    }

    /**
     * Signs out a token this session will not use: one try, under its own
     * deadline (the session's lifetime may be over); never a sign-in. A
     * failure is logged (`discard-failed`) and the device id kept for
     * `leftovers()`.
     */
    async #discard(base: HomeserverBase, token: string, deviceId: string): Promise<void> {
        const own = this.#ownDeadline();
        const r = await exchange({ fetch: this.#fetch, base, endpoint: { name: "logout" }, body: "{}", token, signal: own.signal }); // await:discard-exchange
        own.done();
        // Gone either way: signed out now, or its token unknown (the device was removed meanwhile).
        if (r.ok || (r.failure.code === "token-rejected" && !r.softLogout)) {
            this.#cleaned.add(deviceId);
            return;
        }
        this.#leftovers.push(deviceId);
        const code = own.signal.aborted ? "deadline" : r.failure.code;
        this.#log({ event: "discard-failed", endpoint: "logout", code, status: r.failure.status, errcode: r.failure.errcode });
    }
}

/** How a session ended. */
type EndCode = "logged-out" | "session-mismatch";

/** Work under a request's signal; `stopped` settles `aborted` when that signal aborts. */
type Work<T> = (signal: AbortSignal, stopped: Promise<Failure>) => Promise<Result<T>>;

/** `p`, or a rejection as soon as `signal` aborts (`p` is then left to settle alone). */
function orAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(new DOMException("aborted", "AbortError"));
        signal.addEventListener("abort", onAbort, { once: true });
        p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
}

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
