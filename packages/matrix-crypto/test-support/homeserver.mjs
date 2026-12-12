// A homeserver in memory, just enough of one for machines of the built
// binding to set up hybrid sessions, cross-sign, verify each other and talk
// in a room. Shared test support: the binding's own tests
// (wasm-binding/tests/, through harness.mjs) and packages/chat-crypto's
// tests both drive it, in Node and in the browser, so it is a plain ES
// module with no Node imports. The wire shapes are the client-server API's
// (as in infra/matrix-local/proof.mjs): /keys/upload, /keys/query,
// /keys/claim, /sendToDevice, the signature and signing-key uploads, a room
// message's event id, and a sync's to-device events, changed device lists,
// key counts and unused fallback key types.

/** The homeserver's whole state, as plain JSON (so a page can keep it across a reload). */
export function newHomeserverState() {
    return {
        devices: {}, // user -> device -> signed device keys
        oneTimeKeys: {}, // user -> device -> key id -> key
        fallbackKeys: {}, // user -> device -> algorithm -> { id, key, used }
        master: {},
        selfSigning: {},
        userSigning: {},
        inbox: {}, // user -> device -> [to-device event]
        claims: [], // "<claimer> <algorithm> one-time|fallback", in order
        keyChanges: [], // users whose keys changed, in order (a sync's device_lists.changed)
        seenChanges: {}, // user -> device -> how many of keyChanges its syncs have reported
        events: 0, // room messages sent, for their event ids
        // Interactive auth for an upload that replaces an identity, as on a real homeserver (the default):
        // { sessions: id -> { user, approved, used }, next, resets: user -> n, log: [..] }, or null once
        // allowReplacingWithoutAuth() opted out.
        auth: { sessions: {}, next: 0, resets: {}, log: [] },
    };
}

/** The most identity resets the app's backend approves per user (docs/matrix-identity.md: 3 a day). */
export const RESETS_ALLOWED = 3;

/** The homeserver's 401 asking for interactive auth: `body` carries the `session`. */
export class AuthRequired extends Error {
    constructor(session) {
        super("interactive auth required");
        this.status = 401;
        this.body = { session, flows: [{ stages: ["org.example.app_approval"] }], params: {} };
    }
}

const at = (object, ...keys) => keys.reduce((o, k) => (o[k] ??= {}), object);

function mergeSignatures(object, signatures) {
    for (const [user, sigs] of Object.entries(signatures ?? {})) Object.assign(at(object, "signatures", user), sigs);
}

export class Homeserver {
    constructor(state = newHomeserverState()) {
        this.state = state;
    }

    /** The answer to one of a machine's outgoing requests (the binding's request objects), as the server would give it. */
    handle(RequestType, user, device, request) {
        const kinds = {
            [RequestType.KeysUpload]: "keys-upload",
            [RequestType.KeysQuery]: "keys-query",
            [RequestType.KeysClaim]: "keys-claim",
            [RequestType.ToDevice]: "to-device",
            [RequestType.SignatureUpload]: "signature-upload",
            [RequestType.RoomMessage]: "room-message",
            [RequestType.KeysBackup]: "keys-backup",
        };
        const kind = kinds[request.type];
        if (!kind) throw new Error(`the fake homeserver has no answer for request type ${request.type}`);
        return this.answer(kind, user, device, JSON.parse(request.body), request.event_type);
    }

