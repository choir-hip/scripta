/**
 * Scripta API client — all browser requests use the same-origin `/api` gateway.
 * Authentication is carried only by the backend-managed HttpOnly cookie.
 */

import { sealSecret } from "@/app/lib/vault/seal";
import { isPanelDocument } from "@/app/components/shared/types";
import { authenticatedFetch } from "@/app/lib/authEvents";
import {
    markErrorHandled,
    reportApiFailure,
    reportNetworkFailure,
    trackPendingRequest,
} from "@/app/lib/errorReporting";
import {
    UploadBatchError,
    createControlRequestRetryPolicy,
    failedUploadMessage,
    firstUploadResult,
    uploadFilesWithSessionCore,
    type UploadOutcome,
    type UploadProgress,
    type UploadProgressStatus,
    type UploadSessionInput,
    type UploadSessionPurpose,
} from "@/shared/api/uploadSessionClient";
// The role vocabulary is defined once, next to the capability matrix that
// gives it meaning, and re-exported here so API consumers do not need two
// imports to describe one row.
import type {
    OrgRole,
    OrganizationAccessOverride,
    ProjectRole,
} from "@/app/lib/permissions";

export type { OrgRole, ProjectRole };
export type AccessAssignmentRole = OrganizationAccessOverride;
import type {
    AskInputResponseItem,
    AssistantEvent,
    Chat,
    ChatDetailOut,
    ThreadAuthor,
    ActiveAssistantTurn,
    Citation,
    CreatePublicationInput,
    UpdatePublicationInput,
    Document,
    Folder,
    LibraryFolder,
    Message,
    MessageFile,
    PanelDocument,
    OpenSourceWorkflowContributorMode,
    OpenSourceWorkflowResponse,
    Project,
    Publication,
    PublishingConfig,
    QuickAction,
    Workflow,
    WorkflowAddon,
    WorkflowContributor,
    TabularReview,
    TabularReviewDetailOut,
} from "@/app/components/shared/types";
import type { VoicePrice } from "@/app/lib/voice/pricing";
import type {
    AcceptTermsRequest,
    ArtifactEmbedKind,
    ComputerDevice,
    CorpusPublicationReceipt,
    CorpusPublicationRequest,
    CreateSafetyBlockRequest,
    CreateSafetyReportRequest,
    CreatedComputerDevice,
    DeliverEmbedResponse,
    MatrixAccountResponse,
    MatrixChatHandleResponse,
    MatrixContact,
    MatrixContactsSearchRequest,
    MatrixContactsSearchResponse,
    MatrixDevice,
    MatrixDevicesRemovedResponse,
    MatrixDevicesResponse,
    MatrixSessionResponse,
    MessageOrigin,
    OwnerDeliverEmbedRequest,
    SafetyBlockEntry,
    SafetyReportResponse,
    TermsAcceptanceStatusResponse,
} from "@mike/contracts";

export { UploadBatchError };
export { failedUploadMessage };
export type {
    UploadOutcome,
    UploadProgress,
    UploadProgressStatus,
    UploadSessionInput,
};

type AskInputsResponsePayload = {
    assistant_message_id: string;
    ask_event_id: string;
    responses: AskInputResponseItem[];
};

// Server-side shape before mapping
interface ServerMessage {
    id: string;
    chat_id: string;
    role: "user" | "assistant";
    content: string | AssistantEvent[] | null;
    files?: MessageFile[] | null;
    workflow?: { id: string; title: string } | null;
    citations?: Citation[] | null;
    created_at: string;
    /** Who sent it; on shared threads, not always the reader. */
    author_user_id?: string | null;
}
interface ServerChatDetailOut {
    chat: Chat;
    /** The caller's standing on this chat, served alongside the row. */
    is_owner?: boolean;
    access_role?: "owner" | "editor" | "viewer";
    messages: ServerMessage[];
    /**
     * Per-message branch position on the caller's active path, keyed by
     * message id (1-based; totals count every persisted sibling).
     */
    siblings?: Record<string, { index: number; total: number }>;
    active_turn?: ActiveAssistantTurn | null;
    /** Name and email of each author on the transcript, by user id. */
    authors?: Record<string, { name: string | null; email: string | null }>;
    /** Whose turn is generating in the thread now, on any server. */
    generating?: { user_id: string | null; since: string | null } | null;
}

export const API_BASE = "/api";
/**
 * Every API call goes through here so a transport failure (the request
 * never got an HTTP response) is reported once, tagged with the endpoint,
 * before it propagates as the bare TypeError the browser throws.
 */
const apiFetch: typeof fetch = async (input, init) => {
    const release = trackPendingRequest();
    try {
        return await authenticatedFetch(input, init);
    } catch (error) {
        // Stopping a stream or leaving a screen is expected. Abort reasons
        // may be arbitrary values, so the signal also covers custom reasons.
        if (
            init?.signal?.aborted ||
            (typeof error === "object" &&
                error !== null &&
                "name" in error &&
                error.name === "AbortError")
        ) {
            throw error;
        }
        reportNetworkFailure(error, {
            method: init?.method ?? "GET",
            url: String(input),
        });
        throw error;
    } finally {
        release();
    }
};
const isDev = process.env.NODE_ENV !== "production";
const devLog = (...args: Parameters<typeof console.log>) => {
    if (isDev) console.log(...args);
};

export class MikeApiError extends Error {
    status: number;
    code: string | null;
    requestId: string | null;

    constructor(args: {
        message: string;
        status: number;
        code?: string | null;
        requestId?: string | null;
    }) {
        super(args.message);
        this.name = "MikeApiError";
        this.status = args.status;
        this.code = args.code ?? null;
        this.requestId = args.requestId ?? null;
    }
}

export const INTERNAL_ERROR_MESSAGE = "Something went wrong. Please try again.";
export const MALFORMED_ERROR_RESPONSE_MESSAGE =
    "The request could not be completed. Please try again.";
/**
 * The backend's answer when its database is missing a migration (PGRST202/
 * 204/205, 42P01). Unlike other 5xx it tells the user something actionable
 * — contact whoever runs the server — so it is shown instead of the generic
 * fallback (see userFacingApiError).
 */
export const SCHEMA_OUT_OF_DATE_CODE = "schema_out_of_date";
export const SCHEMA_OUT_OF_DATE_MESSAGE =
    "The server's database needs an update before this can load. Please contact your administrator.";
/**
 * The Next gateway's answer (503, Retry-After) when it cannot reach the
 * backend at all (ECONNREFUSED and friends). The gateway reports it once
 * per outage; the user can only wait and retry.
 */
export const UPSTREAM_UNAVAILABLE_CODE = "upstream_unavailable";
export const UPSTREAM_UNAVAILABLE_MESSAGE =
    "The server is temporarily unreachable. Please try again shortly.";
/**
 * 5xx codes that the server side (backend or gateway) has already reported
 * to Sentry, and that carry a message worth showing instead of the generic
 * fallback. The browser shows the message and does not report them again.
 */
const REPORTED_UPSTREAM_MESSAGES: Readonly<Record<string, string>> = {
    [SCHEMA_OUT_OF_DATE_CODE]: SCHEMA_OUT_OF_DATE_MESSAGE,
    [UPSTREAM_UNAVAILABLE_CODE]: UPSTREAM_UNAVAILABLE_MESSAGE,
};

/** The fixed user-facing message for a server-reported code, or null. */
export function reportedUpstreamMessage(code: string): string | null {
    return Object.hasOwn(REPORTED_UPSTREAM_MESSAGES, code)
        ? REPORTED_UPSTREAM_MESSAGES[code]
        : null;
}

export function isMfaRequiredError(error: unknown) {
    return (
        error instanceof MikeApiError &&
        error.status === 403 &&
        error.code === "mfa_verification_required"
    );
}

async function apiRequest<T>(path: string, init?: RequestInit): Promise<T> {
    const { headers: initHeaders, ...restInit } = init ?? {};
    const response = await apiFetch(`${API_BASE}${path}`, {
        cache: "no-store",
        ...restInit,
        headers: {
            Accept: "application/json",
            ...(initHeaders as Record<string, string> | undefined),
        },
    });

    if (!response.ok) {
        throw await toApiError(response, path, restInit.method ?? "GET");
    }

    if (
        response.status === 204 ||
        response.headers.get("content-length") === "0"
    ) {
        return undefined as T;
    }

    return (await response.json()) as T;
}

/**
 * Every upload entry point takes the same options bag so a caller can watch
 * progress and cancel the batch (an unmounting screen, a "stop" control)
 * without reaching past the API layer.
 */
export type UploadRequestOptions<T> = {
    onProgress?: (progress: UploadProgress<T>) => void;
    signal?: AbortSignal;
};

export async function uploadFilesWithSession<T>(args: {
    purpose: UploadSessionPurpose;
    destination: Record<string, unknown>;
    files: UploadSessionInput[];
    signal?: AbortSignal;
    onProgress?: (progress: UploadProgress<T>) => void;
}): Promise<UploadOutcome<T>[]> {
    return uploadFilesWithSessionCore<T>({
        ...args,
        transport: {
            apiRequest,
            fetchStorage: (...fetchArgs) => fetch(...fetchArgs),
            shouldRetryControlRequest: createControlRequestRetryPolicy(
                (error) =>
                    error instanceof MikeApiError
                        ? { status: error.status, code: error.code }
                        : null,
            ),
        },
    });
}

async function apiBlobRequest(path: string): Promise<{
    blob: Blob;
    filename: string | null;
}> {
    const response = await apiFetch(`${API_BASE}${path}`, {
        cache: "no-store",
        headers: {
            Accept: "application/json",
        },
    });

    if (!response.ok) {
        throw await toApiError(response, path);
    }

    const disposition = response.headers.get("content-disposition") ?? "";
    const filenameMatch = disposition.match(/filename="?([^";]+)"?/i);
    return {
        blob: await response.blob(),
        filename: filenameMatch?.[1] ?? null,
    };
}

async function toApiError(
    response: Response,
    path: string,
    method = "GET",
) {
    const text = await response.text();
    try {
        const parsed = JSON.parse(text) as {
            detail?: unknown;
            code?: unknown;
            request_id?: unknown;
        };
        const requestId =
            typeof parsed.request_id === "string"
                ? parsed.request_id
                : response.headers.get("x-request-id");
        devLog("[mike-api] non-ok response", {
            path,
            status: response.status,
            code: parsed.code,
            requestId,
        });
        const code = typeof parsed.code === "string" ? parsed.code : null;
        const upstreamMessage = code ? reportedUpstreamMessage(code) : null;
        if (upstreamMessage) {
            // The backend (schema_out_of_date) or the gateway
            // (upstream_unavailable) has already reported this failure once,
            // with detail the browser cannot see. A browser copy would be one
            // more event per endpoint per page view for the same incident —
            // the per-route fan-out again — so it is only marked: a screen's
            // console.error of it is not bridged either. The message is
            // ours, not the body's `detail`.
            const upstreamError = new MikeApiError({
                status: response.status,
                code,
                requestId,
                message: upstreamMessage,
            });
            markErrorHandled(upstreamError);
            return upstreamError;
        }
        const apiError = new MikeApiError({
            status: response.status,
            code,
            requestId,
            // A 4xx whose body carries no usable `detail` is a malformed
            // error response, and it is treated as one. `API error: 409` used
            // to be produced here instead — and because a 4xx message is the
            // one userFacingApiError shows VERBATIM (on the assumption that a
            // 4xx says something the user can act on), it reached the screen:
            // "Account not deleted / API error: 409". The catch arm below
            // already has the right sentence for "the server did not tell us
            // what went wrong"; this arm now uses it too.
            message:
                response.status >= 500
                    ? INTERNAL_ERROR_MESSAGE
                    : typeof parsed.detail === "string" && parsed.detail
                      ? parsed.detail
                      : MALFORMED_ERROR_RESPONSE_MESSAGE,
        });
        // 4xx are intentional answers (validation, permissions) and are
        // shown to the user; 5xx are failures worth an alert, correlated to
        // the backend's own event by request id.
        if (response.status >= 500) {
            reportApiFailure({
                path,
                method,
                status: response.status,
                code: apiError.code,
                requestId,
                error: apiError,
            });
        }
        return apiError;
    } catch {
        devLog("[mike-api] non-ok non-json response", {
            path,
            status: response.status,
            requestId: response.headers.get("x-request-id"),
        });
        const apiError = new MikeApiError({
            status: response.status,
            requestId: response.headers.get("x-request-id"),
            message:
                response.status >= 500
                    ? INTERNAL_ERROR_MESSAGE
                    : MALFORMED_ERROR_RESPONSE_MESSAGE,
        });
        if (response.status >= 500) {
            reportApiFailure({
                path,
                method,
                status: response.status,
                requestId: apiError.requestId,
                error: apiError,
            });
        }
        return apiError;
    }
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

export async function listProjects(options?: {
    includeDocuments?: boolean;
}): Promise<Project[]> {
    const query = options?.includeDocuments ? "?include=documents" : "";
    return apiRequest<Project[]>(`/projects${query}`);
}

// Paginated overview sibling of listProjects(), used by ProjectsOverview.tsx.
// Deliberately a separate function, not an overload of listProjects — the
// backend route decides whether to paginate based on whether any of these
// query params are present at all, so listProjects() must keep sending none
// of them (legacy project pickers still need the full unpaginated list).
export async function listProjectsPage(pagination?: {
    limit?: number;
    offset?: number;
    search?: string;
    sortKey?: string;
    sortDirection?: "asc" | "desc";
    scope?: "all" | "mine" | "shared" | "collaborative" | "private";
    practice?: string;
    ownerUserId?: string;
    signal?: AbortSignal;
}): Promise<Project[]> {
    const params = new URLSearchParams();
    if (pagination?.limit) params.set("limit", String(pagination.limit));
    if (pagination?.offset) params.set("offset", String(pagination.offset));
    if (pagination?.search) params.set("search", pagination.search);
    if (pagination?.sortKey) params.set("sort_key", pagination.sortKey);
    if (pagination?.sortDirection)
        params.set("sort_direction", pagination.sortDirection);
    if (pagination?.scope && pagination.scope !== "all")
        params.set("scope", pagination.scope);
    if (pagination?.practice) params.set("practice", pagination.practice);
    if (pagination?.ownerUserId)
        params.set("owner_user_id", pagination.ownerUserId);

    const qs = params.toString() ? `?${params.toString()}` : "";
    return apiRequest<Project[]>(`/projects${qs}`, {
        signal: pagination?.signal,
    });
}

export async function listProjectSummaries(pagination?: {
    limit?: number;
    offset?: number;
    signal?: AbortSignal;
}): Promise<Project[]> {
    const params = new URLSearchParams();
    if (pagination?.limit != null)
        params.set("limit", String(pagination.limit));
    if (pagination?.offset != null)
        params.set("offset", String(pagination.offset));
    params.set("view", "summary");
    return apiRequest<Project[]>(`/projects?${params.toString()}`, {
        signal: pagination?.signal,
    });
}

interface ProjectDirectoryLevel {
    documents: Document[];
    folders: Folder[];
    documentsHasMore: boolean;
}

export async function getProjectDirectoryLevel(
    projectId: string,
    options?: {
        parentFolderId?: string | null;
        limit?: number;
        offset?: number;
        signal?: AbortSignal;
    },
): Promise<ProjectDirectoryLevel> {
    const params = new URLSearchParams();
    if (options?.parentFolderId)
        params.set("parent_folder_id", options.parentFolderId);
    if (options?.limit != null) params.set("limit", String(options.limit));
    if (options?.offset != null) params.set("offset", String(options.offset));
    const query = params.toString();
    return apiRequest<ProjectDirectoryLevel>(
        `/projects/${projectId}/directory${query ? `?${query}` : ""}`,
        {
            signal: options?.signal,
        },
    );
}

export async function searchProjectDirectory(options: {
    search: string;
    limit?: number;
    offset?: number;
    signal?: AbortSignal;
}): Promise<Project[]> {
    const params = new URLSearchParams({
        view: "directory-search",
        search: options.search,
    });
    if (options.limit != null) params.set("limit", String(options.limit));
    if (options.offset != null) params.set("offset", String(options.offset));
    return apiRequest<Project[]>(`/projects?${params}`, {
        signal: options.signal,
    });
}

export async function listProjectIds(options?: {
    search?: string;
    scope?: "all" | "mine" | "shared" | "collaborative" | "private";
    practice?: string;
    ownerUserId?: string;
    signal?: AbortSignal;
}): Promise<{ id: string; user_id: string }[]> {
    const params = new URLSearchParams();
    if (options?.search) params.set("search", options.search);
    if (options?.scope && options.scope !== "all")
        params.set("scope", options.scope);
    if (options?.practice) params.set("practice", options.practice);
    if (options?.ownerUserId) params.set("owner_user_id", options.ownerUserId);

    const qs = params.toString() ? `?${params.toString()}` : "";
    return apiRequest<{ id: string; user_id: string }[]>(`/projects/ids${qs}`, {
        signal: options?.signal,
    });
}

export interface ProjectFilterOptions {
    practices: string[];
    owners: { value: string; label: string }[];
}

export async function getProjectFilterOptions(
    signal?: AbortSignal,
): Promise<ProjectFilterOptions> {
    return apiRequest<ProjectFilterOptions>("/projects/filter-options", {
        signal,
    });
}

export async function createProject(
    name: string,
    cm_number?: string,
    practice?: string,
    org_id?: string,
    memory_enabled?: boolean,
): Promise<Project> {
    return apiRequest<Project>("/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            name,
            cm_number,
            practice,
            org_id,
            memory_enabled,
        }),
    });
}

