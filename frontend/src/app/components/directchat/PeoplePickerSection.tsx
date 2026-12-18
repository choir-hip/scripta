"use client";

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Users } from "lucide-react";
import { CheckSquare } from "@/app/components/ui/check-square";
import { EmptyState } from "@/app/components/ui/empty-state";
import { FieldLabel, FormTextInput } from "@/app/components/ui/form-field";
import {
    LIQUID_GLASS_MODAL_ROW_HOVER_CLASS,
    LIQUID_GLASS_MODAL_ROW_SELECTED_CLASS,
} from "@/app/components/ui/liquid-surface";
import { SearchBar } from "@/app/components/ui/search-bar";
import { SkeletonLine } from "@/app/components/shared/TablePrimitive";
import { isUserId } from "@/app/lib/chat/matrix/validate";
import {
    EXACT_ID_HELPER_TEXT,
    type ProfileLookupResult,
} from "@/app/lib/chat/roomActions";
import { searchMatrixContacts } from "@/app/lib/mikeApi";
import { userFacingApiError } from "@/app/lib/userFacingError";
import { cn } from "@/app/lib/utils";
import { PillButtonUI } from "@/shared/ui/PillButtonUI";
import { TextButtonUI } from "@/shared/ui/TextButtonUI";
import type {
    MatrixContact,
    MatrixContactsSearchRequest,
    MatrixContactsSearchResponse,
} from "@mike/contracts";

export interface SelectedChatPerson {
    readonly user_id: string;
    readonly display_name: string | null;
}

interface PeoplePickerSectionProps {
    ownUserId: string;
    selectedPeople: readonly SelectedChatPerson[];
    onTogglePerson: (person: SelectedChatPerson) => void;
    onLookupSelect: (person: SelectedChatPerson) => void;
    lookupProfile: (userId: string) => Promise<ProfileLookupResult>;
    searchContacts?: (
        request: MatrixContactsSearchRequest,
        signal?: AbortSignal,
    ) => Promise<MatrixContactsSearchResponse>;
    excludedUserIds?: ReadonlySet<string>;
    disabled?: boolean;
}

const MIN_QUERY = 2;
const SEARCH_LIMIT = 20;

