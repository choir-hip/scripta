"use client";

import { ShieldAlert } from "lucide-react";
import { LIQUID_GLASS_FLAT_CLASS } from "@/app/components/ui/liquid-surface";
import { TextButtonUI } from "@/shared/ui/TextButtonUI";
import { cn } from "@/app/lib/utils";

export interface AgentIdentityChangedItem {
    readonly agentUserId: string;
    readonly ownerLabel: string;
}

export interface AgentIdentityChangeBannerProps {
    readonly agents: readonly AgentIdentityChangedItem[];
    readonly acceptingAgentId?: string | null;
    readonly error?: string | null;
    readonly onAcceptAgentIdentityChange?: (agentUserId: string) => void;
}

/**
 * Quiet non-blocking notice shown when an agent's identity changes (§C.7, §F3).
 * Clearly distinct from human identity-change blocking: human messaging stays
 * enabled, and acceptance is strictly user-triggered (never automatic).
 */
export function AgentIdentityChangeBanner({
    agents,
    acceptingAgentId = null,
    error = null,
    onAcceptAgentIdentityChange,
}: AgentIdentityChangeBannerProps) {
    if (agents.length === 0) return null;

    return (
        <div
            className={cn(
                "flex flex-col gap-2 rounded-xl px-3 py-2 text-xs text-amber-800",
                LIQUID_GLASS_FLAT_CLASS,
            )}
        >
            <div className="flex items-start gap-2">
                <ShieldAlert
                    aria-hidden="true"
                    className="mt-0.5 h-3.5 w-3.5 shrink-0"
                />
                <div className="min-w-0 flex-1 space-y-1">
                    <p>
                        An agent&apos;s identity changed. Its artifacts won&apos;t
                        appear until you accept the new identity.
                    </p>
                    <ul className="space-y-1.5">
                        {agents.map((agent) => {
                            const busy = acceptingAgentId === agent.agentUserId;
                            return (
                                <li
                                    key={agent.agentUserId}
                                    className="flex flex-wrap items-center justify-between gap-2"
                                >
                                    <div className="min-w-0 flex-1">
                                        <span className="font-medium text-gray-800 [overflow-wrap:anywhere]">
                                            {agent.ownerLabel}
                                        </span>{" "}
                                        <span className="text-gray-600 [overflow-wrap:anywhere]">
                                            ({agent.agentUserId})
                                        </span>
                                    </div>
                                    {onAcceptAgentIdentityChange && (
                                        <TextButtonUI
                                            size="sm"
                                            loading={busy}
                                            disabled={acceptingAgentId !== null}
                                            onClick={() =>
                                                onAcceptAgentIdentityChange(
                                                    agent.agentUserId,
                                                )
                                            }
                                        >
                                            Accept new agent identity
                                        </TextButtonUI>
                                    )}
                                </li>
                            );
                        })}
                    </ul>
                </div>
            </div>
            {error && (
                <p
                    role="alert"
                    className="rounded-lg bg-red-50 px-2.5 py-1.5 text-xs text-red-700 [overflow-wrap:anywhere]"
                >
                    {error}
                </p>
            )}
        </div>
    );
}