export async function listComputers(): Promise<ComputerDevice[]> {
    const { devices } = await apiRequest<{ devices: ComputerDevice[] }>(
        "/computers",
    );
    return devices;
}

export async function createComputer(
    name: string,
): Promise<CreatedComputerDevice> {
    return apiRequest<CreatedComputerDevice>("/computers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
    });
}

export async function revokeComputer(id: string): Promise<void> {
    return apiRequest<void>(`/computers/${encodeURIComponent(id)}`, {
        method: "DELETE",
    });
}

/**
 * The chat bridge's view of the caller's chat account (GET /matrix/account):
 * `{ enabled: false }` when the bridge is off. Never creates an account.
 */
export async function getMatrixAccount(): Promise<MatrixAccountResponse> {
    return apiRequest<MatrixAccountResponse>("/matrix/account");
}

/**
 * A 60-second login token for the caller's own chat account (POST
 * /matrix/session), creating the account the first time. The token signs in
 * once with the homeserver: never store or log it.
 */
export async function createMatrixSession(
    signal?: AbortSignal,
): Promise<MatrixSessionResponse> {
    return apiRequest<MatrixSessionResponse>("/matrix/session", {
        method: "POST",
        signal,
    });
}

/**
 * The caller's own chat devices on the homeserver (GET /matrix/devices).
 */
export async function listMatrixDevices(
    signal?: AbortSignal,
): Promise<MatrixDevice[]> {
    const { devices } = await apiRequest<MatrixDevicesResponse>(
        "/matrix/devices",
        { signal },
    );
    return devices;
}

/**
 * Removes one of the caller's own chat devices (DELETE /matrix/devices/:id,
 * 204). Needs a sign-in in the last five minutes (`403
 * recent_sign_in_required`) and no credential change in the last day (`403
 * recent_credential_change`); a device that is not the caller's answers `404
 * chat_device_not_found`. The chat's own sign-out never needs this (it signs
 * its device out with its own token); this is for a device left behind.
 */
export async function removeMatrixDevice(deviceId: string): Promise<void> {
    return apiRequest<void>(
        `/matrix/devices/${encodeURIComponent(deviceId)}`,
        { method: "DELETE" },
    );
}

/**
 * Removes every chat device of the caller's account ("sign out of chat
 * everywhere", POST /matrix/devices/remove-all). Needs a fresh sign-in and
 * no recent credential change, like removing one device.
 */
export async function removeAllMatrixDevices(): Promise<MatrixDevicesRemovedResponse> {
    return apiRequest<MatrixDevicesRemovedResponse>(
        "/matrix/devices/remove-all",
        { method: "POST" },
    );
}

export type {
    DeliverEmbedResponse,
    MatrixChatHandleResponse,
    MatrixContact,
    MatrixContactsSearchRequest,
    MatrixContactsSearchResponse,
    OwnerDeliverEmbedRequest,
};

/**
 * Deliver a typed embed to an authorized thread on the owner's behalf
 * (`POST /agent-threads/grants/:grantId/deliver`).
 */
export async function deliverToAgentThread(
    grantId: string,
    payload: OwnerDeliverEmbedRequest,
    signal?: AbortSignal,
): Promise<DeliverEmbedResponse> {
    return apiRequest<DeliverEmbedResponse>(
        `/agent-threads/grants/${encodeURIComponent(grantId)}/deliver`,
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
            signal,
        },
    );
}

/** GET /matrix/handle — the caller's own server-local chat handle, or null. */
export async function getMatrixChatHandle(
    signal?: AbortSignal,
): Promise<MatrixChatHandleResponse> {
    return apiRequest<MatrixChatHandleResponse>("/matrix/handle", { signal });
}

/** PUT /matrix/handle — claim or rename the caller's chat handle. */
export async function setMatrixChatHandle(
    handle: string,
    signal?: AbortSignal,
): Promise<MatrixChatHandleResponse> {
    return apiRequest<MatrixChatHandleResponse>("/matrix/handle", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ handle }),
        signal,
    });
}

/**
 * POST /matrix/contacts/search — local directory by handle/display-name
 * prefix or exact full email address. Never creates accounts.
 */
export async function searchMatrixContacts(
    request: MatrixContactsSearchRequest,
    signal?: AbortSignal,
): Promise<MatrixContactsSearchResponse> {
    return apiRequest<MatrixContactsSearchResponse>(
        "/matrix/contacts/search",
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(request),
            signal,
        },
    );
}

export type AgentGrantState = "pending" | "active" | "revoked";

export type AgentGrantRevokeReason =
    | "owner"
    | "removed"
    | "owner-left"
    | "offboarding"
    | "account-deleted"
    | "identity-changed"
    | "expired";

export interface AgentThreadGrant {
    readonly id: string;
    readonly principal_id: string;
    readonly owner_user_id: string;
    readonly room_id: string;
    readonly label: string;
    readonly kinds: readonly ArtifactEmbedKind[];
    readonly max_per_hour: number;
    readonly max_per_day: number;
    readonly standing: boolean;
    readonly expires_at: string;
    readonly state: AgentGrantState;
    readonly revoke_reason: AgentGrantRevokeReason | null;
    readonly created_at: string;
    readonly activated_at: string | null;
    readonly revoked_at: string | null;
}

export interface ListAgentThreadGrantsParams {
    readonly roomId?: string;
    readonly includeRevoked?: boolean;
}

export interface CreateAgentThreadGrantRequest {
    readonly principalId: string;
    readonly roomId: string;
    readonly label: string;
    readonly kinds?: readonly ArtifactEmbedKind[];
    readonly maxPerHour?: number;
    readonly maxPerDay?: number;
    readonly standing?: boolean;
    readonly expiresInDays?: number;
}

/** Lists the caller's own agent thread grants (`GET /agent-threads/grants`). */
export async function listAgentThreadGrants(
    params?: ListAgentThreadGrantsParams,
    signal?: AbortSignal,
): Promise<AgentThreadGrant[]> {
    const query = new URLSearchParams();
    if (params?.roomId) query.set("roomId", params.roomId);
    if (params?.includeRevoked) query.set("includeRevoked", "true");
    const qs = query.toString();
    const { grants } = await apiRequest<{ grants: AgentThreadGrant[] }>(
        `/agent-threads/grants${qs ? `?${qs}` : ""}`,
        { signal },
    );
    return grants;
}

/** Mints a pending write-only agent thread grant (`POST /agent-threads/grants`). */
export async function createAgentThreadGrant(
    request: CreateAgentThreadGrantRequest,
    signal?: AbortSignal,
): Promise<AgentThreadGrant> {
    const { grant } = await apiRequest<{ grant: AgentThreadGrant }>(
        "/agent-threads/grants",
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(request),
            signal,
        },
    );
    return grant;
}

/** Revokes one of the caller's own agent thread grants (`DELETE /agent-threads/grants/:grantId`). */
export async function revokeAgentThreadGrant(
    grantId: string,
    signal?: AbortSignal,
): Promise<AgentThreadGrant> {
    const { grant } = await apiRequest<{ grant: AgentThreadGrant }>(
        `/agent-threads/grants/${encodeURIComponent(grantId)}`,
        {
            method: "DELETE",
            signal,
        },
    );
    return grant;
}

// ---------------------------------------------------------------------------
// Safety moderation & Terms of Use (S8b)
// ---------------------------------------------------------------------------

/** Submits an in-app safety report (`POST /safety/reports`). */
export async function submitSafetyReport(
    request: CreateSafetyReportRequest,
    signal?: AbortSignal,
): Promise<SafetyReportResponse> {
    const { report } = await apiRequest<{ report: SafetyReportResponse }>(
        "/safety/reports",
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(request),
            signal,
        },
    );
    return report;
}

/** Lists the caller's blocked Matrix users and servers (`GET /safety/blocks`). */
export async function listSafetyBlocks(
    signal?: AbortSignal,
): Promise<SafetyBlockEntry[]> {
    const { blocks } = await apiRequest<{ blocks: SafetyBlockEntry[] }>(
        "/safety/blocks",
        { signal },
    );
    return blocks;
}

/** Creates a user or federated server block record (`POST /safety/blocks`). */
export async function createSafetyBlock(
    request: CreateSafetyBlockRequest,
    signal?: AbortSignal,
): Promise<SafetyBlockEntry> {
    const { block } = await apiRequest<{ block: SafetyBlockEntry }>(
        "/safety/blocks",
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(request),
            signal,
        },
    );
    return block;
}

/** Removes one of the caller's safety block records (`DELETE /safety/blocks/:blockId`). */
export async function deleteSafetyBlock(
    blockId: string,
    signal?: AbortSignal,
): Promise<void> {
    return apiRequest<void>(`/safety/blocks/${encodeURIComponent(blockId)}`, {
        method: "DELETE",
        signal,
    });
}

/** Reads the caller's active Terms of Use acceptance status (`GET /safety/terms`). */
export async function getChatTermsStatus(
    signal?: AbortSignal,
): Promise<TermsAcceptanceStatusResponse> {
    return apiRequest<TermsAcceptanceStatusResponse>("/safety/terms", {
        signal,
    });
}

/** Records the caller's acceptance of the active Terms of Use (`POST /safety/terms/accept`). */
export async function acceptChatTerms(
    request: AcceptTermsRequest,
    signal?: AbortSignal,
): Promise<TermsAcceptanceStatusResponse> {
    return apiRequest<TermsAcceptanceStatusResponse>("/safety/terms/accept", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request),
        signal,
    });
}

export async function deleteAccount(): Promise<void> {
    return apiRequest<void>("/user/account", { method: "DELETE" });
}

export async function deleteAllChats(): Promise<void> {
    return apiRequest<void>("/user/chats", { method: "DELETE" });
}

export async function deleteAllProjects(): Promise<void> {
    return apiRequest<void>("/user/projects", { method: "DELETE" });
}

export async function deleteAllTabularReviews(): Promise<void> {
    return apiRequest<void>("/user/tabular-reviews", { method: "DELETE" });
}

export async function deleteAllMemories(): Promise<void> {
    return apiRequest<void>("/user/memories", { method: "DELETE" });
}

export type MemoryStatus = "idle" | "scheduled" | "processing" | "failed";

export interface MemoryCurrent {
    enabled: boolean;
    content: string;
    /** Monotonic change token for compare-and-swap. */
    revision: number;
    hash: string | null;
    updated_at: string | null;
    /** Actor provenance only. The endpoint deliberately does not expose email. */
    updated_by: string | null;
    source: "manual" | "curator" | "assistant" | "wipe" | "settings" | null;
    status: MemoryStatus;
    /** Changes whenever scheduling, processing, or failure status changes. */
    status_updated_at?: string;
}

export async function getUserMemory(
    signal?: AbortSignal,
): Promise<MemoryCurrent> {
    return apiRequest<MemoryCurrent>("/user/memory", { signal });
}

export async function updateUserMemory(
    content: string,
    expectedRevision: number,
): Promise<MemoryCurrent> {
    return apiRequest<MemoryCurrent>("/user/memory", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            content,
            expected_revision: expectedRevision,
        }),
    });
}

export async function setUserMemoryEnabled(
    enabled: boolean,
): Promise<MemoryCurrent> {
    return apiRequest<MemoryCurrent>("/user/memory/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
    });
}

export async function getProjectMemory(
    projectId: string,
    signal?: AbortSignal,
): Promise<MemoryCurrent> {
    return apiRequest<MemoryCurrent>(
        `/projects/${encodeURIComponent(projectId)}/memory`,
        { signal },
    );
}

export async function updateProjectMemory(
    projectId: string,
    content: string,
    expectedRevision: number,
): Promise<MemoryCurrent> {
    return apiRequest<MemoryCurrent>(
        `/projects/${encodeURIComponent(projectId)}/memory`,
        {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                content,
                expected_revision: expectedRevision,
            }),
        },
    );
}

export async function setProjectMemoryEnabled(
    projectId: string,
    enabled: boolean,
): Promise<MemoryCurrent> {
    return apiRequest<MemoryCurrent>(
        `/projects/${encodeURIComponent(projectId)}/memory/settings`,
        {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ enabled }),
        },
    );
}

/** One saved state of a memory file, without its body. */
export interface MemoryVersion {
    id: string;
    version_number: number;
    revision: number;
    source: "manual" | "curator" | "restore" | "assistant" | "settings" | "wipe";
    /** Why it changed: the curator's summary, or "Restored version N". */
    change_summary: string | null;
    updated_by: string | null;
    updated_by_name: string | null;
    source_chat_id: string | null;
    size_bytes: number;
    created_at: string;
    updated_at: string;
}

/** Whose memory file: the caller's own, or a project's. */
export type MemoryFileRef = { scope: "user" } | { scope: "project"; projectId: string };

function memoryPath(ref: MemoryFileRef): string {
    return ref.scope === "user"
        ? "/user/memory"
        : `/projects/${encodeURIComponent(ref.projectId)}/memory`;
}

export async function listMemoryVersions(
    ref: MemoryFileRef,
    signal?: AbortSignal,
): Promise<MemoryVersion[]> {
    const { versions } = await apiRequest<{ versions: MemoryVersion[] }>(
        `${memoryPath(ref)}/versions`,
        { signal },
    );
    return versions;
}

export async function getMemoryVersion(
    ref: MemoryFileRef,
    versionId: string,
    signal?: AbortSignal,
): Promise<MemoryVersion & { content: string }> {
    return apiRequest<MemoryVersion & { content: string }>(
        `${memoryPath(ref)}/versions/${encodeURIComponent(versionId)}`,
        { signal },
    );
}

/** Write an earlier version back as the newest one. */
export async function restoreMemoryVersion(
    ref: MemoryFileRef,
    versionId: string,
    expectedRevision: number,
): Promise<MemoryCurrent> {
    return apiRequest<MemoryCurrent>(
        `${memoryPath(ref)}/versions/${encodeURIComponent(versionId)}/restore`,
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ expected_revision: expectedRevision }),
        },
    );
}

export async function exportAccountData(): Promise<{
    blob: Blob;
    filename: string | null;
}> {
    return apiBlobRequest("/user/export");
}

export async function exportChatData(): Promise<{
    blob: Blob;
    filename: string | null;
}> {
    return apiBlobRequest("/user/chats/export");
}

export async function exportTabularReviewsData(): Promise<{
    blob: Blob;
    filename: string | null;
}> {
    return apiBlobRequest("/user/tabular-reviews/export");
}

// --- Async (durable) exports -----------------------------------------------
// POST schedules a backend job that builds the export off the request thread;
// the status endpoint is polled until "done"; the download endpoint streams
// the artifact. Unlike the legacy GET exports above, a large export can
// neither time out the request nor die with a closed tab, and a re-click
// while one is building dedupes onto the running job.

export type UserExportType =
    | "account"
    | "chats"
    | "tabular-reviews"
    | "audit-csv"
    | "documents-zip"
    | "memory-zip";

