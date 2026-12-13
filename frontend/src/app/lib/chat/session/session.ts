// The chat session's lifecycle (design C.3 to C.5; README "The session").
// One `ChatSession` per tab. It brings the chat up (bridge account, Matrix
// sign-in, owner lock, crypto store, first-run set-up, sync loop), takes it
// down (sign-out and destroy, expiry, hand-over) and answers every store
// error, and it says where it is as one typed state a UI renders.
//
// What it never does, each with its test:
// - open a store that belongs to another account (`other-account`);
// - destroy a store for `wrong-passphrase`;
// - make a second device secret (deviceSecret.ts; the page never sees one);
// - run a Matrix call, a sync or the crypto in a tab that does not own the
//   store, apart from the one sign-in of a device's very first run;
// - offer an identity reset, complete interactive auth, or show a raw error.
//
// Every asynchronous step checks `#gen` afterwards: a stop, a sign-out or a
// new start bumps it, and a step that finds it changed closes what it opened
// and does nothing else.

import type { CrossSigningState, HandOverRequest, OwnedStore, OwnershipEnd } from "@/vendor/chat-crypto/js/index.js";
import type { ChatClient } from "../client";
import { AGENT_LOCALPART_RE } from "../eventKinds";
import type { CryptoTransport } from "../matrix/cryptoTransportTypes";
import type { ChatEvent, SessionSignal } from "../model";
import { chatStoreName, type DeviceRecord } from "./deviceRecord";
import { removeLeftovers } from "./leftovers";
import { bridgeFailure, matrixOutcome, type Notice } from "./notices";
import {
    STORE_ATTEMPTS,
    TAKE_OVER,
    type ChatSessionDeps,
    type ChatSessionSnapshot,
    type ChatSessionState,
    type LockReason,
    type MatrixSessionLike,
    type MissingFeature,
} from "./types";

/** Nothing leaves through it: the transport of a client that only deletes a store. */
const INERT_TRANSPORT: CryptoTransport = { send: async () => ({ ok: false, retryable: false, message: "chat is not signed in: nothing was sent" }) };
const swallow = () => undefined;
const orNull = () => null;
/** Automatic restarts after a lost Matrix session, per start (each one drops the unsent text held in memory). */
const MAX_RECONNECTS = 2;
const QUIET = new Set<ChatSessionState["phase"]>(["idle", "chat-off", "unsupported", "signing-out", "signed-out", "other-account", "expired", "ended"]);

/** What one bring-up holds. Swapped out whole (`#rig = null`) the moment it is torn down, which is how late events know to stand down. */
interface Rig {
    gen: number;
    expired: boolean;
    readonly record: DeviceRecord;
    readonly storeName: string;
    readonly session: MatrixSessionLike;
    readonly newDevice: boolean;
    owned: OwnedStore | null;
    client: ChatClient | null;
    reopenStore: (() => Promise<boolean>) | null;
    readonly unsub: Array<() => void>;
    storeFailures: number;
    bootstrapped: boolean;
    verifying: boolean;
    cleaned: boolean;
}

export class ChatSession {
    readonly #d: ChatSessionDeps;
    readonly #listeners = new Set<() => void>();
    #snap: ChatSessionSnapshot = { state: { phase: "idle" }, notice: null, cleanup: "none" };
    #gen = 0;
    #active = false;
    #running: Promise<void> = Promise.resolve();
    #rig: Rig | null = null;
    #appUserId: string | null = null;
    #unwatch: (() => void) | null = null;
    #remoteSignOut = false;
    #resets = 0;
    #reconnects = 0;

    constructor(deps: ChatSessionDeps) {
        this.#d = deps;
    }

    // ------------------------------------------------------------ what a UI reads

    readonly getSnapshot = (): ChatSessionSnapshot => this.#snap;

    readonly subscribe = (listener: () => void): (() => void) => {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
    };

    /** The open crypto port while this tab owns the store (verification and identity UI, C6); null otherwise. */
    cryptoPort() {
        return this.#rig?.owned?.port ?? null;
    }

    /** The active Matrix session while this tab holds a rig; null otherwise. */
    matrixSession(): MatrixSessionLike | null {
        return this.#rig?.session ?? null;
    }

    /** The active Matrix user and device ids while this tab holds a rig; null otherwise. */
    identity(): { readonly userId: string; readonly deviceId: string } | null {
        return this.#rig?.record ?? null;
    }

    #publish(next: Partial<ChatSessionSnapshot>): void {
        this.#snap = { ...this.#snap, ...next };
        for (const l of [...this.#listeners]) l();
    }

    /** Sets the state if this run is still the current one. */
    #set(gen: number, state: ChatSessionState, notice?: Notice | null): boolean {
        if (gen !== this.#gen) return false;
        this.#active = state.phase === "starting" || state.phase === "locked" || state.phase === "ready";
        this.#publish(notice === undefined ? { state } : { state, notice });
        return true;
    }

    #fail(gen: number, notice: Notice, retryable = true): void {
        this.#set(gen, { phase: "failed", notice, retryable });
    }

