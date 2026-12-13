import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { MikeApiError, type AgentThreadGrant } from "@/app/lib/mikeApi";
import { AgentGrantsModal } from "./AgentGrantsModal";

function makeGrant(over: Partial<AgentThreadGrant> = {}): AgentThreadGrant {
    return {
        id: "grant-1",
        principal_id: "principal-1",
        owner_user_id: "owner-1",
        room_id: "!room_very_long_id_12345:partner-server.example.org",
        label: "Partner Working Group",
        kinds: ["document", "external"],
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

describe("AgentGrantsModal (S6 F3)", () => {
    it("renders SkeletonLine loading state and EmptyState when no grants exist", async () => {
        let resolveGrants!: (rows: AgentThreadGrant[]) => void;
        const listGrants = vi.fn(
            () => new Promise<AgentThreadGrant[]>((r) => (resolveGrants = r)),
        );

        render(
            <AgentGrantsModal
                open={true}
                onClose={vi.fn()}
                listGrants={listGrants}
            />,
        );

        expect(
            screen.getByRole("status", { name: "Loading agent grants" }),
        ).toBeInTheDocument();

        resolveGrants([]);
        expect(await screen.findByText("No agent grants")).toBeInTheDocument();
    });

    it("lists active, pending, and toggled revoked grants as plain text and revokes behind ConfirmPopup", async () => {
        const user = userEvent.setup();
        const activeGrant = makeGrant({ id: "g-active", state: "active" });
        const pendingGrant = makeGrant({
            id: "g-pending",
            label: "Pending Room",
            state: "pending",
            standing: true,
        });
        const revokedGrant = makeGrant({
            id: "g-revoked",
            label: "Old Room",
            state: "revoked",
            revoke_reason: "owner",
        });

        const listGrants = vi
            .fn()
            .mockResolvedValueOnce([activeGrant, pendingGrant])
            .mockResolvedValueOnce([activeGrant, pendingGrant, revokedGrant]);
        const revokeGrant = vi.fn(async () => ({
            ...activeGrant,
            state: "revoked" as const,
            revoke_reason: "owner" as const,
        }));

        render(
            <AgentGrantsModal
                open={true}
                onClose={vi.fn()}
                listGrants={listGrants}
                revokeGrant={revokeGrant}
            />,
        );

        expect(await screen.findByText("Partner Working Group")).toBeInTheDocument();
        expect(screen.getByText("Active")).toBeInTheDocument();
        expect(screen.getByText("Pending")).toBeInTheDocument();
        expect(screen.getAllByText(/10\/hr · 40\/day/)).toHaveLength(2);
        expect(screen.getAllByText(/Allowed: Documents, External links/)).toHaveLength(2);

        const addressEl = screen.getAllByText(
            "matrix:roomid/room_very_long_id_12345:partner-server.example.org",
        )[0]!;
        expect(addressEl.className).toContain("[overflow-wrap:anywhere]");

        // Toggle revoked grants
        await user.click(screen.getByRole("checkbox", { name: "Show revoked" }));
        expect(await screen.findByText("Old Room")).toBeInTheDocument();
        expect(screen.getByText("Revoked (by you)")).toBeInTheDocument();

        // Revoke activeGrant behind ConfirmPopup
        const revokeButtons = screen.getAllByRole("button", { name: "Revoke" });
        expect(revokeButtons).toHaveLength(2); // active + pending, never revoked
        await user.click(revokeButtons[0]!);
        expect(revokeGrant).not.toHaveBeenCalled();

        await user.click(screen.getAllByRole("button", { name: "Revoke" }).at(-1)!);
        await waitFor(() => expect(revokeGrant).toHaveBeenCalledWith("g-active"));
        await waitFor(() =>
            expect(screen.getAllByText("Revoked (by you)")).toHaveLength(2),
        );
    });

    it("renders dark-mode-safe error alert without raw server leak and supports retry", async () => {
        const user = userEvent.setup();
        const listGrants = vi
            .fn()
            .mockRejectedValueOnce(
                new MikeApiError({
                    status: 500,
                    code: "internal_error",
                    message: "SECRET_SERVER_STACK",
                }),
            )
            .mockResolvedValueOnce([]);

        render(
            <AgentGrantsModal
                open={true}
                onClose={vi.fn()}
                listGrants={listGrants}
            />,
        );

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveClass("bg-red-50", "text-red-700");
        expect(alert.textContent).not.toContain("SECRET_SERVER_STACK");

        await user.click(screen.getByRole("button", { name: "Try again" }));
        expect(await screen.findByText("No agent grants")).toBeInTheDocument();
    });
});