export type UserExportStatus =
    | { status: "pending" }
    | { status: "failed" }
    | { status: "done"; filename: string | null };

/**
 * `params` carries the inputs of the filtered exports — the History CSV's
 * filter values (wire names: q/action/status/surface/from/to/sort_by/sort_dir)
 * and documents-zip's `document_ids`. The backend re-validates them and 400s
 * on anything it would have rejected on the synchronous route.
 */
export async function startUserExport(
    type: UserExportType,
    params?: Record<string, unknown>,
): Promise<{ export_id: string }> {
    return apiRequest<{ export_id: string }>("/user/exports", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params ? { type, params } : { type }),
    });
}

export async function getUserExportStatus(
    exportId: string,
): Promise<UserExportStatus> {
    return apiRequest<UserExportStatus>(
        `/user/exports/${encodeURIComponent(exportId)}`,
    );
}

export async function downloadUserExport(exportId: string): Promise<{
    blob: Blob;
    filename: string | null;
}> {
    return apiBlobRequest(
        `/user/exports/${encodeURIComponent(exportId)}/download`,
    );
}

export type PracticeSetting =
    "private_practice" | "in_house" | "not_practising";

export type ProfessionalTitle =
    | "Partner"
    | "Senior Associate"
    | "Associate"
    | "Law Clerk"
    | "Counsel"
    | "General Counsel"
    | "Legal Counsel"
    | "Other";

export interface PersonalisationDetails {
    jurisdiction?: string | null;
    practiceSetting?: PracticeSetting | null;
    professionalTitle?: ProfessionalTitle | null;
    practiceAreas?: string[];}

export interface UserProfile {
    displayName: string | null;
    organisation: string | null;
    jurisdiction: string | null;
    practiceSetting: PracticeSetting | null;
    professionalTitle: ProfessionalTitle | null;
    practiceAreas: string[];
    onboardingVersion: number | null;
    onboardingComplete: boolean;
    passwordSet: boolean;
    messageCreditsUsed: number;
    creditsResetDate: string;
    creditsRemaining: number;
    tier: string;
    titleModel: string | null;
    tabularModel: string | null;
    lastSelectedChatModel: string | null;
    lastSelectedReasoningLevel: NonNullable<Message["reasoning"]>;
    mfaOnLogin: boolean;
    legalResearchUs: boolean;
    quickActionsVisible: boolean;
    /** Null follows the device's light or dark setting. */
    darkMode: boolean | null;
    projectMemoryDefault: boolean;
    backgroundAgents: boolean;
    openRouterModels: string[];
    vercelModels: string[];
    openCodeGoModels: string[];
    apiKeyStatus: ApiKeyStatus;
}

export interface UserLookupResult {
    exists: boolean;
    email: string;
    display_name: string | null;
}

// ---------------------------------------------------------------------------
// Audit history
// ---------------------------------------------------------------------------

export interface AuditEvent {
    id: string;
    created_at: string;
    user_display_name: string | null;
    user_email: string | null;
    action: string;
    status: string;
    title: string | null;
    surface: string | null;
    project_id: string | null;
    chat_id: string | null;
    document_id: string | null;
    review_id: string | null;
    model: string | null;
    detail: Record<string, unknown> | null;
}

export async function getAuditHistory(
    params: {
        q?: string;
        action?: string;
        status?: string;
        surface?: string;
        from?: string;
        to?: string;
        sortBy?: "created_at" | "user_email" | "title" | "model";
        sortDirection?: "asc" | "desc";
        page?: number;
    },
    signal?: AbortSignal,
): Promise<{
    events: AuditEvent[];
    total: number;
    page: number;
    pageSize: number;
}> {
    const qs = new URLSearchParams();
    if (params.q) qs.set("q", params.q);
    if (params.action) qs.set("action", params.action);
    if (params.status) qs.set("status", params.status);
    if (params.surface) qs.set("surface", params.surface);
    if (params.from) qs.set("from", params.from);
    if (params.to) qs.set("to", params.to);
    if (params.sortBy) qs.set("sort_by", params.sortBy);
    if (params.sortDirection) qs.set("sort_dir", params.sortDirection);
    if (params.page) qs.set("page", String(params.page));
    return apiRequest(`/audit?${qs.toString()}`, { signal });
}

export async function exportAuditHistory(params: {
    q?: string;
    action?: string;
    status?: string;
    surface?: string;
    from?: string;
    to?: string;
    sortBy?: "created_at" | "user_email" | "title" | "model";
    sortDirection?: "asc" | "desc";
}): Promise<{ blob: Blob; filename: string | null }> {
    const qs = new URLSearchParams();
    if (params.q) qs.set("q", params.q);
    if (params.action) qs.set("action", params.action);
    if (params.status) qs.set("status", params.status);
    if (params.surface) qs.set("surface", params.surface);
    if (params.from) qs.set("from", params.from);
    if (params.to) qs.set("to", params.to);
    if (params.sortBy) qs.set("sort_by", params.sortBy);
    if (params.sortDirection) qs.set("sort_dir", params.sortDirection);
    return apiBlobRequest(`/audit/export?${qs.toString()}`);
}

/**
 * Every signed-in page waits on the profile behind the full-screen loader, so
 * a read that stalls (a connection that died while the app was in the
 * background) must fail, letting UserProfileProvider retry and then fall back.
 */
export const PROFILE_REQUEST_TIMEOUT_MS = 10_000;

export async function getUserProfile(): Promise<UserProfile> {
    return apiRequest<UserProfile>("/user/profile", {
        signal: AbortSignal.timeout(PROFILE_REQUEST_TIMEOUT_MS),
    });
}

export async function lookupUserByEmail(
    email: string,
): Promise<UserLookupResult> {
    return apiRequest<UserLookupResult>(
        `/user/lookup?email=${encodeURIComponent(email)}`,
    );
}

export async function updateUserProfile(payload: {
    displayName?: string | null;
    organisation?: string | null;
    jurisdiction?: string | null;
    practiceSetting?: PracticeSetting | null;
    professionalTitle?: ProfessionalTitle | null;
    practiceAreas?: string[];
    titleModel?: string | null;
    tabularModel?: string | null;
    lastSelectedChatModel?: string | null;
    lastSelectedReasoningLevel?: NonNullable<Message["reasoning"]>;
    legalResearchUs?: boolean;
    quickActionsVisible?: boolean;
    darkMode?: boolean | null;
    projectMemoryDefault?: boolean;
    backgroundAgents?: boolean;
    openRouterModels?: string[];
    vercelModels?: string[];
    openCodeGoModels?: string[];
}): Promise<UserProfile> {
    return apiRequest<UserProfile>("/user/profile", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });
}

export async function syncUserPasswordSet(): Promise<UserProfile> {
    return apiRequest<UserProfile>("/user/security/password-set", {
        method: "POST",
    });
}

export async function updateUserMfaOnLogin(
    enabled: boolean,
): Promise<UserProfile> {
    return apiRequest<UserProfile>("/user/security/mfa-login", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
    });
}

export type ApiKeyProvider =
    | "claude"
    | "gemini"
    | "openai"
    | "openrouter"
    | "vercel"
    | "opencode-go"
    | "courtlistener";
type ApiKeySource = "user" | "env" | null;
export type ApiKeyState = Record<
    ApiKeyProvider,
    {
        configured: boolean;
        source: ApiKeySource;
    }
>;

export type ApiKeyStatus = Record<ApiKeyProvider, boolean> & {
    sources?: Partial<Record<ApiKeyProvider, ApiKeySource>>;
};

export async function getApiKeyStatus(): Promise<ApiKeyStatus> {
    return apiRequest<ApiKeyStatus>("/user/api-keys");
}

export interface OllamaModelOption {
    id: string;
    label: string;
    group: "Local";
}

export interface ConfiguredModelOption {
    id: string;
    label: string;
    /** The provider heading the deployment declared, or "Configured". */
    group: string;
    location: "cloud" | "local";
    source: "Configured";
}

export interface RouterCatalogModel {
    id: string;
    label: string;
    pricing?: {
        input?: string;
        output?: string;
        variesByProvider?: boolean;
        tiered?: boolean;
    };
}

export async function getOllamaModels(): Promise<OllamaModelOption[]> {
    const { models } = await apiRequest<{ models: OllamaModelOption[] }>(
        "/models/ollama",
    );
    return models;
}

export async function getConfiguredModels(): Promise<ConfiguredModelOption[]> {
    const { models } = await apiRequest<{ models: ConfiguredModelOption[] }>(
        "/models/configured",
    );
    return models;
}

/**
 * Which of these models can see images. The backend answers from the catalog
 * entry a turn on each model would use, so the picker and the turn agree.
 */
export async function getModelsVision(ids: readonly string[]): Promise<Record<string, boolean>> {
    if (ids.length === 0) return {};
    const { vision } = await apiRequest<{ vision: Record<string, boolean> }>("/models/vision", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids }),
    });
    return vision;
}

export async function getOpenRouterModels(): Promise<RouterCatalogModel[]> {
    const { models } = await apiRequest<{ models: RouterCatalogModel[] }>(
        "/models/openrouter",
    );
    return models;
}

export async function getVercelModels(): Promise<RouterCatalogModel[]> {
    const { models } = await apiRequest<{ models: RouterCatalogModel[] }>(
        "/models/vercel",
    );
    return models;
}

export async function getOpenCodeGoModels(): Promise<RouterCatalogModel[]> {
    const { models } = await apiRequest<{ models: RouterCatalogModel[] }>(
        "/models/opencode-go",
    );
    return models;
}

export async function saveApiKey(
    provider: ApiKeyProvider,
    apiKey: string | null,
): Promise<ApiKeyStatus> {
    return apiRequest<ApiKeyStatus>(`/user/api-keys/${provider}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ api_key: apiKey }),
    });
}

interface McpToolSummary {
    id: string;
    toolName: string;
    openaiToolName: string;
    title: string | null;
    description: string | null;
    enabled: boolean;
    readOnly: boolean;
    destructive: boolean;
    /** Changes data; held for approval when the connector asks for permission. */
    write: boolean;
    lastSeenAt: string;
}

export interface McpConnectorSummary {
    id: string;
    name: string;
    transport: "streamable_http";
    serverUrl: string;
    authType: "none" | "bearer" | "oauth";
    enabled: boolean;
    requireWriteApproval: boolean;
    /** Disables write tools while preserving individual tool choices. */
    readOnly?: boolean;
    hasAuthConfig: boolean;
    customHeaderKeys: string[];
    oauthConnected: boolean;
    toolPolicy: Record<string, unknown>;
    tools: McpToolSummary[];
    toolCount: number;
    createdAt: string;
    updatedAt: string;
}

export interface McpConnectorCreateResult {
    connector: McpConnectorSummary;
    oauthRequired: boolean;
}

export async function listMcpConnectors(): Promise<McpConnectorSummary[]> {
    return apiRequest<McpConnectorSummary[]>("/user/mcp-connectors");
}

export async function getMcpConnector(
    connectorId: string,
): Promise<McpConnectorSummary> {
    return apiRequest<McpConnectorSummary>(
        `/user/mcp-connectors/${connectorId}`,
    );
}

export async function createMcpConnector(payload: {
    name: string;
    serverUrl: string;
    bearerToken?: string | null;
    headers?: Record<string, string>;
}): Promise<McpConnectorCreateResult> {
    return apiRequest<McpConnectorCreateResult>("/user/mcp-connectors", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });
}

export async function updateMcpConnector(
    connectorId: string,
    payload: {
        name?: string;
        serverUrl?: string;
        enabled?: boolean;
        requireWriteApproval?: boolean;
        readOnly?: boolean;
        bearerToken?: string | null;
        headers?: Record<string, string>;
    },
): Promise<McpConnectorSummary> {
    return apiRequest<McpConnectorSummary>(
        `/user/mcp-connectors/${connectorId}`,
        {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
        },
    );
}

export async function deleteMcpConnector(connectorId: string): Promise<void> {
    return apiRequest<void>(`/user/mcp-connectors/${connectorId}`, {
        method: "DELETE",
    });
}

export async function refreshMcpConnectorTools(
    connectorId: string,
): Promise<McpConnectorSummary> {
    return apiRequest<McpConnectorSummary>(
        `/user/mcp-connectors/${connectorId}/refresh-tools`,
        { method: "POST" },
    );
}

export async function startMcpConnectorOAuth(connectorId: string): Promise<{
    authorizationUrl: string | null;
    alreadyAuthorized: boolean;
    callbackOrigin: string;
}> {
    return apiRequest<{
        authorizationUrl: string | null;
        alreadyAuthorized: boolean;
        callbackOrigin: string;
    }>(`/user/mcp-connectors/${connectorId}/oauth/start`, { method: "POST" });
}

export async function setMcpToolEnabled(
    connectorId: string,
    toolId: string,
    enabled: boolean,
): Promise<McpConnectorSummary> {
    return apiRequest<McpConnectorSummary>(
        `/user/mcp-connectors/${connectorId}/tools/${toolId}`,
        {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ enabled }),
        },
    );
}

// ---------------------------------------------------------------------------
// Native Google Drive integration (first-party — not an MCP connector)
// ---------------------------------------------------------------------------

export type GoogleDriveStatus = import("@mike/contracts").GoogleDriveStatus;

/**
 * Error code the backend attaches when a connector cannot start because the
 * deployment is missing operator-side setup (an OAuth client for a provider
 * with no dynamic registration). Its `detail` is repo-authored setup text
 * safe to show verbatim — unlike every other connector failure, which the
 * backend sanitizes to a fixed string.
 */
export const CONNECTOR_SETUP_REQUIRED_CODE = "connector_setup_required";

export function isConnectorSetupError(error: unknown): error is MikeApiError {
    return (
        error instanceof MikeApiError &&
        error.code === CONNECTOR_SETUP_REQUIRED_CODE
    );
}

export async function getGoogleDriveStatus(): Promise<GoogleDriveStatus> {
    return apiRequest<GoogleDriveStatus>("/user/integrations/google-drive");
}

export async function startGoogleDriveOAuth(): Promise<{
    authorizationUrl: string;
}> {
    return apiRequest<{ authorizationUrl: string }>(
        "/user/integrations/google-drive/oauth/start",
        { method: "POST" },
    );
}

export async function cancelGoogleDriveOAuth(state: string): Promise<void> {
    await apiRequest("/user/integrations/google-drive/oauth/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state }),
    });
}

export async function disconnectGoogleDrive(): Promise<void> {
    return apiRequest<void>("/user/integrations/google-drive", {
        method: "DELETE",
    });
}

export async function updateGoogleDriveSettings(settings: {
    enabled?: boolean;
    requireWriteApproval?: boolean;
    readOnly?: boolean;
}): Promise<GoogleDriveStatus> {
    return apiRequest<GoogleDriveStatus>("/user/integrations/google-drive", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(settings),
    });
}

export async function setGoogleDriveToolEnabled(
    toolName: string,
    enabled: boolean,
): Promise<GoogleDriveStatus> {
    return apiRequest<GoogleDriveStatus>(
        `/user/integrations/google-drive/tools/${encodeURIComponent(toolName)}`,
        {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ enabled }),
        },
    );
}

export async function getProject(projectId: string): Promise<Project> {
    return apiRequest<Project>(`/projects/${projectId}`);
}

export async function updateProject(
    projectId: string,
    payload: {
        name?: string;
        cm_number?: string;
        practice?: string | null;
    },
): Promise<Project> {
    return apiRequest<Project>(`/projects/${projectId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });
}

export async function deleteProject(projectId: string): Promise<void> {
    await apiRequest(`/projects/${projectId}`, { method: "DELETE" });
}

/**
 * Someone who can administer a resource, with an address to reach them.
 * `source` says how they got there: the creator, a direct Owner grant, or
 * being an Admin of the owning organization.
 */
export interface ProjectContact {
    user_id: string | null;
    email: string | null;
    display_name: string | null;
    source: "creator" | "grant" | "organization";
}

export interface ProjectPeople {
    scope?: "direct" | "organization" | "project";
    inherited_from_project_id?: string;
    /**
     * The creator. Null is legitimate: an organization's project outlives the
     * account that opened it, and the org's admins administer it from then on.
     */
    owner: {
        user_id: string;
        email: string | null;
        display_name: string | null;
        role?: ProjectRole;
    } | null;
    /** Direct recipients and their grant roles. */
    members: {
        user_id?: string | null;
        email: string;
        display_name: string | null;
        role?: AccessAssignmentRole;
    }[];
    admin_contacts?: ProjectContact[];
}