export function PeoplePickerSection({
    ownUserId,
    selectedPeople,
    onTogglePerson,
    onLookupSelect,
    lookupProfile,
    searchContacts,
    excludedUserIds,
    disabled = false,
}: PeoplePickerSectionProps) {
    const exactIdInputId = useId();
    const exactIdHelpId = useId();
    const fetchContacts = searchContacts ?? searchMatrixContacts;

    const [query, setQuery] = useState("");
    const [contacts, setContacts] = useState<readonly MatrixContact[]>([]);
    const [contactsLoading, setContactsLoading] = useState(false);
    const [contactsError, setContactsError] = useState<string | null>(null);
    const [contactsAttempt, setContactsAttempt] = useState(0);

    const [exactId, setExactId] = useState("");
    const [lookingUp, setLookingUp] = useState(false);
    const [exactIdError, setExactIdError] = useState<string | null>(null);
    const [failedLookupId, setFailedLookupId] = useState<string | null>(null);

    const mountedRef = useRef(true);
    const lookupEpochRef = useRef(0);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            lookupEpochRef.current += 1;
        };
    }, []);

    const selectedIds = useMemo(
        () => new Set(selectedPeople.map((p) => p.user_id)),
        [selectedPeople],
    );

    const trimmedQuery = query.trim();
    const isFullAddress =
        trimmedQuery.startsWith("@") && trimmedQuery.includes(":");

    useEffect(() => {
        if (!trimmedQuery || trimmedQuery.length < MIN_QUERY || isFullAddress) {
            setContacts([]);
            setContactsError(null);
            setContactsLoading(false);
            return;
        }
        let cancelled = false;
        const controller = new AbortController();
        const timer = window.setTimeout(() => {
            setContactsLoading(true);
            setContactsError(null);
            fetchContacts(
                { query: trimmedQuery, limit: SEARCH_LIMIT },
                controller.signal,
            )
                .then((res) => {
                    if (cancelled) return;
                    setContacts(res.contacts ?? []);
                    setContactsLoading(false);
                })
                .catch((err: unknown) => {
                    if (cancelled || controller.signal.aborted) return;
                    setContacts([]);
                    setContactsError(
                        userFacingApiError(
                            err,
                            "Could not search people. Try again.",
                        ),
                    );
                    setContactsLoading(false);
                });
        }, 150);
        return () => {
            cancelled = true;
            window.clearTimeout(timer);
            controller.abort();
        };
    }, [trimmedQuery, isFullAddress, fetchContacts, contactsAttempt]);

    function handleRetryContacts() {
        setContactsAttempt((n) => n + 1);
    }

    async function handleLookupExactId() {
        if (disabled || lookingUp) return;
        const trimmed = exactId.trim();
        if (!isUserId(trimmed)) {
            setExactIdError(
                "Enter a full chat address, like @name:their-server.",
            );
            setFailedLookupId(null);
            return;
        }
        if (trimmed === ownUserId) {
            setExactIdError("That is your own chat address.");
            setFailedLookupId(null);
            return;
        }
        if (excludedUserIds?.has(trimmed)) {
            setExactIdError("That person is already in this room.");
            setFailedLookupId(null);
            return;
        }
        const epoch = lookupEpochRef.current;
        setExactIdError(null);
        setFailedLookupId(null);
        setLookingUp(true);
        try {
            const res = await lookupProfile(trimmed);
            if (!mountedRef.current || lookupEpochRef.current !== epoch) {
                return;
            }
            if (!res.ok) {
                setExactIdError(res.message);
                setFailedLookupId(
                    res.code === "federation-unreachable" ? trimmed : null,
                );
                return;
            }
            onLookupSelect({
                user_id: res.userId,
                display_name: res.displayName,
            });
            setExactId("");
            setExactIdError(null);
            setFailedLookupId(null);
        } catch (err: unknown) {
            if (!mountedRef.current || lookupEpochRef.current !== epoch) {
                return;
            }
            setExactIdError(
                userFacingApiError(
                    err,
                    "Could not look up that address. Please try again.",
                ),
            );
            setFailedLookupId(null);
        } finally {
            if (mountedRef.current && lookupEpochRef.current === epoch) {
                setLookingUp(false);
            }
        }
    }

    function handleAddWithoutProfile() {
        if (disabled || lookingUp) return;
        const trimmed = exactId.trim();
        if (
            !failedLookupId ||
            trimmed !== failedLookupId ||
            !isUserId(trimmed) ||
            trimmed === ownUserId ||
            excludedUserIds?.has(trimmed)
        ) {
            return;
        }
        onLookupSelect({
            user_id: trimmed,
            display_name: null,
        });
        setExactId("");
        setExactIdError(null);
        setFailedLookupId(null);
    }

    function handleExactIdKeyDown(event: KeyboardEvent<HTMLInputElement>) {
        if (event.key === "Enter") {
            event.preventDefault();
            void handleLookupExactId();
        }
    }

    return (
        <div className="flex flex-col gap-4">
            <section aria-label="People on this server" className="space-y-2.5">
                <FieldLabel as="p">Find people on this server</FieldLabel>
                <p className="text-xs text-gray-500">
                    Search by chat name or full email address.
                </p>
                <SearchBar
                    size="sm"
                    value={query}
                    onValueChange={setQuery}
                    label="Search people"
                    placeholder="Chat name or full email"
                    disabled={disabled}
                />

                {isFullAddress ? (
                    <p className="text-xs text-gray-500">
                        Use “Add by chat address” below for a full chat
                        address.
                    </p>
                ) : !trimmedQuery || trimmedQuery.length < MIN_QUERY ? (
                    <p className="text-xs text-gray-500">
                        Type at least {MIN_QUERY} characters to search.
                    </p>
                ) : contactsLoading ? (
                    <div
                        role="status"
                        aria-label="Loading people"
                        className="space-y-2 py-1"
                    >
                        {[0, 1, 2].map((idx) => (
                            <div
                                key={idx}
                                className="flex items-start gap-2.5 rounded-xl px-3 py-2"
                            >
                                <SkeletonLine className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded" />
                                <div className="min-w-0 flex-1 space-y-1.5">
                                    <SkeletonLine className="h-3.5 w-1/3" />
                                    <SkeletonLine className="h-3 w-2/3" />
                                </div>
                            </div>
                        ))}
                    </div>
                ) : contactsError ? (
                    <div
                        role="alert"
                        className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-red-50 px-3 py-2 text-xs text-red-700"
                    >
                        <span className="min-w-0 [overflow-wrap:anywhere]">
                            {contactsError}
                        </span>
                        <TextButtonUI
                            size="sm"
                            onClick={handleRetryContacts}
                            disabled={disabled}
                        >
                            Try again
                        </TextButtonUI>
                    </div>
                ) : contacts.length === 0 ? (
                    <div className="py-3">
                        <EmptyState
                            icon={<Users className="text-gray-400" />}
                            title="No people found"
                            description="Try another chat name or full email, or add by full chat address below."
                        />
                    </div>
                ) : (
                    <ul className="max-h-56 space-y-1 overflow-y-auto pr-0.5">
                        {contacts.map((contact) => {
                            const isSelected = selectedIds.has(contact.user_id);
                            const isExcluded =
                                excludedUserIds?.has(contact.user_id) ?? false;
                            return (
                                <li key={contact.user_id}>
                                    <button
                                        type="button"
                                        disabled={disabled || isExcluded}
                                        aria-pressed={isSelected}
                                        onClick={() =>
                                            onTogglePerson({
                                                user_id: contact.user_id,
                                                display_name:
                                                    contact.display_name,
                                            })
                                        }
                                        className={cn(
                                            "flex w-full items-start gap-2.5 rounded-xl px-3 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-60",
                                            isSelected
                                                ? LIQUID_GLASS_MODAL_ROW_SELECTED_CLASS
                                                : LIQUID_GLASS_MODAL_ROW_HOVER_CLASS,
                                        )}
                                    >
                                        <CheckSquare
                                            state={
                                                isSelected
                                                    ? "checked"
                                                    : "unchecked"
                                            }
                                            muted={isExcluded}
                                            className="mt-0.5"
                                        />
                                        <div className="min-w-0 flex-1 space-y-0.5">
                                            {contact.display_name && (
                                                <p className="text-sm font-medium text-gray-900 [overflow-wrap:anywhere]">
                                                    {contact.display_name}
                                                </p>
                                            )}
                                            {contact.handle && (
                                                <p className="text-xs font-medium text-gray-700 [overflow-wrap:anywhere]">
                                                    @{contact.handle}
                                                </p>
                                            )}
                                            <p className="text-xs text-gray-600 [overflow-wrap:anywhere]">
                                                {contact.user_id}
                                            </p>
                                            {isExcluded && (
                                                <p className="text-[11px] text-gray-500">
                                                    Already in room
                                                </p>
                                            )}
                                        </div>
                                    </button>
                                </li>
                            );
                        })}
                    </ul>
                )}
            </section>

            <section
                aria-label="Add by chat address"
                className="border-t border-gray-200/80 pt-3"
            >
                <FieldLabel htmlFor={exactIdInputId}>
                    Add someone on another server
                </FieldLabel>
                <p id={exactIdHelpId} className="mb-2 text-xs text-gray-500">
                    {EXACT_ID_HELPER_TEXT}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                    <div className="min-w-0 flex-1">
                        <FormTextInput
                            id={exactIdInputId}
                            value={exactId}
                            onChange={(event) => {
                                setExactId(event.target.value);
                                setExactIdError(null);
                                setFailedLookupId(null);
                            }}
                            onKeyDown={handleExactIdKeyDown}
                            placeholder="@name:their-server"
                            aria-describedby={exactIdHelpId}
                            disabled={disabled || lookingUp}
                        />
                    </div>
                    <PillButtonUI
                        type="button"
                        tone="white"
                        size="sm"
                        loading={lookingUp}
                        disabled={disabled || exactId.trim().length === 0}
                        onClick={() => void handleLookupExactId()}
                    >
                        Look up
                    </PillButtonUI>
                </div>
                {exactIdError && (
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                        <p
                            role="alert"
                            className="min-w-0 flex-1 text-xs text-red-700 [overflow-wrap:anywhere]"
                        >
                            {exactIdError}
                        </p>
                        {failedLookupId !== null &&
                            exactId.trim() === failedLookupId && (
                                <TextButtonUI
                                    size="xs"
                                    disabled={disabled || lookingUp}
                                    onClick={handleAddWithoutProfile}
                                >
                                    Add anyway
                                </TextButtonUI>
                            )}
                    </div>
                )}
            </section>
        </div>
    );
}
