"use client";

import { useEffect, useId, useRef, useState } from "react";
import type {
    ArtifactEmbedKind,
    CreateSafetyReportRequest,
    SafetyReportReason,
    SafetyReportResponse,
    SafetyReportTargetKind,
} from "@mike/contracts";
import { Modal } from "@/app/components/modals/Modal";
import { TABLE_CHECKBOX_CLASS } from "@/app/components/shared/TablePrimitive";
import { FieldLabel } from "@/app/components/ui/form-field";
import {
    buildFrankedReportPayload,
    extractMatrixServer,
    mapSafetyError,
    SAFETY_DETAILS_MAX_CHARS,
} from "@/app/lib/chat/safetyActions";
import { cn } from "@/app/lib/utils";
import { GlassCardUI } from "@/shared/ui/GlassCardUI";

export interface ReportTarget {
    readonly targetKind: SafetyReportTargetKind;
    readonly roomId?: string | null;
    readonly eventId?: string | null;
    readonly reportedMatrixUserId?: string | null;
    readonly reportedDisplayName?: string | null;
    readonly frankedContent?: {
        readonly body?: string | null;
        readonly embedUrl?: string | null;
        readonly embedTitle?: string | null;
        readonly embedKind?: ArtifactEmbedKind | null;
        readonly senderDeviceId?: string | null;
    } | null;
}

export interface ReportModalProps {
    readonly open: boolean;
    readonly target: ReportTarget | null;
    readonly onClose: () => void;
    readonly onSubmitReport: (
        request: CreateSafetyReportRequest,
        signal?: AbortSignal,
    ) => Promise<SafetyReportResponse>;
}

const REPORT_REASONS: readonly {
    readonly value: SafetyReportReason;
    readonly label: string;
}[] = [
    { value: "harassment", label: "Harassment or abuse" },
    { value: "spam", label: "Spam or unsolicited messages" },
    { value: "impersonation", label: "Impersonation" },
    { value: "illegal_content", label: "Illegal content" },
    { value: "malicious_link", label: "Malicious or deceptive link" },
    { value: "other", label: "Other" },
];

const CHECKBOX_CLASS = cn(
    TABLE_CHECKBOX_CLASS,
    "mt-0.5 mr-2.5 h-3.5 w-3.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 focus-visible:ring-offset-2",
);

function targetHeading(kind: SafetyReportTargetKind): string {
    switch (kind) {
        case "message":
            return "Report message";
        case "user":
            return "Report user";
        case "embed":
            return "Report embed";
    }
}

export function ReportModal(props: ReportModalProps) {
    if (!props.open || !props.target) return null;
    return <ReportModalContent {...props} target={props.target} />;
}

