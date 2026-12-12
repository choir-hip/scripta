// The network for the tests: the shared in-memory homeserver
// (packages/matrix-crypto/test-support/homeserver.mjs) behind one
// `CryptoTransport` per device, with faults that can be injected, and the
// sync each device would receive.

import type { SyncInput } from "../../src/port.ts";
import type { CryptoTransport, OutgoingRequest, TransportResponse } from "../../src/transport.ts";

interface HomeserverLike {
    state: { claims: string[]; master: Record<string, unknown>; devices: Record<string, Record<string, unknown>> };
    answer(kind: string, user: string, device: string, body: unknown, eventType?: string): Record<string, unknown>;
    changedSince(user: string, device: string): string[];
    counts(user: string, device: string): Record<string, number>;
    unusedFallbacks(user: string, device: string): string[];
    takeInbox(user: string, device: string): Record<string, unknown>[];
    deliver(user: string, device: string, event: Record<string, unknown>): void;
    requireAuthForReset(): void;
    approveReset(user: string, session: string): boolean;
    finishReset(user: string, session: string): void;
}

/** The homeserver's 401 (AuthRequired in homeserver.mjs). */
interface AuthRequired {
    readonly status: 401;
    readonly body: { readonly session: string };
}

const isAuthRequired = (e: unknown): e is AuthRequired => typeof e === "object" && e !== null && (e as { status?: unknown }).status === 401;

// A dynamic specifier: the shared module is plain JavaScript without declarations.
const shared = "../../../matrix-crypto/test-support/homeserver.mjs";
const hsModule = (await import(new URL(shared, import.meta.url).href)) as { Homeserver: new () => HomeserverLike };

export interface Fault {
    /** Which requests fail. */
    readonly match: (r: OutgoingRequest, user: string, device: string) => boolean;
    /** How many more times. */
    times: number;
    readonly retryable: boolean;
    /** Delivered to the server first, and the answer lost (the client sees a failure). */
    readonly afterDelivery?: boolean;
}

export interface Sent {
    readonly user: string;
    readonly device: string;
    readonly request: OutgoingRequest;
    readonly ok: boolean;
}

class ResetRefused extends Error {}

export class Net {
    readonly hs: HomeserverLike = new hsModule.Homeserver();
    readonly faults: Fault[] = [];
    readonly sent: Sent[] = [];
    private readonly tokens = new Map<string, number>();
    /** Optional hook run before each request is answered (to hold a request in flight). */
    gate: ((r: OutgoingRequest, user: string, device: string) => Promise<void>) | null = null;
    /** The app's backend approving an identity reset's session (POST /matrix/identity-reset); a test can refuse. */
    resetBackend: (user: string, session: string) => boolean = (user, session) => this.hs.approveReset(user, session);
    /** The session the transport retries with (a test can give a wrong one). */
    resetSession: (session: string) => string = (session) => session;
    /** The app's backend told a reset finished (POST /matrix/identity-reset/finish); a test can make it fail. */
    resetFinish: (user: string, session: string) => void = (user, session) => this.hs.finishReset(user, session);
    /** Finish calls that failed (recorded by the transport, not reported). */
    finishFailures = 0;
    /** Every identity upload body the transport tried, in order. */
    readonly identityUploads: Record<string, unknown>[] = [];

    fail(fault: Fault): void {
        this.faults.push(fault);
    }

    transport(user: string, device: string): CryptoTransport {
        return {
            send: async (r: OutgoingRequest): Promise<TransportResponse> => {
                if (this.gate) await this.gate(r, user, device);
                const fault = this.faults.find((f) => f.times > 0 && f.match(r, user, device));
                if (fault) {
                    fault.times -= 1;
                    if (fault.afterDelivery) {
                        // Delivered as the transport would have (a reset's interactive auth included); only the answer is lost.
                        if (r.kind === "signing-keys-upload") this.identityUpload(r, user, device);
                        else this.answer(r, user, device);
                    }
                    this.sent.push({ user, device, request: r, ok: false });
                    return { ok: false, retryable: fault.retryable, message: "injected transport failure" };
                }
                let body: Record<string, unknown>;
                try {
                    body = r.kind === "signing-keys-upload" ? this.identityUpload(r, user, device) : this.answer(r, user, device);
                } catch (e) {
                    if (!(e instanceof ResetRefused) && !isAuthRequired(e)) throw e;
                    this.sent.push({ user, device, request: r, ok: false });
                    return { ok: false, retryable: false, message: e instanceof ResetRefused ? e.message : "the homeserver asked for interactive auth" };
                }
                this.sent.push({ user, device, request: r, ok: true });
                return { ok: true, body: JSON.stringify(body) };
            },
        };
    }

    private answer(r: OutgoingRequest, user: string, device: string): Record<string, unknown> {
        const eventType = r.kind === "to-device" || r.kind === "room-message" ? r.eventType : undefined;
        return this.hs.answer(r.kind, user, device, JSON.parse(r.body), eventType);
    }

    /**
     * The identity upload, as the app's transport must send it (README,
     * "Identity reset"): as it is; for a reset, on the homeserver's 401 the
     * app's backend approves the session, the upload goes again with
     * `auth: { session }`, and the backend is told it finished. That last
     * step is best effort: once the upload is accepted the reset happened,
     * so a failure to tell the backend is recorded, never reported.
     */
    private identityUpload(r: Extract<OutgoingRequest, { kind: "signing-keys-upload" }>, user: string, device: string): Record<string, unknown> {
        const body = JSON.parse(r.body) as Record<string, unknown>;
        this.identityUploads.push(body);
        try {
            return this.hs.answer(r.kind, user, device, body);
        } catch (e) {
            if (!isAuthRequired(e) || r.interactiveAuth !== "identity-reset") throw e;
            const session = e.body.session;
            if (!this.resetBackend(user, session)) throw new ResetRefused("the app's backend refused the identity reset");
            const answer = this.hs.answer(r.kind, user, device, { ...body, auth: { session: this.resetSession(session) } });
            try {
                this.resetFinish(user, session);
            } catch {
                this.finishFailures += 1;
            }
            return answer;
        }
    }

    /** The next sync of a device (its to-device events, changed users, counts), from its last position. */
    sync(user: string, device: string): SyncInput {
        const key = `${user}|${device}`;
        const n = this.tokens.get(key) ?? 0;
        this.tokens.set(key, n + 1);
        return {
            since: n === 0 ? null : `s${n}`,
            nextBatch: `s${n + 1}`,
            toDevice: this.hs.takeInbox(user, device) as unknown as SyncInput["toDevice"],
            deviceLists: { changed: this.hs.changedSince(user, device), left: [] },
            oneTimeKeyCounts: this.hs.counts(user, device),
            unusedFallbackKeyTypes: this.hs.unusedFallbacks(user, device),
        };
    }

    sentBy(user: string, device: string, kind?: OutgoingRequest["kind"]): Sent[] {
        return this.sent.filter((s) => s.user === user && s.device === device && (!kind || s.request.kind === kind));
    }
}

/** A room event as the server would deliver it, from encrypted content. */
export function roomEvent(roomId: string, sender: string, eventId: string, content: Record<string, unknown>): Record<string, unknown> {
    return { type: "m.room.encrypted", event_id: eventId, sender, origin_server_ts: Date.now(), room_id: roomId, content };
}
