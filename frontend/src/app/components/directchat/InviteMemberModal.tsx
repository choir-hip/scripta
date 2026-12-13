"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2, X } from "lucide-react";
import { Modal } from "@/app/components/modals/Modal";
import { LIQUID_GLASS_FLAT_CLASS } from "@/app/components/ui/liquid-surface";
import type {
    ProfileLookupResult,
    RoomActionResult,
} from "@/app/lib/chat/roomActions";
import { userFacingApiError } from "@/app/lib/userFacingError";
import { cn } from "@/app/lib/utils";
import { GlassIconButtonUI } from "@/shared/ui/GlassIconButtonUI";
import type {
    MatrixContactsResolveRequest,
    MatrixContactsResolveResponse,
} from "@mike/contracts";
import {
    PeoplePickerSection,
    type SelectedChatPerson,
} from "./PeoplePickerSection";
import type { ChatOrganization } from "./types";

interface InviteMemberModalProps {
    open: boolean;
    roomId: string;
    roomTitle: string;
    ownUserId: string;
    existingMemberIds: readonly string[];
    onClose: () => void;
    onInvited?: (userId: string) => void;
    lookupProfile: (userId: string) => Promise<ProfileLookupResult>;
    inviteMember: (
        roomId: string,
        userId: string,
    ) => Promise<RoomActionResult>;
    listOrganizations?: () => Promise<readonly ChatOrganization[]>;
    resolveContacts?: (
        request: MatrixContactsResolveRequest,
        signal?: AbortSignal,
    ) => Promise<MatrixContactsResolveResponse>;
}

export function InviteMemberModal(props: InviteMemberModalProps) {
    if (!props.open) return null;
    return <InviteMemberModalContent {...props} />;
}

function InviteMemberModalContent({
    open,
    roomId,
    roomTitle,
    ownUserId,
    existingMemberIds,
    onClose,
    onInvited,
    lookupProfile,
    inviteMember,
    listOrganizations,
    resolveContacts,
}: InviteMemberModalProps) {
    const [selected, setSelected] = useState<SelectedChatPerson | null>(null);
    const [submitting, setSubmitting] = useState(false);
    const [submitError, setSubmitError] = useState<string | null>(null);
    const openRef = useRef(open);
    const mountedRef = useRef(true);
    const submittingRef = useRef(false);

    useEffect(() => {
        openRef.current = open;
    }, [open]);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    const excludedSet = useMemo(
        () => new Set(existingMemberIds),
        [existingMemberIds],
    );
    const selectedPeople = useMemo(
        () => (selected ? [selected] : []),
        [selected],
    );

    function handleTogglePerson(person: SelectedChatPerson) {
        setSubmitError(null);
        setSelected((prev) =>
            prev?.user_id === person.user_id ? null : person,
        );
    }

    function handleLookupSelect(person: SelectedChatPerson) {
        setSubmitError(null);
        setSelected(person);
    }

    async function handleSubmit() {
        if (!selected || submittingRef.current || submitting) return;
        submittingRef.current = true;
        setSubmitting(true);
        setSubmitError(null);
        try {
            const res = await inviteMember(roomId, selected.user_id);
            if (!mountedRef.current || !openRef.current) return;
            if (!res.ok) {
                setSubmitError(res.message);
                return;
            }
            onInvited?.(selected.user_id);
            onClose();
        } catch (err: unknown) {
            if (!mountedRef.current || !openRef.current) return;
            setSubmitError(
                userFacingApiError(
                    err,
                    "Something went wrong. Please try again.",
                ),
            );
        } finally {
            submittingRef.current = false;
            if (mountedRef.current && openRef.current) {
                setSubmitting(false);
            }
        }
    }

    return (
        <Modal
            open={open}
            onClose={() => {
                if (!submitting) onClose();
            }}
            breadcrumbs={["Invite member", roomTitle]}
            size="md"
            cancelAction={{
                label: "Cancel",
                onClick: onClose,
                disabled: submitting,
            }}
            primaryAction={{
                label: submitting ? "Inviting…" : "Invite",
                icon: submitting ? (
                    <Loader2
                        aria-hidden="true"
                        className="h-4 w-4 animate-spin"
                    />
                ) : undefined,
                disabled: !selected || submitting,
                "aria-busy": submitting || undefined,
                onClick: () => void handleSubmit(),
            }}
        >
            <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto py-3">
                <p className="text-xs text-gray-600">
                    New members cannot read messages sent before they join.
                </p>

                {selected && (
                    <section aria-label="Person to invite" className="space-y-1.5">
                        <p className="text-xs font-medium text-gray-600">
                            Inviting
                        </p>
                        <div
                            className={cn(
                                "flex items-start justify-between gap-2 rounded-xl px-3 py-2",
                                LIQUID_GLASS_FLAT_CLASS,
                            )}
                        >
                            <div className="min-w-0 flex-1 space-y-0.5">
                                {selected.display_name && (
                                    <p className="text-sm font-medium text-gray-900 [overflow-wrap:anywhere]">
                                        {selected.display_name}
                                    </p>
                                )}
                                <p className="text-xs text-gray-700 [overflow-wrap:anywhere]">
                                    {selected.user_id}
                                </p>
                            </div>
                            <GlassIconButtonUI
                                aria-label={`Remove ${selected.user_id}`}
                                disabled={submitting}
                                onClick={() => setSelected(null)}
                            >
                                <X aria-hidden="true" className="h-3.5 w-3.5" />
                            </GlassIconButtonUI>
                        </div>
                    </section>
                )}

                <PeoplePickerSection
                    ownUserId={ownUserId}
                    selectedPeople={selectedPeople}
                    onTogglePerson={handleTogglePerson}
                    onLookupSelect={handleLookupSelect}
                    lookupProfile={lookupProfile}
                    listOrganizations={listOrganizations}
                    resolveContacts={resolveContacts}
                    excludedUserIds={excludedSet}
                    disabled={submitting}
                />

                {submitError && (
                    <p
                        role="alert"
                        className="rounded-xl bg-red-50 px-3 py-2 text-xs text-red-700 [overflow-wrap:anywhere]"
                    >
                        {submitError}
                    </p>
                )}
            </div>
        </Modal>
    );
}