function ReportModalContent({
    open,
    target,
    onClose,
    onSubmitReport,
}: Omit<ReportModalProps, "target"> & { readonly target: ReportTarget }) {
    const reasonId = useId();
    const detailsId = useId();
    const frankedId = useId();

    const [reason, setReason] = useState<SafetyReportReason>("harassment");
    const [details, setDetails] = useState("");
    // Explicit opt-in ONLY: never auto-attach decrypted content.
    const [includeFrankedPayload, setIncludeFrankedPayload] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [submitted, setSubmitted] = useState<SafetyReportResponse | null>(
        null,
    );

    const mountedRef = useRef(true);
    const abortRef = useRef<AbortController | null>(null);
    const submittingRef = useRef(false);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            abortRef.current?.abort();
        };
    }, []);

    const canIncludeFranked = Boolean(
        (target.targetKind === "message" || target.targetKind === "embed") &&
            target.frankedContent &&
            (target.frankedContent.body ||
                target.frankedContent.embedUrl ||
                target.frankedContent.embedTitle),
    );

    const reportedServerName = target.reportedMatrixUserId
        ? extractMatrixServer(target.reportedMatrixUserId)
        : null;

    function handleClose() {
        if (submittingRef.current) return;
        abortRef.current?.abort();
        onClose();
    }

    async function handleSubmit() {
        if (submittingRef.current || submitted) return;
        submittingRef.current = true;
        setSubmitting(true);
        setError(null);

        const controller = new AbortController();
        abortRef.current = controller;

        const frankedPayload =
            canIncludeFranked && includeFrankedPayload && target.frankedContent
                ? buildFrankedReportPayload({
                      includeFrankedPayload: true,
                      ...target.frankedContent,
                  })
                : undefined;

        const trimmedDetails = details.trim();
        const request: CreateSafetyReportRequest = {
            targetKind: target.targetKind,
            ...(target.roomId ? { roomId: target.roomId } : {}),
            ...(target.eventId ? { eventId: target.eventId } : {}),
            ...(target.reportedMatrixUserId
                ? { reportedMatrixUserId: target.reportedMatrixUserId }
                : {}),
            ...(reportedServerName ? { reportedServerName } : {}),
            reason,
            ...(trimmedDetails.length > 0 ? { details: trimmedDetails } : {}),
            ...(frankedPayload ? { frankedPayload } : {}),
        };

        try {
            const response = await onSubmitReport(request, controller.signal);
            if (!mountedRef.current || controller.signal.aborted) return;
            setSubmitted(response);
        } catch (err: unknown) {
            if (!mountedRef.current || controller.signal.aborted) return;
            setError(
                mapSafetyError(
                    err,
                    "Could not submit your report right now. Please try again.",
                ),
            );
        } finally {
            submittingRef.current = false;
            if (mountedRef.current) {
                setSubmitting(false);
            }
        }
    }

    const title = targetHeading(target.targetKind);

    return (
        <Modal
            open={open}
            onClose={handleClose}
            size="md"
            breadcrumbs={[title]}
            className="h-auto max-h-[min(680px,calc(100vh-2rem))]"
            cancelAction={{
                label: submitted ? "Close" : "Cancel",
                onClick: handleClose,
                disabled: submitting,
            }}
            primaryAction={
                submitted
                    ? undefined
                    : {
                          label: submitting ? "Submitting…" : "Submit report",
                          onClick: () => void handleSubmit(),
                          disabled: submitting,
                      }
            }
        >
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pb-5 pt-1">
                {submitted ? (
                    <div
                        role="status"
                        className="space-y-2 rounded-xl bg-gray-100/80 px-4 py-3 text-xs text-gray-800"
                    >
                        <p className="font-medium text-gray-900">
                            Report submitted for human review.
                        </p>
                        <p className="text-gray-600 [overflow-wrap:anywhere]">
                            Review queue: {submitted.reviewQueue}
                        </p>
                    </div>
                ) : (
                    <>
                        <GlassCardUI>
                            <div className="space-y-1 p-3.5 text-xs">
                                <p className="font-medium text-gray-700">
                                    Reporting{" "}
                                    {target.targetKind === "message"
                                        ? "a human message"
                                        : target.targetKind === "embed"
                                          ? "an embedded item"
                                          : "a chat member"}
                                </p>
                                {target.reportedDisplayName && (
                                    <p className="font-medium text-gray-900 [overflow-wrap:anywhere]">
                                        {target.reportedDisplayName}
                                    </p>
                                )}
                                {target.reportedMatrixUserId && (
                                    <p className="text-gray-700 [overflow-wrap:anywhere]">
                                        {target.reportedMatrixUserId}
                                    </p>
                                )}
                                {target.eventId && (
                                    <p className="text-gray-500 [overflow-wrap:anywhere]">
                                        Event: {target.eventId}
                                    </p>
                                )}
                            </div>
                        </GlassCardUI>

                        <div className="space-y-1.5">
                            <FieldLabel htmlFor={reasonId}>Reason</FieldLabel>
                            <select
                                id={reasonId}
                                value={reason}
                                disabled={submitting}
                                onChange={(e) =>
                                    setReason(
                                        e.target.value as SafetyReportReason,
                                    )
                                }
                                className="w-full rounded-xl border border-gray-200 bg-white/80 px-3 py-2 text-sm text-gray-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 focus-visible:ring-offset-2 disabled:opacity-60"
                            >
                                {REPORT_REASONS.map((option) => (
                                    <option
                                        key={option.value}
                                        value={option.value}
                                    >
                                        {option.label}
                                    </option>
                                ))}
                            </select>
                        </div>

                        <div className="space-y-1.5">
                            <FieldLabel htmlFor={detailsId}>
                                Additional details (optional)
                            </FieldLabel>
                            <textarea
                                id={detailsId}
                                rows={3}
                                maxLength={SAFETY_DETAILS_MAX_CHARS}
                                value={details}
                                disabled={submitting}
                                onChange={(e) => setDetails(e.target.value)}
                                placeholder="Describe what happened for the human reviewer…"
                                className="keyboard-focus-ring w-full rounded-xl border border-gray-200 bg-white/80 px-3 py-2 text-sm text-gray-900 placeholder:text-gray-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 focus-visible:ring-offset-2 disabled:opacity-60"
                            />
                        </div>

                        {canIncludeFranked && (
                            <label
                                htmlFor={frankedId}
                                className="flex cursor-pointer items-start rounded-xl bg-gray-100/70 p-3 text-xs leading-relaxed text-gray-700"
                            >
                                <input
                                    id={frankedId}
                                    type="checkbox"
                                    checked={includeFrankedPayload}
                                    disabled={submitting}
                                    onChange={(e) =>
                                        setIncludeFrankedPayload(
                                            e.target.checked,
                                        )
                                    }
                                    className={CHECKBOX_CLASS}
                                />
                                <span>
                                    Include decrypted content for review. Because
                                    chat is end-to-end encrypted, reviewers
                                    cannot read message or embed content unless
                                    you choose to include it here.
                                </span>
                            </label>
                        )}

                        {error && (
                            <div
                                role="alert"
                                className="rounded-xl bg-red-50 px-3.5 py-2.5 text-xs text-red-700 [overflow-wrap:anywhere]"
                            >
                                {error}
                            </div>
                        )}
                    </>
                )}
            </div>
        </Modal>
    );
}