export async function getProjectPeople(
    projectId: string,
): Promise<ProjectPeople> {
    return apiRequest<ProjectPeople>(`/projects/${projectId}/people`);
}

// ---------------------------------------------------------------------------
// Project access grants
// ---------------------------------------------------------------------------
//
// One row per recipient, each carrying its own project role. This replaces the
// roleless `shared_with` email array. Direct grants belong only to personal
// resources; organization resources use organization-member overrides.

export interface ProjectGrant {
    id?: string;
    project_id?: string;
    user_id?: string;
    email: string;
    role: AccessAssignmentRole;
    created_by?: string | null;
    created_at?: string;
    updated_at?: string;
}

export interface ContentAccessGrant {
    id?: string;
    user_id?: string;
    email: string;
    role: AccessAssignmentRole;
    created_by?: string | null;
    created_at?: string;
    updated_at?: string;
    chat_id?: string;
    tabular_review_id?: string;
}

export interface ContentAccess {
    scope: "direct" | "project";
    inherited_from_project_id?: string;
    org_id: string | null;
    access_role: ProjectRole;
    grants: ContentAccessGrant[];
}

export interface ProjectAccess {
    scope: "direct" | "organization";
    org_id: string | null;
    /** The caller's own role, so the dialog knows whether to offer controls. */
    access_role: ProjectRole;
    grants: ProjectGrant[];
}

export async function getProjectAccess(
    projectId: string,
): Promise<ProjectAccess> {
    return apiRequest<ProjectAccess>(`/projects/${projectId}/access`);
}

/** Create or re-role one recipient (the endpoint upserts, so both are POST). */
export async function grantProjectAccess(
    projectId: string,
    email: string,
    role: AccessAssignmentRole,
): Promise<ProjectGrant> {
    return apiRequest<ProjectGrant>(`/projects/${projectId}/access`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, role }),
    });
}

export async function revokeProjectAccess(
    projectId: string,
    email: string,
): Promise<void> {
    await apiRequest(
        `/projects/${projectId}/access/${encodeURIComponent(email)}`,
        { method: "DELETE" },
    );
}

// ---------------------------------------------------------------------------
// Organizations
// ---------------------------------------------------------------------------

export interface Org {
    id: string;
    name: string;
    created_by: string | null;
    created_at?: string;
    updated_at?: string;
    /** The caller's role in this org. */
    role: OrgRole;
    /** Accepted roster size, so a card can say "N members" without a fetch. */
    member_count?: number;
}

/**
 * Bare org_members row, as mutation endpoints return it (PATCH /members/:id
 * responds with the updated row — no profile enrichment).
 */
export interface OrgMemberRow {
    id: string;
    user_id: string;
    role: OrgRole;
    created_at?: string;
}

/** Roster row from GET /members: the bare row plus mirrored profile fields. */
export interface OrgMember extends OrgMemberRow {
    email: string | null;
    display_name: string | null;
}

/**
 * An invitation. Membership is only ever created by accepting one of these —
 * there is no endpoint that drops somebody into an organization full of
 * confidential material without their consent.
 *
 * `status` is reported lazily: a pending row past `expires_at` comes back as
 * "expired" without anything having written to it.
 */
export type OrgInvitationStatus =
    | "pending"
    | "accepted"
    | "declined"
    | "cancelled"
    | "expired";

export interface OrgInvitation {
    id: string;
    org_id: string;
    email: string;
    role: OrgRole;
    invited_by: string | null;
    status: OrgInvitationStatus;
    expires_at: string;
    created_at: string;
    accepted_at: string | null;
    declined_at: string | null;
    cancelled_at: string | null;
    /** Admin roster only. */
    invited_by_email?: string | null;
    /** Recipient list only — the recipient is not a member yet, so they
     *  cannot look the organization's name up any other way. */
    org_name?: string | null;
}

export async function listOrgs(): Promise<Org[]> {
    return apiRequest<Org[]>("/orgs");
}

export async function createOrg(name: string): Promise<Org> {
    return apiRequest<Org>("/orgs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
    });
}

export async function getOrg(orgId: string): Promise<Org> {
    return apiRequest<Org>(`/orgs/${orgId}`);
}

export async function updateOrg(orgId: string, name: string): Promise<Org> {
    return apiRequest<Org>(`/orgs/${orgId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
    });
}

export async function deleteOrg(orgId: string): Promise<void> {
    await apiRequest(`/orgs/${orgId}`, { method: "DELETE" });
}

export interface OrgResources {
    projects: Project[];
    workflows: {
        id: string;
        user_id: string | null;
        org_id: string;
        title: string | null;
        type: "assistant" | "tabular";
        practice: string | null;
        created_at: string;
    }[];
}

export async function listOrgResources(orgId: string): Promise<OrgResources> {
    return apiRequest<OrgResources>(`/orgs/${orgId}/resources`);
}

export async function listOrgMembers(orgId: string): Promise<OrgMember[]> {
    return apiRequest<OrgMember[]>(`/orgs/${orgId}/members`);
}

export async function updateOrgMember(
    orgId: string,
    userId: string,
    role: OrgRole,
): Promise<OrgMemberRow> {
    return apiRequest<OrgMemberRow>(`/orgs/${orgId}/members/${userId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role }),
    });
}

export async function removeOrgMember(
    orgId: string,
    userId: string,
): Promise<void> {
    await apiRequest(`/orgs/${orgId}/members/${userId}`, {
        method: "DELETE",
    });
}

// --- Invitations: the admin's side ---------------------------------------

export async function listOrgInvitations(
    orgId: string,
): Promise<OrgInvitation[]> {
    return apiRequest<OrgInvitation[]>(`/orgs/${orgId}/invitations`);
}

export async function createOrgInvitation(
    orgId: string,
    email: string,
    role: OrgRole,
): Promise<OrgInvitation> {
    return apiRequest<OrgInvitation>(`/orgs/${orgId}/invitations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, role }),
    });
}

export async function cancelOrgInvitation(
    orgId: string,
    invitationId: string,
): Promise<void> {
    await apiRequest(`/orgs/${orgId}/invitations/${invitationId}`, {
        method: "DELETE",
    });
}

export async function resendOrgInvitation(
    orgId: string,
    invitationId: string,
): Promise<OrgInvitation> {
    return apiRequest<OrgInvitation>(
        `/orgs/${orgId}/invitations/${invitationId}/resend`,
        { method: "POST" },
    );
}

// --- Invitations: the recipient's side ------------------------------------
//
// These hang off /user, not /orgs: the caller is not a member yet, so an
// org-scoped route would have to answer "which org?" before it could answer
// "are you allowed to know?". Matching is by the account's email, which is
// what lets an invitation sent before signup be claimed once the account
// exists.

export async function listMyOrgInvitations(): Promise<OrgInvitation[]> {
    return apiRequest<OrgInvitation[]>("/user/invitations");
}

export async function acceptOrgInvitation(
    invitationId: string,
): Promise<{ org_id: string; role: OrgRole }> {
    return apiRequest<{ org_id: string; role: OrgRole }>(
        `/user/invitations/${invitationId}/accept`,
        { method: "POST" },
    );
}

export async function declineOrgInvitation(
    invitationId: string,
): Promise<void> {
    await apiRequest(`/user/invitations/${invitationId}/decline`, {
        method: "POST",
    });
}

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Folders
// ---------------------------------------------------------------------------

export type FolderConflictResolution = "error" | "reuse" | "rename";

export type FolderPathResolution<TFolder> =
    | {
          conflict: true;
          folder_name: string;
          existing_folder_id: string;
          suggested_name: string;
      }
    | {
          conflict: false;
          folder_id: string;
          resolved_name: string;
          folders: TFolder[];
      };

export async function resolveProjectFolderPath(
    projectId: string,
    segments: string[],
    baseFolderId: string | null,
    conflictResolution: FolderConflictResolution = "error",
): Promise<FolderPathResolution<Folder>> {
    return apiRequest<FolderPathResolution<Folder>>(
        `/projects/${projectId}/folder-paths/resolve`,
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                segments,
                base_folder_id: baseFolderId,
                conflict_resolution: conflictResolution,
            }),
        },
    );
}

export async function createProjectFolder(
    projectId: string,
    name: string,
    parentFolderId?: string | null,
): Promise<Folder> {
    return apiRequest<Folder>(`/projects/${projectId}/folders`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            name,
            parent_folder_id: parentFolderId ?? null,
        }),
    });
}

export async function renameProjectFolder(
    projectId: string,
    folderId: string,
    name: string,
): Promise<Folder> {
    return apiRequest<Folder>(`/projects/${projectId}/folders/${folderId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
    });
}

export async function deleteProjectFolder(
    projectId: string,
    folderId: string,
): Promise<void> {
    await apiRequest(`/projects/${projectId}/folders/${folderId}`, {
        method: "DELETE",
    });
}

export async function moveSubfolderToFolder(
    projectId: string,
    folderId: string,
    parentFolderId: string | null,
): Promise<Folder> {
    return apiRequest<Folder>(`/projects/${projectId}/folders/${folderId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parent_folder_id: parentFolderId }),
    });
}

export async function moveDocumentToFolder(
    projectId: string,
    documentId: string,
    folderId: string | null,
): Promise<Document> {
    return apiRequest<Document>(
        `/projects/${projectId}/documents/${documentId}/folder`,
        {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ folder_id: folderId }),
        },
    );
}

export async function renameProjectDocument(
    projectId: string,
    documentId: string,
    filename: string,
): Promise<Document> {
    return apiRequest<Document>(
        `/projects/${projectId}/documents/${documentId}`,
        {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ filename }),
        },
    );
}

export type LibraryKind = "files" | "templates";

export interface LibraryCollection {
    documents: Document[];
    folders: LibraryFolder[];
    documentsHasMore: boolean;
}

interface LibraryPagination {
    limit?: number;
    offset?: number;
}

interface LibrarySearchParams extends LibraryPagination {
    search?: string;
    fileType?: string;
    sortKey?: "name" | "type" | "size" | "version" | "created" | "updated";
    sortDirection?: "asc" | "desc";
    signal?: AbortSignal;
}

interface LibrarySearchResults {
    documents: Document[];
    documentsHasMore: boolean;
}

function libraryPaginationQuery(pagination?: LibraryPagination): string {
    const params = new URLSearchParams();
    if (pagination?.limit != null)
        params.set("limit", String(pagination.limit));
    if (pagination?.offset != null)
        params.set("offset", String(pagination.offset));
    const qs = params.toString();
    return qs ? `?${qs}` : "";
}

export async function getLibrary(
    kind: LibraryKind,
    pagination?: LibraryPagination,
): Promise<LibraryCollection> {
    return apiRequest<LibraryCollection>(
        `/library/${kind}${libraryPaginationQuery(pagination)}`,
    );
}

export async function getLibraryFolderChildren(
    kind: LibraryKind,
    folderId: string,
    pagination?: LibraryPagination,
): Promise<LibraryCollection> {
    const params = new URLSearchParams({ parent_folder_id: folderId });
    if (pagination?.limit != null)
        params.set("limit", String(pagination.limit));
    if (pagination?.offset != null)
        params.set("offset", String(pagination.offset));
    return apiRequest<LibraryCollection>(
        `/library/${kind}?${params.toString()}`,
    );
}

export async function getLibraryFolderPath(
    kind: LibraryKind,
    folderId: string,
): Promise<{ folders: LibraryFolder[] }> {
    return apiRequest<{ folders: LibraryFolder[] }>(
        `/library/${kind}/folders/${folderId}`,
    );
}

export async function getLibraryLevels(
    kind: LibraryKind,
    levels: { parentId: string | null; limit: number }[],
): Promise<{
    levels: Array<LibraryCollection & { parentId: string | null }>;
}> {
    return apiRequest(`/library/${kind}/levels`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ levels }),
    });
}

export async function searchLibraryDocuments(
    kind: LibraryKind,
    options: LibrarySearchParams,
): Promise<LibrarySearchResults> {
    const params = new URLSearchParams({ view: "search" });
    if (options.limit != null) params.set("limit", String(options.limit));
    if (options.offset != null) params.set("offset", String(options.offset));
    if (options.search) params.set("search", options.search);
    if (options.fileType) params.set("file_type", options.fileType);
    if (options.sortKey) params.set("sort_key", options.sortKey);
    if (options.sortDirection)
        params.set("sort_direction", options.sortDirection);
    return apiRequest<LibrarySearchResults>(
        `/library/${kind}?${params.toString()}`,
        { signal: options.signal },
    );
}

export async function getLibraryFilterOptions(
    kind: LibraryKind,
): Promise<{ fileTypes: string[] }> {
    return apiRequest<{ fileTypes: string[] }>(
        `/library/${kind}/filter-options`,
    );
}

export async function listLibraryDocumentIds(
    kind: LibraryKind,
    options?: { search?: string; fileType?: string; signal?: AbortSignal },
): Promise<string[]> {
    const params = new URLSearchParams();
    if (options?.search) params.set("search", options.search);
    if (options?.fileType) params.set("file_type", options.fileType);
    const query = params.toString();
    return apiRequest<string[]>(
        `/library/${kind}/ids${query ? `?${query}` : ""}`,
        { signal: options?.signal },
    );
}

export async function bulkDeleteLibraryDocuments(
    kind: LibraryKind,
    ids: string[],
): Promise<{ deletedIds: string[] }> {
    return apiRequest<{ deletedIds: string[] }>(
        `/library/${kind}/documents/bulk-delete`,
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ids }),
        },
    );
}

export async function uploadLibraryDocument(
    kind: LibraryKind,
    file: File,
    folderId?: string | null,
    options?: UploadRequestOptions<Document>,
): Promise<Document> {
    return firstUploadResult(
        await uploadLibraryDocuments(kind, [{ file, folderId }], options),
    );
}

export async function uploadLibraryDocuments(
    kind: LibraryKind,
    files: UploadSessionInput[],
    options?: UploadRequestOptions<Document>,
): Promise<UploadOutcome<Document>[]> {
    return uploadFilesWithSession<Document>({
        purpose: "document_create",
        destination: {
            scope: "library",
            library_kind: kind === "files" ? "file" : "template",
        },
        files,
        onProgress: options?.onProgress,
        signal: options?.signal,
    });
}

export async function createLibraryFolder(
    kind: LibraryKind,
    name: string,
    parentFolderId?: string | null,
): Promise<LibraryFolder> {
    return apiRequest<LibraryFolder>(`/library/${kind}/folders`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            name,
            parent_folder_id: parentFolderId ?? null,
        }),
    });
}

export async function resolveLibraryFolderPath(
    kind: LibraryKind,
    segments: string[],
    baseFolderId: string | null,
    conflictResolution: FolderConflictResolution = "error",
): Promise<FolderPathResolution<LibraryFolder>> {
    return apiRequest<FolderPathResolution<LibraryFolder>>(
        `/library/${kind}/folder-paths/resolve`,
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                segments,
                base_folder_id: baseFolderId,
                conflict_resolution: conflictResolution,
            }),
        },
    );
}

export async function renameLibraryFolder(
    kind: LibraryKind,
    folderId: string,
    name: string,
): Promise<LibraryFolder> {
    return apiRequest<LibraryFolder>(`/library/${kind}/folders/${folderId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
    });
}

export async function deleteLibraryFolder(
    kind: LibraryKind,
    folderId: string,
): Promise<void> {
    await apiRequest(`/library/${kind}/folders/${folderId}`, {
        method: "DELETE",
    });
}

export async function moveLibraryFolder(
    kind: LibraryKind,
    folderId: string,
    parentFolderId: string | null,
): Promise<LibraryFolder> {
    return apiRequest<LibraryFolder>(`/library/${kind}/folders/${folderId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parent_folder_id: parentFolderId }),
    });
}

export async function moveLibraryDocument(
    kind: LibraryKind,
    documentId: string,
    folderId: string | null,
): Promise<Document> {
    return apiRequest<Document>(
        `/library/${kind}/documents/${documentId}/folder`,
        {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ folder_id: folderId }),
        },
    );
}

export async function renameLibraryDocument(
    kind: LibraryKind,
    documentId: string,
    filename: string,
): Promise<Document> {
    return apiRequest<Document>(`/library/${kind}/documents/${documentId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filename }),
    });
}

