import { act, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useChatSession } from "./useChatSession";
import type { ChatSession } from "@/app/lib/chat/session/session";
import type { ChatSessionSnapshot } from "@/app/lib/chat/session/types";

function fakeSession(initial: ChatSessionSnapshot = { state: { phase: "idle" }, notice: null, cleanup: "none" }) {
    let snap = initial;
    const listeners = new Set<() => void>();
    const session = {
        getSnapshot: () => snap,
        subscribe: (l: () => void) => {
            listeners.add(l);
            return () => listeners.delete(l);
        },
        setAppUser: vi.fn(),
        start: vi.fn(async () => undefined),
        retry: vi.fn(async () => undefined),
        useHere: vi.fn(async () => undefined),
        signOut: vi.fn(async () => undefined),
        removeOtherAccountData: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined),
        emit(next: ChatSessionSnapshot) {
            snap = next;
            for (const l of [...listeners]) l();
        },
    };
    return session as unknown as ChatSession & { emit(next: ChatSessionSnapshot): void };
}

function Harness({ enabled, appUserId, createSession }: { enabled: boolean; appUserId: string | null; createSession: () => ChatSession }) {
    const { snapshot, actions } = useChatSession({ enabled, appUserId, createSession });
    return (
        <div>
            <span data-testid="phase">{snapshot.state.phase}</span>
            <button type="button" onClick={actions.useHere}>
                use-here
            </button>
            <button type="button" onClick={actions.retry}>
                retry
            </button>
            <button type="button" onClick={actions.start}>
                start
            </button>
            <button type="button" onClick={actions.signOut}>
                sign-out
            </button>
            <button type="button" onClick={actions.removeOtherAccountData}>
                remove-other
            </button>
        </div>
    );
}

describe("useChatSession", () => {
    it("does nothing and never calls createSession while disabled", () => {
        const createSession = vi.fn(() => fakeSession());
        render(<Harness enabled={false} appUserId="u1" createSession={createSession} />);
        expect(screen.getByTestId("phase")).toHaveTextContent("idle");
        expect(createSession).not.toHaveBeenCalled();

        // Clicking actions while disabled is a safe no-op.
        screen.getByRole("button", { name: "use-here" }).click();
        screen.getByRole("button", { name: "retry" }).click();
        screen.getByRole("button", { name: "start" }).click();
        screen.getByRole("button", { name: "sign-out" }).click();
        screen.getByRole("button", { name: "remove-other" }).click();
    });

    it("wires appUserId changes, snapshot updates, actions, and stops on disable or unmount", () => {
        const s = fakeSession();
        const createSession = vi.fn(() => s);
        const { rerender, unmount } = render(<Harness enabled={true} appUserId="u1" createSession={createSession} />);

        expect(createSession).toHaveBeenCalledTimes(1);
        expect(s.setAppUser).toHaveBeenCalledWith("u1");

        act(() => {
            s.emit({ state: { phase: "elsewhere", holder: "other-tab", notice: "open-elsewhere" }, notice: null, cleanup: "none" });
        });
        expect(screen.getByTestId("phase")).toHaveTextContent("elsewhere");

        screen.getByRole("button", { name: "use-here" }).click();
        screen.getByRole("button", { name: "retry" }).click();
        screen.getByRole("button", { name: "start" }).click();
        screen.getByRole("button", { name: "sign-out" }).click();
        screen.getByRole("button", { name: "remove-other" }).click();
        expect(s.useHere).toHaveBeenCalledTimes(1);
        expect(s.retry).toHaveBeenCalledTimes(1);
        expect(s.start).toHaveBeenCalledTimes(1);
        expect(s.signOut).toHaveBeenCalledTimes(1);
        expect(s.removeOtherAccountData).toHaveBeenCalledTimes(1);

        rerender(<Harness enabled={true} appUserId={null} createSession={createSession} />);
        expect(s.setAppUser).toHaveBeenCalledWith(null);

        unmount();
        expect(s.stop).toHaveBeenCalledTimes(1);
    });
});
