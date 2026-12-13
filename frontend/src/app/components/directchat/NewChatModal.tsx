"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Loader2, MessageSquare, Users, X } from "lucide-react";
import { Modal } from "@/app/components/modals/Modal";
import { ModalSegmentedToggle } from "@/app/components/modals/ModalSegmentedToggle";
import { FieldLabel, FormTextInput } from "@/app/components/ui/form-field";
import { LIQUID_GLASS_FLAT_CLASS } from "@/app/components/ui/liquid-surface";
import {
    GROUP_NAME_VISIBILITY_NOTE,
    type CreateRoomResult,
    type ProfileLookupResult,
} from "@/app/lib/chat/roomActions";
import { MAX_ID } from "@/app/lib/chat/matrix/validate";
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

type ChatMode = "direct" | "group";

interface NewChatModalProps {
    open: boolean;
    ownUserId: string;
    onClose: () => void;
    onCreated: (roomId: string) => void;
    lookupProfile: (userId: string) => Promise<ProfileLookupResult>;
    createDirectRoom: (userId: string) => Promise<CreateRoomResult>;
    createGroupRoom: (args: {
        readonly inviteUserIds: readonly string[];
        readonly name: string | null;
    }) => Promise<CreateRoomResult>;
    listOrganizations?: () => Promise<readonly ChatOrganization[]>;
    resolveContacts?: (
        request: MatrixContactsResolveRequest,
        signal?: AbortSignal,
    ) => Promise<MatrixContactsResolveResponse>;
}

export function NewChatModal(props: NewChatModalProps) {
    if (!props.open) return null;
    return <NewChatModalContent {...props} />;
}