export async function addDocumentToProject(
    projectId: string,
    documentId: string,
): Promise<Document> {
    return apiRequest<Document>(
        `/projects/${projectId}/documents/${documentId}`,
        { method: "POST" },
    );
}

export interface DocumentVersion {
    id: string;
    version_number: number | null;
    source: string;
    created_at: string;
    filename: string | null;
    file_type?: string | null;
    size_bytes?: number | null;
    page_count?: number | null;
    deleted_at?: string | null;
    deleted_by?: string | null;
}

export async function listDocumentVersions(documentId: string): Promise<{
    current_version_id: string | null;
    versions: DocumentVersion[];
}> {
    return apiRequest(`/single-documents/${documentId}/versions`);
}

export async function uploadDocumentVersion(
    documentId: string,
    file: File,
    filename?: string,
    options?: UploadRequestOptions<DocumentVersion>,
): Promise<DocumentVersion> {
    return firstUploadResult(
        await uploadFilesWithSession<DocumentVersion>({
            purpose: "document_version_create",
            destination: { document_id: documentId, filename },
            files: [{ file }],
            onProgress: options?.onProgress,
            signal: options?.signal,
        }),
    );
}

export async function replaceDocumentVersionFile(
    documentId: string,
    versionId: string,
    file: File,
    filename?: string,
    options?: UploadRequestOptions<DocumentVersion> & {
        expectedContentSha256?: string;
        /** Skip eager PDF generation for frequent editor saves. */
        generatePdf?: boolean;
    },
): Promise<DocumentVersion> {
    const uploadedFile = filename
        ? new File([file], filename, {
              type: file.type,
              lastModified: file.lastModified,
          })
        : file;
    return firstUploadResult(
        await uploadFilesWithSession<DocumentVersion>({
            purpose: "document_version_replace",
            destination: {
                document_id: documentId,
                version_id: versionId,
                ...(options?.expectedContentSha256
                    ? { expected_content_sha256: options.expectedContentSha256 }
                    : {}),
                ...(options?.generatePdf !== undefined
                    ? { generate_pdf: options.generatePdf }
                    : {}),
            },
            files: [{ file: uploadedFile }],
            onProgress: options?.onProgress,
            signal: options?.signal,
        }),
    );
}

export async function copyDocumentVersionFromDocument(
    documentId: string,
    sourceDocumentId: string,
    filename?: string,
): Promise<DocumentVersion> {
    return apiRequest<DocumentVersion>(
        `/single-documents/${documentId}/versions/from-document`,
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                source_document_id: sourceDocumentId,
                filename,
            }),
        },
    );
}

export async function renameDocumentVersion(
    documentId: string,
    versionId: string,
    filename: string | null,
): Promise<DocumentVersion> {
    return apiRequest<DocumentVersion>(
        `/single-documents/${documentId}/versions/${versionId}`,
        {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ filename }),
        },
    );
}

export async function deleteDocumentVersion(
    documentId: string,
    versionId: string,
): Promise<{
    deleted_version_id: string;
    current_version_id: string | null;
}> {
    return apiRequest(`/single-documents/${documentId}/versions/${versionId}`, {
        method: "DELETE",
    });
}

export async function uploadProjectDocument(
    projectId: string,
    file: File,
    folderId?: string | null,
    options?: UploadRequestOptions<Document>,
): Promise<Document> {
    return firstUploadResult(
        await uploadProjectDocuments(projectId, [{ file, folderId }], options),
    );
}

export async function uploadProjectDocuments(
    projectId: string,
    files: UploadSessionInput[],
    options?: UploadRequestOptions<Document>,
): Promise<UploadOutcome<Document>[]> {
    return uploadFilesWithSession<Document>({
        purpose: "document_create",
        destination: { scope: "project", project_id: projectId },
        files,
        onProgress: options?.onProgress,
        signal: options?.signal,
    });
}

export async function uploadStandaloneDocument(
    file: File,
    options?: UploadRequestOptions<Document>,
): Promise<Document> {
    return firstUploadResult(await uploadStandaloneDocuments([{ file }], options));
}

export async function uploadStandaloneDocuments(
    files: UploadSessionInput[],
    options?: UploadRequestOptions<Document>,
): Promise<UploadOutcome<Document>[]> {
    return uploadFilesWithSession<Document>({
        purpose: "document_create",
        destination: {
            scope: "standalone",
        },
        files,
        onProgress: options?.onProgress,
        signal: options?.signal,
    });
}

export async function listStandaloneDocuments(): Promise<Document[]> {
    return apiRequest<Document[]>("/single-documents");
}

export async function getDocument(documentId: string): Promise<Document> {
    return apiRequest<Document>(`/single-documents/${documentId}`);
}

export async function publishDocumentToCorpus(
    input: CorpusPublicationRequest,
): Promise<CorpusPublicationReceipt> {
    return apiRequest("/choir/corpus/publications", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
    });
}

export async function getPublishingConfig(): Promise<PublishingConfig> {
    return apiRequest<PublishingConfig>("/publications/config");
}

export async function listPublications(
    documentId: string,
): Promise<Publication[]> {
    const { publications } = await apiRequest<{ publications: Publication[] }>(
        `/publications?document_id=${encodeURIComponent(documentId)}`,
    );
    return publications;
}

export async function createPublication(
    input: CreatePublicationInput,
): Promise<{ publication: Publication; missing_files: string[] }> {
    return apiRequest("/publications", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
    });
}

export async function revokePublication(id: string): Promise<Publication> {
    const { publication } = await apiRequest<{ publication: Publication }>(
        `/publications/${encodeURIComponent(id)}/revoke`,
        { method: "POST" },
    );
    return publication;
}

export async function updatePublication(
    id: string,
    input: UpdatePublicationInput,
): Promise<Publication> {
    const { publication } = await apiRequest<{ publication: Publication }>(
        `/publications/${encodeURIComponent(id)}`,
        {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(input),
        },
    );
    return publication;
}

/** Where a signed-in visitor of a signed-in-only link is sent to read it. */
export async function openPublication(
    id: string,
    path?: string,
): Promise<{ url: string }> {
    return apiRequest<{ url: string }>(
        `/publications/${encodeURIComponent(id)}/open`,
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(path ? { path } : {}),
        },
    );
}

export async function deleteDocument(documentId: string): Promise<void> {
    await apiRequest(`/single-documents/${documentId}`, { method: "DELETE" });
}

interface DocumentEditResolution {
    ok: boolean;
    already_resolved?: boolean;
    status?: "accepted" | "rejected";
    version_id: string | null;
    download_url: string | null;
    remaining_pending?: number;
}

export async function resolveDocumentEdit(
    documentId: string,
    editId: string,
    verb: "accept" | "reject",
): Promise<DocumentEditResolution> {
    return apiRequest<DocumentEditResolution>(
        `/single-documents/${encodeURIComponent(documentId)}/edits/${encodeURIComponent(editId)}/${verb}`,
        { method: "POST" },
    );
}

export async function getDocumentUrl(
    documentId: string,
    versionId?: string | null,
): Promise<{ url: string; filename: string; version_id: string | null }> {
    const qs = versionId ? `?version_id=${encodeURIComponent(versionId)}` : "";
    return apiRequest(`/single-documents/${documentId}/url${qs}`);
}

/** The version's whole readable text via the shared document model. */
export async function fetchDocumentText(
    documentId: string,
    versionId?: string | null,
): Promise<{ text: string; chars: number; format: string }> {
    const qs = versionId ? `?version_id=${encodeURIComponent(versionId)}` : "";
    return apiRequest(`/single-documents/${encodeURIComponent(documentId)}/text${qs}`);
}

function documentFilePath(
    documentId: string,
    versionId?: string | null,
): string {
    const qs = versionId ? `?version_id=${encodeURIComponent(versionId)}` : "";
    return `/single-documents/${encodeURIComponent(documentId)}/file${qs}`;
}

export function getDocumentFileUrl(
    documentId: string,
    versionId?: string | null,
): string {
    return `${API_BASE}${documentFilePath(documentId, versionId)}`;
}

export async function getDocumentFile(
    documentId: string,
    versionId?: string | null,
): Promise<{ blob: Blob; filename: string | null }> {
    return apiBlobRequest(documentFilePath(documentId, versionId));
}

export async function downloadDocumentsZip(
    documentIds: string[],
    folderIds: string[] = [],
): Promise<Blob> {
    const response = await apiFetch(
        `${API_BASE}/single-documents/download-zip`,
        {
            method: "POST",
            cache: "no-store",
            headers: {
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                document_ids: documentIds,
                folder_ids: folderIds,
            }),
        },
    );
    if (!response.ok) {
        throw await toApiError(response, "/single-documents/download-zip");
    }
    return response.blob();
}

// ---------------------------------------------------------------------------
// Chat
// ---------------------------------------------------------------------------

export async function createChat(payload?: {
    project_id?: string;
}): Promise<{ id: string }> {
    return apiRequest<{ id: string }>("/chat/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload ?? {}),
    });
}

export async function listChats(options?: {
    limit?: number;
    offset?: number;
    beforeUpdatedAt?: string;
    beforeId?: string;
}): Promise<Chat[]> {
    const params = new URLSearchParams();
    if (options?.limit) params.set("limit", String(options.limit));
    if (options?.offset) params.set("offset", String(options.offset));
    if (options?.beforeUpdatedAt)
        params.set("before_updated_at", options.beforeUpdatedAt);
    if (options?.beforeId) params.set("before_id", options.beforeId);
    const query = params.toString();
    return apiRequest<Chat[]>(`/chat${query ? `?${query}` : ""}`);
}

export async function listProjectChats(projectId: string): Promise<Chat[]> {
    return apiRequest<Chat[]>(`/projects/${projectId}/chats`);
}

/** The fields every transcript-shaped row carries; branch rows add the tree
 *  pointers (parent_message_id, created_at), which the client does not render. */
interface ServerTranscriptRow {
    id: string;
    role: "user" | "assistant";
    content: string | AssistantEvent[] | null;
    files?: MessageFile[] | null;
    workflow?: { id: string; title: string } | null;
    citations?: Citation[] | null;
    /** Set when no person wrote it: background subagents' reports. */
    origin?: MessageOrigin | null;
}

// One mapping for every transcript-shaped response (GET /chat and the branch
// endpoints): the wire carries rows, the UI renders Message objects.
function mapServerMessages(messages: ServerTranscriptRow[]): Message[] {
    const mapped: Message[] = messages.map((m) => {
        if (m.role === "user") {
            return {
                id: m.id,
                role: "user",
                content: typeof m.content === "string" ? m.content : "",
                files: m.files ?? undefined,
                workflow: m.workflow ?? undefined,
                ...(m.origin?.kind === "agent_messages"
                    ? { origin: m.origin }
                    : {}),
            };
        }
        const events = Array.isArray(m.content) ? m.content : undefined;
        return {
            id: m.id,
            role: "assistant",
            content:
                events
                    ?.filter((e) => e.type === "content")
                    .map((e) => (e.type === "content" ? e.text : ""))
                    .join("") ?? "",
            citations: m.citations ?? undefined,
            events,
        };
    });
    return mapped;
}

export async function getChat(
    chatId: string,
    signal?: AbortSignal,
): Promise<ChatDetailOut> {
    const raw = await apiRequest<ServerChatDetailOut>(`/chat/${chatId}`, {
        signal,
    });
    const person = (id: string | null | undefined): ThreadAuthor | undefined =>
        id
            ? {
                  id,
                  name: raw.authors?.[id]?.name ?? null,
                  email: raw.authors?.[id]?.email ?? null,
              }
            : undefined;
    const authorOf = new Map(raw.messages.map((m) => [m.id, m.author_user_id]));
    const messages = mapServerMessages(raw.messages).map((message) => {
        // Branch position rides along on the read, so a navigator renders
        // without one sibling lookup per message.
        const sibling = message.id ? raw.siblings?.[message.id] : undefined;
        // A prompt carries its sender: shared threads have several.
        const author =
            message.role === "user" && message.id
                ? person(authorOf.get(message.id))
                : undefined;
        return {
            ...message,
            ...(sibling ? { sibling } : {}),
            ...(author ? { author } : {}),
        };
    });
    return {
        // Fold the caller's served standing into the row so consumers gate
        // with roleFrom(chat) exactly as list surfaces do. Dropping these
        // fields is how the global chat page ended up handing a project
        // viewer a fully writable composer whose sends 403.
        chat: {
            ...raw.chat,
            is_owner: raw.is_owner,
            access_role: raw.access_role,
        },
        messages,
        active_turn: raw.active_turn ?? null,
        generating: raw.generating ? (person(raw.generating.user_id) ?? null) : null,
    };
}

/** A branch read's answer: the ancestry a leaf selects, and that leaf. */
export type ChatBranchPage = {
    leaf: string | null;
    messages: Message[];
};

/** Wire shape of the branch endpoints: the tree columns chat.tree walks. */
interface ServerBranchRow extends ServerTranscriptRow {
    parent_message_id: string | null;
    created_at: string;
}

interface ServerBranchPathOut {
    leaf: string | null;
    path: ServerBranchRow[];
}

/**
 * Edit-and-branch: store an edited user message as a new sibling of the
 * message it was edited from, move the caller's leaf onto it and return the
 * ancestry it selects. The source message is never rewritten.
 */
export async function createBranch(
    chatId: string,
    args: {
        from_message_id: string;
        content?: string;
        files?: MessageFile[];
        workflow?: { id: string; title: string };
    },
): Promise<{ id: string } & ChatBranchPage> {
    const raw = await apiRequest<
        ServerBranchPathOut & { new_message_id: string }
    >(`/chat/${chatId}/branches`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(args),
    });
    return {
        id: raw.new_message_id,
        leaf: raw.leaf ?? raw.new_message_id,
        messages: mapServerMessages(raw.path),
    };
}

/**
 * Move the caller's leaf — a reading position, not shared content — and
 * return the ancestry that leaf selects.
 */
export async function setChatLeaf(
    chatId: string,
    leafId: string,
): Promise<ChatBranchPage> {
    const raw = await apiRequest<ServerBranchPathOut>(`/chat/${chatId}/leaf`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ leaf_message_id: leafId }),
    });
    return { leaf: raw.leaf, messages: mapServerMessages(raw.path) };
}

/**
 * Branch into a new thread: a new chat (the caller's, in the same project)
 * holding this chat's history up to and including one answer.
 */
export async function forkChat(
    chatId: string,
    messageId: string,
): Promise<{ chatId: string; leaf: string }> {
    const raw = await apiRequest<{ chat_id: string; leaf: string }>(
        `/chat/${chatId}/fork`,
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ message_id: messageId }),
        },
    );
    return { chatId: raw.chat_id, leaf: raw.leaf };
}

/**
 * The ancestry the caller is reading: an explicit leaf, else their stored
 * leaf, else the chat's newest message.
 */
export async function fetchChatPath(
    chatId: string,
    leaf?: string,
): Promise<ChatBranchPage> {
    const query = leaf ? `?leaf=${encodeURIComponent(leaf)}` : "";
    const raw = await apiRequest<ServerBranchPathOut>(
        `/chat/${chatId}/path${query}`,
    );
    return { leaf: raw.leaf, messages: mapServerMessages(raw.path) };
}

export type ChatSiblingNavItem = {
    id: string;
    role: "user" | "assistant";
    created_at: string;
    preview: string;
};

/**
 * The versions of a message sharing its parent (oldest first), with previews
 * and the message's 1-based position — the data behind "‹ 2/3 ›".
 */
export async function fetchSiblings(
    chatId: string,
    messageId: string,
): Promise<{
    siblings: ChatSiblingNavItem[];
    index: number;
    total: number;
}> {
    return apiRequest(`/chat/${chatId}/branches/${messageId}/siblings`);
}

/** Query string of a turn attach request. */
function turnStreamQuery(from: number, incarnation?: string): string {
    const query = new URLSearchParams({ from: String(from) });
    if (incarnation) query.set("incarnation", incarnation);
    return query.toString();
}

