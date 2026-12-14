"use client";

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Building2, Users } from "lucide-react";
import { CheckSquare } from "@/app/components/ui/check-square";
import { EmptyState } from "@/app/components/ui/empty-state";
import { FieldLabel, FormTextInput } from "@/app/components/ui/form-field";
import {
    LIQUID_GLASS_MODAL_ROW_HOVER_CLASS,
    LIQUID_GLASS_MODAL_ROW_SELECTED_CLASS,
} from "@/app/components/ui/liquid-surface";
import { SearchBar } from "@/app/components/ui/search-bar";
import { ModalSelect } from "@/app/components/modals/ModalSelect";
import { SkeletonLine } from "@/app/components/shared/TablePrimitive";
import { isUserId } from "@/app/lib/chat/matrix/validate";
import {
    EXACT_ID_HELPER_TEXT,
    type ProfileLookupResult,
} from "@/app/lib/chat/roomActions";
import { listOrgs, resolveMatrixContacts } from "@/app/lib/mikeApi";
import { userFacingApiError } from "@/app/lib/userFacingError";
import { cn } from "@/app/lib/utils";
import { PillButtonUI } from "@/shared/ui/PillButtonUI";
import { TextButtonUI } from "@/shared/ui/TextButtonUI";
import type {
    MatrixContact,
    MatrixContactsResolveRequest,
    MatrixContactsResolveResponse,
} from "@mike/contracts";
import type { ChatOrganization } from "./types";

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
    lookupContextKey?: string;
    listOrganizations?: () => Promise<readonly ChatOrganization[]>;
    resolveContacts?: (
        request: MatrixContactsResolveRequest,
        signal?: AbortSignal,
    ) => Promise<MatrixContactsResolveResponse>;
    excludedUserIds?: ReadonlySet<string>;
    disabled?: boolean;
}

const CONTACTS_PAGE_LIMIT = 50;