    #log(event: string, code: string | null = null): void {
        this.#d.log?.({ event, code, count: null });
    }

    // ------------------------------------------------------------ what the app tells it

    /**
     * The signed-in app user (null: none). A user going away is an expiry
     * (the chat locks, nothing is destroyed); a sign-out is told apart by the
     * auth broadcast's cause. A user arriving (the same one back, or another)
     * starts the chat, and another account's store is then refused.
     */
    setAppUser(userId: string | null): void {
        const previous = this.#appUserId;
        this.#appUserId = userId;
        if (userId === previous) return;
        if (userId === null) void this.#expire();
        // Another account in this tab: the first one's chat is let go (nothing destroyed) before the second starts, and its store is then refused.
        else if (previous !== null) {
            void this.#halt({ phase: "idle" }).then(() => {
                if (this.#appUserId === userId) void this.start();
            });
        } else void this.start();
    }

    /** Brings the chat up (a no-op while it is coming up or up). Also what "Try again" and "Set up again" call. */
    start(): Promise<void> {
        if (this.#active || this.#snap.state.phase === "signing-out") return this.#running;
        return this.#relaunch(false);
    }

    /** "Try again": the set-up again when only that failed, else a fresh start. */
    retry(): Promise<void> {
        const rig = this.#rig;
        const state = this.#snap.state;
        if (this.#active && state.phase === "locked" && state.reason === "setup-failed" && rig?.owned) {
            const gen = this.#gen;
            rig.bootstrapped = false;
            return (this.#running = this.#running.then(() => this.#identity(gen, rig)).catch((e) => this.#crash(gen, e)));
        }
        return this.#relaunch(false);
    }

    /** "Use here": takes the chat from the tab that has it (asks it to hand over; steals only if it does not answer). */
    useHere(): Promise<void> {
        return this.#relaunch(true);
    }

    /** Lets everything go without destroying anything (the page is leaving, or another account is signing in). */
    stop(): Promise<void> {
        this.#unwatch?.();
        this.#unwatch = null;
        // Forgotten, so the same user arriving again (a remount) starts the chat again.
        this.#appUserId = null;
        return this.#halt({ phase: "idle" });
    }

    // ------------------------------------------------------------ launching and halting

    #prepareStart(): void {
        this.#resets = 0;
        this.#reconnects = 0;
        if (this.#snap.notice !== null) this.#publish({ notice: null });
        this.#watchAuth();
    }

    #relaunch(takeOver: boolean): Promise<void> {
        this.#prepareStart();
        return this.#launch(takeOver);
    }

    #launch(takeOver: boolean): Promise<void> {
        const gen = ++this.#gen;
        const prior = this.#running;
        this.#active = true;
        this.#set(gen, { phase: "starting", step: "checking" });
        this.#running = (async () => {
            await prior.catch(swallow);
            if (gen !== this.#gen) return;
            await this.#teardown();
            await this.#bringUp(gen, takeOver);
        })().catch((e) => this.#crash(gen, e));
        return this.#running;
    }

    /** A step that threw: nothing is guessed from the error. */
    async #crash(gen: number, error: unknown): Promise<void> {
        this.#log("crashed", error instanceof Error ? error.name : null);
        if (gen !== this.#gen) return;
        this.#active = false;
        await this.#teardown();
        this.#fail(gen, "something-went-wrong");
    }

    /** Tears down the current run, invalidates prior generations, and reports a failure. */
    async #abortAndFail(notice: Notice, retryable = true): Promise<void> {
        const nextGen = ++this.#gen;
        this.#active = false;
        await this.#teardown();
        this.#fail(nextGen, notice, retryable);
    }

    /** Ends the current run and everything it holds, destroying nothing, and says `state`. */
    #halt(state: ChatSessionState): Promise<void> {
        const gen = ++this.#gen;
        const prior = this.#running;
        this.#active = false;
        this.#running = (async () => {
            await prior.catch(swallow);
            if (gen !== this.#gen) return;
            await this.#teardown();
            this.#set(gen, state);
        })().catch((e) => this.#crash(gen, e));
        return this.#running;
    }

    /**
     * The app session ended without a sign-out: the loop stops and the
     * requests are aborted, and the chat says it is locked. Nothing is
     * destroyed, and the store and the device's token are kept open, so a
     * sign-out message that follows (the broadcast can arrive after the
     * app's own state) still signs the device out before it is destroyed.
     */
    #expire(): Promise<void> {
        if (QUIET.has(this.#snap.state.phase)) return Promise.resolve();
        const gen = ++this.#gen;
        const prior = this.#running;
        this.#active = false;
        if (this.#rig) {
            this.#rig.gen = gen;
            this.#rig.expired = true;
        }
        this.#running = (async () => {
            await prior.catch(swallow);
            if (gen !== this.#gen) return;
            const rig = this.#rig;
            await rig?.client?.stop().catch(swallow);
            rig?.session.abortAll();
            this.#set(gen, { phase: "expired", notice: "session-expired" });
        })().catch((e) => this.#crash(gen, e));
        return this.#running;
    }

    /** Stops the loop, aborts the requests, closes the store and lets the owner lock go. Idempotent. */
    async #teardown(): Promise<void> {
        this.#remoteSignOut = false;
        const rig = this.#rig;
        this.#rig = null;
        if (!rig) return;
        for (const f of rig.unsub.splice(0)) f();
        await rig.client?.stop().catch(swallow);
        rig.session.abortAll();
        if (rig.owned && rig.owned.status() !== "ended") await rig.owned.close().catch(swallow);
    }

    #watchAuth(): void {
        this.#unwatch ??= this.#d.authSignals.subscribe((signal) => {
            if (signal.state !== "signed-out") return;
            // Only a deliberate sign-out destroys the chat device; anything else (an expiry, a message from an older tab) only locks it.
            if (signal.cause === "user") void this.signOut();
            else void this.#expire();
        });
    }

    // ------------------------------------------------------------ the bring-up

    async #bringUp(gen: number, takeOver: boolean): Promise<void> {
        const d = this.#d;
        const live = () => gen === this.#gen;
        this.#set(gen, { phase: "starting", step: "checking" });

        const support = d.ownership.support();
        const missing: MissingFeature[] = [...d.features(), ...(support.supported ? [] : support.missing)];
        if (missing.length > 0) {
            const notice: Notice = missing.includes("web-locks") ? "no-web-locks" : "unsupported-browser";
            this.#set(gen, { phase: "unsupported", missing, notice });
            return;
        }

        let account;
        try {
            account = await d.bridge.account();
        } catch (error) {
            if (live()) this.#bridgeFailed(gen, bridgeFailure(error));
            return;
        }
        if (!live()) return;
        if (!account.enabled) {
            this.#set(gen, { phase: "chat-off" });
            return;
        }
        if (account.state === "unavailable") return this.#fail(gen, "account-unavailable", false);

        const read = await d.records.read();
        if (!live()) return;
        // Unreadable is not "no device": nothing is signed in on a guess.
        if (!read.ok) return this.#fail(gen, "storage-unavailable");
        // Another account's store is never opened: a device record that is not this account's is refused untouched.
        if (read.value && (account.user_id === null || read.value.userId !== account.user_id)) {
            this.#set(gen, { phase: "other-account", notice: "other-account" });
            return;
        }

        let record = read.value;
        let session: MatrixSessionLike;
        let newDevice = false;
        if (record === null) {
            this.#set(gen, { phase: "starting", step: "signing-in" });
            const first = await this.#firstRun(gen, account.user_id);
            if (first === null) return;
            ({ record, session, newDevice } = first);
        } else {
            session = d.createMatrixSession({ deviceId: record.deviceId });
        }
        const rig: Rig = {
            gen,
            expired: false,
            record,
            storeName: chatStoreName(record.userId, record.deviceId),
            session,
            newDevice,
            owned: null,
            client: null,
            reopenStore: null,
            unsub: [],
            storeFailures: 0,
            bootstrapped: false,
            verifying: false,
            cleaned: false,
        };
        this.#rig = rig;
        this.#set(gen, { phase: "starting", step: "opening" });
        await this.#open(gen, rig, takeOver);
    }

    /**
     * A browser with no chat device: sign in (making the device), then claim
     * the record. Two tabs doing this at once end with one device: the loser
     * signs its own out and takes the winner's. Answers null when it ended
     * the run (the state is set).
     */
    async #firstRun(gen: number, accountUser: string | null): Promise<{ record: DeviceRecord; session: MatrixSessionLike; newDevice: boolean } | null> {
        const d = this.#d;
        const fresh = d.createMatrixSession({ deviceId: null });
        const started = await fresh.start();
        if (!started.ok) {
            await this.#keepLeftovers(fresh, fresh.userId ?? accountUser);
            if (gen === this.#gen) await this.#matrixFailed(gen, started);
            return null;
        }
        const mine: DeviceRecord = { userId: started.value.userId, deviceId: started.value.deviceId };
        // The account the bridge named for this app user is the one the device signed in to.
        const wrongAccount = accountUser !== null && accountUser !== mine.userId;
        const claimed = gen === this.#gen && !wrongAccount ? await d.records.claim(mine) : null;
        if (claimed?.ok && claimed.value.userId === mine.userId && gen === this.#gen) {
            if (claimed.value.deviceId === mine.deviceId) return { record: claimed.value, session: fresh, newDevice: true };
            // Another tab's device stands: this sign-in's device goes again, and the winner's is used.
            await this.#endDevice(fresh, mine);
            return gen === this.#gen ? { record: claimed.value, session: d.createMatrixSession({ deviceId: claimed.value.deviceId }), newDevice: false } : null;
        }
        // Not this run's any more, the account does not match, the record is another account's, or it could not be written: this sign-in's device goes again.
        await this.#endDevice(fresh, mine);
        if (gen !== this.#gen) return null;
        if (claimed?.ok) this.#set(gen, { phase: "other-account", notice: "other-account" });
        else if (claimed) this.#fail(gen, "storage-unavailable");
        else this.#fail(gen, "something-went-wrong");
        return null;
    }

    /** Takes the owner lock, opens the store, and carries on. Called again after a `store-unavailable`. */
    async #open(gen: number, rig: Rig, takeOver: boolean): Promise<void> {
        const d = this.#d;
        const result = await d.ownership.openOwned({
            // The page opens with a null passphrase: the worker makes, reads and deletes the device secret (deviceSecret.ts).
            // Layer 2 agent key-isolation (S6 C.4): refuse agent-namespace recipients at the crypto port as well as in the client filter.
            params: {
                userId: rig.record.userId,
                deviceId: rig.record.deviceId,
                storeName: rig.storeName,
                passphrase: null,
                refuseUsers: { localpartPattern: AGENT_LOCALPART_RE.source },
            },
            newClient: (guard) => d.makeCryptoClient(guard(d.transportFor(rig.session))),
            handOver: (request) => this.#decide(rig, request),
            ...(takeOver ? { takeOver: TAKE_OVER } : {}),
        });
        if (gen !== this.#gen) {
            if (result.status === "opened") await result.store.close().catch(swallow);
            return;
        }
        switch (result.status) {
            case "opened": {
                rig.owned = result.store;
                void result.store.ended.then((end) => this.#ended(rig, end));
                if (result.info.mode !== "full") {
                    // A store the web never opens decrypt-only: not a state to run on.
                    this.#log("unexpected-open-mode", result.info.mode);
                    return this.#abortAndFail("something-went-wrong");
                }
                return this.#afterOpen(gen, rig);
            }
            case "held": {
                if (result.holder === "this-context") return this.#fail(gen, "something-went-wrong");
                const holder = result.holder === "unknown" ? "unknown" : "other-tab";
                return this.#elsewhere(gen, rig, holder, "open-elsewhere");
            }
            case "declined":
                return this.#elsewhere(gen, rig, "other-tab", "declined-elsewhere");
            case "unsupported":
                return void this.#set(gen, { phase: "unsupported", missing: result.missing, notice: result.missing.includes("web-locks") ? "no-web-locks" : "unsupported-browser" });
            case "open-failed":
                return this.#cryptoError(gen, rig, result.error.code, "open");
        }
    }

    #elsewhere(gen: number, rig: Rig, holder: "other-tab" | "unknown" | "nobody", notice: Notice): void {
        // A tab that does not own the store runs nothing: the sign-in object is dropped untouched.
        /* v8 ignore else -- defensive guard; callers pass the active rig */
        if (this.#rig === rig) this.#rig = null;
        rig.session.abortAll();
        this.#set(gen, { phase: "elsewhere", holder, notice });
    }

    async #afterOpen(gen: number, rig: Rig): Promise<void> {
        this.#set(gen, { phase: "starting", step: "setting-up" });
        const started = await rig.session.start();
        if (gen !== this.#gen || this.#rig !== rig) return;
        if (!started.ok) return this.#matrixFailed(gen, started);
        if (started.value.userId !== rig.record.userId || started.value.deviceId !== rig.record.deviceId) {
            return this.#abortAndFail("something-went-wrong", false);
        }
        await this.#identity(gen, rig);
    }

    // ------------------------------------------------------------ first-run set-up and the lock states

    /** The cross-signing state machine (design C.4). */
    async #identity(gen: number, rig: Rig): Promise<void> {
        if (gen !== this.#gen || this.#rig !== rig) return;
        const port = rig.owned!.port;
        let status = await port.crossSigningStatus();
        if (gen !== this.#gen || this.#rig !== rig) return;
        if (!status.ok) return this.#cryptoError(gen, rig, status.error.code, "running");
        let state = status.value;
        if (state.status === "needs-bootstrap" && !rig.bootstrapped) {
            // A new account's first device sets cross-signing up without asking (D-TRUST-RULE); an upload that did not land is sent again.
            rig.bootstrapped = true;
            const boot = await port.bootstrapCrossSigning();
            if (gen !== this.#gen || this.#rig !== rig) return;
            if (boot.ok) state = boot.value;
            else if (boot.error.code === "identity-exists") {
                status = await port.crossSigningStatus();
                if (gen !== this.#gen || this.#rig !== rig) return;
                if (!status.ok) return this.#cryptoError(gen, rig, status.error.code, "running");
                state = status.value;
            } else if (STORE_CODES.has(boot.error.code)) return this.#cryptoError(gen, rig, boot.error.code, "running");
            else this.#log("bootstrap-failed", boot.error.code);
        }
        if (state.status === "needs-bootstrap") {
            // The message and the account are kept; "Try again" runs the set-up once more.
            this.#set(gen, { phase: "locked", reason: "setup-failed", client: rig.client, newDevice: rig.newDevice });
            void this.#cleanup(rig);
            return;
        }
        if (!(await this.#startClient(gen, rig))) return;
        this.#applyIdentity(gen, rig, state);
        void this.#cleanup(rig);
    }

    #applyIdentity(gen: number, rig: Rig, state: CrossSigningState): void {
        const client = rig.client!;
        if (state.status === "ready") {
            this.#set(gen, { phase: "ready", client, newDevice: rig.newDevice });
            return;
        }
        const reason: LockReason = state.status === "verify-this-device" ? "approve-this-browser" : state.status === "waiting-for-secrets" ? "finishing-setup" : "setup-failed";
        this.#set(gen, { phase: "locked", reason, client, newDevice: rig.newDevice });
        if (reason === "approve-this-browser" && !rig.verifying) {
            // Asks the account's other devices once; the flow itself is the verification UI's (C6).
            rig.verifying = true;
            void rig.owned!.port.startVerification(rig.record.userId, null).then((r) => {
                if (!r.ok) this.#log("verification-not-started", r.error.code);
            });
        }
    }

    async #startClient(gen: number, rig: Rig): Promise<boolean> {
        if (!rig.client) {
            const handle = this.#d.createClient({ session: rig.session, crypto: rig.owned!.port, userId: rig.record.userId });
            rig.client = handle.client;
            rig.reopenStore = handle.reopenStore;
            rig.unsub.push(handle.client.subscribe((event) => this.#onClientEvent(gen, rig, event)));
        }
        const started = await rig.client.start();
        if (gen !== this.#gen || this.#rig !== rig) return false;
        if (started.ok || started.code === "already-running") {
            this.#resets = 0;
            rig.storeFailures = 0;
            return true;
        }
        if (started.code === "client-store") this.#fail(gen, "storage-unavailable");
        else if (started.code !== "cancelled") this.#fail(gen, "something-went-wrong");
        return false;
    }

    #onClientEvent(gen: number, rig: Rig, event: ChatEvent): void {
        if (this.#rig !== rig || gen !== this.#gen) return;
        if (event.type === "session") this.#enqueueSignal(gen, rig, event.signal);
        // The identity changes state as syncs and verifications land: locked becomes ready without a restart.
        if (event.type === "crypto-events") {
            for (const e of event.events) if (e.type === "own-cross-signing") this.#applyIdentity(gen, rig, e.state);
        }
    }

    #enqueueSignal(gen: number, rig: Rig, signal: SessionSignal): void {
        const prior = this.#running;
        this.#running = (async () => {
            await prior.catch(swallow);
            if (gen !== this.#gen || this.#rig !== rig) return;
            await this.#onSignal(gen, rig, signal);
        })();
    }

    // ------------------------------------------------------------ signals from the loop

    async #onSignal(gen: number, rig: Rig, signal: SessionSignal): Promise<void> {
        let runGen = gen;
        try {
            switch (signal.kind) {
                case "session-ended":
                    return await this.#deviceEnded(rig, signal.code);
                case "sign-in-needed": {
                    if (++this.#reconnects > MAX_RECONNECTS) return await this.#abortAndFail("cannot-reach");
                    // The sign-in object and the crypto's transport are bound together: a new sign-in is a new bring-up (the unsent text in memory is lost).
                    runGen = ++this.#gen;
                    this.#active = true;
                    this.#set(runGen, { phase: "starting", step: "checking" });
                    await this.#teardown();
                    if (runGen !== this.#gen) return;
                    return await this.#bringUp(runGen, false);
                }
                case "crypto-unavailable":
                    return await this.#cryptoError(gen, rig, signal.code, "running");
                case "client-store-unavailable": {
                    if (signal.code === "deleted") {
                        runGen = ++this.#gen;
                        this.#active = false;
                        this.#publish({ state: { phase: "signing-out" } });
                        return await this.#signOutRun(runGen);
                    }
                    if (signal.code === "closed" && this.#active && rig.reopenStore && rig.client && (await rig.reopenStore())) {
                        if (gen === this.#gen && this.#rig === rig) await rig.client.start();
                        return;
                    }
                    if (gen !== this.#gen || this.#rig !== rig) return;
                    return await this.#abortAndFail("storage-unavailable");
                }
                case "sync-stopped":
                    this.#log("sync-stopped", signal.reason);
                    return await this.#abortAndFail("something-went-wrong", false);
            }
        } catch (e) {
            await this.#crash(runGen, e);
        }
    }

    // ------------------------------------------------------------ the store errors (design C.5)

    async #cryptoError(gen: number, rig: Rig, code: string, from: "open" | "running"): Promise<void> {
        this.#log("store-error", code);
        /* v8 ignore next -- defensive guard; callers check gen */
        if (gen !== this.#gen) return;
        switch (code) {
            case "wrong-passphrase":
                // A client bug, never a state of the store: nothing is destroyed.
                return this.#abortAndFail("cannot-open");
            case "store-incomplete":
                return this.#reset(rig, "reset-incomplete");
            case "store-deleted":
                return this.#reset(rig, "data-cleared");
            case "store-unavailable":
            case "module-stopped": {
                if (++rig.storeFailures >= STORE_ATTEMPTS) {
                    return this.#abortAndFail(code === "module-stopped" ? "stopped" : "storage-unavailable");
                }
                // Recoverable, deleting nothing: close and open again (the lock was let go), or the open store's own recreate.
                if (from === "open" || !rig.owned) return this.#open(gen, rig, false);
                const again = await rig.owned.recreate();
                if (gen !== this.#gen || this.#rig !== rig) return;
                if (!again.ok) return this.#cryptoError(gen, rig, again.error.code, "running");
                if (rig.client) {
                    await this.#startClient(gen, rig);
                    return;
                }
                return this.#identity(gen, rig);
            }
            case "store-in-use":
                // A stuck tab still has the store's worker: nobody owns it now. Say so, and offer to try again.
                return this.#elsewhere(gen, rig, "unknown", "open-elsewhere-stuck");
            case "not-open":
                // A hand-over in progress, or the hold ended: the end is handled where it settles.
                if (rig.owned && rig.owned.status() !== "owned") return;
                return this.#abortAndFail("something-went-wrong");
            default:
                return this.#abortAndFail("something-went-wrong");
        }
    }

    /**
     * `store-incomplete` and `store-deleted`: what is left of the store is
     * destroyed, the old device is signed out where it can be, and the chat
     * starts again as a new device. The person is told. Once per start: a
     * second reset in a row is a fault, not a state.
     */
    async #reset(rig: Rig, notice: Notice): Promise<void> {
        const d = this.#d;
        const nextGen = ++this.#gen;
        this.#set(nextGen, { phase: "starting", step: "resetting" });
        this.#remoteSignOut = false;
        this.#rig = null;
        for (const f of rig.unsub.splice(0)) f();
        try {
            await rig.client?.stop().catch(swallow);
            rig.session.abortAll();
            if (nextGen !== this.#gen) return;
            const gone = await this.#destroyStore(rig.storeName, rig.owned);
            if (nextGen !== this.#gen) return;
            if (!gone) return this.#fail(nextGen, "something-went-wrong");
            await this.#endDevice(rig.session, rig.record);
            await d.destroyClientStore(rig.record.userId).catch(swallow);
            await d.records.clear();
            if (nextGen !== this.#gen) return;
            if (++this.#resets > 1) return this.#fail(nextGen, notice === "data-cleared" ? "data-cleared" : "something-went-wrong", false);
            this.#publish({ notice });
            await this.#bringUp(nextGen, false);
        } catch (e) {
            await this.#crash(nextGen, e);
        }
    }

    /** The server ended this device (`session-ended`): its data here is destroyed and the person is told. */
    async #deviceEnded(rig: Rig, code: "logged-out" | "session-mismatch"): Promise<void> {
        const nextGen = ++this.#gen;
        this.#active = false;
        this.#remoteSignOut = false;
        this.#rig = null;
        for (const f of rig.unsub.splice(0)) f();
        try {
            await rig.client?.stop().catch(swallow);
            // The id of a device a sign-in left behind goes to the pending list; this device's own is already gone.
            await this.#keepLeftovers(rig.session, rig.record.userId);
            if (nextGen !== this.#gen) return;
            const gone = await this.#destroyStore(rig.storeName, rig.owned);
            if (nextGen !== this.#gen) return;
            if (!gone) return this.#fail(nextGen, "something-went-wrong");
            await this.#d.destroyClientStore(rig.record.userId).catch(swallow);
            await this.#d.records.clear();
            if (code === "logged-out") this.#set(nextGen, { phase: "ended", notice: "device-removed" });
            else this.#fail(nextGen, "something-went-wrong", false);
        } catch (e) {
            await this.#crash(nextGen, e);
        }
    }

    // ------------------------------------------------------------ the owner lock's ends and hand-overs

    /** Another tab asks for the store. A sign-out there is a sign-out here too. */
    #decide(rig: Rig, request: HandOverRequest): boolean {
        if (this.#rig === rig) this.#remoteSignOut = request.reason === "sign-out";
        return true;
    }

    async #ended(rig: Rig, end: OwnershipEnd): Promise<void> {
        if (this.#rig !== rig || rig.gen !== this.#gen) return;
        const remoteSignOut = this.#remoteSignOut;
        this.#remoteSignOut = false;
        // Our own close and destroy, and a page that is going away, need nothing.
        if (end === "closed" || end === "destroyed" || end === "context-ending") return;
        const wasExpired = rig.expired || this.#snap.state.phase === "expired";
        const gen = ++this.#gen;
        this.#active = false;
        this.#rig = null;
        for (const f of rig.unsub.splice(0)) f();
        if (end === "handed-over" && remoteSignOut) this.#publish({ state: { phase: "signing-out" } });
        const run = (async () => {
            await rig.client?.stop().catch(swallow);
            rig.session.abortAll();
            if (gen !== this.#gen) return;
            if (end === "handed-over" && remoteSignOut) {
                // The tab that signs out takes the store and deletes it; the device's own sign-out needs this tab's token.
                await this.#endDevice(rig.session, rig.record);
                await (rig.client ? rig.client.destroy() : this.#d.destroyClientStore(rig.record.userId)).catch(swallow);
                if (gen === this.#gen) this.#publish({ state: { phase: "signed-out" }, notice: null, cleanup: "none" });
                return;
            }
            if (wasExpired) {
                /* v8 ignore next -- covers lock loss before queued #expire() publishes */
                if (this.#snap.state.phase !== "expired") this.#set(gen, { phase: "expired", notice: "session-expired" });
                return;
            }
            if (end === "failed") return this.#fail(gen, "something-went-wrong");
            const holder = end === "handed-over" ? "other-tab" : end === "hand-over-failed" ? "nobody" : "unknown";
            this.#set(gen, { phase: "elsewhere", holder, notice: end === "hand-over-failed" ? "closed-here" : "open-elsewhere" });
        })().catch((e) => this.#crash(gen, e));
        this.#running = run;
        await run;
    }

    // ------------------------------------------------------------ sign-out

    /**
     * Signs out of chat: Matrix `/logout` with this device's own token, then
     * the store is destroyed (its secret with it), then the rest of what
     * this browser remembers. A failed `/logout` still destroys; the device
     * it could not remove is written down to be removed later. A tab that
     * does not own the store takes it ("Use here", reason sign-out) and
     * destroys it; the owner, if there is one, signs its device out.
     */
    signOut(): Promise<void> {
        if (this.#snap.state.phase === "signing-out") return this.#running;
        const gen = ++this.#gen;
        const prior = this.#running;
        this.#active = false;
        this.#publish({ state: { phase: "signing-out" } });
        this.#running = (async () => {
            await prior.catch(swallow);
            /* v8 ignore next -- defensive guard; no active transition preempts signing-out */
            if (gen !== this.#gen) return;
            await this.#signOutRun(gen);
        })().catch((e) => this.#crash(gen, e));
        return this.#running;
    }

    async #signOutRun(gen: number): Promise<void> {
        const d = this.#d;
        const rig = this.#rig;
        this.#rig = null;
        let record = rig?.record ?? null;
        if (!record) {
            const read = await d.records.read();
            if (!read.ok) return this.#fail(gen, "sign-out-incomplete");
            record = read.value;
        }
        if (rig) {
            for (const f of rig.unsub.splice(0)) f();
            await rig.client?.stop().catch(swallow);
            rig.session.abortAll();
        }
        if (record) {
            if (rig?.owned) await this.#endDevice(rig.session, record);
            // No token here (another tab owns it, or none is open): the device is removed later through the backend.
            else await d.records.addPending(record.userId, [record.deviceId]);
            const gone = await this.#destroyStore(chatStoreName(record.userId, record.deviceId), rig?.owned ?? null);
            if (!gone) {
                // Nothing is forgotten: the record stays, so the next try knows what to destroy.
                if (rig) rig.session.abortAll();
                return this.#fail(gen, "sign-out-incomplete");
            }
            await (rig?.client ? rig.client.destroy() : d.destroyClientStore(record.userId)).catch(swallow);
            await d.records.clear();
        }
        if (gen === this.#gen) this.#publish({ state: { phase: "signed-out" }, notice: null, cleanup: "none" });
    }

    /** Destroys a store: through the open one this tab owns, else by taking it ("Use here", reason sign-out). */
    async #destroyStore(storeName: string, owned: OwnedStore | null): Promise<boolean> {
        if (owned && owned.status() !== "ended") {
            const r = await owned.destroy().catch(orNull);
            if (r?.ok) return true;
            // Not destroyed: this tab's hold must go before the lock can be taken for the delete below.
            if (owned.status() !== "ended") await owned.close().catch(swallow);
        }
        const d = this.#d;
        const result = await d.ownership
            .takeOverAndDestroy(storeName, { newClient: (guard) => d.makeCryptoClient(guard(INERT_TRANSPORT)), takeOver: TAKE_OVER })
            .catch(orNull);
        return result?.status === "destroyed";
    }

    /**
     * Another account's chat data, left on this browser by an expiry: destroys
     * it (its store, its secret, its client store), writes its device down
     * for removal, and starts this account's chat.
     */
    removeOtherAccountData(): Promise<void> {
        if (this.#snap.state.phase === "signing-out") return this.#running;
        this.#prepareStart();
        const gen = ++this.#gen;
        const prior = this.#running;
        this.#active = true;
        this.#set(gen, { phase: "starting", step: "resetting" });
        this.#running = (async () => {
            await prior.catch(swallow);
            if (gen !== this.#gen) return;
            await this.#teardown();
            const d = this.#d;
            const read = await d.records.read();
            if (gen !== this.#gen) return;
            if (read.ok && read.value) {
                const old = read.value;
                const gone = await this.#destroyStore(chatStoreName(old.userId, old.deviceId), null);
                if (gen !== this.#gen) return;
                if (!gone) return this.#fail(gen, "something-went-wrong");
                await d.destroyClientStore(old.userId).catch(swallow);
                await d.records.addPending(old.userId, [old.deviceId]);
                await d.records.clear();
                if (gen !== this.#gen) return;
            }
            await this.#bringUp(gen, false);
        })().catch((e) => this.#crash(gen, e));
        return this.#running;
    }

    // ------------------------------------------------------------ devices and clean-up

    /** Signs this device out of the homeserver with its own token; whatever it cannot remove is written down for the backend to remove. */
    async #endDevice(session: MatrixSessionLike, record: DeviceRecord): Promise<void> {
        const left: string[] = [];
        const started = await session.start().catch(orNull);
        if (started?.ok) {
            const out = await session.logout().catch(orNull);
            if (out === null) left.push(record.deviceId);
            else if (!out.ok) left.push(...("deviceIds" in out ? out.deviceIds : [record.deviceId]));
        } else left.push(record.deviceId);
        const more = await session.leftovers().catch(orNull);
        if (more?.ok) left.push(...more.value);
        if (left.length > 0) await this.#d.records.addPending(record.userId, [...new Set(left)]);
    }

    async #keepLeftovers(session: MatrixSessionLike, userId: string | null): Promise<void> {
        const left = await session.leftovers().catch(orNull);
        if (userId !== null && left?.ok && left.value.length > 0) await this.#d.records.addPending(userId, [...left.value]);
    }

    async #cleanup(rig: Rig): Promise<void> {
        if (rig.cleaned) return;
        rig.cleaned = true;
        const cleanup = await removeLeftovers({ bridge: this.#d.bridge, records: this.#d.records, userId: rig.record.userId, ownDeviceId: rig.record.deviceId });
        if (this.#rig === rig) this.#publish({ cleanup });
    }

    // ------------------------------------------------------------ failures of the bridge and of Matrix

    #bridgeFailed(gen: number, failure: ReturnType<typeof bridgeFailure>): void {
        if (failure === "app-session-ended") this.#set(gen, { phase: "expired", notice: "session-expired" });
        else if (failure === "account-unavailable") this.#fail(gen, "account-unavailable", false);
        else this.#fail(gen, failure === "refused" ? "something-went-wrong" : "cannot-reach");
    }

    async #matrixFailed(gen: number, failure: Parameters<typeof matrixOutcome>[0]): Promise<void> {
        const outcome = matrixOutcome(failure);
        this.#log("matrix-failed", failure.code);
        if (outcome === "app-session-ended") {
            await this.#teardown();
            this.#set(gen, { phase: "expired", notice: "session-expired" });
        } else if (outcome === "account-unavailable") {
            await this.#teardown();
            this.#fail(gen, "account-unavailable", false);
        } else if (outcome === "device-ended") {
            const rig = this.#rig;
            if (rig) await this.#deviceEnded(rig, "logged-out");
            else this.#set(gen, { phase: "ended", notice: "device-removed" });
        } else {
            await this.#teardown();
            this.#fail(gen, outcome === "retry" ? "cannot-reach" : "something-went-wrong", outcome === "retry");
        }
    }
}

const STORE_CODES = new Set(["wrong-passphrase", "store-incomplete", "store-deleted", "store-unavailable", "module-stopped"]);