/**
 * Attach to a turn the server is generating (or has just finished) for this
 * chat. Frames with a sequence number >= `from` are replayed, then the live
 * ones follow until the turn ends. `from` is the id of the last frame the
 * caller saw plus one; 1 means everything. `incarnation` is the server
 * identity those ids came from: after a restart the server answers
 * `turn_restarted` and replays from frame 1.
 */
export async function streamChatTurn(payload: {
    chatId: string;
    turnId: string;
    from?: number;
    incarnation?: string;
    signal?: AbortSignal;
}): Promise<Response> {
    const { chatId, turnId, from = 1, incarnation, signal } = payload;
    return apiFetch(
        `${API_BASE}/chat/${chatId}/turn/${turnId}/stream?${turnStreamQuery(from, incarnation)}`,
        { headers: { Accept: "text/event-stream" }, signal },
    );
}

/**
 * The one way to cut a generation short. Closing the stream only detaches
 * this client; the server keeps generating for everyone else.
 */
export async function stopChatTurn(
    chatId: string,
    turnId: string,
): Promise<{ stopped: boolean; finished: boolean }> {
    return apiRequest<{ stopped: boolean; finished: boolean }>(
        `/chat/${chatId}/turn/${turnId}/stop`,
        { method: "POST" },
    );
}

/** The longest spoken text the server keeps. */
export const MAX_SPOKEN_TEXT_CHARS = 20_000;

/**
 * Records that a voice answer was interrupted and what the person heard of it
 * (empty when nothing was). The next turn's history replays that, not the
 * whole answer.
 */
export async function recordSpokenAnswer(
    chatId: string,
    messageId: string,
    spokenText: string,
): Promise<void> {
    await apiRequest(`/chat/${chatId}/messages/${messageId}/spoken`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ spokenText: spokenText.slice(0, MAX_SPOKEN_TEXT_CHARS) }),
    });
}

export async function renameChat(chatId: string, title: string): Promise<void> {
    await apiRequest(`/chat/${chatId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title }),
    });
}

export async function updateChatModel(
    chatId: string,
    model: string,
): Promise<{ id: string; title: string | null; model: string }> {
    return apiRequest(`/chat/${chatId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model }),
        keepalive: true,
    });
}

export async function updateChatReasoningLevel(
    chatId: string,
    reasoningLevel: NonNullable<Message["reasoning"]>,
): Promise<{
    id: string;
    title: string | null;
    model: string;
    reasoning_level: NonNullable<Message["reasoning"]>;
}> {
    return apiRequest(`/chat/${chatId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reasoningLevel }),
        keepalive: true,
    });
}

/** A decision model the user may choose to judge Auto Mode tool calls. */
export type DecisionModelOption = {
    value: string;
    id: string;
    name: string;
    inputPricePerMillion: number | null;
    openWeights: string | null;
    /** Median decision time Scripta measured; the list holds only models under a second, fastest first. */
    medianLatencyMs: number;
};

export type AutoModeDecisionSettings = {
    /** null: the conversation's own model judges (the default). */
    model: string | null;
    options: DecisionModelOption[];
};

export async function getAutoModeDecisionSettings(): Promise<AutoModeDecisionSettings> {
    return apiRequest<AutoModeDecisionSettings>("/user/auto-mode-decision");
}

export async function setAutoModeDecisionModel(
    model: string | null,
): Promise<AutoModeDecisionSettings> {
    return apiRequest<AutoModeDecisionSettings>("/user/auto-mode-decision", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model }),
    });
}

/** Where chats on a model auto-compact (GET/PUT /user/autocompact). */
export type AutocompactSetting = {
    model: string;
    /** The person's own threshold, or null for the model's default. */
    tokens: number | null;
    defaultTokens: number;
    effectiveTokens: number;
    contextWindow: number;
    minTokens: number;
    maxTokens: number;
};

/** Where chats on `model` auto-compact, for `/autocompact` in the composer. */
export async function getAutocompactSetting(
    model: string,
): Promise<AutocompactSetting> {
    return apiRequest(`/user/autocompact?model=${encodeURIComponent(model)}`);
}

/** Sets where chats on `model` auto-compact; null goes back to the default. */
export async function setAutocompactTokens(
    model: string,
    tokens: number | null,
): Promise<AutocompactSetting> {
    return apiRequest("/user/autocompact", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model, tokens }),
    });
}

/** The person's dictation vocabulary (GET/PUT /user/dictation-vocabulary). */
export async function getDictationVocabulary(): Promise<{ terms: string[] }> {
    return apiRequest("/user/dictation-vocabulary");
}

/** Replaces the whole vocabulary; the server trims and de-duplicates it. */
export async function saveDictationVocabulary(terms: string[]): Promise<{ terms: string[] }> {
    return apiRequest("/user/dictation-vocabulary", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ terms }),
    });
}

export async function getChatPeople(chatId: string): Promise<ProjectPeople> {
    return apiRequest<ProjectPeople>(`/chat/${chatId}/people`);
}

export type SubagentTranscript = import("@mike/contracts").SubagentTranscript;

/** The work of a subagent one of this chat's turns delegated to. */
export async function getChatSubagentTranscript(
    chatId: string,
    childId: string,
): Promise<SubagentTranscript> {
    return apiRequest<SubagentTranscript>(
        `/chat/${chatId}/subagents/${encodeURIComponent(childId)}`,
    );
}

/** A saved copy of a page one of the chat's web citations cites. */
export type ChatWebPage = {
    id: string;
    url: string;
    /** The plain text the citation's quotes were checked against. */
    text: string;
    /** The page's main content as Markdown, when it could be extracted. */
    markdown: string | null;
    retrieved_at: string;
};

export async function getChatWebPage(
    chatId: string,
    snapshotId: string,
): Promise<ChatWebPage> {
    return apiRequest<ChatWebPage>(
        `/chat/${encodeURIComponent(chatId)}/web-pages/${encodeURIComponent(snapshotId)}`,
    );
}

export async function getChatAccess(chatId: string): Promise<ContentAccess> {
    return apiRequest<ContentAccess>(`/chat/${chatId}/access`);
}

export async function grantChatAccess(
    chatId: string,
    email: string,
    role: AccessAssignmentRole,
): Promise<ContentAccessGrant> {
    return apiRequest<ContentAccessGrant>(`/chat/${chatId}/access`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, role }),
    });
}

export async function revokeChatAccess(
    chatId: string,
    email: string,
): Promise<void> {
    await apiRequest(`/chat/${chatId}/access/${encodeURIComponent(email)}`, {
        method: "DELETE",
    });
}

export async function updateLastSelectedChatSettings(payload: {
    lastSelectedChatModel?: string;
    lastSelectedReasoningLevel?: NonNullable<Message["reasoning"]>;
}): Promise<UserProfile> {
    return apiRequest<UserProfile>("/user/profile", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        keepalive: true,
    });
}

export async function deleteChat(chatId: string): Promise<void> {
    await apiRequest(`/chat/${chatId}`, { method: "DELETE" });
}

export async function generateChatTitle(
    chatId: string,
    message: string,
    model: string,
): Promise<{ title: string }> {
    return apiRequest<{ title: string }>(`/chat/${chatId}/generate-title`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message, model }),
    });
}

const panelDocumentRequests = new Map<string, Promise<PanelDocument>>();

export async function getPanelDocument(
    documentId: string,
): Promise<PanelDocument> {
    let request = panelDocumentRequests.get(documentId);
    if (!request) {
        request = apiRequest<unknown>(
            `/documents/${encodeURIComponent(documentId)}`,
        )
            .then((value) => {
                if (!isPanelDocument(value)) {
                    throw new Error("Invalid source document response");
                }
                return value;
            })
            .finally(() => panelDocumentRequests.delete(documentId));
        panelDocumentRequests.set(documentId, request);
    }
    return request;
}

/**
 * The browser's IANA time zone (e.g. "Europe/London"), sent with chat requests
 * so the assistant knows the user's local date and time.
 */
function browserTimeZone(): string | undefined {
    try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
    } catch {
        return undefined;
    }
}

export async function streamChat(payload: {
    messages: {
        role: string;
        content: string;
        files?: MessageFile[];
        workflow?: { id: string; title: string };
    }[];
    chat_id?: string;
    project_id?: string;
    model?: string;
    reasoning?: Message["reasoning"];
    ask_inputs_response?: AskInputsResponsePayload;
    /**
     * Regenerate: the id of the existing user prompt the new answer should
     * hang from. Sent only after moving this caller's leaf onto that prompt
     * (setChatLeaf); the server reuses the row instead of inserting a sibling.
     */
    link_only_to_message_id?: string;
    /** A voice-mode turn: the server asks for a short spoken answer. */
    voice?: boolean;
    signal?: AbortSignal;
}): Promise<Response> {
    const { signal, ...body } = payload;
    return apiFetch(`${API_BASE}/chat`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Accept: "text/event-stream",
        },
        body: JSON.stringify({ ...body, time_zone: browserTimeZone() }),
        signal,
    });
}

type StreamChatMessage = {
    role: string;
    content: string;
    files?: MessageFile[];
    workflow?: { id: string; title: string };
};

export async function streamProjectChat(payload: {
    projectId: string;
    messages: StreamChatMessage[];
    chat_id?: string;
    model?: string;
    reasoning?: Message["reasoning"];
    displayed_doc?: { filename: string; document_id: string };
    attached_documents?: { filename: string; document_id: string }[];
    ask_inputs_response?: AskInputsResponsePayload;
    /** Regenerate: the existing prompt row the answer should hang from. */
    link_only_to_message_id?: string;
    /** A voice-mode turn: the server asks for a short spoken answer. */
    voice?: boolean;
    signal?: AbortSignal;
}): Promise<Response> {
    const { projectId, signal, ...body } = payload;
    return apiFetch(`${API_BASE}/projects/${projectId}/chat`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Accept: "text/event-stream",
        },
        body: JSON.stringify({ ...body, time_zone: browserTimeZone() }),
        signal,
    });
}

// ---------------------------------------------------------------------------
// Tabular Review
// ---------------------------------------------------------------------------

export async function listTabularReviews(
    projectId?: string,
    pagination?: {
        limit?: number;
        offset?: number;
        search?: string;
        sortKey?: string;
        sortDirection?: "asc" | "desc";
        scope?: "all" | "in-project" | "standalone";
        signal?: AbortSignal;
    },
): Promise<TabularReview[]> {
    const params = new URLSearchParams();
    if (projectId) params.set("project_id", projectId);
    if (pagination?.limit) params.set("limit", String(pagination.limit));
    if (pagination?.offset) params.set("offset", String(pagination.offset));
    if (pagination?.search) params.set("search", pagination.search);
    if (pagination?.sortKey) params.set("sort_key", pagination.sortKey);
    if (pagination?.sortDirection)
        params.set("sort_direction", pagination.sortDirection);
    if (pagination?.scope && pagination.scope !== "all")
        params.set("scope", pagination.scope);

    const qs = params.toString() ? `?${params.toString()}` : "";
    return apiRequest<TabularReview[]>(`/tabular-review${qs}`, {
        signal: pagination?.signal,
    });
}

export async function listTabularReviewIds(
    projectId?: string,
    options?: {
        search?: string;
        scope?: "all" | "in-project" | "standalone";
        signal?: AbortSignal;
    },
): Promise<{ id: string; user_id: string }[]> {
    const params = new URLSearchParams();
    if (projectId) params.set("project_id", projectId);
    if (options?.search) params.set("search", options.search);
    if (options?.scope && options.scope !== "all")
        params.set("scope", options.scope);

    const qs = params.toString() ? `?${params.toString()}` : "";
    return apiRequest<{ id: string; user_id: string }[]>(
        `/tabular-review/ids${qs}`,
        { signal: options?.signal },
    );
}

export async function createTabularReview(payload: {
    title?: string;
    document_ids: string[];
    columns_config: { index: number; name: string; prompt: string }[];
    workflow_id?: string;
    project_id?: string;
    document_grouping?: "document" | "folder";
    model: string;
}): Promise<TabularReview> {
    return apiRequest<TabularReview>("/tabular-review", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });
}

export async function getTabularReview(
    reviewId: string,
): Promise<TabularReviewDetailOut> {
    return apiRequest<TabularReviewDetailOut>(`/tabular-review/${reviewId}`);
}

export async function updateTabularReview(
    reviewId: string,
    payload: {
        title?: string;
        columns_config?: { index: number; name: string; prompt: string }[];
        document_ids?: string[];
        project_id?: string | null;
        document_grouping?: "document" | "folder";
        model?: string;
    },
): Promise<TabularReview> {
    return apiRequest<TabularReview>(`/tabular-review/${reviewId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });
}

export async function getTabularReviewPeople(
    reviewId: string,
): Promise<ProjectPeople> {
    return apiRequest<ProjectPeople>(`/tabular-review/${reviewId}/people`);
}

export async function getTabularReviewAccess(
    reviewId: string,
): Promise<ContentAccess> {
    return apiRequest<ContentAccess>(`/tabular-review/${reviewId}/access`);
}

export async function grantTabularReviewAccess(
    reviewId: string,
    email: string,
    role: AccessAssignmentRole,
): Promise<ContentAccessGrant> {
    return apiRequest<ContentAccessGrant>(
        `/tabular-review/${reviewId}/access`,
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email, role }),
        },
    );
}

export async function revokeTabularReviewAccess(
    reviewId: string,
    email: string,
): Promise<void> {
    await apiRequest(
        `/tabular-review/${reviewId}/access/${encodeURIComponent(email)}`,
        { method: "DELETE" },
    );
}

export async function generateTabularColumnPrompt(
    title: string,
    options?: { format?: string; documentName?: string; tags?: string[] },
): Promise<{ prompt: string; source: "preset" | "llm" | "fallback" }> {
    return apiRequest<{
        prompt: string;
        source: "preset" | "llm" | "fallback";
    }>("/tabular-review/prompt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            title,
            format: options?.format,
            documentName: options?.documentName,
            tags: options?.tags,
        }),
    });
}

export async function uploadReviewDocument(
    reviewId: string,
    file: File,
    options?: {
        projectId?: string;
        documentIds?: string[];
        columnsConfig?: { index: number; name: string; prompt: string }[];
    },
): Promise<Document> {
    // The upload names the review, so the server adds the document to it once
    // processed, even if the app is closed before this call returns.
    const uploaded = firstUploadResult(
        await uploadFilesWithSession<Document>({
            purpose: "document_create",
            destination: options?.projectId
                ? { scope: "project", project_id: options.projectId, tabular_review_id: reviewId }
                : { scope: "standalone", tabular_review_id: reviewId },
            files: [{ file }],
        }),
    );

    await updateTabularReview(reviewId, {
        columns_config: options?.columnsConfig,
        document_ids: [...(options?.documentIds ?? []), uploaded.id],
    });

    return uploaded;
}

export async function deleteTabularReview(reviewId: string): Promise<void> {
    await apiRequest(`/tabular-review/${reviewId}`, { method: "DELETE" });
}

export async function streamTabularGeneration(
    reviewId: string,
    expectedUpdatedAt: string,
    signal?: AbortSignal,
): Promise<Response> {
    return apiFetch(`${API_BASE}/tabular-review/${reviewId}/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expected_updated_at: expectedUpdatedAt }),
        signal,
    });
}

/**
 * Reconnect to a generation that is already running (GET, not POST): a pure
 * observer that takes no generation lease and enqueues nothing, so resuming a
 * run can never 409 or restart it. Used when a stream drops mid-run and when
 * the view mounts on a review that is already `is_running`.
 *
 * `from` is the sequence number to replay from — the last `id:` seen plus one
 * — so a reconnect picks up where it left off instead of replaying the whole
 * run. A server with no in-process run ignores it and tails the database.
 */
export async function streamTabularGenerationResume(
    reviewId: string,
    signal?: AbortSignal,
    from?: number,
): Promise<Response> {
    const query = from ? `?from=${from}` : "";
    return apiFetch(
        `${API_BASE}/tabular-review/${reviewId}/generate/stream${query}`,
        { signal: signal ?? undefined },
    );
}

/**
 * Stop a generation the server is running. Closing the SSE socket no longer
 * cancels anything, so this is the Stop control's only lever. A deployment
 * whose extraction runs on the queue — or a run owned by another replica —
 * has nothing in-process to stop and answers 404 `generation_not_found`.
 */
export async function stopTabularGeneration(
    reviewId: string,
): Promise<{ stopped: boolean; finished: boolean }> {
    return apiRequest(`/tabular-review/${reviewId}/generate/stop`, {
        method: "POST",
    });
}

export async function streamTabularChat(
    reviewId: string,
    messages: { role: string; content: string }[],
    chat_id?: string | null,
    signal?: AbortSignal,
    context?: { reviewTitle?: string | null; projectName?: string | null },
    model?: Message["model"],
    reasoning?: Message["reasoning"],
): Promise<Response> {
    return apiFetch(`${API_BASE}/tabular-review/${reviewId}/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            messages,
            chat_id: chat_id ?? undefined,
            review_title: context?.reviewTitle ?? undefined,
            project_name: context?.projectName ?? undefined,
            model,
            reasoning,
            time_zone: browserTimeZone(),
        }),
        signal: signal ?? undefined,
    });
}

