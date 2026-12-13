import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { buildAgentRoomSummary } from "@/app/lib/chat/agentActions";
import { deriveRoomAgentState } from "@/app/lib/chat/roomState";
import type { AgentThreadGrant } from "@/app/lib/mikeApi";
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
});
