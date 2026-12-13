import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { buildAgentRoomSummary } from "@/app/lib/chat/agentActions";
import { deriveRoomAgentState } from "@/app/lib/chat/roomState";
import { MikeApiError, type AgentThreadGrant } from "@/app/lib/mikeApi";
import type { ChatAgentActions } from "../types";
import { AgentsSection } from "./AgentsSection";

const ALICE = "@p0123456789abcdefghij:home.example";
const BOB = "@p0123456789abcdefghik:home.example";
const OWN_AGENT = "@a0123456789abcdefghij:home.example";
const OTHER_AGENT = "@a0123456789abcdefghik:home.example";
const ROOM = "!very_long_room_identifier_1234567890:partner-homeserver.example.org";

function makeGrant(over: Partial<AgentThreadGrant> = {}): AgentThreadGrant {
    return {
        id: "grant-1",
        principal_id: "principal-1",
        owner_user_id: "owner-1",
        room_id: ROOM,
        label: "Team room",
        kinds: ["document", "image", "video", "audio", "interactive_code", "external"],
        max_per_hour: 10,
        max_per_day: 40,
        standing: false,
        expires_at: "2027-03-13T00:00:00.000Z",
        state: "active",
        revoke_reason: null,
        created_at: "2026-12-13T00:00:00.000Z",
        activated_at: "2026-12-13T00:01:00.000Z",
        revoked_at: null,
        ...over,
    };
}

