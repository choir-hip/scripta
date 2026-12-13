"use client";

import { Info } from "lucide-react";
import { cn } from "@/app/lib/utils";
import { textButtonUIClassName } from "@/shared/ui/TextButtonUI.styles";

/**
 * Browser sealed-storage threat-model guidance (§C.1, §B.5) and open-source
 * licence links (§E.5) for chat device settings.
 */
export function ChatHelpNotice({ className }: { className?: string } = {}) {
    return (
        <section
            aria-label="Browser storage and licences"
            className={cn(
                "space-y-3 border-t border-gray-200 pt-4 text-xs text-gray-600",
                className,
            )}
        >
            <div className="flex items-start gap-2">
                <Info
                    aria-hidden="true"
                    className="mt-0.5 h-3.5 w-3.5 shrink-0 text-gray-500"
                />
                <div className="min-w-0 flex-1 space-y-1.5">
                    <h3 className="font-medium text-gray-800">
                        How browser storage protects your chat
                    </h3>
                    <p>
                        This browser keeps a local secret on this device only so
                        the chat server and its operator cannot read your stored
                        session state.
                    </p>
                    <p>
                        Browser storage cannot protect against someone who can
                        read your browser profile on disk, malware on this
                        computer, or script running on this site.
                    </p>
                    <p>
                        Chrome and Edge are tested first. Safari deletes site
                        storage after seven days without a visit unless added to
                        the home screen, which permanently removes this
                        browser&apos;s chat device and messages.
                    </p>
                </div>
            </div>

            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pl-5">
                <span className="text-gray-500">Open-source licences:</span>
                <a
                    href="/licences/chat-crypto/THIRD-PARTY-NOTICES.txt"
                    target="_blank"
                    rel="noopener noreferrer"
                    className={textButtonUIClassName({
                        size: "xs",
                        className: "px-0 underline underline-offset-2",
                    })}
                >
                    Third-party notices
                </a>
                <a
                    href="/licences/chat-crypto/LICENSE.txt"
                    target="_blank"
                    rel="noopener noreferrer"
                    className={textButtonUIClassName({
                        size: "xs",
                        className: "px-0 underline underline-offset-2",
                    })}
                >
                    Licence
                </a>
                <a
                    href="/licences/chat-crypto/NOTICE.txt"
                    target="_blank"
                    rel="noopener noreferrer"
                    className={textButtonUIClassName({
                        size: "xs",
                        className: "px-0 underline underline-offset-2",
                    })}
                >
                    Notices
                </a>
            </div>
        </section>
    );
}