/**
 * Attach to a review-chat turn the server is generating (or has just
 * finished). Frames with a sequence number >= `from` are replayed, then the
 * live ones follow until the turn ends; `from` is the last frame the caller
 * saw plus one, and 1 means everything.
 */
export async function streamTabularChatTurn(payload: {
    reviewId: string;
    chatId: string;
    turnId: string;
    from?: number;
    incarnation?: string;
    signal?: AbortSignal;
}): Promise<Response> {
    const { reviewId, chatId, turnId, from = 1, incarnation, signal } = payload;
    return apiFetch(
        `${API_BASE}/tabular-review/${reviewId}/chats/${chatId}/turn/${turnId}/stream?${turnStreamQuery(from, incarnation)}`,
        { headers: { Accept: "text/event-stream" }, signal },
    );
}

/**
 * The one way to cut a review-chat answer short. Closing the stream only
 * detaches this client; the server keeps generating for everyone else.
 */
export async function stopTabularChatTurn(
    reviewId: string,
    chatId: string,
    turnId: string,
): Promise<{ stopped: boolean; finished: boolean }> {
    return apiRequest<{ stopped: boolean; finished: boolean }>(
        `/tabular-review/${reviewId}/chats/${chatId}/turn/${turnId}/stop`,
        { method: "POST" },
    );
}

export interface TRCitationAnnotation {
    type: "tabular_citation";
    ref: number;
    col_index: number;
    row_index: number;
    col_name: string;
    doc_name: string;
    quote: string;
}

interface RawTRMessage {
    id: string;
    chat_id: string;
    role: "user" | "assistant";
    content: string | AssistantEvent[] | null;
    annotations?: TRCitationAnnotation[] | null;
    created_at: string;
}

interface TRDisplayMessage {
    role: "user" | "assistant";
    content: string;
    events?: AssistantEvent[];
    annotations?: TRCitationAnnotation[];
}

export interface TRChat {
    id: string;
    title: string | null;
    model: string | null;
    reasoning_level: NonNullable<Message["reasoning"]> | null;
    created_at: string;
    updated_at: string;
    /**
     * Set while the server is still generating an answer into this thread. A
     * panel that has just loaded (a refresh, a second tab, a thread opened
     * from the list while its answer runs elsewhere) attaches to it instead
     * of showing a transcript whose last answer is simply missing.
     */
    active_turn?: ActiveAssistantTurn | null;
    /**
     * Who is generating in this thread now (the database turn claim), so a
     * colleague viewing the review sees it whichever server answers.
     */
    generating?: (ThreadAuthor & { since: string | null }) | null;
}

const TABULAR_CHAT_SELECTION_PREFIX = "tabular-review-chat:";

export function tabularChatSelectionKey(
    reviewId: string,
    chatId: string,
): string {
    return `${TABULAR_CHAT_SELECTION_PREFIX}${reviewId}:${chatId}`;
}

export function parseTabularChatSelectionKey(
    selectionKey: string,
): { reviewId: string; chatId: string } | null {
    if (!selectionKey.startsWith(TABULAR_CHAT_SELECTION_PREFIX)) return null;
    const value = selectionKey.slice(TABULAR_CHAT_SELECTION_PREFIX.length);
    const separatorIndex = value.indexOf(":");
    if (separatorIndex <= 0 || separatorIndex === value.length - 1) return null;
    return {
        reviewId: value.slice(0, separatorIndex),
        chatId: value.slice(separatorIndex + 1),
    };
}

export function mapTRMessages(raw: RawTRMessage[]): TRDisplayMessage[] {
    return raw.map((m) => {
        if (m.role === "user") {
            return {
                role: "user" as const,
                content: typeof m.content === "string" ? m.content : "",
            };
        }
        const events = Array.isArray(m.content)
            ? (m.content as AssistantEvent[])
            : undefined;
        const content =
            events
                ?.filter((e) => e.type === "content")
                .map((e) => (e as { type: "content"; text: string }).text)
                .join("") ?? "";
        return {
            role: "assistant" as const,
            content,
            events,
            annotations: m.annotations ?? undefined,
        };
    });
}

export async function getTabularChats(reviewId: string): Promise<TRChat[]> {
    return apiRequest<TRChat[]>(`/tabular-review/${reviewId}/chats`);
}

export async function getTabularChatMessages(
    reviewId: string,
    chatId: string,
): Promise<RawTRMessage[]> {
    return apiRequest<RawTRMessage[]>(
        `/tabular-review/${reviewId}/chats/${chatId}/messages`,
    );
}

export async function deleteTabularChat(
    reviewId: string,
    chatId: string,
): Promise<void> {
    await apiRequest(`/tabular-review/${reviewId}/chats/${chatId}`, {
        method: "DELETE",
    });
}

export async function renameTabularChat(
    reviewId: string,
    chatId: string,
    title: string,
): Promise<void> {
    await apiRequest(`/tabular-review/${reviewId}/chats/${chatId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title }),
    });
}

export async function updateTabularChatModel(
    reviewId: string,
    chatId: string,
    model: string,
): Promise<TRChat> {
    return apiRequest(`/tabular-review/${reviewId}/chats/${chatId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model }),
        keepalive: true,
    });
}

export async function updateTabularChatReasoningLevel(
    reviewId: string,
    chatId: string,
    reasoningLevel: NonNullable<Message["reasoning"]>,
): Promise<TRChat> {
    return apiRequest(`/tabular-review/${reviewId}/chats/${chatId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reasoningLevel }),
        keepalive: true,
    });
}

export async function regenerateTabularCell(
    reviewId: string,
    rowId: string,
    columnIndex: number,
): Promise<
    | {
          summary: string;
          flag: "green" | "grey" | "yellow" | "red";
          reasoning: string;
      }
    // HTTP 202 — regeneration continues in the background
    | { status: "generating" }
> {
    return apiRequest(`/tabular-review/${reviewId}/regenerate-cell`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            row_id: rowId,
            column_index: columnIndex,
        }),
    });
}

export async function clearTabularCells(
    reviewId: string,
    rowIds: string[],
): Promise<void> {
    await apiRequest(`/tabular-review/${reviewId}/clear-cells`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ row_ids: rowIds }),
    });
}

// ---------------------------------------------------------------------------
// Workflows
// ---------------------------------------------------------------------------

type WorkflowType = Workflow["metadata"]["type"];

export async function listWorkflows(type?: WorkflowType): Promise<Workflow[]> {
    return apiRequest<Workflow[]>(
        type ? `/workflows?type=${type}` : "/workflows",
    );
}

// Paginated sibling of listWorkflows() used only by WorkflowList.tsx.
// Deliberately a separate function, not an overload — the backend route
// decides whether to paginate based on whether any of these query params
// are present at all, so listWorkflows() must keep sending none of them
// (every other caller — the workflow picker modal, the chat slash-menu
// picker, UseWorkflowModal's own independent fetch — needs the exact legacy
// response shape, system workflows included). Returns DB-backed rows only
// (always is_system: false) — system workflows come from listSystemWorkflows.
export async function listWorkflowsPage(pagination?: {
    limit?: number;
    offset?: number;
    search?: string;
    sortKey?: string;
    sortDirection?: "asc" | "desc";
    scope?: "all" | "owned" | "shared" | "private" | "collaborative";
    type?: WorkflowType;
    practice?: string;
    language?: string;
    jurisdiction?: string;
    signal?: AbortSignal;
}): Promise<Workflow[]> {
    const params = new URLSearchParams();
    if (pagination?.type) params.set("type", pagination.type);
    if (pagination?.limit) params.set("limit", String(pagination.limit));
    if (pagination?.offset) params.set("offset", String(pagination.offset));
    if (pagination?.search) params.set("search", pagination.search);
    if (pagination?.sortKey) params.set("sort_key", pagination.sortKey);
    if (pagination?.sortDirection)
        params.set("sort_direction", pagination.sortDirection);
    if (pagination?.scope && pagination.scope !== "all")
        params.set("scope", pagination.scope);
    if (pagination?.practice) params.set("practice", pagination.practice);
    if (pagination?.language) params.set("language", pagination.language);
    if (pagination?.jurisdiction)
        params.set("jurisdiction", pagination.jurisdiction);

    const qs = params.toString() ? `?${params.toString()}` : "";
    return apiRequest<Workflow[]>(`/workflows${qs}`, {
        signal: pagination?.signal,
    });
}

export async function listWorkflowIds(options?: {
    search?: string;
    scope?: "all" | "owned" | "shared" | "private" | "collaborative";
    type?: WorkflowType;
    practice?: string;
    language?: string;
    jurisdiction?: string;
    signal?: AbortSignal;
}): Promise<{ id: string; user_id: string }[]> {
    const params = new URLSearchParams();
    if (options?.type) params.set("type", options.type);
    if (options?.search) params.set("search", options.search);
    if (options?.scope && options.scope !== "all")
        params.set("scope", options.scope);
    if (options?.practice) params.set("practice", options.practice);
    if (options?.language) params.set("language", options.language);
    if (options?.jurisdiction) params.set("jurisdiction", options.jurisdiction);

    const qs = params.toString() ? `?${params.toString()}` : "";
    return apiRequest<{ id: string; user_id: string }[]>(
        `/workflows/ids${qs}`,
        {
            signal: options?.signal,
        },
    );
}

// Always-unpaginated: the static, code-generated system-workflow list (37
// entries, zero user-data growth). Fetched once by usePaginatedWorkflows and
// kept fully in memory rather than folded into the paginated RPC above.
export async function listSystemWorkflows(
    type?: WorkflowType,
): Promise<Workflow[]> {
    const qs = type ? `?type=${type}` : "";
    return apiRequest<Workflow[]>(`/workflows/system${qs}`);
}

export interface WorkflowFilterOptions {
    practices: string[];
    languages: string[];
    jurisdictions: string[];
}

export async function getWorkflowFilterOptions(options?: {
    type?: WorkflowType;
    scope?: "all" | "owned" | "shared";
    signal?: AbortSignal;
}): Promise<WorkflowFilterOptions> {
    const params = new URLSearchParams();
    if (options?.type) params.set("type", options.type);
    if (options?.scope && options.scope !== "all")
        params.set("scope", options.scope);
    const query = params.toString();
    return apiRequest<WorkflowFilterOptions>(
        `/workflows/filter-options${query ? `?${query}` : ""}`,
        {
            signal: options?.signal,
        },
    );
}

export async function getWorkflow(workflowId: string): Promise<Workflow> {
    return apiRequest<Workflow>(`/workflows/${workflowId}`);
}

export async function createWorkflow(payload: {
    metadata: {
        title: string;
        type: "assistant" | "tabular";
        language?: string | null;
        practice?: string | null;
        jurisdictions?: string[] | null;
    };
    skill_md?: string;
    columns_config?: { index: number; name: string; prompt: string }[];
    org_id?: string;
}): Promise<Workflow> {
    return apiRequest<Workflow>("/workflows", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });
}

export async function updateWorkflow(
    workflowId: string,
    payload: {
        metadata?: {
            title?: string;
            language?: string | null;
            practice?: string | null;
            jurisdictions?: string[] | null;
        };
        skill_md?: string;
        columns_config?: { index: number; name: string; prompt: string }[];
    },
): Promise<Workflow> {
    return apiRequest<Workflow>(`/workflows/${workflowId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });
}

export async function deleteWorkflow(workflowId: string): Promise<void> {
    await apiRequest(`/workflows/${workflowId}`, { method: "DELETE" });
}

/** A skill imported from a GitHub folder or a zip (goals/mission-17-skills.md). */
export type ImportedSkill = {
    id: string;
    name: string;
    title: string;
    version_number: number;
    created: boolean;
    source_url: string | null;
};

export async function importSkillFromUrl(url: string): Promise<ImportedSkill> {
    return apiRequest<ImportedSkill>("/workflows/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
    });
}

export async function importSkillZip(file: File): Promise<ImportedSkill> {
    return apiRequest<ImportedSkill>(
        `/workflows/import?filename=${encodeURIComponent(file.name)}`,
        {
            method: "POST",
            headers: { "Content-Type": "application/zip" },
            body: file,
        },
    );
}

export type WorkflowVersion = {
    id: string;
    version_number: number;
    title: string;
    description: string | null;
    files: { path: string; size: number }[] | null;
    source: "original" | "edit" | "chat" | "import" | "restore";
    source_url: string | null;
    created_at: string;
};

export async function listWorkflowVersions(
    workflowId: string,
): Promise<WorkflowVersion[]> {
    return apiRequest<WorkflowVersion[]>(`/workflows/${workflowId}/versions`);
}

export async function restoreWorkflowVersion(
    workflowId: string,
    versionId: string,
): Promise<{ version_number: number }> {
    return apiRequest<{ version_number: number }>(
        `/workflows/${workflowId}/versions/${versionId}/restore`,
        { method: "POST" },
    );
}

/** The skill as a standard folder: <name>/SKILL.md and its other files. */
export async function exportSkill(workflowId: string): Promise<{
    blob: Blob;
    filename: string | null;
}> {
    return apiBlobRequest(`/workflows/${workflowId}/export`);
}

export async function openSourceWorkflow(
    workflowId: string,
    payload: {
        contributor_mode: OpenSourceWorkflowContributorMode;
        contributor?: WorkflowContributor | null;
    },
): Promise<OpenSourceWorkflowResponse> {
    return apiRequest<OpenSourceWorkflowResponse>(
        `/workflows/${workflowId}/open-source`,
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
        },
    );
}

export async function shareWorkflow(
    workflowId: string,
    payload: { emails: string[]; role: AccessAssignmentRole },
): Promise<void> {
    await apiRequest<void>(`/workflows/${workflowId}/share`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });
}

export async function listWorkflowShares(workflowId: string): Promise<
    {
        id: string;
        user_id?: string;
        shared_with_email: string;
        display_name?: string | null;
        role: AccessAssignmentRole;
        created_at?: string;
    }[]
> {
    return apiRequest(`/workflows/${workflowId}/shares`);
}

export async function getWorkflowPeople(
    workflowId: string,
): Promise<ProjectPeople> {
    return apiRequest<ProjectPeople>(`/workflows/${workflowId}/people`);
}

export async function deleteWorkflowShare(
    workflowId: string,
    shareId: string,
): Promise<void> {
    await apiRequest(`/workflows/${workflowId}/shares/${shareId}`, {
        method: "DELETE",
    });
}

export async function listQuickActions(
    surface: QuickAction["surface"] = "app",
): Promise<QuickAction[]> {
    return apiRequest<QuickAction[]>(`/quick-actions?surface=${surface}`);
}