    /**
     * The answer to a request by its kind ("keys-upload", "keys-query",
     * "keys-claim", "to-device", "signature-upload", "signing-keys-upload",
     * "room-message", "keys-backup") and its parsed body, from `user`'s
     * `device`; `eventType` for a to-device send.
     */
    answer(kind, user, device, body, eventType) {
        const s = this.state;
        switch (kind) {
            case "keys-upload": {
                if (body.device_keys) {
                    at(s.devices, user)[device] = body.device_keys;
                    this.changed(user);
                }
                Object.assign(at(s.oneTimeKeys, user, device), body.one_time_keys ?? {});
                for (const [id, key] of Object.entries(body.fallback_keys ?? {})) {
                    at(s.fallbackKeys, user, device)[id.split(":")[0]] = { id, key, used: false };
                }
                return { one_time_key_counts: this.counts(user, device) };
            }
            case "keys-query": {
                const answer = { device_keys: {}, master_keys: {}, self_signing_keys: {}, user_signing_keys: {}, failures: {} };
                for (const u of Object.keys(body.device_keys)) {
                    answer.device_keys[u] = s.devices[u] ?? {};
                    if (s.master[u]) answer.master_keys[u] = s.master[u];
                    if (s.selfSigning[u]) answer.self_signing_keys[u] = s.selfSigning[u];
                    if (u === user && s.userSigning[u]) answer.user_signing_keys[u] = s.userSigning[u];
                }
                return answer;
            }
            case "keys-claim": {
                const answer = { one_time_keys: {}, failures: {} };
                for (const [u, devices] of Object.entries(body.one_time_keys)) {
                    for (const [d, algorithm] of Object.entries(devices)) {
                        const pool = s.oneTimeKeys[u]?.[d] ?? {};
                        const id = Object.keys(pool).find((k) => k.startsWith(`${algorithm}:`));
                        if (id) {
                            at(answer.one_time_keys, u, d)[id] = pool[id];
                            delete pool[id];
                            s.claims.push(`${user} ${algorithm} one-time`);
                            continue;
                        }
                        const fallback = s.fallbackKeys[u]?.[d]?.[algorithm];
                        if (fallback) {
                            at(answer.one_time_keys, u, d)[fallback.id] = fallback.key;
                            fallback.used = true;
                            s.claims.push(`${user} ${algorithm} fallback`);
                        }
                    }
                }
                return answer;
            }
            case "to-device": {
                for (const [u, devices] of Object.entries(body.messages)) {
                    for (const [d, content] of Object.entries(devices)) {
                        const targets = d === "*" ? Object.keys(s.devices[u] ?? {}) : [d];
                        for (const t of targets) {
                            (at(s.inbox, u)[t] ??= []).push({ sender: user, type: eventType, content });
                        }
                    }
                }
                return {};
            }
            case "signature-upload": {
                for (const [u, objects] of Object.entries(body)) {
                    for (const [keyId, object] of Object.entries(objects)) {
                        if (s.devices[u]?.[keyId]) mergeSignatures(s.devices[u][keyId], object.signatures);
                        else if (s.master[u]) mergeSignatures(s.master[u], object.signatures);
                        this.changed(u);
                    }
                }
                return { failures: {} };
            }
            case "signing-keys-upload": {
                // Replacing an identity needs interactive auth (unless opted out): a session the app's
                // backend approved for this user, used once. The same keys again are taken as no replacement:
                // an assumption about real homeservers, not verified against one.
                const auth = s.auth;
                const replacing = s.master[user] !== undefined && JSON.stringify(s.master[user].keys) !== JSON.stringify(body.master_key?.keys);
                if (auth && replacing) {
                    const id = body.auth?.session;
                    const known = typeof id === "string" ? auth.sessions[id] : undefined;
                    if (!known || known.user !== user || !known.approved || known.used) {
                        const session = `uia${auth.next++}`;
                        auth.sessions[session] = { user, approved: false, used: false };
                        auth.log.push(`401 ${session}${id === undefined ? "" : ` (offered ${id})`}`);
                        throw new AuthRequired(session);
                    }
                    known.used = true;
                    auth.log.push(`accepted ${id}`);
                }
                // A new identity replaces the old one (an identity reset).
                s.master[user] = body.master_key;
                s.selfSigning[user] = body.self_signing_key;
                s.userSigning[user] = body.user_signing_key;
                this.changed(user);
                return {};
            }
            case "room-message":
                s.events += 1;
                return { event_id: `$event${s.events}` };
            case "keys-backup":
                return {};
        }
        throw new Error(`the fake homeserver has no answer for request kind ${kind}`);
    }

    /** Opt-out, for a test that needs it: from now on an upload replacing an identity goes through without interactive auth. */
    allowReplacingWithoutAuth() {
        this.state.auth = null;
    }

    /**
     * What the app's backend does for POST /matrix/identity-reset { session }:
     * approves the session for its user, at most RESETS_ALLOWED times per
     * user. Returns whether it did.
     */
    approveReset(user, session) {
        const auth = this.state.auth;
        const known = auth?.sessions[session];
        if (!known || known.user !== user || known.used) return false;
        if ((auth.resets[user] ?? 0) >= RESETS_ALLOWED) {
            auth.log.push(`refused ${session}`);
            return false;
        }
        auth.resets[user] = (auth.resets[user] ?? 0) + 1;
        known.approved = true;
        auth.log.push(`approved ${session}`);
        return true;
    }

    /** POST /matrix/identity-reset/finish { session }. */
    finishReset(user, session) {
        const known = this.state.auth?.sessions[session];
        if (known?.user === user && known.used) this.state.auth.log.push(`finished ${session}`);
    }

    /** Records that a user's keys changed: every device's next sync lists them in device_lists.changed. */
    changed(user) {
        this.state.keyChanges.push(user);
    }

    /** The users whose keys changed since this device's last call, as a sync's device_lists.changed. */
    changedSince(user, device) {
        const seen = at(this.state.seenChanges, user);
        const from = seen[device] ?? 0;
        seen[device] = this.state.keyChanges.length;
        return [...new Set(this.state.keyChanges.slice(from))];
    }

    /** The one-time key counts by algorithm, as /keys/upload and /sync report them. */
    counts(user, device) {
        const counts = {};
        for (const id of Object.keys(this.state.oneTimeKeys[user]?.[device] ?? {})) {
            const algorithm = id.split(":")[0];
            counts[algorithm] = (counts[algorithm] ?? 0) + 1;
        }
        return counts;
    }

    /** The fallback key algorithms not handed out yet, as /sync reports them. */
    unusedFallbacks(user, device) {
        return Object.entries(this.state.fallbackKeys[user]?.[device] ?? {})
            .filter(([, f]) => !f.used)
            .map(([algorithm]) => algorithm);
    }

    /** Takes the device's to-device events, as one sync delivers them. */
    takeInbox(user, device) {
        const events = this.state.inbox[user]?.[device] ?? [];
        if (this.state.inbox[user]) this.state.inbox[user][device] = [];
        return events;
    }

    /** Puts an event in a device's inbox (for refusal tests). */
    deliver(user, device, event) {
        (at(this.state.inbox, user)[device] ??= []).push(event);
    }
}