function NewChatModalContent({
    open,
    ownUserId,
    onClose,
    onCreated,
    lookupProfile,
    createDirectRoom,
    createGroupRoom,
    listOrganizations,
    resolveContacts,
}: NewChatModalProps) {
    const groupNameId = useId();
    const groupNameHelpId = useId();

    const [mode, setMode] = useState<ChatMode>("direct");
    const [groupName, setGroupName] = useState("");
    const [selectedPeople, setSelectedPeople] = useState<SelectedChatPerson[]>(
        [],
    );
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

    function handleModeChange(next: ChatMode) {
        setMode(next);
        setSubmitError(null);
        if (next === "direct" && selectedPeople.length > 1) {
            setSelectedPeople([selectedPeople[0]!]);
        }
    }

    function handleTogglePerson(person: SelectedChatPerson) {
        setSubmitError(null);
        if (mode === "direct") {
            setSelectedPeople((prev) =>
                prev[0]?.user_id === person.user_id ? [] : [person],
            );
            return;
        }
        setSelectedPeople((prev) =>
            prev.some((p) => p.user_id === person.user_id)
                ? prev.filter((p) => p.user_id !== person.user_id)
                : [...prev, person],
        );
    }

    function handleLookupSelect(person: SelectedChatPerson) {
        setSubmitError(null);
        if (mode === "direct") {
            setSelectedPeople([person]);
            return;
        }
        setSelectedPeople((prev) =>
            prev.some((p) => p.user_id === person.user_id)
                ? prev
                : [...prev, person],
        );
    }

    function handleRemovePerson(userId: string) {
        setSelectedPeople((prev) => prev.filter((p) => p.user_id !== userId));
    }

    async function handleSubmit() {
        if (submittingRef.current || submitting || selectedPeople.length === 0) {
            return;
        }
        submittingRef.current = true;
        setSubmitting(true);
        setSubmitError(null);
        try {
            const result =
                mode === "direct"
                    ? await createDirectRoom(selectedPeople[0]!.user_id)
                    : await createGroupRoom({
                          inviteUserIds: selectedPeople.map((p) => p.user_id),
                          name:
                              groupName.trim().length > 0
                                  ? groupName.trim()
                                  : null,
                      });
            if (!mountedRef.current || !openRef.current) return;
            if (!result.ok) {
                setSubmitError(result.message);
                return;
            }
            onCreated(result.roomId);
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

    const primaryLabel = submitting
        ? mode === "direct"
            ? "Starting…"
            : "Creating…"
        : mode === "direct"
          ? "Start chat"
          : "Create group";

    return (
        <Modal
            open={open}
            onClose={() => {
                if (!submitting) onClose();
            }}
            breadcrumbs={["New chat"]}
            size="md"
            cancelAction={{
                label: "Cancel",
                onClick: onClose,
                disabled: submitting,
            }}
            primaryAction={{
                label: primaryLabel,
                icon: submitting ? (
                    <Loader2
                        aria-hidden="true"
                        className="h-4 w-4 animate-spin"
                    />
                ) : undefined,
                disabled: selectedPeople.length === 0 || submitting,
                "aria-busy": submitting || undefined,
                onClick: () => void handleSubmit(),
            }}
        >
            <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <ModalSegmentedToggle
                        value={mode}
                        onChange={handleModeChange}
                        disabled={submitting}
                        options={[
                            {
                                value: "direct",
                                label: "Direct message",
                                icon: MessageSquare,
                            },
                            {
                                value: "group",
                                label: "Group room",
                                icon: Users,
                            },
                        ]}
                    />
                </div>

                {mode === "group" && (
                    <div>
                        <FieldLabel htmlFor={groupNameId}>
                            Group name (optional)
                        </FieldLabel>
                        <FormTextInput
                            id={groupNameId}
                            value={groupName}
                            onChange={(event) => {
                                setGroupName(event.target.value);
                                setSubmitError(null);
                            }}
                            placeholder="Group name (optional)"
                            maxLength={MAX_ID}
                            aria-describedby={groupNameHelpId}
                            disabled={submitting}
                        />
                        <p
                            id={groupNameHelpId}
                            className="mt-1.5 text-xs text-gray-500"
                        >
                            {GROUP_NAME_VISIBILITY_NOTE}
                        </p>
                    </div>
                )}

                {selectedPeople.length > 0 && (
                    <section aria-label="Selected people" className="space-y-1.5">
                        <p className="text-xs font-medium text-gray-600">
                            {mode === "direct"
                                ? "Starting chat with"
                                : `Selected (${selectedPeople.length})`}
                        </p>
                        <ul className="space-y-1.5">
                            {selectedPeople.map((person) => (
                                <li
                                    key={person.user_id}
                                    className={cn(
                                        "flex items-start justify-between gap-2 rounded-xl px-3 py-2",
                                        LIQUID_GLASS_FLAT_CLASS,
                                    )}
                                >
                                    <div className="min-w-0 flex-1 space-y-0.5">
                                        {person.display_name && (
                                            <p className="text-sm font-medium text-gray-900 [overflow-wrap:anywhere]">
                                                {person.display_name}
                                            </p>
                                        )}
                                        <p className="text-xs text-gray-700 [overflow-wrap:anywhere]">
                                            {person.user_id}
                                        </p>
                                    </div>
                                    <GlassIconButtonUI
                                        aria-label={`Remove ${person.user_id}`}
                                        disabled={submitting}
                                        onClick={() =>
                                            handleRemovePerson(person.user_id)
                                        }
                                    >
                                        <X
                                            aria-hidden="true"
                                            className="h-3.5 w-3.5"
                                        />
                                    </GlassIconButtonUI>
                                </li>
                            ))}
                        </ul>
                    </section>
                )}

                <PeoplePickerSection
                    ownUserId={ownUserId}
                    selectedPeople={selectedPeople}
                    onTogglePerson={handleTogglePerson}
                    onLookupSelect={handleLookupSelect}
                    lookupProfile={lookupProfile}
                    lookupContextKey={mode}
                    listOrganizations={listOrganizations}
                    resolveContacts={resolveContacts}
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