export async function createQuickAction(payload: {
    workflow_id: string;
    name: string;
    prompt: string;
    document_upload: boolean;
    surface: QuickAction["surface"];
    enabled?: boolean;
    sort_order?: number;
}): Promise<QuickAction> {
    return apiRequest<QuickAction>("/quick-actions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });
}

export async function updateQuickAction(
    quickActionId: string,
    payload: Partial<
        Pick<
            QuickAction,
            | "workflow_id"
            | "name"
            | "prompt"
            | "document_upload"
            | "surface"
            | "enabled"
            | "sort_order"
        >
    >,
): Promise<QuickAction> {
    return apiRequest<QuickAction>(`/quick-actions/${quickActionId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });
}

export async function listWorkflowAddons(): Promise<WorkflowAddon[]> {
    return apiRequest<WorkflowAddon[]>("/workflow-addons");
}

export async function getWorkflowAddon(
    addonId: string,
): Promise<WorkflowAddon> {
    return apiRequest<WorkflowAddon>(`/workflow-addons/${addonId}`);
}

export async function importWorkflowAddon(addonId: string): Promise<Workflow> {
    return apiRequest<Workflow>(`/workflow-addons/${addonId}/import`, {
        method: "POST",
    });
}

export async function listWorkflowAssets(
    workflowId: string,
): Promise<Document[]> {
    return apiRequest<Document[]>(`/workflows/${workflowId}/assets`);
}

export async function copyDocumentsToWorkflowAssets(
    workflowId: string,
    documentIds: string[],
): Promise<Document[]> {
    return apiRequest<Document[]>(
        `/workflows/${workflowId}/assets/from-documents`,
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ document_ids: documentIds }),
        },
    );
}

export async function uploadWorkflowAsset(
    workflowId: string,
    file: File,
    options?: UploadRequestOptions<Document>,
): Promise<Document> {
    return firstUploadResult(
        await uploadWorkflowAssets(workflowId, [{ file }], options),
    );
}

export async function uploadWorkflowAssets(
    workflowId: string,
    files: UploadSessionInput[],
    options?: UploadRequestOptions<Document>,
): Promise<UploadOutcome<Document>[]> {
    return uploadFilesWithSession<Document>({
        purpose: "document_create",
        destination: { scope: "workflow", workflow_id: workflowId },
        files,
        onProgress: options?.onProgress,
        signal: options?.signal,
    });
}

export function workflowAddonAssetDisplayUrl(
    addonId: string,
    assetId: string,
): string {
    return `${API_BASE}/workflow-addons/${encodeURIComponent(addonId)}/assets/${encodeURIComponent(assetId)}/display`;
}

export async function deleteWorkflowAsset(
    workflowId: string,
    assetId: string,
): Promise<void> {
    await apiRequest(`/workflows/${workflowId}/assets/${assetId}`, {
        method: "DELETE",
    });
}

export async function getGoogleWorkspaceStatus(
    provider: import("@mike/contracts").GoogleWorkspaceProvider,
) {
    return apiRequest<import("@mike/contracts").GoogleWorkspaceStatus>(
        `/user/integrations/${provider}`,
    );
}
export async function startGoogleWorkspaceOAuth(
    provider: import("@mike/contracts").GoogleWorkspaceProvider,
) {
    return apiRequest<{ authorizationUrl: string }>(
        `/user/integrations/${provider}/oauth/start`,
        { method: "POST" },
    );
}
export async function cancelGoogleWorkspaceOAuth(
    provider: import("@mike/contracts").GoogleWorkspaceProvider,
    state: string,
) {
    return apiRequest<void>(`/user/integrations/${provider}/oauth/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state }),
    });
}
export async function disconnectGoogleWorkspace(
    provider: import("@mike/contracts").GoogleWorkspaceProvider,
) {
    return apiRequest<void>(`/user/integrations/${provider}`, {
        method: "DELETE",
    });
}
export async function updateGoogleWorkspaceSettings(
    provider: import("@mike/contracts").GoogleWorkspaceProvider,
    settings: { enabled?: boolean; requireWriteApproval?: boolean; readOnly?: boolean },
) {
    return apiRequest<import("@mike/contracts").GoogleWorkspaceStatus>(
        `/user/integrations/${provider}`,
        {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(settings),
        },
    );
}
export async function setGoogleWorkspaceToolEnabled(
    provider: import("@mike/contracts").GoogleWorkspaceProvider,
    toolName: string,
    enabled: boolean,
) {
    return apiRequest<import("@mike/contracts").GoogleWorkspaceStatus>(
        `/user/integrations/${provider}/tools/${encodeURIComponent(toolName)}`,
        {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ enabled }),
        },
    );
}

/**
 * Audio (speech-to-text / text-to-speech) endpoints.
 *
 * The operator's STT/TTS endpoints are reached by the backend only; both
 * calls below travel over the same authenticated `/api` gateway as every
 * other request. Recordings are sent as base64 JSON and audio replies come
 * back as raw bytes — never as URLs to persist.
 */

const AUDIO_FILE_EXTENSIONS: Readonly<Record<string, string>> = {
    webm: "webm",
    ogg: "ogg",
    mp4: "mp4",
    m4a: "m4a",
    mpeg: "mp3",
    mp3: "mp3",
    wav: "wav",
    "x-wav": "wav",
};

/**
 * The filename the backend forwards to the operator's transcription
 * endpoint. The extension follows the recorded container (browsers record
 * webm/opus, mp4, or wav depending on platform) so upstream probes the file
 * as the right kind of audio.
 */
function dictationFilename(mimeType: string): string {
    const subtype = mimeType
        .split(";")[0]
        .trim()
        .toLowerCase()
        .replace(/^audio\//, "");
    return `dictation.${AUDIO_FILE_EXTENSIONS[subtype] ?? "webm"}`;
}

/** Base64 payload (no data-URL prefix) of a recorded blob. */
function blobToBase64(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const result = typeof reader.result === "string" ? reader.result : "";
            // readAsDataURL yields "data:<type>;base64,<payload>".
            resolve(result.slice(result.indexOf(",") + 1));
        };
        reader.onerror = () => reject(reader.error ?? new Error("Could not read the recording."));
        reader.readAsDataURL(blob);
    });
}

/**
 * Transcribe a recorded audio blob. The backend keeps the bytes in memory
 * for the length of the upstream request and returns `{ text }`; nothing is
 * stored on either side.
 */
export interface TranscribeAudioOptions {
    /** "operator" (the default) or "openrouter". */
    provider?: "operator" | "openrouter";
    /** OpenRouter model id; ignored by the operator. */
    model?: string;
    language?: string;
}

export interface TranscribeAudioResult {
    text: string;
    provider?: string;
    model?: string;
    /** What the call cost, when the provider reports it. */
    cost_usd?: number | null;
}

export async function transcribeAudio(
    blob: Blob,
    options?: TranscribeAudioOptions,
): Promise<TranscribeAudioResult> {
    return apiRequest<TranscribeAudioResult>("/audio/transcriptions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            audio_base64: await blobToBase64(blob),
            mimetype: blob.type || "audio/webm",
            filename: dictationFilename(blob.type),
            ...(options?.provider && options.provider !== "operator"
                ? { provider: options.provider }
                : {}),
            ...(options?.model ? { model: options.model } : {}),
            ...(options?.language ? { language: options.language } : {}),
        }),
    });
}

export type SpeechFormat = "mp3" | "wav" | "opus";

export interface SynthesizeSpeechOptions {
    voice?: string;
    /** 0.5..2.0; the backend applies its default when omitted. */
    speed?: number;
    format?: SpeechFormat;
    /** "operator" (the default) or "openrouter". */
    provider?: "operator" | "openrouter";
    /** OpenRouter model id; ignored by the operator. */
    model?: string;
}

export interface SynthesizedSpeech {
    blob: Blob;
    provider: string | null;
    model: string | null;
    /** Estimated from the model's per-character price; null when unknown. */
    costUsd: number | null;
}

/**
 * Synthesize speech for the given text. Returns the audio bytes with the
 * content type of the requested format; the caller owns the blob's lifetime
 * (an object URL, playback, revocation).
 */
export async function synthesizeSpeech(
    text: string,
    options?: SynthesizeSpeechOptions,
): Promise<Blob> {
    return (await synthesizeSpeechDetailed(text, options)).blob;
}

/** As `synthesizeSpeech`, with the model that spoke and what it cost. */
export async function synthesizeSpeechDetailed(
    text: string,
    options?: SynthesizeSpeechOptions,
): Promise<SynthesizedSpeech> {
    const response = await apiFetch(`${API_BASE}/audio/speech`, {
        method: "POST",
        cache: "no-store",
        headers: {
            Accept: "audio/*",
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            text,
            ...(options?.voice !== undefined ? { voice: options.voice } : {}),
            ...(options?.speed !== undefined ? { speed: options.speed } : {}),
            ...(options?.format !== undefined ? { format: options.format } : {}),
            ...(options?.provider && options.provider !== "operator"
                ? { provider: options.provider }
                : {}),
            ...(options?.model ? { model: options.model } : {}),
        }),
    });

    if (!response.ok) {
        throw await toApiError(response, "/audio/speech", "POST");
    }

    const cost = Number(response.headers.get("X-Mike-Audio-Cost"));
    return {
        blob: await response.blob(),
        provider: response.headers.get("X-Mike-Audio-Provider"),
        model: response.headers.get("X-Mike-Audio-Model"),
        costUsd:
            response.headers.get("X-Mike-Audio-Cost") !== null &&
            Number.isFinite(cost)
                ? cost
                : null,
    };
}

export interface VoiceCatalogModel {
    id: string;
    name: string;
    price: VoicePrice;
    voices: string[];
}

export interface VoiceOptions {
    strict_private: boolean;
    operator: {
        transcription: { model: string } | null;
        speech: { model: string; voice: string } | null;
    };
    openrouter: {
        available: boolean;
        reason?: "strict_private" | "no_key";
        catalog: {
            speech: VoiceCatalogModel[];
            transcription: VoiceCatalogModel[];
        } | null;
    };
}

/** What this deployment offers for voice (Settings -> Voice). */
export async function getVoiceOptions(): Promise<VoiceOptions> {
    return apiRequest<VoiceOptions>("/audio/options");
}

// Document citation checks (backend/src/modules/citations).

export type CitationCheckVerdict =
    | "not-found"
    | "contradicted"
    | "quote-mismatch"
    | "unsupported"
    | "exists-and-matches"
    | "unverifiable";

export interface DocumentCitationCheck {
    id: string;
    citation_ref: number;
    citation_text: string | null;
    cited_block_id: string | null;
    proposition: string | null;
    quote: string | null;
    verdict: CitationCheckVerdict;
    reason: string | null;
    support_reason: string | null;
    excerpt: string | null;
}

export interface DocumentCitationTask {
    id: string;
    document_version_id: string | null;
    status: "queued" | "running" | "completed" | "failed" | "cancelled";
    checkpoint?: { citations?: unknown[] };
    created_at: string;
    finished_at: string | null;
}

export interface DocumentCitationChecks {
    task: DocumentCitationTask | null;
    checks: DocumentCitationCheck[];
    current_version_id: string | null;
    /** An automatic check is scheduled and has not started yet. */
    auto_pending?: boolean;
}

/** The document's latest citation check and its results. */
export async function getDocumentCitationChecks(
    documentId: string,
    signal?: AbortSignal,
): Promise<DocumentCitationChecks> {
    return apiRequest<DocumentCitationChecks>(
        `/citation-checks/documents/${encodeURIComponent(documentId)}`,
        { signal },
    );
}

/** Check the document now if its citations changed since the last check. */
export async function autoCheckDocumentCitations(
    documentId: string,
): Promise<{ started: boolean; reason: string }> {
    return apiRequest(
        `/citation-checks/documents/${encodeURIComponent(documentId)}/auto`,
        { method: "POST" },
    );
}

/** A thread member's request to run code in its starter's workstation, as the starter sees it. */
export type CodeApproval = {
    id: string;
    guest_user_id: string;
    guest_name: string | null;
    guest_email: string | null;
    /** The command the assistant wants to run. */
    summary: string;
    /** `pending` waits for an answer; `thread` means allowed for the rest of the thread. */
    status: "pending" | "thread";
    created_at: string;
};

export type CodeApprovalDecision = "once" | "thread" | "denied";

/** Adds a message, and any attached documents, to the thread without asking for a reply (`/nr`). */
export async function postChatNote(
    chatId: string,
    content: string,
    files?: MessageFile[],
): Promise<{ id: string; parent_message_id: string | null }> {
    return apiRequest(`/chat/${chatId}/notes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(files?.length ? { content, files } : { content }),
    });
}

/** Requests waiting for the viewer and members they allowed; empty unless the viewer started the thread. */
export async function getCodeApprovals(
    chatId: string,
    signal?: AbortSignal,
): Promise<CodeApproval[]> {
    const body = await apiRequest<{ approvals?: unknown } | null>(
        `/chat/${chatId}/code-approvals`,
        { signal },
    );
    // A banner that cannot read its list shows nothing; it never takes the
    // thread down with it.
    return Array.isArray(body?.approvals) ? (body.approvals as CodeApproval[]) : [];
}

export async function decideCodeApproval(
    chatId: string,
    requestId: string,
    decision: CodeApprovalDecision,
): Promise<void> {
    await apiRequest(`/chat/${chatId}/code-approvals/${requestId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision }),
    });
}

export async function revokeCodeApproval(
    chatId: string,
    guestUserId: string,
): Promise<void> {
    await apiRequest(`/chat/${chatId}/code-approvals/guests/${guestUserId}`, {
        method: "DELETE",
    });
}

// ---------------------------------------------------------------------------
// Vault: credentials the assistant uses without seeing (infra/vault). A value
// is sealed in this page to the vault's key; the backend only relays it.

export type VaultInjection = import("@mike/contracts").VaultInjection;
export type VaultSecret = import("@mike/contracts").VaultSecret;

export type VaultActivityEvent = {
    at: string;
    event: string;
    secret_name?: string;
    vm?: string;
    access?: string;
    method?: string;
    host?: string;
    path?: string;
    status?: number;
    reason?: string;
};

export type NewVaultSecret = {
    name: string;
    description?: string;
    hosts: string[];
    injection: VaultInjection;
    writes: "ask" | "allow";
    /** A stored secret's id this one takes the place of (same name, new value). */
    replaces?: string;
};

export async function getVaultStatus(): Promise<{ enabled: boolean }> {
    return apiRequest<{ enabled: boolean }>("/vault/status");
}

export async function listVaultSecrets(): Promise<
    VaultSecret[]
> {
    return (
        await apiRequest<{ secrets: VaultSecret[] }>(
            "/vault/secrets",
        )
    ).secrets;
}

/**
 * Seals `value` here, with its settings and the signed-in account, then
 * stores it; the value itself is never sent. The vault uses only what was
 * sealed; the settings beside the envelope are for the backend's checks.
 */
export async function storeVaultSecret(
    input: NewVaultSecret,
    value: string,
    userId: string,
): Promise<VaultSecret> {
    const key = await apiRequest<{ kid: string; public_key: string; epoch: string }>(
        "/vault/seal-key",
    );
    const sealed = await sealSecret(
        key,
        { ...input, value, user: userId },
        {
            pinnedKeySha256: process.env.NEXT_PUBLIC_VAULT_SEAL_KEY_SHA256,
            requirePin: process.env.NODE_ENV === "production",
        },
    );
    return (
        await apiRequest<{ secret: VaultSecret }>(
            "/vault/secrets",
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ ...input, sealed }),
            },
        )
    ).secret;
}

export async function updateVaultSecret(
    secretId: string,
    input: { description?: string; writes?: "ask" | "allow" },
): Promise<VaultSecret> {
    return (
        await apiRequest<{ secret: VaultSecret }>(
            `/vault/secrets/${encodeURIComponent(secretId)}`,
            {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(input),
            },
        )
    ).secret;
}

export async function deleteVaultSecret(secretId: string): Promise<void> {
    await apiRequest(`/vault/secrets/${encodeURIComponent(secretId)}`, {
        method: "DELETE",
    });
}

/** Credentials paused in the user's workstation because someone else worked in it. */
export type VaultWorkstation = { paused_since: string | null; guest_working: boolean };

export async function getVaultWorkstation(): Promise<VaultWorkstation | null> {
    return (
        await apiRequest<{ workstation: VaultWorkstation | null }>(
            "/vault/workstation",
        )
    ).workstation;
}

export async function allowVaultWorkstation(): Promise<VaultWorkstation> {
    return (
        await apiRequest<{ workstation: VaultWorkstation }>(
            "/vault/workstation/allow",
            { method: "POST" },
        )
    ).workstation;
}

export async function listVaultActivity(
    limit = 50,
): Promise<VaultActivityEvent[]> {
    return (
        await apiRequest<{ events: VaultActivityEvent[] }>(
            `/vault/activity?limit=${limit}`,
        )
    ).events;
}