export function PeoplePickerSection({
    ownUserId,
    selectedPeople,
    onTogglePerson,
    onLookupSelect,
    lookupProfile,
    lookupContextKey,
    listOrganizations,
    resolveContacts,
    excludedUserIds,
    disabled = false,
}: PeoplePickerSectionProps) {
    const orgSelectId = useId();
    const exactIdInputId = useId();
    const exactIdHelpId = useId();

    const loadOrgs = listOrganizations ?? listOrgs;
    const fetchContacts = resolveContacts ?? resolveMatrixContacts;
    const loadOrgsRef = useRef(loadOrgs);
    const fetchContactsRef = useRef(fetchContacts);

    useEffect(() => {
        loadOrgsRef.current = loadOrgs;
        fetchContactsRef.current = fetchContacts;
    }, [loadOrgs, fetchContacts]);

    const [orgs, setOrgs] = useState<readonly ChatOrganization[]>([]);
    const [orgsLoading, setOrgsLoading] = useState(true);
    const [orgsError, setOrgsError] = useState<string | null>(null);
    const [orgsAttempt, setOrgsAttempt] = useState(0);
    const [selectedOrgId, setSelectedOrgId] = useState("");

    const [query, setQuery] = useState("");
    const [contacts, setContacts] = useState<readonly MatrixContact[]>([]);
    const [nextCursor, setNextCursor] = useState<string | null>(null);
    const [contactsLoading, setContactsLoading] = useState(false);
    const [loadingMore, setLoadingMore] = useState(false);
    const [contactsError, setContactsError] = useState<string | null>(null);
    const [contactsAttempt, setContactsAttempt] = useState(0);

    const [exactId, setExactId] = useState("");
    const [lookingUp, setLookingUp] = useState(false);
    const [exactIdError, setExactIdError] = useState<string | null>(null);
    const [failedLookupId, setFailedLookupId] = useState<string | null>(null);

    const mountedRef = useRef(true);
    const contactsEpochRef = useRef(0);
    const loadMoreAbortRef = useRef<AbortController | null>(null);
    const lookupEpochRef = useRef(0);
    const prevLookupContextKeyRef = useRef(lookupContextKey);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            contactsEpochRef.current += 1;
            lookupEpochRef.current += 1;
            loadMoreAbortRef.current?.abort();
            loadMoreAbortRef.current = null;
        };
    }, []);

    useEffect(() => {
        if (prevLookupContextKeyRef.current === lookupContextKey) return;
        prevLookupContextKeyRef.current = lookupContextKey;
        lookupEpochRef.current += 1;
        setLookingUp(false);
        setExactIdError(null);
        setFailedLookupId(null);
    }, [lookupContextKey]);

    const selectedIds = useMemo(
        () => new Set(selectedPeople.map((p) => p.user_id)),
        [selectedPeople],
    );

    const visibleContacts = useMemo(
        () =>
            ownUserId
                ? contacts.filter((c) => c.user_id !== ownUserId)
                : contacts,
        [contacts, ownUserId],
    );

    useEffect(() => {
        let cancelled = false;
        loadOrgsRef
            .current()
            .then((list) => {
                if (cancelled) return;
                setOrgs(list);
                const nextOrgId = list[0]?.id ?? "";
                setSelectedOrgId((prev) =>
                    prev && list.some((o) => o.id === prev) ? prev : nextOrgId,
                );
                if (nextOrgId) {
                    setContactsLoading(true);
                }
                setOrgsError(null);
                setOrgsLoading(false);
            })
            .catch((err: unknown) => {
                if (cancelled) return;
                setOrgsError(
                    userFacingApiError(
                        err,
                        "Could not load organisations. Try again.",
                    ),
                );
                setOrgsLoading(false);
            });
        return () => {
            cancelled = true;
        };
    }, [orgsAttempt]);

    useEffect(() => {
        if (!selectedOrgId) return;
        let cancelled = false;
        const controller = new AbortController();
        const trimmed = query.trim();

        const run = () => {
            fetchContactsRef
                .current(
                    {
                        org_id: selectedOrgId,
                        ...(trimmed ? { query: trimmed } : {}),
                        limit: CONTACTS_PAGE_LIMIT,
                    },
                    controller.signal,
                )
                .then((res) => {
                    if (cancelled) return;
                    setContacts(res.contacts);
                    setNextCursor(res.next_cursor);
                    setContactsError(null);
                    setContactsLoading(false);
                })
                .catch((err: unknown) => {
                    if (cancelled || controller.signal.aborted) return;
                    setContactsError(
                        userFacingApiError(
                            err,
                            "Could not load colleagues. Try again.",
                        ),
                    );
                    setContactsLoading(false);
                });
        };

        if (trimmed.length === 0) {
            run();
            return () => {
                cancelled = true;
                controller.abort();
            };
        }

        const timer = window.setTimeout(run, 150);
        return () => {
            cancelled = true;
            window.clearTimeout(timer);
            controller.abort();
        };
    }, [selectedOrgId, query, contactsAttempt]);

    function abortInFlightLoadMore() {
        contactsEpochRef.current += 1;
        loadMoreAbortRef.current?.abort();
        loadMoreAbortRef.current = null;
        setLoadingMore(false);
    }

    function handleOrgChange(orgId: string) {
        if (orgId === selectedOrgId) return;
        abortInFlightLoadMore();
        setSelectedOrgId(orgId);
        setContacts([]);
        setNextCursor(null);
        setContactsError(null);
        setContactsLoading(true);
    }

    function handleQueryChange(next: string) {
        abortInFlightLoadMore();
        setQuery(next);
        if (selectedOrgId) {
            setContactsError(null);
            setContactsLoading(true);
        }
    }

    function handleRetryOrgs() {
        setOrgsError(null);
        setOrgsLoading(true);
        setOrgsAttempt((n) => n + 1);
    }

    function handleRetryContacts() {
        abortInFlightLoadMore();
        setContactsError(null);
        setContactsLoading(true);
        setContactsAttempt((n) => n + 1);
    }

    async function handleLoadMore() {
        if (!selectedOrgId || !nextCursor || loadingMore) return;
        loadMoreAbortRef.current?.abort();
        const controller = new AbortController();
        loadMoreAbortRef.current = controller;
        const epoch = contactsEpochRef.current;
        setLoadingMore(true);
        const trimmed = query.trim();
        try {
            const res = await fetchContacts(
                {
                    org_id: selectedOrgId,
                    ...(trimmed ? { query: trimmed } : {}),
                    cursor: nextCursor,
                    limit: CONTACTS_PAGE_LIMIT,
                },
                controller.signal,
            );
            if (
                !mountedRef.current ||
                controller.signal.aborted ||
                contactsEpochRef.current !== epoch
            ) {
                return;
            }
            setContacts((prev) => {
                const seen = new Set(prev.map((c) => c.user_id));
                const added = res.contacts.filter((c) => !seen.has(c.user_id));
                return [...prev, ...added];
            });
            setNextCursor(res.next_cursor);
            setContactsError(null);
        } catch (err: unknown) {
            if (
                !mountedRef.current ||
                controller.signal.aborted ||
                contactsEpochRef.current !== epoch
            ) {
                return;
            }
            setContactsError(
                userFacingApiError(
                    err,
                    "Could not load more colleagues. Try again.",
                ),
            );
        } finally {
            if (loadMoreAbortRef.current === controller) {
                loadMoreAbortRef.current = null;
            }
            if (
                mountedRef.current &&
                !controller.signal.aborted &&
                contactsEpochRef.current === epoch
            ) {
                setLoadingMore(false);
            }
        }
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

    const selectedOrg = orgs.find((o) => o.id === selectedOrgId);

    return (
        <div className="flex flex-col gap-4">
            {/* Colleagues in one organisation */}
            <section aria-label="Colleagues" className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                    <FieldLabel as="p">Colleagues in your organisation</FieldLabel>
                </div>

                {orgsLoading ? (
                    <div
                        role="status"
                        aria-label="Loading colleagues"
                        className="space-y-2 py-1"
                    >
                        <SkeletonLine className="h-9 w-full rounded-xl" />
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
                ) : orgsError ? (
                    <div
                        role="alert"
                        className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-red-50 px-3 py-2 text-xs text-red-700"
                    >
                        <span className="min-w-0 [overflow-wrap:anywhere]">
                            {orgsError}
                        </span>
                        <TextButtonUI
                            size="sm"
                            onClick={handleRetryOrgs}
                            disabled={disabled}
                        >
                            Try again
                        </TextButtonUI>
                    </div>
                ) : orgs.length === 0 ? (
                    <p className="text-xs text-gray-500">
                        No organisations found for your account. Enter someone&apos;s
                        full chat address below to start a conversation.
                    </p>
                ) : (
                    <>
                        {orgs.length > 1 ? (
                            <div>
                                <label
                                    htmlFor={orgSelectId}
                                    className="mb-1 block text-xs text-gray-500"
                                >
                                    Organisation
                                </label>
                                <ModalSelect
                                    id={orgSelectId}
                                    aria-label="Organisation"
                                    value={selectedOrgId}
                                    options={orgs.map((org) => ({
                                        value: org.id,
                                        label: org.name,
                                        icon: Building2,
                                    }))}
                                    onChange={handleOrgChange}
                                    disabled={disabled}
                                />
                            </div>
                        ) : (
                            selectedOrg && (
                                <div className="flex items-center gap-1.5 text-xs text-gray-600">
                                    <Building2
                                        aria-hidden="true"
                                        className="h-3.5 w-3.5 shrink-0 text-gray-500"
                                    />
                                    <span className="min-w-0 font-medium [overflow-wrap:anywhere]">
                                        {selectedOrg.name}
                                    </span>
                                </div>
                            )
                        )}

                        <SearchBar
                            size="sm"
                            value={query}
                            onValueChange={handleQueryChange}
                            label="Search colleagues"
                            placeholder="Search colleagues by name or email…"
                            disabled={disabled}
                        />

                        {contactsLoading ? (
                            <div
                                role="status"
                                aria-label="Loading colleagues"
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
                        ) : visibleContacts.length === 0 ? (
                            <div className="py-4">
                                <EmptyState
                                    icon={<Users className="text-gray-400" />}
                                    title={
                                        query.trim()
                                            ? "No matching colleagues"
                                            : "No colleagues with chat yet"
                                    }
                                    description={
                                        query.trim()
                                            ? "Try another name or email, or enter their full chat address below."
                                            : "Members of this organisation who have opened chat will appear here."
                                    }
                                />
                            </div>
                        ) : (
                            <div className="space-y-1">
                                <ul className="max-h-48 space-y-1 overflow-y-auto pr-0.5">
                                    {visibleContacts.map((contact) => {
                                        const isSelected = selectedIds.has(
                                            contact.user_id,
                                        );
                                        const isExcluded =
                                            excludedUserIds?.has(
                                                contact.user_id,
                                            ) ?? false;
                                        return (
                                            <li key={contact.user_id}>
                                                <button
                                                    type="button"
                                                    disabled={
                                                        disabled || isExcluded
                                                    }
                                                    aria-pressed={isSelected}
                                                    onClick={() =>
                                                        onTogglePerson(contact)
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
                                                                {
                                                                    contact.display_name
                                                                }
                                                            </p>
                                                        )}
                                                        <p className="text-xs text-gray-700 [overflow-wrap:anywhere]">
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
                                {nextCursor && (
                                    <div className="pt-1">
                                        <TextButtonUI
                                            size="sm"
                                            loading={loadingMore}
                                            disabled={disabled}
                                            onClick={() =>
                                                void handleLoadMore()
                                            }
                                        >
                                            Show more colleagues
                                        </TextButtonUI>
                                    </div>
                                )}
                            </div>
                        )}
                    </>
                )}
            </section>

            {/* Exact-ID entry for another server */}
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