describe("AgentsSection (S6 F3)", () => {
    it("renders confirmed owner, unconfirmed owner, runtime, plain-text identity state, and never offers verify-agent", () => {
        const agentState = deriveRoomAgentState(
            {
                [ALICE]: [OWN_AGENT],
                [BOB]: [OTHER_AGENT],
            },
            {
                [OWN_AGENT]: { owner: ALICE, runtime: "private-agent" },
                [OTHER_AGENT]: { owner: BOB, runtime: "computer" },
            },
            {
                [ALICE]: { m: "join", n: "Alice" },
                // BOB left -> owner not confirmed
                [BOB]: { m: "leave", n: "Bob" },
            },
        );
        const summary = buildAgentRoomSummary(
            { roomId: ROOM, agents: agentState },
            ALICE,
            { [ALICE]: "Alice", [BOB]: "Bob" },
            { [OWN_AGENT]: "unverified", [OTHER_AGENT]: "changed" },
        );

        const onAcceptIdentity = vi.fn();
        render(
            <AgentsSection
                roomId={ROOM}
                defaultRoomLabel="Working Group"
                isDirect={false}
                summary={summary}
                hideAgents={false}
                onToggleHideAgents={vi.fn()}
                agentActions={{
                    ownPrincipal: { principalId: "p1", agentUserId: OWN_AGENT },
                    listGrants: vi.fn(async () => []),
                    removeOwnAgent: vi.fn(async () => ({
                        ok: true as const,
                        grant: null,
                        agents: [],
                    })),
                }}
                onAcceptAgentIdentityChange={onAcceptIdentity}
            />,
        );

        expect(screen.getByText("Agents (2)")).toBeInTheDocument();
        expect(screen.getByText("Agent of Alice")).toBeInTheDocument();
        expect(screen.getByText("Private agent")).toBeInTheDocument();
        expect(screen.getByText("Not verified")).toBeInTheDocument();

        expect(screen.getByText("An agent (owner not confirmed)")).toBeInTheDocument();
        expect(screen.getByText("Computer")).toBeInTheDocument();
        expect(screen.getByText("Identity changed")).toBeInTheDocument();

        // Thread address wraps cleanly
        const addressEl = screen.getByText(
            "matrix:roomid/very_long_room_identifier_1234567890:partner-homeserver.example.org",
        );
        expect(addressEl.className).toContain("[overflow-wrap:anywhere]");

        // Never offer to verify an agent as a person (O14), and never auto-acknowledge
        expect(screen.queryByRole("button", { name: /^Verify$/i })).toBeNull();
        expect(onAcceptIdentity).not.toHaveBeenCalled();

        // Only own agent has Remove button
        expect(screen.getAllByRole("button", { name: "Remove" })).toHaveLength(1);
    });

    it("copies thread address with visible status feedback and handles clipboard failure", async () => {
        const user = userEvent.setup();
        const writeText = vi.fn(async () => undefined);
        Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: { writeText },
        });

        const summary = buildAgentRoomSummary(
            {
                roomId: ROOM,
                agents: deriveRoomAgentState({}, {}, {}),
            },
            ALICE,
            {},
        );

        render(
            <AgentsSection
                roomId={ROOM}
                defaultRoomLabel="Working Group"
                isDirect={false}
                summary={summary}
                hideAgents={false}
                onToggleHideAgents={vi.fn()}
            />,
        );

        await user.click(screen.getByRole("button", { name: "Copy address" }));
        expect(writeText).toHaveBeenCalledWith(summary.threadAddress);
        expect(screen.getByRole("status")).toHaveTextContent("Address copied");

        writeText.mockRejectedValueOnce(new Error("denied"));
        await user.click(screen.getByRole("button", { name: "Copy address" }));
        expect(await screen.findByRole("status")).toHaveTextContent(
            "Could not copy address",
        );
    });

    it("opens Add my agent modal with standing OFF by default, submits, and surfaces 403 error cleanly", async () => {
        const user = userEvent.setup();
        const addOwnAgent = vi
            .fn<NonNullable<ChatAgentActions["addOwnAgent"]>>()
            .mockResolvedValueOnce({
                ok: false,
                code: "forbidden",
                message: "Only room moderators and admins can add an agent here.",
            })
            .mockResolvedValueOnce({
                ok: true,
                grant: makeGrant({ standing: false }),
                agents: [OWN_AGENT],
            });

        const summary = buildAgentRoomSummary(
            { roomId: ROOM, agents: deriveRoomAgentState({}, {}, {}) },
            ALICE,
            {},
        );

        const onUpdated = vi.fn();
        render(
            <AgentsSection
                roomId={ROOM}
                defaultRoomLabel="Working Group"
                isDirect={false}
                summary={summary}
                hideAgents={false}
                onToggleHideAgents={vi.fn()}
                agentActions={{
                    ownPrincipal: { principalId: "p1", agentUserId: OWN_AGENT },
                    listGrants: vi.fn(async () => []),
                    addOwnAgent,
                }}
                onAgentUpdated={onUpdated}
            />,
        );

        await user.click(screen.getByRole("button", { name: "Add my agent" }));

        const labelInput = screen.getByLabelText("Room label");
        expect(labelInput).toHaveValue("Working Group");

        const standingSwitch = screen.getByRole("switch", {
            name: /Allow deliveries without asking each time/i,
        });
        expect(standingSwitch).toHaveAttribute("aria-checked", "false");

        // Uncheck one kind
        await user.click(screen.getByRole("checkbox", { name: "Video" }));

        // First submit fails with 403 message inside solid bg-red-50 alert
        await user.click(screen.getByRole("button", { name: "Add agent" }));
        const alert = await screen.findByRole("alert");
        expect(alert).toHaveClass("bg-red-50", "text-red-700");
        expect(alert).toHaveTextContent(
            "Only room moderators and admins can add an agent here.",
        );

        // Second submit succeeds and closes modal
        await user.click(screen.getByRole("button", { name: "Add agent" }));
        await waitFor(() =>
            expect(screen.queryByRole("dialog")).toBeNull(),
        );
        expect(addOwnAgent).toHaveBeenLastCalledWith({
            roomId: ROOM,
            label: "Working Group",
            kinds: ["document", "image", "audio", "interactive_code", "external"],
            standing: false,
            existingAgents: [],
            isDirect: false,
        });
        expect(onUpdated).toHaveBeenCalledTimes(1);
    });

    it("requires ConfirmPopup to remove own agent and supports Hide agents toggle", async () => {
        const user = userEvent.setup();
        const removeOwnAgent = vi
            .fn<NonNullable<ChatAgentActions["removeOwnAgent"]>>()
            .mockResolvedValueOnce({
                ok: true,
                grant: makeGrant({ state: "revoked", revoke_reason: "owner" }),
                agents: [],
            });
        const listGrants = vi.fn(async () => [makeGrant()]);
        const onToggleHide = vi.fn();

        const agentState = deriveRoomAgentState(
            { [ALICE]: [OWN_AGENT] },
            { [OWN_AGENT]: { owner: ALICE, runtime: "private-agent" } },
            { [ALICE]: { m: "join", n: "Alice" } },
        );
        const summary = buildAgentRoomSummary(
            { roomId: ROOM, agents: agentState },
            ALICE,
            { [ALICE]: "Alice" },
        );

        render(
            <AgentsSection
                roomId={ROOM}
                defaultRoomLabel="Working Group"
                isDirect={false}
                summary={summary}
                hideAgents={false}
                onToggleHideAgents={onToggleHide}
                agentActions={{
                    ownPrincipal: { principalId: "p1", agentUserId: OWN_AGENT },
                    listGrants,
                    removeOwnAgent,
                }}
            />,
        );

        await user.click(screen.getByRole("checkbox", { name: "Hide agents" }));
        expect(onToggleHide).toHaveBeenCalledWith(true);

        await user.click(screen.getByRole("button", { name: "Remove" }));
        expect(screen.getByRole("dialog")).toHaveTextContent("Remove agent?");
        expect(removeOwnAgent).not.toHaveBeenCalled();

        await user.click(screen.getAllByRole("button", { name: "Remove" }).at(-1)!);
        await waitFor(() =>
            expect(removeOwnAgent).toHaveBeenCalledWith({
                roomId: ROOM,
                agentUserId: OWN_AGENT,
                grantId: "grant-1",
                existingAgents: [OWN_AGENT],
                isDirect: false,
            }),
        );
    });

    it("enforces Mission 21 invariants across all agents/ source files (no pills, no quantum, no bg-red-50/70, no product name)", () => {
        const agentsDir = resolve(__dirname);
        const files = readdirSync(agentsDir).filter(
            (name) => name.endsWith(".ts") || name.endsWith(".tsx"),
        );
        for (const file of files) {
            if (file.endsWith(".test.ts") || file.endsWith(".test.tsx")) continue;
            const src = readFileSync(resolve(agentsDir, file), "utf8");
            expect(src).not.toMatch(/bg-red-50\/70/);
            expect(src).not.toMatch(/quantum/i);
            expect(src).not.toMatch(/\b(Scripta|Mike|Choir)\b/);
            expect(src).not.toMatch(/verify.*agent|agent.*verify/i);
        }
    });

    it("surfaces listGrants failure in ConfirmPopup without calling removeOwnAgent and prefers matching ownPrincipal.principalId (Blocking #2)", async () => {
        const user = userEvent.setup();
        const listGrants = vi
            .fn()
            .mockRejectedValueOnce(
                new MikeApiError({
                    status: 401,
                    code: null,
                    message: "RAW_SECRET_TOKEN_ERROR",
                }),
            )
            .mockResolvedValueOnce([
                makeGrant({ id: "grant-other", principal_id: "p-other", state: "active" }),
                makeGrant({ id: "grant-own", principal_id: "p-own", state: "pending" }),
            ]);
        const removeOwnAgent = vi.fn(async () => ({
            ok: true as const,
            grant: makeGrant({ id: "grant-own", state: "revoked" }),
            agents: [],
        }));

        const agentState = deriveRoomAgentState(
            { [ALICE]: [OWN_AGENT] },
            { [OWN_AGENT]: { owner: ALICE, runtime: "private-agent" } },
            { [ALICE]: { m: "join", n: "Alice" } },
        );
        const summary = buildAgentRoomSummary(
            { roomId: ROOM, agents: agentState },
            ALICE,
            { [ALICE]: "Alice" },
        );

        render(
            <AgentsSection
                roomId={ROOM}
                defaultRoomLabel="Working Group"
                isDirect={false}
                summary={summary}
                hideAgents={false}
                onToggleHideAgents={vi.fn()}
                agentActions={{
                    ownPrincipal: { principalId: "p-own", agentUserId: OWN_AGENT },
                    listGrants,
                    removeOwnAgent,
                }}
            />,
        );

        await user.click(screen.getByRole("button", { name: "Remove" }));
        await user.click(screen.getAllByRole("button", { name: "Remove" }).at(-1)!);

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent("Sign in again to manage agents.");
        expect(alert).not.toHaveTextContent("RAW_SECRET_TOKEN_ERROR");
        expect(removeOwnAgent).not.toHaveBeenCalled();

        // Retry succeeds and prefers the grant matching ownPrincipal.principalId
        await user.click(screen.getAllByRole("button", { name: "Remove" }).at(-1)!);
        await waitFor(() =>
            expect(removeOwnAgent).toHaveBeenCalledWith({
                roomId: ROOM,
                agentUserId: OWN_AGENT,
                grantId: "grant-own",
                existingAgents: [OWN_AGENT],
                isDirect: false,
            }),
        );
    });

    it("resets addSubmitting/removing on room switch and ignores stale in-flight settlements across room switches (Blocking #2 & #3)", async () => {
        const user = userEvent.setup();
        const ROOM_A = "!roomA:home.example";
        const ROOM_B = "!roomB:home.example";

        let resolveAddA!: (v: { ok: false; code: "failed"; message: string }) => void;
        const addOwnAgent = vi
            .fn<NonNullable<ChatAgentActions["addOwnAgent"]>>()
            .mockImplementationOnce(
                () => new Promise((r) => (resolveAddA = r)),
            )
            .mockResolvedValueOnce({
                ok: true,
                grant: makeGrant({ room_id: ROOM_B }),
                agents: [OWN_AGENT],
            });

        let resolveListGrantsA!: (v: AgentThreadGrant[]) => void;
        const listGrants = vi
            .fn()
            .mockImplementationOnce(
                () => new Promise<AgentThreadGrant[]>((r) => (resolveListGrantsA = r)),
            )
            .mockResolvedValue([]);
        const removeOwnAgent = vi.fn(async () => ({
            ok: true as const,
            grant: null,
            agents: [],
        }));

        const makeProps = (roomId: string, label: string, withOwnAgent: boolean) => {
            const agentState = withOwnAgent
                ? deriveRoomAgentState(
                      { [ALICE]: [OWN_AGENT] },
                      { [OWN_AGENT]: { owner: ALICE, runtime: "private-agent" } },
                      { [ALICE]: { m: "join", n: "Alice" } },
                  )
                : deriveRoomAgentState({}, {}, {});
            const summary = buildAgentRoomSummary(
                { roomId, agents: agentState },
                ALICE,
                { [ALICE]: "Alice" },
            );
            return {
                roomId,
                defaultRoomLabel: label,
                isDirect: false,
                summary,
                hideAgents: false,
                onToggleHideAgents: vi.fn(),
                agentActions: {
                    ownPrincipal: { principalId: "p1", agentUserId: OWN_AGENT },
                    listGrants,
                    addOwnAgent,
                    removeOwnAgent,
                },
            };
        };

        const { rerender } = render(<AgentsSection {...makeProps(ROOM_A, "Room A", false)} />);

        // 1) Start addOwnAgent in Room A, switch to Room B, then back to Room A -> addSubmitting must NOT be stuck
        await user.click(screen.getByRole("button", { name: "Add my agent" }));
        await user.click(screen.getByRole("button", { name: "Add agent" }));
        expect(screen.getByRole("button", { name: "Adding…" })).toBeDisabled();

        rerender(<AgentsSection {...makeProps(ROOM_B, "Room B", false)} />);
        expect(screen.queryByRole("dialog")).toBeNull();

        await user.click(screen.getByRole("button", { name: "Add my agent" }));
        expect(screen.getByRole("button", { name: "Add agent" })).toBeEnabled();

        // Settle Room A's stale add promise while in Room B -> Room B modal stays clean & enabled
        await act(async () => {
            resolveAddA({ ok: false, code: "failed", message: "Stale Room A error" });
            await Promise.resolve();
        });
        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.getByRole("button", { name: "Add agent" })).toBeEnabled();
        await user.click(screen.getByRole("button", { name: "Cancel" }));

        // 2) Start remove in Room A (pending listGrants), switch to Room B, settle Room A's listGrants -> must NOT call removeOwnAgent
        rerender(<AgentsSection {...makeProps(ROOM_A, "Room A", true)} />);
        await user.click(screen.getByRole("button", { name: "Remove" }));
        await user.click(screen.getAllByRole("button", { name: "Remove" }).at(-1)!);
        await waitFor(() => expect(resolveListGrantsA).toBeDefined());

        rerender(<AgentsSection {...makeProps(ROOM_B, "Room B", true)} />);
        await act(async () => {
            resolveListGrantsA([makeGrant({ room_id: ROOM_A })]);
            await Promise.resolve();
        });
        expect(removeOwnAgent).not.toHaveBeenCalled();

        // Switch back to Room A -> Remove works normally (removing wasn't stuck)
        rerender(<AgentsSection {...makeProps(ROOM_A, "Room A", true)} />);
        await user.click(screen.getByRole("button", { name: "Remove" }));
        const confirmBtn = screen.getAllByRole("button", { name: "Remove" }).at(-1)!;
        expect(confirmBtn).toBeEnabled();
        await user.click(confirmBtn);
        await waitFor(() => expect(removeOwnAgent).toHaveBeenCalledTimes(1));
    });
});
