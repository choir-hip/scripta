import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useUserProfile } from "@/app/contexts/UserProfileContext";
import { ChatInput } from "./ChatInput";

vi.mock("@/app/lib/mikeApi", () => ({
    listWorkflows: vi.fn(async () => []),
    uploadProjectDocument: vi.fn(),
    uploadStandaloneDocument: vi.fn(),
}));
vi.mock("@/app/contexts/UserProfileContext", () => ({
    useUserProfile: vi.fn(),
}));
vi.mock("@/app/hooks/useConfiguredModels", () => ({
    useConfiguredModels: () => [],
}));
vi.mock("@/app/lib/modelAvailability", () => ({
    getModelProvider: vi.fn(),
    isModelAvailable: vi.fn(() => true),
}));
vi.mock("./ModelToggle", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./ModelToggle")>()),
    ModelToggle: ({ compact }: { compact?: boolean }) => (
        <span data-testid="model-toggle" data-compact={String(!!compact)} />
    ),
}));
vi.mock("./AddDocButton", () => ({ AddDocButton: () => null }));
vi.mock("./UploadOverlay", () => ({ UploadOverlay: () => null }));
vi.mock("../shared/FileTypeIcon", () => ({ FileTypeIcon: () => null }));
vi.mock("../modals/AddDocumentsModal", () => ({ AddDocumentsModal: () => null }));
vi.mock("./AssistantWorkflowModal", () => ({ AssistantWorkflowModal: () => null }));
vi.mock("../popups/ApiKeyMissingPopup", () => ({ ApiKeyMissingPopup: () => null }));

/** The controls row's size, as layout would report it. */
const row = { clientWidth: 600, scrollWidth: 520 };
let resized: (() => void) | null = null;

class ResizeObserverMock {
    constructor(callback: () => void) {
        resized = callback;
    }
    observe() {}
    disconnect() {}
}

function sizeOf(name: "clientWidth" | "scrollWidth") {
    const original = Object.getOwnPropertyDescriptor(Element.prototype, name)!;
    return {
        install() {
            Object.defineProperty(Element.prototype, name, {
                configurable: true,
                get(this: Element) {
                    return this.getAttribute("data-slot") === "chat-input-controls" ? row[name] : original.get!.call(this);
                },
            });
        },
        restore() {
            Object.defineProperty(Element.prototype, name, original);
        },
    };
}
const sizes = [sizeOf("clientWidth"), sizeOf("scrollWidth")];

describe("ChatInput controls on a narrowing row", () => {
    beforeEach(() => {
        row.clientWidth = 600;
        row.scrollWidth = 520;
        resized = null;
        vi.stubGlobal("ResizeObserver", ResizeObserverMock);
        sizes.forEach((size) => size.install());
        vi.mocked(useUserProfile).mockReturnValue({
            profile: { openRouterModels: [], vercelModels: [], openCodeGoModels: [], apiKeys: {} },
            loading: false,
            apiKeysDegraded: false,
            persistChatModelSelection: vi.fn(async () => true),
            persistChatReasoningSelection: vi.fn(async () => true),
        } as unknown as ReturnType<typeof useUserProfile>);
    });
    afterEach(() => {
        sizes.forEach((size) => size.restore());
        vi.unstubAllGlobals();
    });

    // A sidebar sliding open narrows the row a little each frame. The labels
    // must be gone in the frame the row first gets too narrow for them: a
    // render left for later paints a frame with the send button off screen.
    it("drops the labels within the resize callback, before the frame is painted", async () => {
        render(
            <ChatInput
                chatKey="chat-1"
                chatModel="test-model"
                chatReasoningLevel="high"
                onSubmit={vi.fn()}
                onCancel={vi.fn()}
                isLoading={false}
            />,
        );
        const toggle = await screen.findByTestId("model-toggle");
        expect(toggle).toHaveAttribute("data-compact", "false");
        expect(resized).not.toBeNull();

        row.clientWidth = 500;
        resized!();
        // Synchronously, with no act() or waiting: what the next paint shows.
        expect(toggle).toHaveAttribute("data-compact", "true");
    });
});
