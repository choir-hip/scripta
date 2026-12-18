"use client";

import { useEffect, useState } from "react";
import QRCode from "qrcode";
import { Copy, Loader2 } from "lucide-react";
import { Modal } from "@/app/components/modals/Modal";
import {
    getMatrixAccount,
    getMatrixChatHandle,
} from "@/app/lib/mikeApi";

interface ShareChatProfileModalProps {
    open: boolean;
    onClose: () => void;
}

/**
 * Show a scannable add link for the caller's own chat account. The QR carries
 * the immutable Matrix id in an HTTPS add link; the displayed handle is the
 * server-local human name. No secret or session data is encoded.
 */
export function ShareChatProfileModal({
    open,
    onClose,
}: ShareChatProfileModalProps) {
    const [userId, setUserId] = useState<string | null>(null);
    const [handle, setHandle] = useState<string | null>(null);
    const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [copied, setCopied] = useState(false);

    useEffect(() => {
        if (!open) return;
        let cancelled = false;
        Promise.all([getMatrixAccount(), getMatrixChatHandle()])
            .then(async ([account, ownHandle]) => {
                if (cancelled) return;
                if (!account.enabled || !account.user_id) {
                    setError("Your chat account is not ready yet.");
                    return;
                }
                const origin =
                    typeof window !== "undefined" && window.location.origin
                        ? window.location.origin
                        : "https://choir-ip.com";
                const link = `${origin}/chat?add=${encodeURIComponent(account.user_id)}`;
                setUserId(account.user_id);
                setHandle(ownHandle.handle);
                const url = await QRCode.toDataURL(link, {
                    width: 240,
                    margin: 1,
                    errorCorrectionLevel: "M",
                });
                if (!cancelled) setQrDataUrl(url);
            })
            .catch(() => {
                if (!cancelled) {
                    setError("Could not prepare your chat QR code. Try again.");
                }
            });
        return () => {
            cancelled = true;
        };
    }, [open]);

    async function copyId() {
        if (!userId) return;
        try {
            await navigator.clipboard.writeText(userId);
            setCopied(true);
            window.setTimeout(() => setCopied(false), 2000);
        } catch {
            // Clipboard permission refused; the id remains selectable.
        }
    }

    return (
        <Modal
            open={open}
            onClose={onClose}
            breadcrumbs={["Share my chat profile"]}
            size="sm"
            cancelAction={{ label: "Close", onClick: onClose }}
        >
            <div className="flex flex-col items-center gap-4 py-2 text-center">
                {error ? (
                    <p role="alert" className="text-sm text-red-700">
                        {error}
                    </p>
                ) : !qrDataUrl || !userId ? (
                    <div
                        role="status"
                        className="flex flex-col items-center gap-2 py-8 text-sm text-gray-600"
                    >
                        <Loader2
                            aria-hidden="true"
                            className="h-5 w-5 animate-spin"
                        />
                        Preparing your QR code…
                    </div>
                ) : (
                    <>
                        {handle && (
                            <p className="text-lg font-semibold text-gray-900">
                                @{handle}
                            </p>
                        )}
                        <img
                            src={qrDataUrl}
                            alt="Chat QR code to add me"
                            width={240}
                            height={240}
                            className="h-56 w-56 rounded-2xl bg-white p-2"
                        />
                        <div className="w-full space-y-1">
                            <p className="text-xs text-gray-500">
                                Scan to add me on this server, or copy my full
                                chat address.
                            </p>
                            <div className="flex flex-wrap items-center justify-center gap-2">
                                <code className="max-w-full break-all rounded-lg bg-gray-100 px-2 py-1 text-xs text-gray-800">
                                    {userId}
                                </code>
                                <button
                                    type="button"
                                    onClick={() => void copyId()}
                                    className="inline-flex items-center gap-1 rounded-full border border-gray-200 px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40"
                                >
                                    <Copy aria-hidden="true" className="h-3 w-3" />
                                    {copied ? "Copied" : "Copy"}
                                </button>
                            </div>
                        </div>
                    </>
                )}
            </div>
        </Modal>
    );
}
