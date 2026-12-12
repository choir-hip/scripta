// Users and devices for the integration tests: each a `CryptoPort` (the
// real binding through `WasmCrypto`, or `FakeCrypto`) on the shared
// homeserver, with a sync loop and the events it collected.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { CryptoEvent, CryptoPort, DecryptOutcome, Result, SyncOutput, VerificationState } from "../../src/port.ts";
import type { HybridBinding } from "../../src/wasm/binding.ts";
import { roomEvent, type Net } from "./net.ts";

let checkedDir: string | null = null;

/**
 * The built binding, checked by `binding.sh --check` (the same check as
 * verify.sh): $HYBRID_BINDING_PKG, else the shared build folder's, and
 * built from this checkout's binding sources. A missing or foreign build
 * fails here, naming the fix, rather than testing other sources.
 */
export function bindingDir(): string {
    if (checkedDir) return checkedDir;
    const script = fileURLToPath(new URL("../../binding.sh", import.meta.url));
    const r = spawnSync("bash", [script, "--check"], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(r.stderr.trim() || "binding.sh --check failed");
    checkedDir = r.stdout.trim();
    return checkedDir;
}

export async function loadBinding(): Promise<HybridBinding> {
    const b = (await import(pathToFileURL(`${bindingDir()}/node.mjs`).href)) as HybridBinding & { initAsync(): Promise<void> };
    await b.initAsync();
    return b;
}

export function must<T>(r: Result<T>, what = "the call"): T {
    if (!r.ok) assert.fail(`${what}: expected success, got ${r.error.code}: ${r.error.message}`);
    return r.value;
}

export class Party {
    readonly net: Net;
    readonly user: string;
    readonly device: string;
    readonly port: CryptoPort;
    readonly events: CryptoEvent[] = [];
    readonly toDevice: SyncOutput["toDevice"][number][] = [];

    constructor(net: Net, user: string, device: string, port: CryptoPort) {
        this.net = net;
        this.user = user;
        this.device = device;
        this.port = port;
    }

    async open(): Promise<void> {
        must(await this.port.open({ userId: this.user, deviceId: this.device, storeName: null, passphrase: null }), `${this.device} open`);
    }

    /** One sync from the homeserver, its output checked and kept. */
    async sync(): Promise<SyncOutput> {
        const out = must(await this.port.receiveSync(this.net.sync(this.user, this.device)), `${this.device} sync`);
        if (out.followUpError) assert.fail(`${this.device} sync follow-up: ${out.followUpError.code}: ${out.followUpError.message}`);
        this.toDevice.push(...out.toDevice);
        this.events.push(...must(await this.port.takeEvents()));
        return out;
    }

    /**
     * Two syncs: a to-device message from a sender whose keys this device
     * has not fetched yet is held by the machine (up to 60 s) while the
     * sync's key query goes out, and released by the next sync.
     */
    async catchUp(): Promise<void> {
        await this.sync();
        await this.sync();
    }

    /** Encrypts a message to the members and returns the event as the server would deliver it. */
    async send(roomId: string, members: readonly string[], body: string, eventId: string): Promise<Record<string, unknown>> {
        const enc = must(await this.port.encryptRoomEvent({ roomId, members, type: "m.room.message", content: { msgtype: "m.text", body } }), `${this.device} encrypt`);
        return roomEvent(roomId, this.user, eventId, enc.content);
    }

    async read(roomId: string, event: Record<string, unknown>): Promise<DecryptOutcome> {
        return must(await this.port.decryptRoomEvent({ roomId, event }), `${this.device} decrypt`);
    }

    async body(roomId: string, event: Record<string, unknown>): Promise<string> {
        const out = await this.read(roomId, event);
        if (out.kind !== "decrypted") assert.fail(`${this.device} could not read ${String(event.event_id)}: ${JSON.stringify(out)}`);
        return String(out.content.body);
    }

    verificationEvents(): VerificationState[] {
        return this.events.filter((e): e is Extract<CryptoEvent, { type: "verification" }> => e.type === "verification").map((e) => e.state);
    }
}

/** Syncs every party, `rounds` times over. */
export async function settle(parties: readonly Party[], rounds = 3): Promise<void> {
    for (let i = 0; i < rounds; i++) for (const p of parties) await p.sync();
}

/** Syncs every party until `done` holds (bounded). */
export async function until(parties: readonly Party[], what: string, done: () => Promise<boolean> | boolean, rounds = 12): Promise<void> {
    for (let i = 0; i < rounds; i++) {
        if (await done()) return;
        for (const p of parties) await p.sync();
    }
    if (!(await done())) assert.fail(`not reached after ${rounds} rounds: ${what}`);
}
