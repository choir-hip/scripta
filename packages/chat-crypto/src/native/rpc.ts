// NDJSON child-process JSON-RPC client for `hybrid-crypto-host`.
//
// Passphrases and store secrets are sent ONLY over stdin inside the `open`
// RPC frame — never in command-line arguments or environment variables.

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { CoreError, type CoreErrorCode } from "../core.ts";

export interface HostTimeouts {
    readonly callTimeoutMs: number;
    readonly syncTimeoutMs: number;
    readonly openTimeoutMs: number;
}

export const DEFAULT_NATIVE_TIMEOUTS: HostTimeouts = {
    callTimeoutMs: 60_000,
    syncTimeoutMs: 300_000,
    openTimeoutMs: 20_000,
};

const VALID_ERROR_CODES = new Set<CoreErrorCode>([
    "module-stopped",
    "invalid-argument",
    "room-key-not-shared",
    "not-hybrid",
    "sender-mismatch",
    "missing-key",
    "decryption-failed",
    "cross-signing-not-set-up",
    "own-device-not-verified",
    "identity-changed",
    "retirement-not-needed",
    "keys-waiting-for-upload",
    "settings-written",
    "unknown-verification",
    "store-unavailable",
    "store-incomplete",
    "wrong-passphrase",
    "failed",
]);

interface RpcErrorPayload {
    readonly code?: unknown;
    readonly message?: unknown;
    readonly withheldCode?: unknown;
}

interface RpcResponseFrame {
    readonly id: unknown;
    readonly ok: boolean;
    readonly result?: unknown;
    readonly error?: RpcErrorPayload;
}

interface PendingRequest {
    readonly resolve: (value: unknown) => void;
    readonly reject: (err: CoreError) => void;
    readonly timer: ReturnType<typeof setTimeout>;
}

const hereDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(hereDir, "../../../..");

/** Resolves the `hybrid-crypto-host` executable path from explicit option, env, or standard build directories. */
export function resolveHostBinaryPath(explicitPath?: string): string {
    if (explicitPath) return explicitPath;
    const fromEnv = process.env.HYBRID_CRYPTO_HOST_BIN?.trim();
    if (fromEnv) return fromEnv;

    const candidates: string[] = [];
    const buildRoot = process.env.HYBRID_BUILD_ROOT?.trim() || process.env.CARGO_TARGET_DIR?.trim();
    if (buildRoot) {
        candidates.push(join(buildRoot, "release", "hybrid-crypto-host"));
        candidates.push(join(buildRoot, "debug", "hybrid-crypto-host"));
    }
    candidates.push(join(repoRoot, "packages/matrix-crypto/native-host/bin/hybrid-crypto-host"));
    for (const c of candidates) {
        if (existsSync(c)) return c;
    }
    throw new CoreError(
        "failed",
        "hybrid-crypto-host binary not found; set hostBinaryPath or HYBRID_CRYPTO_HOST_BIN",
    );
}

function toCoreError(err: RpcErrorPayload | undefined): CoreError {
    const rawCode = typeof err?.code === "string" ? err.code : "failed";
    const code: CoreErrorCode = VALID_ERROR_CODES.has(rawCode as CoreErrorCode)
        ? (rawCode as CoreErrorCode)
        : "failed";
    const message = typeof err?.message === "string" ? err.message : "native host error";
    const withheld = typeof err?.withheldCode === "string" ? err.withheldCode : null;
    return new CoreError(code, message, withheld);
}

/**
 * Manages one spawned `hybrid-crypto-host` child process and coordinates
 * lifetime between `NativeDriverStorage` (KV) and `NativeCore` (machine).
 */
export class HostSession {
    private readonly child: ChildProcessWithoutNullStreams;
    private readonly rl: ReadlineInterface;
    private readonly pending = new Map<number, PendingRequest>();
    private nextId = 1;
    private stopped: string | null = null;
    private closingGracefully = false;
    private kvAttached = false;
    private machineAttached = false;
    private exitPromise: Promise<void>;

