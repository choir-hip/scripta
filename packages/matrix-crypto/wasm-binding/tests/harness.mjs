// A client that drives one machine of the built binding against the
// in-memory homeserver (test-support/homeserver.mjs, shared with
// packages/chat-crypto's tests). Plain ES module with no Node imports: the
// Node suite (binding.test.mjs) and the browser page (browser.html) both use
// it; the page is served the shared module under /test-support/.
import { AuthRequired, Homeserver, newHomeserverState } from "../../test-support/homeserver.mjs";

export { Homeserver, newHomeserverState };

/** One machine of the binding, driven against the homeserver. */
export class Client {
    constructor(binding, homeserver, user, device, machine) {
        this.b = binding;
        this.hs = homeserver;
        this.user = user;
        this.device = device;
        this.m = machine;
    }

    /** Opens a machine: in memory, or on an IndexedDB store with a passphrase. */
    static async open(binding, homeserver, user, device, store = {}) {
        const { OlmMachine, UserId, DeviceId } = binding;
        const machine = await OlmMachine.initialize(new UserId(user), new DeviceId(device), store.name, store.passphrase);
        return new Client(binding, homeserver, user, device, machine);
    }

    userId(user = this.user) {
        return new this.b.UserId(user);
    }

    /** Sends one request to the homeserver and hands the machine the answer. */
    async send(request) {
        const response = this.hs.handle(this.b.RequestType, this.user, this.device, request);
        if (request.id) await this.m.markRequestAsSent(request.id, request.type, JSON.stringify(response));
        return response;
    }

    /** Sends every outgoing request until there are none (bounded). */
    async pump() {
        for (let i = 0; i < 20; i++) {
            const requests = await this.m.outgoingRequests();
            if (!requests.length) return;
            for (const r of requests) await this.send(r);
        }
        throw new Error("outgoing requests did not settle");
    }

    /** Sets up cross-signing (our identity verified: we hold its keys) and signs this device. */
    async crossSign() {
        const { RequestType } = this.b;
        const b = await this.m.bootstrapCrossSigning(true);
        if (b.uploadKeysRequest) await this.send(b.uploadKeysRequest);
        const body = JSON.parse(b.uploadSigningKeysRequest.body);
        try {
            this.hs.answer("signing-keys-upload", this.user, this.device, body);
        } catch (e) {
            // Replacing an identity (a reset): the app's backend approves the session, then the upload is sent with it.
            if (!(e instanceof AuthRequired) || !this.hs.approveReset(this.user, e.body.session)) throw e;
            this.hs.answer("signing-keys-upload", this.user, this.device, { ...body, auth: { session: e.body.session } });
        }
        this.hs.handle(RequestType, this.user, this.device, b.uploadSignaturesRequest);
    }

    /** One sync: the device's to-device events, key counts and unused fallback types. */
    async sync(changed = []) {
        const { DeviceLists } = this.b;
        const events = this.hs.takeInbox(this.user, this.device);
        const counts = new Map(Object.entries(this.hs.counts(this.user, this.device)));
        const unused = new Set(this.hs.unusedFallbacks(this.user, this.device));
        const lists = new DeviceLists(changed.map((u) => this.userId(u)), []);
        return this.m.receiveSyncChanges(JSON.stringify(events), lists, counts, unused);
    }

    /** `getMissingSessions` until it returns nothing (open item 21); the rounds it took. */
    async claimSessions(users) {
        let rounds = 0;
        for (;;) {
            const request = await this.m.getMissingSessions(users.map((u) => this.userId(u)));
            if (!request) return rounds;
            rounds += 1;
            if (rounds > 5) throw new Error("getMissingSessions did not settle");
            await this.send(request);
        }
    }

    /** Claims, shares the room key under the hybrid room algorithm and sends the share. */
    async share(roomId, users, settings = this.hybridSettings()) {
        const rounds = await this.claimSessions(users);
        const requests = await this.m.shareRoomKey(new this.b.RoomId(roomId), users.map((u) => this.userId(u)), settings);
        for (const r of requests) await this.send(r);
        return { rounds, requests: requests.length };
    }

    hybridSettings() {
        const settings = new this.b.EncryptionSettings();
        settings.algorithm = this.b.hybridEncryptionAlgorithm();
        return settings;
    }

    /** A room event as a sync would carry it, encrypted with the checked call. */
    async encrypt(roomId, body, eventId) {
        const content = await this.b.encryptRoomEventChecked(this.m, roomId, "m.room.message", JSON.stringify({ msgtype: "m.text", body }));
        return { type: "m.room.encrypted", event_id: eventId, sender: this.user, origin_server_ts: 1_800_000_000_000, room_id: roomId, content: JSON.parse(content) };
    }

    /**
     * Decrypts a room event with the checked call, which also reports the
     * algorithm (always the hybrid room algorithm, or it rejects); resolves
     * to the plaintext body and sender device.
     */
    async decrypt(roomId, event) {
        const { DecryptionSettings, TrustRequirement } = this.b;
        const r = await this.b.decryptRoomEventChecked(this.m, JSON.stringify(event), roomId, new DecryptionSettings(TrustRequirement.Untrusted));
        if (r.algorithm !== this.b.hybridRoomAlgorithm()) throw new Error(`decrypted under ${r.algorithm}`);
        return { body: JSON.parse(r.decrypted.event).content.body, senderDevice: r.decrypted.senderDevice?.toString() };
    }
}

/**
 * Two machines that can talk: keys and hybrid prekeys uploaded, cross-signing
 * set up and each device signed by its owner, and each machine knowing the
 * other's identity and device from a key query (the trust rule: our identity
 * verified, the other's pinned at first sight, devices signed by their owners).
 */
export async function pair(binding, homeserver, a, b, stores = {}) {
    const A = await Client.open(binding, homeserver, a.user, a.device, stores.a);
    const B = await Client.open(binding, homeserver, b.user, b.device, stores.b);
    for (const c of [A, B]) await c.pump();
    for (const c of [A, B]) await c.crossSign();
    for (const c of [A, B]) {
        await c.m.updateTrackedUsers([c.userId(a.user), c.userId(b.user)]);
        await c.pump();
    }
    return { A, B };
}

/** The keys of a plain object, sorted (for shape checks). */
export const keysOf = (o) => Object.keys(o).sort();
