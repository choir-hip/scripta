"use client";

import { useId, useState, type FormEvent } from "react";
import Link from "next/link";
import { ShieldCheck } from "lucide-react";
import { SkeletonLine, TABLE_CHECKBOX_CLASS } from "@/app/components/shared/TablePrimitive";
import { cn } from "@/app/lib/utils";
import { GlassCardUI } from "@/shared/ui/GlassCardUI";
import { PillButtonUI } from "@/shared/ui/PillButtonUI";

export interface TermsAcceptanceGateProps {
    readonly loading: boolean;
    readonly termsVersion: string | null;
    readonly error: string | null;
    readonly submitting?: boolean;
    readonly onAccept: () => void | Promise<void>;
    readonly onRetry?: () => void;
}

const CHECKBOX_CLASS = cn(
    TABLE_CHECKBOX_CLASS,
    "mt-0.5 mr-2.5 h-3.5 w-3.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 focus-visible:ring-offset-2",
);

const POLICY_LINK_CLASS =
    "font-medium text-blue-700 underline underline-offset-2 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 focus-visible:ring-offset-2";

/**
 * Terms of Use acceptance gate rendered before interactive chat rooms load
 * when `GET /safety/terms` reports `accepted === false` (or fails to load).
 */
export function TermsAcceptanceGate({
    loading,
    termsVersion,
    error,
    submitting = false,
    onAccept,
    onRetry,
}: TermsAcceptanceGateProps) {
    const checkboxId = useId();
    const [checked, setChecked] = useState(false);

    function handleSubmit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (!checked || submitting || loading || !termsVersion) return;
        void onAccept();
    }

    return (
        <div className="flex min-h-0 flex-1 items-center justify-center p-4">
            <div className="w-full max-w-md">
                <GlassCardUI>
                    {loading ? (
                        <div
                            role="status"
                            aria-label="Checking terms of use"
                            className="flex flex-col gap-4 p-6"
                        >
                            <div className="flex items-start gap-3">
                                <SkeletonLine className="mt-0.5 h-5 w-5 shrink-0 rounded-md" />
                                <div className="min-w-0 flex-1 space-y-2">
                                    <SkeletonLine className="h-5 w-44" />
                                    <SkeletonLine className="h-3.5 w-full" />
                                    <SkeletonLine className="h-3.5 w-4/5" />
                                </div>
                            </div>
                            <SkeletonLine className="h-4 w-3/4" />
                            <SkeletonLine className="h-8 w-40 rounded-full" />
                        </div>
                    ) : (
                        <form
                            onSubmit={handleSubmit}
                            className="flex flex-col gap-4 p-6"
                        >
                            <div className="flex items-start gap-3">
                                <span
                                    aria-hidden="true"
                                    className="mt-0.5 shrink-0 text-gray-700"
                                >
                                    <ShieldCheck className="h-5 w-5" />
                                </span>
                                <div className="min-w-0 flex-1 space-y-1.5">
                                    <h1 className="font-serif text-xl font-medium text-gray-900">
                                        Accept chat terms to continue
                                    </h1>
                                    <p className="text-sm text-gray-600">
                                        Review and accept the{" "}
                                        <Link
                                            href="/terms"
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className={POLICY_LINK_CLASS}
                                        >
                                            Terms of Use
                                        </Link>{" "}
                                        and{" "}
                                        <Link
                                            href="/privacy"
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className={POLICY_LINK_CLASS}
                                        >
                                            Privacy Policy
                                        </Link>{" "}
                                        before entering encrypted chat rooms.
                                    </p>
                                    {termsVersion && (
                                        <p className="text-xs text-gray-500">
                                            Active version: {termsVersion}
                                        </p>
                                    )}
                                </div>
                            </div>

                            {error && (
                                <div
                                    role="alert"
                                    className="rounded-xl bg-red-50 px-3.5 py-2.5 text-xs text-red-700 [overflow-wrap:anywhere]"
                                >
                                    {error}
                                </div>
                            )}

                            {termsVersion ? (
                                <>
                                    <label
                                        htmlFor={checkboxId}
                                        className="flex cursor-pointer items-start text-xs leading-relaxed text-gray-700"
                                    >
                                        <input
                                            id={checkboxId}
                                            type="checkbox"
                                            checked={checked}
                                            disabled={submitting}
                                            onChange={(e) =>
                                                setChecked(e.target.checked)
                                            }
                                            className={CHECKBOX_CLASS}
                                        />
                                        <span>
                                            I have read and agree to the Terms
                                            of Use, including zero tolerance for
                                            objectionable content or abusive
                                            behaviour.
                                        </span>
                                    </label>

                                    <div className="flex flex-wrap items-center gap-2 pt-1">
                                        <PillButtonUI
                                            type="submit"
                                            tone="black"
                                            size="sm"
                                            disabled={!checked || submitting}
                                            loading={submitting}
                                        >
                                            Accept and continue
                                        </PillButtonUI>
                                    </div>
                                </>
                            ) : (
                                onRetry && (
                                    <div className="flex flex-wrap items-center gap-2 pt-1">
                                        <PillButtonUI
                                            type="button"
                                            tone="black"
                                            size="sm"
                                            onClick={onRetry}
                                        >
                                            Try again
                                        </PillButtonUI>
                                    </div>
                                )
                            )}
                        </form>
                    )}
                </GlassCardUI>
            </div>
        </div>
    );
}