    private constructor(binaryPath: string) {
        if (!existsSync(binaryPath)) {
            throw new CoreError("failed", `native host binary does not exist at ${binaryPath}`);
        }
        this.child = spawn(binaryPath, [], {
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
        });
        this.rl = createInterface({ input: this.child.stdout, crlfDelay: Infinity });

        this.exitPromise = new Promise<void>((resolveExit) => {
            this.child.once("exit", (code, signal) => {
                const reason = this.closingGracefully
                    ? "native host closed"
                    : `native host exited (${signal ?? code ?? "unknown"})`;
                this.failAllPending(reason);
                this.rl.close();
                resolveExit();
            });
            this.child.once("error", (err) => {
                this.failAllPending(`native host error (${err.name})`);
                this.rl.close();
                resolveExit();
            });
        });

        this.rl.on("line", (line) => {
            if (!line) return;
            let frame: RpcResponseFrame;
            try {
                frame = JSON.parse(line) as RpcResponseFrame;
            } catch {
                this.markStopped("native host produced malformed JSON");
                this.forceKill();
                return;
            }
            if (typeof frame.id !== "number") return;
            const entry = this.pending.get(frame.id);
            if (!entry) return;
            this.pending.delete(frame.id);
            clearTimeout(entry.timer);
            if (frame.ok) {
                entry.resolve(frame.result);
            } else {
                const err = toCoreError(frame.error);
                if (err.code === "module-stopped") {
                    this.markStopped(err.message);
                }
                entry.reject(err);
            }
        });

        // Drain stderr without buffering or logging raw contents to avoid any accidental leak.
        this.child.stderr.resume();
        this.child.stdin.on("error", () => {
            // Handled via child exit / pending rejection.
        });
    }

    static spawn(binaryPath: string): HostSession {
        return new HostSession(binaryPath);
    }

    attachKv(): void {
        this.kvAttached = true;
    }

    attachMachine(): void {
        this.machineAttached = true;
    }

    async detachKv(): Promise<void> {
        this.kvAttached = false;
        if (this.healthy() && !this.closingGracefully) {
            await this.call("kv_close", {}, 5_000).catch(() => undefined);
        }
        if (!this.machineAttached) {
            await this.shutdown();
        }
    }

    async detachMachine(): Promise<void> {
        this.machineAttached = false;
        if (this.healthy() && !this.closingGracefully) {
            await this.call("close", {}, 5_000).catch(() => undefined);
        }
        if (!this.kvAttached) {
            await this.shutdown();
        }
    }

    healthy(): boolean {
        return this.stopped === null && !this.closingGracefully;
    }

    stopReason(): string | null {
        return this.stopped;
    }

    async call(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
        if (this.stopped !== null) {
            throw new CoreError("module-stopped", this.stopped);
        }
        if (this.closingGracefully) {
            throw new CoreError("module-stopped", "native host is shutting down");
        }
        const id = this.nextId++;
        const payload = `${JSON.stringify({ id, method, params })}\n`;

        return new Promise<unknown>((resolveReq, rejectReq) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                const reason = `${method} did not settle within ${timeoutMs} ms`;
                this.markStopped(reason);
                this.forceKill();
                rejectReq(new CoreError("module-stopped", reason));
            }, timeoutMs);
            timer.unref?.();

            this.pending.set(id, { resolve: resolveReq, reject: rejectReq, timer });

            const ok = this.child.stdin.write(payload, "utf8", (err) => {
                if (err) {
                    const entry = this.pending.get(id);
                    if (entry) {
                        this.pending.delete(id);
                        clearTimeout(entry.timer);
                        this.markStopped("native host stdin write failed");
                        entry.reject(new CoreError("module-stopped", "native host stdin write failed"));
                    }
                }
            });
            if (!ok) {
                // Node buffers until drain; timeout still bounds completion.
            }
        });
    }

    async shutdown(): Promise<void> {
        if (this.closingGracefully) {
            await this.exitPromise;
            return;
        }
        if (this.stopped !== null) {
            this.forceKill();
            await this.exitPromise;
            return;
        }
        const shutdownId = this.nextId++;
        const payload = `${JSON.stringify({ id: shutdownId, method: "shutdown", params: {} })}\n`;
        this.closingGracefully = true;

        const waitAck = new Promise<void>((resolveAck) => {
            const timer = setTimeout(() => {
                this.pending.delete(shutdownId);
                resolveAck();
            }, 2_000);
            timer.unref?.();
            this.pending.set(shutdownId, {
                resolve: () => resolveAck(),
                reject: () => resolveAck(),
                timer,
            });
        });

        try {
            this.child.stdin.write(payload, "utf8");
            this.child.stdin.end();
        } catch {
            this.forceKill();
        }

        await waitAck;
        const killTimer = setTimeout(() => this.forceKill(), 1_000);
        killTimer.unref?.();
        await this.exitPromise;
        clearTimeout(killTimer);
    }

    private markStopped(reason: string): void {
        if (this.stopped === null) {
            this.stopped = reason;
        }
    }

    private failAllPending(reason: string): void {
        if (!this.closingGracefully) {
            this.markStopped(reason);
        }
        const err = new CoreError("module-stopped", this.stopped ?? reason);
        for (const [id, entry] of this.pending) {
            this.pending.delete(id);
            clearTimeout(entry.timer);
            entry.reject(err);
        }
    }

    private forceKill(): void {
        try {
            if (this.child.exitCode === null && this.child.signalCode === null) {
                this.child.kill("SIGKILL");
            }
        } catch {
            // Process already terminated.
        }
    }
}
